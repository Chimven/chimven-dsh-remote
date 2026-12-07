// bridge/lib/tunnel.js — 公网隧道可插拔传输层
// 方案：none(本机) / custom(已有公网地址) / cloudflare / ngrok / localhost-run
// auto 模式按优先级依次尝试，任一拿到 https 地址即成功。
//
// 重要实测（2026-11-25）：api.trycloudflare.com 在部分国内网络超时，
// 因此 auto 顺序把 localhost-run（SSH，通常国内可达）放在 cloudflare 前面。

import { spawn, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, appendFileSync } from 'node:fs'

const DS_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const BIN_DIR = join(DS_HOME, 'remote-bridge', 'bin')

// 诊断日志：写文件（Electron 不输出插件 console）
function diag(msg) {
  try {
    appendFileSync(join(DS_HOME, 'remote-bridge', 'tunnel-debug.log'),
      `[${new Date().toISOString()}] ${msg}\n`, 'utf8')
  } catch { /* ignore */ }
}

const URL_RE = /https:\/\/[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}(?::\d+)?/g

/** 创建隧道，返回 { publicUrl, stop, provider, note }；失败返回 null */
export async function startTunnel({ port, provider = 'auto', binDir = BIN_DIR, publicUrl = '', log = () => {} }) {
  if (provider === 'none') {
    return { publicUrl: `http://127.0.0.1:${port}`, stop: () => {}, provider: 'none', note: '仅本机（未开公网隧道）' }
  }
  if (provider === 'custom' && publicUrl) {
    return { publicUrl: publicUrl.replace(/\/$/, ''), stop: () => {}, provider: 'custom', note: '使用自定义公网地址（需自行把流量转发到本机端口）' }
  }

  const order = provider === 'auto'
    ? ['localhost-run', 'cloudflare', 'ngrok']
    : [provider]

  const errors = []
  for (const p of order) {
    try {
      const result = await launch(p, { port, binDir, log })
      if (result) return result
      errors.push(`${p}: 未拿到地址`)
    } catch (e) {
      errors.push(`${p}: ${e.message}`)
      log(`[tunnel] ${p} 失败: ${e.message}`)
    }
  }
  // 所有隧道方案失败：降级为本机，仍能通过二维码里的局域网地址或自定义域名使用
  log(`[tunnel] 全部公网方案失败，降级为本机: ${errors.join(' | ')}`)
  return {
    publicUrl: `http://127.0.0.1:${port}`,
    stop: () => {},
    provider: 'none',
    note: '公网隧道不可用，已降级为本机；可在设置里改 custom 提供自己的公网地址',
    errors,
  }
}

function launch(provider, { port, binDir, log }) {
  if (provider === 'localhost-run') return launchSshTunnel(port, log)
  if (provider === 'cloudflare') return launchBinary(provider, findBin(binDir, 'cloudflared'), [
    'tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate',
  ], log)
  if (provider === 'ngrok') return launchBinary(provider, findBin(binDir, 'ngrok'), [
    'http', String(port), '--log=stdout',
  ], log)
  return Promise.resolve(null)
}

function findBin(binDir, name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name
  const p = join(binDir, exe)
  return existsSync(p) ? p : name // 退回 PATH 查找
}

/**
 * 找 ssh 可执行文件。
 * 关键：优先 Git 的 OpenSSH 10.x，而不是 Windows 自带的 9.5p2。
 * 实测（2026-12-07）：Windows 自带 ssh 9.5 连上 localhost.run 后不返回 URL
 * （只给 connection id），而 Git 的 10.3 能正常拿到 https 地址。
 * dsh 从桌面启动时 PATH 也可能不含 ssh，所以一律用绝对路径。
 */
function findSsh() {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Git\\usr\\bin\\ssh.exe',
        'C:\\Program Files (x86)\\Git\\usr\\bin\\ssh.exe',
        join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'usr', 'bin', 'ssh.exe'),
        join(homedir(), '.workbuddy', 'binaries', 'PortableGit', 'usr', 'bin', 'ssh.exe'),
        join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'), // 最后回退（9.5 可能不工作）
      ]
    : ['/usr/bin/ssh', '/bin/ssh']
  for (const p of candidates) {
    try { if (p && existsSync(p)) return p } catch { /* ignore */ }
  }
  return 'ssh' // 最后退回 PATH
}

