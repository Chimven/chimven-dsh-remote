// bridge/lib/history.js — 会话历史读取（三级回退）
// 1) ctx.sessions.get(id).snapshotEvents()  2) sessionQuery.readSurface(id)  3) fzstd 解压 jsonl

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'

const DS_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const SESSIONS_DIR = join(DS_HOME, 'sessions')

let fzstd = null
function getFzstd() {
  if (fzstd) return fzstd
  // fzstd 是 dsh-chat-import 的依赖，从 dsh 插件目录解析；也尝试本地依赖
  const req = createRequire(import.meta.url)
  for (const spec of [
    join(DS_HOME, 'profiles/desktop/node_modules/fzstd/lib/index.js'),
    join(DS_HOME, 'profiles/desktop/node_modules/fzstd/esm/index.mjs'),
    'fzstd',
  ]) {
    try {
      const mod = req(spec)
      const impl = mod?.default || mod
      if (impl?.decompress) { fzstd = impl; return fzstd }
    } catch { /* try next */ }
  }
  return null
}

// 目录索引缓存：sessions 下有几十个目录，每次 history 全量扫很慢。
// 按目录 mtime 失效——新建会话时索引自动刷新。
let fileIndex = null
let fileIndexMtime = 0
function buildFileIndex() {
  const idx = new Map()  // sessionId(带/不带前缀) -> 文件路径
  if (!existsSync(SESSIONS_DIR)) return idx
  try {
    for (const wsDir of readdirSync(SESSIONS_DIR)) {
      const wsPath = join(SESSIONS_DIR, wsDir)
      let subs = []
      try { subs = readdirSync(wsPath) } catch { continue }
      for (const sub of subs) {
        const p = join(wsPath, sub, 'session.v4.jsonl.zstd')
        if (!existsSync(p)) continue
        idx.set(sub, p)
        const bare = sub.replace(/^session-/, '')
        if (bare !== sub) idx.set(bare, p)
        else idx.set('session-' + sub, p)
      }
    }
  } catch { /* ignore */ }
  return idx
}
function getFileIndex() {
  let mtime = 0
  try { mtime = statSync(SESSIONS_DIR).mtimeMs } catch {}
  if (!fileIndex || mtime !== fileIndexMtime) {
    fileIndex = buildFileIndex()
    fileIndexMtime = mtime
  }
  return fileIndex
}

/** 找到 session 对应的 zstd 文件（目录名 session-<uuid> 或裸 uuid 都兼容） */
export function findSessionFile(sessionId) {
  return getFileIndex().get(sessionId) || null
}

/** 将原始事件数组投影为手机可渲染的 message[] */
// dsh 会在每轮注入 runtime context / 时间采样等系统消息，这些不是用户真实输入，需过滤
const SYSTEM_PREFIXES = [
  'Current runtime context.',
  'Time sampled while preparing turn',
  'Browser time zone for this request:',
  '<system-reminder>',
]
// 单条正文上限：历史里 reasoning 可达数十 KB，全量下发会撑爆限速隧道并拖慢加载。
// 手机端看的是对话内容，超长思考过程截断即可。
const MAX_TEXT = 12000

/** 从内容块数组里提取正文（text）与思考（reasoning），忽略 tool-call 等内部块 */
function extractContent(content) {
  let text = '', reasoning = ''
  if (typeof content === 'string') return { text: content, reasoning }
  if (!Array.isArray(content)) return { text, reasoning }
  for (const c of content) {
    if (!c || typeof c.text !== 'string') continue
    if (c.type === 'text') text += c.text
    else if (c.type === 'reasoning') reasoning += c.text
  }
  return { text, reasoning }
}

export function projectEvents(events, limit = 300) {
  const out = []
  if (!Array.isArray(events)) return out
  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string') continue
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue
    const isAssistant = ev.type === 'assistant/message'
    const d = ev.data || {}
    // 关键：assistant 的真实结构在 data.message.content，不是 data.content（历史曾因此全丢）
    const content = isAssistant ? (d.message?.content ?? d.content) : d.content
    const { text: body, reasoning } = extractContent(content)
    let text = body || (typeof d.text === 'string' ? d.text : '')
    if (!text && !reasoning) continue
    // 系统注入的用户消息（审批策略变更等）不算真实对话
    if (SYSTEM_PREFIXES.some((p) => text.startsWith(p))) continue
    if (!isAssistant && d.source?.kind && d.source.kind !== 'user') continue
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '\n…(已截断)'
    const msg = { role: isAssistant ? 'assistant' : 'user', text: text || '(仅思考)', time: ev.time }
    // 思考过程不下发历史：实时流式时已展示过，且 70 条 reasoning 会让响应膨胀到 125KB，
    // 超过 P2P 64KB 上限被迫走慢速隧道，拖慢历史加载。如需回溯可后续单独按需拉取。
    // 产物文件：dsh 用独立事件 deliverables/presented，在下方单独投影为 files 字段
    out.push(msg)
  }
  return out.slice(-limit)
}

/** 从事件流里提取产物文件（dsh 事件 deliverables/presented），按会话维度聚合 */
export function projectDeliverables(events) {
  const files = []
  if (!Array.isArray(events)) return files
  for (const ev of events) {
    if (ev?.type !== 'deliverables/presented') continue
    for (const f of ev.data?.files || []) {
      if (!f || typeof f.path !== 'string') continue
      files.push({
        name: f.path.split(/[\\/]/).pop() || f.path,
        description: typeof f.description === 'string' ? f.description : '',
        time: ev.time,
      })
    }
  }
  return files
}

/** 三级回退读取历史 */
export async function readHistory(services, sessionId, limit = 300) {
  // 1) 宿主快照 —— 空数组不算命中，必须继续回退到文件（否则历史永远显示空）
  const snap = services.sessionSnapshot(sessionId)
  const snapEvents = Array.isArray(snap) ? snap : snap?.events
  if (Array.isArray(snapEvents) && snapEvents.length) {
    return { messages: projectEvents(snapEvents, limit), files: projectDeliverables(snapEvents), source: 'snapshot' }
  }

  // 2) sessionQuery
  const query = services.sessionQuery()
  if (typeof query?.readSurface === 'function') {
    try {
      const surface = await query.readSurface(sessionId)
      if (Array.isArray(surface?.events) && surface.events.length) {
        return { messages: projectEvents(surface.events, limit), files: projectDeliverables(surface.events), source: 'surface' }
      }
    } catch { /* fall through */ }
  }

  // 3) fzstd 文件
  const file = findSessionFile(sessionId)
  if (file) {
    const fz = getFzstd()
    if (fz?.decompress) {
      try {
        const raw = Buffer.from(fz.decompress(new Uint8Array(readFileSync(file)))).toString('utf8')
        const events = raw.split('\n').filter(Boolean).map((line) => {
          try { return JSON.parse(line) } catch { return null }
        }).filter(Boolean)
        return { messages: projectEvents(events, limit), files: projectDeliverables(events), source: 'file' }
      } catch { /* fall through */ }
    }
  }

  return { messages: [], files: [], source: 'none' }
}
