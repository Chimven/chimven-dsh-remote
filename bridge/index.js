// dsh-remote-bridge — Cordis 插件入口
// 装配：配置 -> 服务门面 -> 方法白名单 -> 内嵌网关 -> 公网隧道 -> 配对二维码

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeConfig } from './lib/config.js'
import { createServices } from './lib/services.js'
import { createMethods } from './lib/methods.js'
import { createGateway } from './lib/gateway.js'
import { startTunnel, pairingUrl } from './lib/tunnel.js'
import { loadDevice, STORE_DIR } from './lib/store.js'

/** 把配对信息落到文件，方便本机查看（Electron 不输出插件日志） */
function publishPair(state) {
  try {
    writeFileSync(join(STORE_DIR, 'pair.json'), JSON.stringify({
      code: state.pairCode,
      url: state.pairUrl,
      publicUrl: state.publicUrl,
      provider: state.provider,
      note: state.note,
      updatedAt: new Date().toISOString(),
    }, null, 2), 'utf8')
  } catch { /* ignore */ }
}

/**
 * 插件入口。任何同步异常都必须被吞掉——否则会导致整个 dsh 无法启动。
 */
export function apply(ctx, config = {}) {
  try {
    return applyInner(ctx, config)
  } catch (e) {
    try { console.error('[dsh-remote-bridge] apply failed:', e?.message || e) } catch { /* ignore */ }
    return { state: {}, stop: async () => {}, stats: () => ({}) }
  }
}

