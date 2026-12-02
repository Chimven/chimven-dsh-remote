// bridge/lib/services.js — dsh 内部服务惰性访问门面
// 严格复用 channel.js 的防御式风格：服务缺失返回 undefined，绝不抛异常导致插件挂载失败

export function createServices(ctx) {
  const get = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  return {
    get,
    sessionController: () => get('sessionController'),
    workspaceRegistry: () => get('workspaceRegistry'),
    workspaceController: () => get('workspaceController'),
    sessionQuery: () => get('sessionQuery'),
    agents: () => get('agents'),
    llm: () => get('llm'),
    agentDefaultModel: () => get('agentDefaultModel'),
    /** 事件订阅，返回取消函数 */
    on(event, handler, options) {
      try {
        const off = ctx?.on?.(event, handler, options)
        return typeof off === 'function' ? off : () => {}
      } catch {
        return () => {}
      }
    },
    /** 直接会话快照（优先） */
    sessionSnapshot(sessionId) {
      try {
        const s = ctx?.sessions?.get?.(sessionId)
        if (s && typeof s.snapshotEvents === 'function') return s.snapshotEvents()
      } catch { /* ignore */ }
      return undefined
    },
    ctx,
  }
}