/** SSH 反向隧道：localhost.run（无需注册），解析 ssh 输出的 https 地址 */
function launchSshTunnel(port, log) {
  return new Promise((resolve) => {
    let done = false
    let child
    let output = ''
    const finish = (value) => { if (!done) { done = true; diag(`finish: ${value ? value.publicUrl || value.provider : 'null'}`); resolve(value) } }
    const sshBin = findSsh()
    diag(`launchSshTunnel port=${port} sshBin=${sshBin} cwd=${process.cwd()} PATH=${(process.env.PATH||'').slice(0,200)}`)
    const timer = setTimeout(() => {
      log('[tunnel] localhost-run 超时（12s）')
      diag(`TIMEOUT 12s. 累计输出: ${output.slice(-500)}`)
      try { child?.kill() } catch { /* ignore */ }
      finish(null)
    }, 12000)

    try {
      child = spawn(sshBin, [
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'ExitOnForwardFailure=yes',
        // 关键：必须用 127.0.0.1 而不是 localhost。
        // localhost 可能被解析成 IPv6 ::1，而网关只监听 IPv4，会导致
        // "connect_to localhost port ... failed" 并被服务端断开。
        '-R', `80:127.0.0.1:${port}`,
        'nokey@localhost.run',
      ], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      clearTimeout(timer)
      diag(`spawn 异常: ${e.message}`)
      finish(null)
      return
    }
    child.on('error', (e) => diag(`child error: ${e.message}`))
    child.on('exit', (c, s) => diag(`child exit code=${c} signal=${s}`))

    const onData = (buf) => {
      const text = buf.toString()
      output += text
      diag(`ssh输出: ${text.trim().slice(0, 200)}`)
      log(`[localhost-run] ${text.trim().slice(0, 200)}`)
      // 真实隧道域名现在是 *.app.lhr.life；旧域名 *.localhost.run 需排除 admin 管理面板
      const m = text.match(/https:\/\/[a-z0-9-]+\.(?:app\.)?lhr\.life/i)
        || text.match(/https:\/\/(?!admin\.)[a-z0-9-]+\.localhost\.run/i)
      if (m && !done) {
        clearTimeout(timer)
        finish({
          publicUrl: m[0],
          stop: () => { try { child.kill() } catch { /* ignore */ } },
          provider: 'localhost-run',
          note: '免费 SSH 隧道（localhost.run），地址在进程重启后变化',
          child,
        })
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (e) => { clearTimeout(timer); log(`[localhost-run] error: ${e.message}`); finish(null) })
    child.on('exit', () => { clearTimeout(timer); if (!done) finish(null) })
  })
}

/** 通用二进制隧道（cloudflared / ngrok）：从 stdout/stderr 解析首个公网地址 */
function launchBinary(provider, cmd, args, log) {
  return new Promise((resolve) => {
    let done = false
    let child
    const finish = (value) => { if (!done) { done = true; resolve(value) } }
    const timer = setTimeout(() => {
      log(`[tunnel] ${provider} 超时（25s）`)
      try { child?.kill() } catch { /* ignore */ }
      finish(null)
    }, 25000)

    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      clearTimeout(timer)
      finish(null)
      return
    }

    const onData = (buf) => {
      const text = buf.toString()
      // 只取前 200 字符日志，避免刷屏
      log(`[${provider}] ${text.trim().slice(0, 200)}`)
      const urls = text.match(URL_RE) || []
      const target = urls.find((u) =>
        u.includes('trycloudflare.com') && !u.includes('api.trycloudflare.com') ||
        u.includes('ngrok') && !u.includes('dashboard')
      )
      if (target) {
        clearTimeout(timer)
        finish({
          publicUrl: target,
          stop: () => { try { child.kill() } catch { /* ignore */ } },
          provider,
          note: provider === 'cloudflare' ? 'Cloudflare 免费临时隧道，地址在重启后变化' : 'ngrok 隧道，地址在重启后变化（免费版）',
          child,
        })
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (e) => { clearTimeout(timer); log(`[${provider}] error: ${e.message}`); finish(null) })
    child.on('exit', () => { clearTimeout(timer); if (!done) finish(null) })
  })
}

/** 生成 PAIRING 用的二维码文本（内容 URL） */
export function pairingUrl(publicUrl, code, publicKey, pagesUrl = '') {
  const base = pagesUrl || publicUrl
  const u = new URL(base)
  u.searchParams.set('h', publicUrl.replace(/^https?:\/\//, ''))
  u.searchParams.set('p', code)
  u.searchParams.set('k', publicKey)
  return u.toString()
}
