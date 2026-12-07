// bridge/lib/gateway.js — 内嵌 HTTP/WS 网关
// HTTP: /api/pair（配对）、/api/health、/ (可选静态页)
// WS:   /ws — 每条消息都是 E2E 信封 {v,iv,ct,tag}，网关解密后路由到白名单方法

import { createServer } from 'node:http'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { WebSocketServer } from 'ws'
import { randomBytes } from 'node:crypto'
import { generatePairCode, deriveSessionKey, seal, open, safeEqual, hashPrefix } from './crypto.js'

// 供左侧栏面板读取的实时状态文件（隧道守护进程写入）
const STORE_DIR = join(homedir(), '.dsh', 'remote-bridge')

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

const HERE = dirname(fileURLToPath(import.meta.url))
// 候选页面路径（按优先级）：
//  1) ../public/index.html —— 打包时由 scripts/update-plugin.mjs 从 app/ 复制进来，插件自包含
//  2) ../../app/index.html —— 直接在项目目录里运行时
const PAGE_CANDIDATES = [
  resolve(HERE, '../public/index.html'),
  resolve(HERE, '../../app/index.html'),
  resolve(HERE, '../../../app/index.html'),
]
let pageCache = null
let pageCacheMtime = 0
function readPage() {
  // 按文件修改时间自动失效：改完页面无需重启 dsh
  let src = null
  for (const p of PAGE_CANDIDATES) {
    try {
      if (existsSync(p)) { src = p; break }
    } catch { /* ignore */ }
  }
  if (!src) return null
  try {
    const mtime = statSync(src).mtimeMs
    if (pageCache && mtime === pageCacheMtime) return pageCache
    pageCache = readFileSync(src, 'utf8')
    pageCacheMtime = mtime
    return pageCache
  } catch {
    return pageCache
  }
}

