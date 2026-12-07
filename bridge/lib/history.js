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
]

export function projectEvents(events, limit = 300) {
  const out = []
  if (!Array.isArray(events)) return out
  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string') continue
    if (ev.type === 'user/message' || ev.type === 'assistant/message') {
      const role = ev.type.startsWith('user') ? 'user' : 'assistant'
      const content = ev.data?.content
      let text = ''
      if (typeof content === 'string') text = content
      else if (Array.isArray(content)) {
        text = content
          .filter((c) => c && (c.type === 'text' || typeof c.text === 'string'))
          .map((c) => c.text || '')
          .join('')
      }
      if (!text && typeof ev.data?.text === 'string') text = ev.data.text
      if (!text) continue
      if (SYSTEM_PREFIXES.some((p) => text.startsWith(p))) continue
      out.push({ role, text, time: ev.time })
    }
  }
  return out.slice(-limit)
}

/** 三级回退读取历史 */
export async function readHistory(services, sessionId, limit = 300) {
  // 1) 宿主快照 —— 空数组不算命中，必须继续回退到文件（否则历史永远显示空）
  const snap = services.sessionSnapshot(sessionId)
  const snapEvents = Array.isArray(snap) ? snap : snap?.events
  if (Array.isArray(snapEvents) && snapEvents.length) {
    return { messages: projectEvents(snapEvents, limit), source: 'snapshot' }
  }

  // 2) sessionQuery
  const query = services.sessionQuery()
  if (typeof query?.readSurface === 'function') {
    try {
      const surface = await query.readSurface(sessionId)
      if (Array.isArray(surface?.events) && surface.events.length) {
        return { messages: projectEvents(surface.events, limit), source: 'surface' }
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
        return { messages: projectEvents(events, limit), source: 'file' }
      } catch { /* fall through */ }
    }
  }

  return { messages: [], source: 'none' }
}
