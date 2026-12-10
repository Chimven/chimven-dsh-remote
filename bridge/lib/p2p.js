// bridge/lib/p2p.js — WebRTC P2P 数据通道（UDP 直连）
//
// 架构：手机浏览器 ⇄ DataChannel(UDP P2P) ⇄ 本模块
// 信令（SDP/ICE，仅几百字节）走网关 HTTP API，经隧道中转一次即可；
// 业务数据全走 DataChannel 直连，绕过限速隧道。
//
// 每个 clientId 一个 PeerConnection。客户端提供 offer，本端回 answer。
// 收到的 DataChannel 消息交给 onMessage(text) —— 内容是已有的 E2E 加密信封 JSON。

import { PeerConnection } from 'node-datachannel'

const ICE_SERVERS = ['stun:stun.l.google.com:19302']

export function createP2P({ log = () => {}, onMessage = () => {}, onState = () => {} } = {}) {
  // clientId -> { pc, dc, answer, candidates, pendingRemote, gatheringDone, generation }
  const peers = new Map()
  // 每个 clientId 的 offer 处理串行化，避免并发 offer 互相 close（M2）
  const offerQueues = new Map()

  function makePeer(clientId) {
    if (peers.has(clientId)) return peers.get(clientId)
    const pc = new PeerConnection('p2p-' + clientId.slice(0, 12), { iceServers: ICE_SERVERS })
    const entry = {
      pc, dc: null, answer: null, candidates: [], pendingRemote: [],
      gatheringDone: false, generation: 0,
    }
    peers.set(clientId, entry)

    pc.onLocalDescription((sdp, type) => {
      if (type === 'answer') entry.answer = sdp
      log(`[p2p] ${clientId.slice(0, 8)} local ${type}`)
    })
    pc.onLocalCandidate((candidate, mid) => {
      entry.candidates.push({ candidate, mid })
      onState(clientId, { kind: 'candidate', candidate, mid })
    })
    // ICE 收集完成标记：手机端轮询到这个标志才停止拉候选（H1）
    pc.onGatheringStateChange?.((state) => {
      if (state === 'complete') {
        entry.gatheringDone = true
        onState(clientId, { kind: 'gathering-done' })
      }
    })
    pc.onDataChannel((dc) => {
      entry.dc = dc
      dc.onOpen(() => { log(`[p2p] ${clientId.slice(0, 8)} dc open`); onState(clientId, { kind: 'open' }) })
      // node-datachannel 可能给 Buffer，显式转 string（L3）
      dc.onMessage((msg) => onMessage(clientId, String(msg)))
      dc.onClosed(() => { log(`[p2p] ${clientId.slice(0, 8)} dc closed`); onState(clientId, { kind: 'closed' }) })
      dc.onError((e) => log(`[p2p] ${clientId.slice(0, 8)} dc error: ${e}`))
    })
    pc.onStateChange((s) => onState(clientId, { kind: 'state', state: s }))
    return entry
  }

  async function doAcceptOffer(clientId, offerSdp, type) {
    // 复用已有 peer：早到的 ICE 候选（addCandidate 建的 peer）必须保留，
    // 否则它的 pendingRemote 会被一起 close 掉，导致建连失败（H2）。
    // 只有"已产生过 answer"的旧连接才是真重连，才需要重建。
    let entry = peers.get(clientId)
    if (entry?.answer) {
      this.close(clientId)
      entry = null
    }
    entry = makePeer(clientId)
    const gen = ++entry.generation
    // node-datachannel 收到 remote offer 后会自动产生 answer（经 onLocalDescription 回调），
    // 不要显式调 setLocalDescription('answer') —— 会触发 N-API 异常。
    try {
      entry.pc.setRemoteDescription(offerSdp, type)
    } catch (e) {
      // 失败路径回滚，避免累积大量半死 PeerConnection（M3）
      this.close(clientId)
      throw e
    }
    for (let i = 0; i < 100 && !entry.answer && entry.generation === gen; i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
    if (entry.generation !== gen) throw new Error('P2P offer 已被新请求取代')
    if (!entry.answer) { this.close(clientId); throw new Error('P2P answer 生成超时') }
    // 远端 description 就绪后才加 candidate，否则 N-API 会抛异常
    for (const c of entry.pendingRemote) {
      try { entry.pc.addRemoteCandidate(c.candidate, c.mid) } catch { /* ignore */ }
    }
    entry.pendingRemote = []
    return entry.answer
  }

  return {
    /** 客户端提交 offer，返回 answer SDP。同 clientId 串行处理（M2）。 */
    async acceptOffer(clientId, offerSdp, type = 'offer') {
      const prev = offerQueues.get(clientId) || Promise.resolve()
      const cur = prev.catch(() => {}).then(() => doAcceptOffer.call(this, clientId, offerSdp, type))
      offerQueues.set(clientId, cur)
      try { return await cur } finally {
        if (offerQueues.get(clientId) === cur) offerQueues.delete(clientId)
      }
    },

    /** 客户端提交的 ICE candidate（来自手机） */
    addCandidate(clientId, candidate, mid) {
      const entry = makePeer(clientId)
      if (!entry.answer) { entry.pendingRemote.push({ candidate, mid }); return }
      try { entry.pc.addRemoteCandidate(candidate, mid) } catch { /* 畸形候选忽略（M5） */ }
    },

    /** 取本端累积的 ICE candidate + 收集完成标志（供手机端轮询） */
    getCandidates(clientId) {
      const entry = peers.get(clientId)
      return entry
        ? { candidates: entry.candidates.slice(), gatheringDone: entry.gatheringDone }
        : { candidates: [], gatheringDone: false }
    },

    /** 通过 DataChannel 发消息给客户端；未连接/发送失败返回 false（调用方回退 WS） */
    send(clientId, text) {
      const entry = peers.get(clientId)
      if (!entry?.dc?.isOpen()) return false
      // DataChannel 单帧上限 64KB。大响应主动放弃 P2P，让调用方回退 WS。
      if (Buffer.byteLength(text, 'utf8') > 60000) return false
      try {
        // sendMessage 返回 false 不抛异常（超尺寸/缓冲异常），必须检查返回值（C1）
        return entry.dc.sendMessage(text) === true
      } catch { return false }
    },

    isConnected(clientId) {
      const entry = peers.get(clientId)
      return !!(entry?.dc?.isOpen())
    },

    close(clientId) {
      const entry = peers.get(clientId)
      if (!entry) return
      entry.generation++   // 使在途的 acceptOffer 轮询失效
      try { entry.pc.close() } catch { /* ignore */ }
      peers.delete(clientId)
    },

    closeAll() {
      for (const id of [...peers.keys()]) this.close(id)
    },
  }
}
