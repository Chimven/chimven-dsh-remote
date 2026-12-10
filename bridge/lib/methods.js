// bridge/lib/methods.js — 白名单方法实现（唯一允许触达 dsh 内部服务的层）

import { join } from 'node:path'
import { homedir } from 'node:os'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { createStream } from './stream.js'
import { readHistory } from './history.js'
import { getActiveWorkspace, setActiveWorkspace } from './store.js'
import { validateSessionId, validateWorkspaceId, checkPromptSize, safeWorkspaceTitle } from './policy.js'

const DS_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')

export function createMethods({ services, config, log = () => {}, onStream }) {
  const controller = () => services.sessionController()
  const registry = () => services.workspaceRegistry()
  const workspace = () => services.workspaceController()
  const agents = () => services.agents()
  const llm = () => services.llm()
  const defaultModelSvc = () => services.agentDefaultModel()

  const activePrompt = new Map() // sessionId -> AbortController

  const methods = {
    async status() {
      const sessions = await listSessionsRaw()
      return {
        ok: true,
        version: '0.1.0',
        sessionCount: sessions.length,
        activeWorkspaceId: getActiveWorkspace(),
        canExecuteCommands: config.canExecuteCommands,
      }
    },

    async 'session.list'() {
      const sessions = await listSessionsRaw()
      const workspaces = listWorkspacesRaw()
      return {
        sessions: sessions.map((s) => ({
          id: s.sessionId || s.id,
          title: s.title || s.projections?.values?.title || s.sessionId || s.id,
          updatedAt: s.updatedAt || null,
          origin: s.origin || null,
        })),
        workspaces,
        activeWorkspaceId: getActiveWorkspace(),
      }
    },

    async 'session.history'(params = {}) {
      const sid = params.sessionId
      if (!validateSessionId(sid)) throw methodError('E_BAD_SESSION_ID')
      const limit = Math.min(Number(params.limit) || config.maxHistoryMessages, config.maxHistoryMessages)
      const result = await readHistory(services, sid, limit)
      return { sessionId: sid, ...result }
    },

    async 'session.new'(params = {}) {
      const ctrl = controller()
      if (!ctrl || typeof ctrl.create !== 'function') throw methodError('E_NO_SESSION_CONTROLLER')
      const wid = params.workspaceId ?? getActiveWorkspace()
      if (!validateWorkspaceId(wid)) throw methodError('E_BAD_WORKSPACE_ID')
      const opts = {}
      if (wid) opts.workspaceId = wid
      if (params.cwd && typeof params.cwd === 'string') opts.cwd = params.cwd
      const created = await ctrl.create(opts)
      return { sessionId: created?.sessionId || created?.id, workspaceId: wid || null }
    },

    async 'session.archive'(params = {}) {
      const sid = params.sessionId
      if (!validateSessionId(sid)) throw methodError('E_BAD_SESSION_ID')
      // 运行中的会话不允许归档
      const running = agents()?.get?.(sid)
      if (running?.status === 'running') throw methodError('E_SESSION_RUNNING')
      const wc = workspace()
      if (!wc || typeof wc.archiveSession !== 'function') throw methodError('E_NO_ARCHIVE')
      await wc.archiveSession({ sessionId: sid })
      return { sessionId: sid, archived: true }
    },

    async 'session.prompt'(params = {}, ctx = {}) {
      const sid = params.sessionId
      if (!validateSessionId(sid)) throw methodError('E_BAD_SESSION_ID')
      const size = checkPromptSize(params.text, config.maxPromptBytes)
      if (!size.ok) throw methodError(size.error)

      const ctrl = controller()
      if (!ctrl || typeof ctrl.prompt !== 'function') throw methodError('E_NO_PROMPT')

      if (activePrompt.has(sid)) throw methodError('E_BUSY')
      const ac = new AbortController()
      activePrompt.set(sid, ac)

      const stream = createStream(services, sid, (frame) => {
        onStream?.(ctx.requestId, frame, ctx.clientId)
      })

      try {
        log(`[prompt] session=${sid} bytes=${Buffer.byteLength(params.text)}`)
        const response = await ctrl.prompt({
          sessionId: sid,
          content: [{ type: 'text', text: params.text }],
          mode: params.mode === 'queue' ? 'queue' : 'steer',
          requestId: ctx.requestId,
        }, ac.signal)

        let timeoutTimer
        const outcome = await Promise.race([
          stream.done,
          new Promise((resolve) => {
            timeoutTimer = setTimeout(() => resolve({ reason: 'timeout' }), 4 * 60 * 60 * 1000)
            timeoutTimer.unref?.()   // 别让 4h timer 拖住进程退出
          }),
        ])
        return { sessionId: sid, ...outcome, response: summarizeResponse(response) }
      } catch (e) {
        stream.fail(e)
        throw e
      } finally {
        clearTimeout(timeoutTimer)   // 正常完成时撤掉 timer，避免累积泄漏
        activePrompt.delete(sid)
        stream.close()
      }
    },

    async 'session.cancel'(params = {}) {
      const sid = params.sessionId
      if (!validateSessionId(sid)) throw methodError('E_BAD_SESSION_ID')
      const ac = activePrompt.get(sid)
      if (ac) ac.abort()
      const ctrl = controller()
      if (ctrl && typeof ctrl.cancel === 'function') {
        try { await ctrl.cancel({ sessionId: sid }) } catch { /* ignore */ }
      }
      return { sessionId: sid, cancelled: true }
    },

    async 'workspace.list'() {
      return { workspaces: listWorkspacesRaw(), activeWorkspaceId: getActiveWorkspace() }
    },

    async 'workspace.switch'(params = {}) {
      const wid = params.workspaceId
      if (!validateWorkspaceId(wid)) throw methodError('E_BAD_WORKSPACE_ID')
      setActiveWorkspace(wid)
      return { activeWorkspaceId: wid }
    },

    async 'model.list'() {
      const models = readModelCatalog()
      let current = null
      try {
        const sel = defaultModelSvc()?.currentSelection?.()
        if (sel) current = typeof sel === 'string' ? sel : (sel.model || sel.id || null)
      } catch { /* ignore */ }
      return { models, current, experimental: true }
    },

    async 'model.select'(params = {}) {
      // 写接口未确认：优先尝试 agentDefaultModel 的常见 setter，失败返回明确提示
      const id = params.model
      if (!id || typeof id !== 'string') throw methodError('E_BAD_MODEL')
      const svc = defaultModelSvc()
      const candidates = ['set', 'select', 'setModel', 'update', 'choose']
      for (const name of candidates) {
        if (typeof svc?.[name] === 'function') {
          try {
            await svc[name](id)
            return { model: id, via: name }
          } catch { /* try next */ }
        }
      }
      return {
        model: id,
        via: 'manual',
        warning: '当前 dsh 版本未提供可编程的模型切换接口，请在 dsh 本机界面切换模型。',
      }
    },
  }

  async function listSessionsRaw() {
    const ctrl = controller()
    if (!ctrl || typeof ctrl.list !== 'function') return []
    try {
      const res = await ctrl.list()
      const items = Array.isArray(res) ? res : (res?.items || [])
      return items.map((s) => ({
        sessionId: s.sessionId || s.id,
        title: s.projections?.values?.title || s.title || s.sessionId || s.id,
        updatedAt: s.updatedAt,
        cwd: s.cwd,
        origin: s.origin,
        parentSessionId: s.parentSessionId,
      })).filter((s) => !s.parentSessionId && s.origin !== 'subagent')
    } catch {
      return []
    }
  }

  function listWorkspacesRaw() {
    const reg = registry()
    let items = []
    try { items = typeof reg?.list === 'function' ? reg.list() : [] } catch { items = [] }
    const active = getActiveWorkspace()
    return items.map((w) => ({
      ...safeWorkspaceTitle(w),
      sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.slice(0, 200) : [],
      active: w.id === active,
    }))
  }

  let modelCache = null, modelCacheMtime = 0
  function readModelCatalog() {
    // 从 cordis.patch.yml 解析 llm-pi-ai provider 下的模型清单（不引入 yaml 依赖）
    try {
      const patchPath = join(DS_HOME, 'profiles/desktop/cordis.patch.yml')
      if (!existsSync(patchPath)) return []
      // 配置很少变，按 mtime 缓存；避免每轮对话同步读文件+解析阻塞主线程
      const mtime = statSync(patchPath).mtimeMs
      if (modelCache && mtime === modelCacheMtime) return modelCache
      modelCacheMtime = mtime
      const lines = readFileSync(patchPath, 'utf8').split(/\r?\n/)
      const models = []
      let inProviders = false
      let providersIndent = -1
      let curId = null
      let curName = null
      const flush = () => {
        if (curId && curId.includes('/') && !curId.startsWith('http')) {
          models.push({ id: curId, name: curName || curId.split('/').pop() })
        }
        curId = null; curName = null
      }
      for (const line of lines) {
        const m = line.match(/^(\s*)providers:\s*$/)
        if (m) { inProviders = true; providersIndent = m[1].length; continue }
        if (inProviders) {
          const indent = line.match(/^\s*/)[0].length
          if (line.trim() && indent <= providersIndent) { flush(); inProviders = false; continue }
        }
        if (!inProviders) continue
        const idm = line.match(/^\s*(?:-\s*)?id:\s*([^\s#]+)/)
        if (idm && idm[1].includes('/')) { flush(); curId = idm[1].trim(); continue }
        const nm = line.match(/^\s*name:\s*(.+?)\s*$/)
        if (nm && curId) { curName = nm[1].replace(/^["']|["']$/g, '').trim() }
      }
      flush()
      // Set 去重（原 findIndex 是 O(n²)）
      const seen = new Set()
      modelCache = models.filter((m) => !seen.has(m.id) && seen.add(m.id))
      return modelCache
    } catch {
      return []
    }
  }

  function methodError(code) {
    const err = new Error(code)
    err.code = code
    return err
  }

  async function invoke(method, params, ctx) {
    if (!methods[method]) throw methodError('E_FORBIDDEN_METHOD')
    return methods[method](params, ctx)
  }

  return { invoke, methods, activePrompt }
}

function summarizeResponse(res) {
  if (!res) return null
  return {
    usage: res.usage || null,
    reason: res.reason || res.stopReason || null,
  }
}
