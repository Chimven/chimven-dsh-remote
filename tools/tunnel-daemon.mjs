/**
 * 隧道守护进程 —— 已废弃（保留仅供历史参考）。
 *
 * ⚠️ 当前隧道由 dsh-remote-bridge 插件内置管理（bridge/index.js 的 startTunnel），
 * 不要再单独运行本脚本：它会和插件各自建立隧道、争抢写入 tunnel.json。
 * 需要隧道时请在 dsh 左侧栏「远程连接」面板点「开启隧道」。
 *
 * 以下是旧版说明：
 *
 * 职责：
 *   1. 拉 SSH 反向隧道到本机网关（默认 37891）
 *   2. 解析公网地址写入 ~/.dsh/remote-bridge/tunnel.json
 *   3. 隧道断开自动重连（指数退避）
 *
 * 用法：node tools/tunnel-daemon.mjs [port]
 * 停止：Ctrl+C 或杀掉进程
 */
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import https from 'node:https'
import http from 'node:http'

const PORT = Number(process.argv[2] || 37891)
const OUT_DIR = join(homedir(), '.dsh', 'remote-bridge')
const OUT = join(OUT_DIR, 'tunnel.json')
mkdirSync(OUT_DIR, { recursive: true })

let child = null
let attempt = 0
let stopping = false
const MAX_BACKOFF = 60000

function writeState(url) {
  try {
    writeFileSync(OUT, JSON.stringify({
      publicUrl: url,
      port: PORT,
      provider: 'daemon-ssh',
      updatedAt: new Date().toISOString(),
    }, null, 2), 'utf8')
  } catch (e) {
    console.error('[daemon] 写 tunnel.json 失败:', e.message)
  }
}

// 健康自检：localhost.run 有时会保留 SSH 连接但断开转发（返回 "no tunnel"），
// 此时 exit 事件不会触发。定期实测隧道地址，失效就主动杀掉重连。
let healthTimer = null
function checkHealth(publicUrl) {
  return new Promise((resolve) => {
    let body = ''
    const mod = publicUrl.startsWith('https') ? https : http
    const req = mod.get(publicUrl + '/api/health', { timeout: 8000 }, (res) => {
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        if (body.includes('"ok":true')) resolve(true)
        else { console.log(`[daemon] 健康自检失败: ${body.slice(0, 80)}`); resolve(false) }
      })
    })
    req.on('error', (e) => { console.log(`[daemon] 健康自检异常: ${e.message}`); resolve(false) })
    req.on('timeout', () => { req.destroy(); console.log('[daemon] 健康自检超时'); resolve(false) })
  })
}

function startTunnel() {
  if (stopping) return
  attempt++
  console.log(`[daemon] 第 ${attempt} 次启动隧道 → 127.0.0.1:${PORT}`)

  child = spawn('ssh', [
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes',
    '-R', `80:127.0.0.1:${PORT}`,
    'nokey@localhost.run',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

  let gotUrl = false
  const onData = (buf) => {
    const text = buf.toString()
    const m = text.match(/https:\/\/([a-z0-9-]+\.app\.lhr\.life)/i)
      || text.match(/https:\/\/(?!admin\.)([a-z0-9-]+\.localhost\.run)/i)
    if (m && !gotUrl) {
      gotUrl = true
      const url = m[0]
      writeState(url)
      console.log(`[daemon] ✅ 隧道就绪: ${url}`)
      // 每 45 秒实测一次；连续两次失败就重连
      let fails = 0
      clearInterval(healthTimer)
      healthTimer = setInterval(async () => {
        if (stopping) return
        const ok = await checkHealth(url)
        if (ok) { fails = 0; return }
        if (++fails >= 2) {
          console.log('[daemon] 连续两次自检失败，主动重连')
          clearInterval(healthTimer)
          try { child?.kill() } catch {}
        }
      }, 45000)
      healthTimer.unref?.()
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  child.on('error', (e) => {
    console.error(`[daemon] spawn 失败: ${e.message}`)
    scheduleRestart()
  })
  child.on('exit', (code) => {
    if (stopping) return
    console.log(`[daemon] 隧道退出 code=${code}，准备重连…`)
    scheduleRestart()
  })
}

function scheduleRestart() {
  const delay = Math.min(MAX_BACKOFF, 2000 * Math.pow(1.5, Math.min(attempt, 8)))
  console.log(`[daemon] ${Math.round(delay / 1000)}s 后重连`)
  setTimeout(startTunnel, delay)
}

process.on('SIGINT', () => {
  stopping = true
  console.log('\n[daemon] 停止中…')
  try { child?.kill() } catch {}
  process.exit(0)
})

console.log('[daemon] 隧道守护启动（localhost.run → 127.0.0.1:' + PORT + '）')
startTunnel()
