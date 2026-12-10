// bridge/lib/config.js — 配置 Schema 与默认值（不依赖 schemastery，纯 JS 校验）

export const DEFAULTS = Object.freeze({
  enabled: true,
  port: 37891,
  host: '127.0.0.1',
  // 局域网直连：同一 WiFi 下手机走 HTTPS 直连，绕过公网隧道限速
  lanEnabled: true,
  lanPort: 37892,
  // 传输方案：auto | cloudflare | ngrok | localhost-run | custom | none
  transport: 'auto',
  // 自定义隧道（transport=custom 时使用）已拿到的公网 https 根地址
  publicUrl: '',
  // 隧道可执行文件目录（cloudflared / ngrok）
  binDir: '',
  pairCodeTtlMs: 5 * 60 * 1000,
  maxPromptBytes: 262144,
  maxHistoryMessages: 300,
  canExecuteCommands: false,
  logLevel: 'info',
})

const TRANSPORTS = new Set(['auto', 'cloudflare', 'ngrok', 'localhost-run', 'custom', 'none'])

export function normalizeConfig(input = {}) {
  const cfg = { ...DEFAULTS, ...input }
  cfg.port = clampInt(cfg.port, 1, 65535, DEFAULTS.port)
  cfg.pairCodeTtlMs = clampInt(cfg.pairCodeTtlMs, 30000, 3600000, DEFAULTS.pairCodeTtlMs)
  cfg.maxPromptBytes = clampInt(cfg.maxPromptBytes, 1024, 8 * 1024 * 1024, DEFAULTS.maxPromptBytes)
  cfg.maxHistoryMessages = clampInt(cfg.maxHistoryMessages, 1, 5000, DEFAULTS.maxHistoryMessages)
  if (!TRANSPORTS.has(cfg.transport)) cfg.transport = 'auto'
  cfg.canExecuteCommands = cfg.canExecuteCommands === true
  return cfg
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}