function applyInner(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const log = makeLogger(ctx, cfg.logLevel)
  const services = createServices(ctx)
  const device = loadDevice()

  let gateway = null
  let tunnel = null
  let started = false

  // 流式帧 -> 网关推送（clientId 从方法调用的 ctx 透传）
  let gatewayRef = null
  const onStream = (requestId, frame, clientId) => {
    if (clientId && gatewayRef) gatewayRef.pushStream(clientId, requestId, frame)
  }

  const methods = createMethods({ services, config: cfg, log, onStream })
  // 包装 invoke，把 clientId 透传给 onStream
  const invoke = (method, params, callCtx = {}) => methods.invoke(method, params, callCtx)

  // ---- 隧道控制器：供网关 API 与左侧栏面板开关调用 ----
  // 用户偏好持久化：关掉后重启 dsh 不再自动开隧道（除非手动开）
  const WANT_KEY = 'tunnelWanted'
  let wantTunnel = true
  try { wantTunnel = ctx?.storages?.[WANT_KEY] !== false } catch { /* ignore */ }
  function saveWant(v) {
    wantTunnel = v
    try { if (ctx?.storages) ctx.storages[WANT_KEY] = v } catch { /* ignore */ }
  }

  function writeTunnelState(url, provider) {
    try {
      writeFileSync(join(STORE_DIR, 'tunnel.json'), JSON.stringify({
        publicUrl: url,
        port: cfg.port,
        provider: provider || 'daemon-ssh',
        updatedAt: new Date().toISOString(),
      }, null, 2), 'utf8')
    } catch { /* ignore */ }
  }

  // 健康探测缓存：面板每 15s 轮询，若每次都真实穿隧道探测，
  // 一小时就是 240 次完整往返，直接吃掉限速隧道的配额。
  // 成功时 60s 内复用，失败时 15s 内复用（更快发现问题但不过载）。
  let reachCache = { reachable: false, at: 0, url: '' }
  const tunnelController = {
    async status() {
      const active = !!(tunnel && tunnel.provider !== 'none')
      let reachable = false
      if (active) {
        const now = Date.now()
        const ttl = reachCache.reachable ? 60000 : 15000
        if (reachCache.url === tunnel.publicUrl && now - reachCache.at < ttl) {
          reachable = reachCache.reachable
        } else {
          try {
            const r = await fetch(tunnel.publicUrl + '/api/health', { signal: AbortSignal.timeout(6000) })
            const o = await r.json()
            reachable = !!o.ok
          } catch { /* ignore */ }
          reachCache = { reachable, at: now, url: tunnel.publicUrl }
        }
      }
      return {
        enabled: active,
        wanted: wantTunnel,
        reachable,
        publicUrl: active ? tunnel.publicUrl : null,
        provider: tunnel?.provider || 'none',
        note: tunnel?.note || '',
      }
    },
    async start() {
      if (tunnel && tunnel.provider !== 'none') {
        return { enabled: true, publicUrl: tunnel.publicUrl, provider: tunnel.provider, note: '隧道已在运行' }
      }
      saveWant(true)
      log('[tunnel] 面板手动开启隧道…')
      const t = await startTunnel({ port: cfg.port, provider: cfg.transport, binDir: cfg.binDir, publicUrl: cfg.publicUrl, log })
      tunnel = t
      if (t && t.publicUrl) {
        writeTunnelState(t.publicUrl, t.provider)
        state.publicUrl = t.publicUrl
        state.provider = t.provider
        state.note = t.note
        const p = gateway?.createPair()
        if (p) {
          state.pairCode = p.code
          state.pairExpiresAt = p.expiresAt
          state.pairUrl = pairingUrl(t.publicUrl, p.code, device.publicKey, cfg.pagesUrl)
          publishPair(state)
        }
        log(`[tunnel] 面板开启成功: ${t.publicUrl}`)
      }
      var note = t?.note || ''
      if ((!t || t.provider === 'none') && Array.isArray(t?.errors) && t.errors.length) {
        note = '隧道服务暂时拒绝分配地址（免费服务限流），请稍等几分钟再试。详情：' + t.errors.join(' | ')
      }
      return { enabled: !!(t && t.provider !== 'none'), publicUrl: t?.publicUrl || null, provider: t?.provider || 'none', note }
    },
    async stop() {
      saveWant(false)
      try { tunnel?.stop?.() } catch { /* ignore */ }
      const wasActive = !!(tunnel && tunnel.provider !== 'none')
      tunnel = { provider: 'none', publicUrl: `http://127.0.0.1:${cfg.port}`, stop: () => {} }
      state.publicUrl = tunnel.publicUrl
      state.provider = 'none'
      // 写回文件让 /api/status 与面板同步显示"已关闭"
      writeTunnelState(tunnel.publicUrl, 'none')
      log('[tunnel] 面板已关闭隧道')
      return { enabled: false, publicUrl: tunnel.publicUrl, provider: 'none', wasActive }
    },
  }

  async function start() {
    if (started || !cfg.enabled) return
    started = true
    try {
      gateway = createGateway({
        config: cfg,
        device,
        invoke,
        log,
        // 配对成功后立即换新码，避免同一码被重复使用
        onPaired: () => {
          try {
            const p = gateway.createPair()
            state.pairCode = p.code
            state.pairExpiresAt = p.expiresAt
            state.pairUrl = pairingUrl(state.publicUrl, p.code, device.publicKey, cfg.pagesUrl)
            publishPair(state)
            log(`[pair] 已刷新配对码=${p.code}`)
          } catch { /* ignore */ }
        },
        // 手机通过 /api/pair/code 取到新码后同步本地状态与 pair.json
        onPairCode: (code) => {
          try {
            state.pairCode = code
            state.pairUrl = pairingUrl(state.publicUrl, code, device.publicKey, cfg.pagesUrl)
            publishPair(state)
          } catch { /* ignore */ }
        },
        tunnelController,
      })
      gatewayRef = gateway
      const addr = await gateway.start(cfg.port, cfg.host)
      log(`[gateway] 本机监听 http://${cfg.host}:${addr.port}`)

      if (!wantTunnel) {
        // 用户在面板关过隧道：本次启动保持关闭，等手动开启
        tunnel = { provider: 'none', publicUrl: `http://127.0.0.1:${cfg.port}`, stop: () => {}, note: '已按上次偏好保持关闭' }
        log('[tunnel] 按用户偏好保持关闭（可在面板开启）')
      } else {
        tunnel = await startTunnel({
          port: cfg.port,
          provider: cfg.transport,
          binDir: cfg.binDir,
          publicUrl: cfg.publicUrl,
          log,
        })
        if (tunnel?.publicUrl) writeTunnelState(tunnel.publicUrl, tunnel.provider)
      }
      log(`[tunnel] 方案=${tunnel.provider} 地址=${tunnel.publicUrl}`)

      const pair = gateway.createPair()
      const qrUrl = pairingUrl(tunnel.publicUrl, pair.code, device.publicKey, cfg.pagesUrl)
      state.publicUrl = tunnel.publicUrl
      state.pairCode = pair.code
      state.pairExpiresAt = pair.expiresAt
      state.pairUrl = qrUrl
      state.provider = tunnel.provider
      state.note = tunnel.note
      publishPair(state)
      log(`[pair] 配对码=${pair.code}（5 分钟内有效）`)
      log(`[pair] 扫码链接: ${qrUrl}`)

      // 配对码过期后自动换新，保证 ~/.dsh/remote-bridge/pair.json 里始终有可用码
      const refreshTimer = setInterval(() => {
        try {
          if (!state.pairExpiresAt || Date.now() > state.pairExpiresAt) {
            const p = gateway.createPair()
            state.pairCode = p.code
            state.pairExpiresAt = p.expiresAt
            state.pairUrl = pairingUrl(state.publicUrl, p.code, device.publicKey, cfg.pagesUrl)
            publishPair(state)
            log(`[pair] 配对码已刷新=${p.code}`)
          }
        } catch { /* ignore */ }
      }, 30000)
      refreshTimer.unref?.()

      // 隧道失败降级时后台重试：dsh 启动时网络未就绪会永久降级为 none，
      // 这里每 60s 重试一次，成功就替换地址并刷新配对码，避免必须重启 dsh。
      if (tunnel.provider === 'none' && cfg.transport !== 'none') {
        let retrying = false
        let attempts = 0
        // localhost.run 免费隧道有连接频率限制：短时间反复连接会触发限流，
        // 表现为 ssh 连上却不分配 URL。降低重试频率，避免自己把配额耗光。
        const MAX_ATTEMPTS = 5        // 最多 5 次
        const RETRY_MS = 3 * 60 * 1000 // 每 3 分钟一次
        const tunnelRetry = setInterval(async () => {
          if (retrying || attempts >= MAX_ATTEMPTS) return
          retrying = true
          attempts++
          try {
            log(`[tunnel] 后台重试第 ${attempts}/${MAX_ATTEMPTS} 次…`)
            const t = await startTunnel({
              port: cfg.port,
              provider: cfg.transport,
              binDir: cfg.binDir,
              publicUrl: cfg.publicUrl,
              log,
            })
            if (t && t.provider !== 'none') {
              tunnel = t
              state.publicUrl = t.publicUrl
              state.provider = t.provider
              state.note = t.note
              const p = gateway.createPair()
              state.pairCode = p.code
              state.pairExpiresAt = p.expiresAt
              state.pairUrl = pairingUrl(t.publicUrl, p.code, device.publicKey, cfg.pagesUrl)
              publishPair(state)
              log(`[tunnel] 重试成功！方案=${t.provider} 地址=${t.publicUrl}`)
              log(`[pair] 已按新地址刷新配对码=${p.code}`)
              clearInterval(tunnelRetry)
            }
          } catch (e) {
            log(`[tunnel] 重试异常: ${e?.message || e}`)
          } finally {
            retrying = false
          }
        }, RETRY_MS)
        tunnelRetry.unref?.()
      }

      // 面板路由（供 dsh Web UI 或本地查看状态）
      try {
        ctx.router?.get?.('/dsh-remote-bridge/status', () => ({
          publicUrl: state.publicUrl,
          pairCode: state.pairCode,
          pairUrl: state.pairUrl,
          provider: state.provider,
          stats: gateway?.stats?.() || {},
        }))
      } catch { /* 面板路由可选 */ }
    } catch (e) {
      log(`[start] 失败: ${e?.stack || e?.message || e}`)
    }
  }

  async function stop() {
    try { tunnel?.stop?.() } catch { /* ignore */ }
    try { await gateway?.stop?.() } catch { /* ignore */ }
    started = false
  }

  const state = {
    publicUrl: '',
    pairCode: '',
    pairUrl: '',
    provider: '',
    note: '',
  }

  // 不阻塞插件挂载：start 后台执行
  start().catch((e) => log(`[start] unhandled: ${e?.message}`))

  // 供外部（安装器/测试）使用的接口
  const api = {
    state,
    device,
    start,
    stop,
    newPair() {
      if (!gateway) return null
      const pair = gateway.createPair()
      const qrUrl = pairingUrl(state.publicUrl, pair.code, device.publicKey, cfg.pagesUrl)
      state.pairCode = pair.code
      state.pairUrl = qrUrl
      publishPair(state)
      return { code: pair.code, url: qrUrl }
    },
    stats: () => gateway?.stats?.() || {},
  }

  try {
    ctx.effect?.(() => () => { stop().catch(() => {}) }, 'dsh-remote-bridge: cleanup')
  } catch { /* ignore */ }

  return api
}

function makeLogger(ctx, level) {
  const enabled = level !== 'silent' && level !== 'error'
  return (...args) => {
    if (!enabled) return
    const msg = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    try { ctx.logger?.info?.(msg) } catch { console.log('[dsh-remote-bridge]', msg) }
  }
}