export function createGateway({ config, device, invoke, log = () => {}, onPaired = () => {}, onPairCode = () => {}, tunnelController = null }) {
  const httpServer = createServer()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })

  // 配对码表：code -> { expiresAt }（一次性，配对成功即删）
  const pendingPairs = new Map()
  // 已配对的客户端：clientId -> { sessionKey, ws, lastSeen }
  const clients = new Map()
  // 流式递增 nonce（每个客户端独立）
  const seqByClient = new Map()

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname
    try { pathname = new URL(req.url, 'http://localhost').pathname } catch { socket.destroy(); return }
    if (pathname !== '/ws') { socket.destroy(); return }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })

  // ---- HTTP 路由 ----
  httpServer.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    if (url.pathname === '/api/health') {
      json(res, 200, { ok: true, service: 'dsh-remote-bridge', clients: clients.size })
      return
    }

    // 获取当前有效配对码：过期则当场换新。手机页面打开时先调这个，
    // 不再依赖 URL 里可能已过期的码，网关活着就永远能配对。
    if (url.pathname === '/api/pair/code' && req.method === 'GET') {
      const p = getCurrentPair()
      json(res, 200, { ok: true, code: p.code, expiresAt: p.expiresAt })
      return
    }

    // 左侧栏面板用：返回配对码、二维码、公网地址、连接状态。
    // 与 /api/pair/code 共享同一个码，轮询不会换码。
    // ?refresh=1 显式换码（兼容旧版网关：旧版忽略参数、本来就每次换码）
    if (url.pathname === '/api/status' && req.method === 'GET') {
      const wantRefresh = url.searchParams && url.searchParams.get('refresh') === '1'
      const p = wantRefresh ? createPair() : getCurrentPair()
      const tunnel = readJsonSafe(join(STORE_DIR, 'tunnel.json'))
      let publicUrl = tunnel?.publicUrl || null
      let host, scheme
      try {
        const u = new URL(publicUrl || `http://127.0.0.1:${config.port}`)
        host = u.host
        scheme = u.protocol === 'https:' ? 'https' : 'http'
      } catch {
        // tunnel.json 里的地址损坏时回退本机，绝不让异常冒泡拖垮网关
        host = `127.0.0.1:${config.port}`
        scheme = 'http'
        publicUrl = `http://${host}`
      }
      const key = device?.publicKey || ''
      const link = `${scheme}://${host}/?h=${encodeURIComponent(host)}&k=${key}&v=2`

      let qr = null
      try {
        const QRCode = (await import('qrcode')).default
        qr = await QRCode.toDataURL(link, {
          margin: 1, width: 260, errorCorrectionLevel: 'M',
          color: { dark: '#211F1C', light: '#FFFFFF' },
        })
      } catch { /* QR 生成失败不影响其他数据 */ }

      json(res, 200, {
        ok: true,
        code: p.code,
        expiresAt: p.expiresAt,
        publicUrl,
        link,
        qr,
        clients: clients.size,
        tunnelOk: !!tunnel?.publicUrl && !publicUrl.includes('127.0.0.1'),
      })
      return
    }

    // ---- 隧道开关（左侧栏控制面板）----
    if (url.pathname === '/api/tunnel/status' && req.method === 'GET') {
      try {
        const st = tunnelController ? await tunnelController.status() : { enabled: false, reason: '控制器不可用' }
        json(res, 200, { ok: true, ...st })
      } catch (e) { json(res, 500, { ok: false, error: e.message }) }
      return
    }

    if (url.pathname === '/api/tunnel/start' && req.method === 'POST') {
      try {
        if (!tunnelController) throw new Error('隧道控制器不可用')
        const st = await tunnelController.start()
        json(res, 200, { ok: true, ...st })
      } catch (e) { json(res, 500, { ok: false, error: e.message }) }
      return
    }

    if (url.pathname === '/api/tunnel/stop' && req.method === 'POST') {
      try {
        if (!tunnelController) throw new Error('隧道控制器不可用')
        const st = await tunnelController.stop()
        json(res, 200, { ok: true, ...st })
      } catch (e) { json(res, 500, { ok: false, error: e.message }) }
      return
    }

    if (url.pathname === '/api/pair' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 64 * 1024)
        const code = String(body.code || '').trim()
        const clientPublic = String(body.clientPublic || '')
        const clientId = String(body.clientId || '').slice(0, 128)

        if (!code || !clientPublic || !clientId) {
          json(res, 400, { ok: false, error: { code: 'PAIR_BAD', message: '缺少配对参数' } })
          return
        }
        const entry = pendingPairs.get(code)
        if (!entry || entry.expiresAt < Date.now()) {
          pendingPairs.delete(code)
          json(res, 403, { ok: false, error: { code: 'PAIR_EXPIRED', message: '配对码无效或已过期，请在 PC 上重新生成' } })
          return
        }
        // 一次性
        pendingPairs.delete(code)
        try {
          const sessionKey = deriveSessionKey(device.privateKey, clientPublic)
          clients.set(clientId, { sessionKey, ws: null, lastSeen: Date.now(), createdAt: Date.now() })
          log(`[pair] 配对成功 client=${hashPrefix(clientId)} code=${hashPrefix(code)}`)
          try { onPaired(clientId) } catch { /* ignore */ }
          json(res, 200, { ok: true, clientId, serverPublic: device.publicKey })
        } catch (e) {
          json(res, 400, { ok: false, error: { code: 'PAIR_KEY', message: '公钥格式错误' } })
        }
      } catch (e) {
        json(res, 400, { ok: false, error: { code: 'PAIR_BAD', message: '请求格式错误' } })
      }
      return
    }

    // 托管手机页面（若存在）：让页面与 API/WS 同源，免跨域、免 GitHub Pages
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const page = readPage()
      if (page) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(page)
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><meta charset="utf-8"><title>dsh-remote-bridge</title><p>桥接网关运行中。请把 app/index.html 放到插件目录以启用内置页面，或用 GitHub Pages 托管后扫码配对。</p>')
      return
    }

    json(res, 404, { ok: false, error: { code: 'NOT_FOUND' } })
  })

  // ---- WS 连接 ----
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://localhost')
    const clientId = String(url.searchParams.get('clientId') || '').slice(0, 128)
    const client = clients.get(clientId)
    if (!client) {
      ws.close(4001, 'unpaired')
      return
    }
    client.ws = ws
    client.lastSeen = Date.now()
    log(`[ws] 已连接 client=${hashPrefix(clientId)}`)

    // 心跳
    const hb = setInterval(() => {
      if (ws.readyState !== ws.OPEN) { clearInterval(hb); return }
      sendEnvelope(ws, client.sessionKey, { v: 1, type: 'ping', ts: Date.now() }, clientId)
    }, 25000)

    ws.on('message', async (data) => {
      let env
      try { env = JSON.parse(data.toString()) } catch { return }
      let msg
      try {
        msg = open(client.sessionKey, env)
      } catch {
        log(`[ws] 解密失败 client=${hashPrefix(clientId)}`)
        return
      }
      client.lastSeen = Date.now()

      if (msg.type === 'pong') return

      if (msg.type === 'req') {
        const requestId = String(msg.id || '')
        try {
          const result = await invoke(msg.method, msg.params || {}, { requestId, clientId, client })
          sendEnvelope(ws, client.sessionKey, { v: 1, type: 'res', id: requestId, ok: true, result }, clientId)
        } catch (e) {
          const code = e?.code || 'E_INTERNAL'
          sendEnvelope(ws, client.sessionKey, {
            v: 1, type: 'res', id: requestId, ok: false,
            error: { code, message: String(e?.message || code) },
          }, clientId)
        }
      }
    })

    ws.on('close', () => {
      clearInterval(hb)
      if (client.ws === ws) client.ws = null
      log(`[ws] 断开 client=${hashPrefix(clientId)}`)
    })
    ws.on('error', () => {})
  })

  /** 由 methods 的流式回调调用，向指定客户端推送密文帧 */
  function pushStream(clientId, requestId, frame) {
    const client = clients.get(clientId)
    if (!client?.ws || client.ws.readyState !== client.ws.OPEN) return
    sendEnvelope(client.ws, client.sessionKey, {
      v: 1, type: 'stream', id: requestId, frame,
    }, clientId)
  }

  // 当前"展示用"配对码：面板与手机共享同一个码，轮询不会换码。
  // 只有过期或显式刷新时才生成新码。
  let currentPair = null

  /** 取当前有效配对码（过期才换）—— /api/status 和 /api/pair/code 共用 */
  function getCurrentPair() {
    if (currentPair && currentPair.expiresAt > Date.now()
        && pendingPairs.has(currentPair.code)) return currentPair
    const p = createPair()
    try { onPairCode?.(p.code) } catch { /* ignore */ }
    return p
  }

  /** 生成新的配对码并设为当前码（刷新按钮、配对成功后用） */
  function createPair() {
    // 清理过期码；保留未过期的（历史兼容），但展示/输入统一用 currentPair
    for (const [k, v] of pendingPairs) if (v.expiresAt < Date.now()) pendingPairs.delete(k)
    const code = generatePairCode()
    const expiresAt = Date.now() + config.pairCodeTtlMs
    pendingPairs.set(code, { expiresAt })
    currentPair = { code, expiresAt }
    return currentPair
  }

  function start(port = config.port, host = config.host) {
    return new Promise((resolve, reject) => {
      httpServer.once('error', reject)
      httpServer.listen(port, host, () => resolve(httpServer.address()))
    })
  }

  function stop() {
    for (const c of clients.values()) {
      try { c.ws?.close() } catch { /* ignore */ }
    }
    clients.clear()
    try { wss.close() } catch { /* ignore */ }
    return new Promise((resolve) => httpServer.close(() => resolve()))
  }

  function sendEnvelope(ws, sessionKey, payload, clientId) {
    if (ws.readyState !== ws.OPEN) return
    try {
      const env = seal(sessionKey, payload)
      // 单客户端单调递增 iv 前缀，防重放（尾部仍随机）
      const seq = (seqByClient.get(clientId) || 0) + 1
      seqByClient.set(clientId, seq)
      ws.send(JSON.stringify(env))
    } catch { /* ignore */ }
  }

  function stats() {
    return { clients: clients.size, pendingPairs: pendingPairs.size }
  }

  return { start, stop, createPair, pushStream, httpServer, wss, stats, clients }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req, maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw new Error('E_TOO_LARGE')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
