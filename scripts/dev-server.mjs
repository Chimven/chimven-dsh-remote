#!/usr/bin/env node
// 本地开发服务器：不依赖 dsh，用 mock services 跑通「配对 → 加密 → 会话 → 流式」全流程
// 用法：node scripts/dev-server.mjs [--port 37891] [--host 127.0.0.1]
// 打开 http://127.0.0.1:37891/ 直接就是手机页面，控制台会打印配对码。

import { writeFileSync } from 'node:fs'
import { createGateway } from '../bridge/lib/gateway.js'
import { createMethods } from '../bridge/lib/methods.js'
import { loadDevice } from '../bridge/lib/store.js'
import { pairingUrl } from '../bridge/lib/tunnel.js'

const args = process.argv.slice(2)
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d }
const port = Number(getArg('--port', '37891'))
const host = getArg('--host', '127.0.0.1')

// ---------------- mock dsh services ----------------
const now = Date.now()
const MOCK_WORKSPACES = [
  { id: 'a1b2c3d4e5f60718', title: 'Study_Math', path: 'C:\\Users\\Chimven\\Desktop\\Study_Math', sessionIds: ['session-a1b2c3d4'], updatedAt: now },
  { id: 'b2c3d4e5f6071829', title: 'new game', path: 'C:\\Users\\Chimven\\Desktop\\基础模型\\new game', sessionIds: ['session-c3d4e5f6'], updatedAt: now },
]
const MOCK_SESSIONS = [
  { sessionId: 'session-a1b2c3d4', title: '数值分析作业答疑', updatedAt: now - 3600e3, cwd: MOCK_WORKSPACES[0].path },
  { sessionId: 'session-b2c3d4e5', title: '常微分方程复习', updatedAt: now - 7200e3, cwd: MOCK_WORKSPACES[0].path },
  { sessionId: 'session-c3d4e5f6', title: '游戏原型重构', updatedAt: now - 86400e3, cwd: MOCK_WORKSPACES[1].path },
]
const MOCK_HISTORY = {
  'session-a1b2c3d4': [
    { role: 'user', text: '帮我看看高斯消元为什么这里要选主元' },
    { role: 'assistant', text: '选主元是为了控制舍入误差。当主元很小时，用它做除数会放大误差，所以要在当前列选绝对值最大的行交换上来。' },
  ],
  'session-b2c3d4e5': [{ role: 'user', text: '一阶线性常微分方程的积分因子怎么推' }],
  'session-c3d4e5f6': [{ role: 'user', text: '把渲染循环和逻辑更新拆开' }],
}

let seq = 0
const listeners = new Map()
function emit(event, ...args) {
  for (const fn of listeners.get(event) || []) fn(...args)
}

const mockServices = {
  get: () => null,
  sessionController: () => ({
    list: async () => ({ items: MOCK_SESSIONS.map((s) => ({
      sessionId: s.sessionId,
      updatedAt: s.updatedAt,
      cwd: s.cwd,
      projections: { values: { title: s.title } },
    })) }),
    create: async ({ workspaceId } = {}) => {
      // sessionId 必须是十六进制（与 policy.validateSessionId 一致）
      const hex = (n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
      const id = 'session-' + hex(8) + hex(4)
      MOCK_SESSIONS.unshift({ sessionId: id, title: '新对话', updatedAt: Date.now(), cwd: MOCK_WORKSPACES.find((w) => w.id === workspaceId)?.path })
      MOCK_HISTORY[id] = []
      return { sessionId: id }
    },
    prompt: async ({ sessionId, content }) => {
      const userText = content?.[0]?.text || ''
      // 模拟流式回复
      setTimeout(() => {
        const chunk1 = '收到。'
        const chunk2 = `（本地演示模式，没有接真实 dsh 模型）你说的是：「${userText.slice(0, 40)}」。`
        emit('agent/assistant-stream', { agent: { session: { id: sessionId } }, frame: { chunk: { type: 'text-delta', text: chunk1 } } })
        setTimeout(() => {
          emit('agent/assistant-stream', { agent: { session: { id: sessionId } }, frame: { chunk: { type: 'text-delta', text: chunk2 } } })
          emit('session/event', { sessionId }, { type: 'turn/end', data: { usage: { inputTokens: 12, outputTokens: 34 } } })
        }, 320)
      }, 260)
      return { reason: 'completed' }
    },
    cancel: async () => {},
  }),
  workspaceRegistry: () => ({ list: () => MOCK_WORKSPACES }),
  workspaceController: () => ({ archiveSession: async () => {} }),
  sessionQuery: () => null,
  agents: () => ({ get: () => null }),
  llm: () => null,
  agentDefaultModel: () => ({ currentSelection: () => 'moonshotai/kimi-k3.1-pro' }),
  // readHistory 期望 { events } 或数组；这里返回 { events } 更贴近 dsh 真实快照
  sessionSnapshot: (id) => ({
    events: (MOCK_HISTORY[id] || []).map((m) => ({
      type: m.role === 'user' ? 'user/message' : 'assistant/message',
      time: Date.now(),
      data: { content: [{ type: 'text', text: m.text }] },
    })),
  }),
  on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event).push(handler)
    return () => {
      const arr = listeners.get(event) || []
      const i = arr.indexOf(handler)
      if (i >= 0) arr.splice(i, 1)
    }
  },
}

// ---------------- 装配网关 ----------------
const device = loadDevice()
const cfg = { port, host, pairCodeTtlMs: 300000, maxPromptBytes: 262144, maxHistoryMessages: 300, canExecuteCommands: false }
let gateway = null
const methods = createMethods({
  services: mockServices,
  config: cfg,
  log: (m) => console.log(m),
  onStream: (reqId, frame, clientId) => gateway?.pushStream(clientId, reqId, frame),
})
gateway = createGateway({
  config: cfg,
  device,
  invoke: (m, p, c) => methods.invoke(m, p, c),
  log: (m) => console.log(m),
})

const addr = await gateway.start(port, host)
const pair = gateway.createPair()
const url = pairingUrl(`http://${host}:${addr.port}`, pair.code, device.publicKey)

// 把当前配对码写到文件，方便脚本连续测试
const CODE_FILE = new URL('../.cache/dev-pair.txt', import.meta.url)
function publishCode(code) {
  try { writeFileSync(CODE_FILE, `${code}\nhttp://${host}:${addr.port}\n`, 'utf8') } catch { /* ignore */ }
}
publishCode(pair.code)
// 每次有客户端配对成功，自动下发新码（演示用）
let lastClientCount = 0
setInterval(() => {
  const n = gateway.stats().clients
  if (n !== lastClientCount) {
    lastClientCount = n
    if (n > 0) { const p = gateway.createPair(); publishCode(p.code); console.log(`[pair] 新配对码 ${p.code}`) }
  }
}, 1000)

console.log('')
console.log('  dsh-remote-bridge 本地演示')
console.log('  ─────────────────────────────────────────────')
console.log(`  页面     http://${host}:${addr.port}/`)
console.log(`  配对码   ${pair.code}`)
console.log(`  直达链接 ${url}`)
console.log(`  设备公钥 ${device.publicKey.slice(0, 24)}…`)
console.log('  ─────────────────────────────────────────────')
console.log('  打开页面 → 输入上方配对码即可进入（数据为本地 mock）')
console.log('  Ctrl+C 停止')
console.log('')

process.on('SIGINT', async () => {
  console.log('\n正在停止…')
  await gateway.stop()
  process.exit(0)
})
