// bridge/lib/stream.js — 订阅 dsh 流式事件并转换成手机帧
// 参考 channel.js 的事件形状：agent/assistant-stream -> frame.chunk.type
//   reasoning-delta / text-delta / usage；session/event -> step/start, turn/end, assistant/message

const FLUSH_MS = 30

/**
 * 建立一次 prompt 的流式监听
 * @param {object} services createServices(ctx) 的返回值
 * @param {string} sessionId 目标会话
 * @param {(frame:object)=>void} emit 帧回调
 * @returns {{close:()=>void, done:Promise<any>}} 关闭函数与完成 Promise
 */
export function createStream(services, sessionId, emit) {
  let closed = false
  let resolveDone
  let rejectDone
  let usage = null
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })

  let textBuf = ''
  let reasoningBuf = ''
  let flushTimer = null
  let seq = 0

  const flush = () => {
    if (closed) return
    if (textBuf) {
      emit({ kind: 'text.delta', text: textBuf, seq: seq++ })
      textBuf = ''
    }
    if (reasoningBuf) {
      emit({ kind: 'reasoning.delta', text: reasoningBuf, seq: seq++ })
      reasoningBuf = ''
    }
  }
  const scheduleFlush = () => {
    if (flushTimer) return
    flushTimer = setTimeout(() => { flushTimer = null; flush() }, FLUSH_MS)
  }

  const offFrames = services.on('agent/assistant-stream', ({ agent, frame }) => {
    if (closed) return
    if (!agent || agent.session?.id !== sessionId) return
    const chunk = frame?.chunk
    const type = chunk?.type
    if (type === 'text-delta') {
      const t = chunk.text ?? chunk.delta ?? ''
      if (t) { textBuf += t; scheduleFlush() }
    } else if (type === 'reasoning-delta') {
      const t = chunk.text ?? chunk.delta ?? ''
      if (t) { reasoningBuf += t; scheduleFlush() }
    } else if (type === 'usage') {
      usage = chunk.usage || chunk
    } else if (type === 'end') {
      flush()
    }
  }, { global: true })

  const offEvents = services.on('session/event', (session, event) => {
    if (closed) return
    const sid = session?.sessionId || session?.id || session
    if (sid && sid !== sessionId) return
    const type = event?.type
    if (type === 'step/start') {
      emit({ kind: 'step', step: event.data?.step ?? null, seq: seq++ })
    } else if (type === 'turn/end') {
      flush()
      const u = event?.data?.usage || usage
      emit({ kind: 'usage', usage: normalizeUsage(u), seq: seq++ })
      if (!closed) {
        closed = true
        resolveDone({ reason: 'completed', usage: normalizeUsage(u) })
      }
    } else if (type === 'assistant/message') {
      flush()
    }
  })

  // 解绑必须与 closed 标志解耦：turn/end 会先把 closed 置 true，
  // 若把 offFrames/offEvents 放在 if(closed) 之后就会永久泄漏监听器。
  let detached = false
  function detach() {
    if (detached) return
    detached = true
    offFrames()
    offEvents()
  }

  function close() {
    detach()
    if (closed) return
    flush()
    closed = true
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
  }

  return {
    close,
    done,
    fail(err) {
      detach()
      if (closed) return
      closed = true
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      rejectDone(err)
    },
    emitCancelled() {
      flush()
      emit({ kind: 'cancelled', seq: seq++ })
    },
  }
}

function normalizeUsage(u) {
  if (!u) return null
  return {
    inputTokens: u.inputTokens ?? u.input ?? null,
    outputTokens: u.outputTokens ?? u.output ?? null,
  }
}
