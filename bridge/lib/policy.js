// bridge/lib/policy.js — 权限白名单与输入校验

export const ALLOWED_METHODS = new Set([
  'status',
  'session.list',
  'session.history',
  'session.new',
  'session.archive',
  'session.prompt',
  'session.cancel',
  'workspace.list',
  'workspace.switch',
  'model.list',
  'model.select',
])

const SESSION_ID_RE = /^(session-)?[0-9a-fA-F-]{8,128}$/
const WORKSPACE_ID_RE = /^[0-9a-fA-F-]{8,64}$/

export function isAllowed(method) {
  return ALLOWED_METHODS.has(method)
}

export function validateSessionId(id) {
  return typeof id === 'string' && SESSION_ID_RE.test(id)
}

export function validateWorkspaceId(id) {
  return id == null || (typeof id === 'string' && WORKSPACE_ID_RE.test(id))
}

/** 检查 prompt 体积（按 UTF-8 字节） */
export function checkPromptSize(text, maxBytes) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'E_EMPTY_PROMPT' }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, error: 'E_PROMPT_TOO_LARGE' }
  return { ok: true }
}

/** 工作区路径脱敏：只回末级目录名，不泄露 PC 完整路径 */
export function safeWorkspaceTitle(workspace) {
  if (!workspace) return { title: '(unknown)' }
  let title = workspace.title
  if (!title && typeof workspace.path === 'string') {
    const parts = workspace.path.replace(/\\/g, '/').split('/').filter(Boolean)
    title = parts[parts.length - 1] || '(root)'
  }
  return { id: workspace.id, title: String(title).slice(0, 120) }
}
