// 多连接并行传输：下载大文件时与对方额外建立几条 WebRTC 连接，把分段分散到各条连接上同时传
// 原因：浏览器里单条连接的数据通道吞吐有上限（实测约 8~15 MB/s），同一连接开多个通道不会更快，多条连接可以叠加
// 信令走房间内已有的加密通道（Trystero action），数据走新连接上的 DataChannel
// 对方是旧版本（不响应）时自动回退到原来的单连接分段传输

const LANES = 4 // 每台设备额外建立的连接数
const PER_LANE = 2 // 每条连接同时在途的分段数
const HDR = 8 // 数据帧头：请求号 u32 + 分段内偏移 u32
const MAX_FRAME = 256 * 1024 // 单帧上限（对方支持时）
const SAFE_FRAME = 64 * 1024 // 对方未声明上限时使用
const GATHER_MS = 3000 // 等待本机地址收集
const OPEN_TIMEOUT_MS = 10000 // 建立一条连接的超时
const REQ_TIMEOUT_MS = 30000 // 单个分段无数据超时
const IDLE_MS = 120000 // 连接空闲多久后关闭
const RETRY_UNSUPPORTED_MS = 60000 // 对方不支持时，多久后再尝试
const BUF_HIGH = 4 * 1024 * 1024 // 发送缓冲高水位
const BUF_LOW = 1024 * 1024 // 发送缓冲低水位
const MAX_SDP = 20000
const MAX_SERVE = 8 // 最多为同一台设备提供的连接数

function waitGather (pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise(resolve => {
    const t = setTimeout(done, GATHER_MS)
    function done () { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', check); resolve() }
    function check () { if (pc.iceGatheringState === 'complete') done() }
    pc.addEventListener('icegatheringstatechange', check)
  })
}

function frameBytes (pc) {
  const m = pc.sctp?.maxMessageSize
  const limit = m === Infinity ? MAX_FRAME : (Number.isFinite(m) && m > HDR ? Math.min(m, MAX_FRAME) : SAFE_FRAME)
  return limit - HDR
}

// 发送缓冲超过高水位时等待
async function drain (ch) {
  while (ch.readyState === 'open' && ch.bufferedAmount > BUF_HIGH) {
    await new Promise(resolve => {
      ch.bufferedAmountLowThreshold = BUF_LOW
      const t = setTimeout(resolve, 1000) // 兜底，防止事件丢失时卡住
      ch.addEventListener('bufferedamountlow', () => { clearTimeout(t); resolve() }, { once: true })
    })
  }
}

function laneError (msg) {
  const err = new Error(msg)
  err.kind = 'lane' // 连接级错误：换一条连接重试，不计入分段失败次数
  return err
}

const isId = v => typeof v === 'string' && /^[a-z0-9]{6,32}$/.test(v)

// readChunk(fileId, idx, peerId, token) -> Promise<Uint8Array>：提供方读取本机文件的一个分段
export function setupLanes ({ room, iceServers, readChunk }) {
  const signal = room.makeAction('lane')
  const pools = new Map() // peerId -> { lanes: Set, opening, unsupportedAt, idleTimer }
  const served = new Map() // peerId -> Map(id -> pc)
  const answers = new Map() // laneId -> { peerId, resolve }
  let seq = 0

  // ---------- 下载方 ----------
  function poolOf (peerId) {
    let p = pools.get(peerId)
    if (!p) pools.set(peerId, (p = { lanes: new Set(), opening: null, unsupportedAt: 0, idleTimer: 0 }))
    return p
  }

  function touch (peerId) {
    const p = pools.get(peerId)
    if (!p) return
    clearTimeout(p.idleTimer)
    p.idleTimer = setTimeout(() => {
      for (const l of p.lanes) if (l.pend.size) return touch(peerId)
      closePool(peerId)
    }, IDLE_MS)
  }

  function killLane (pool, lane, why) {
    if (lane.dead) return
    lane.dead = true
    pool.lanes.delete(lane)
    for (const r of lane.pend.values()) { clearTimeout(r.timer); r.reject(laneError(why)) }
    lane.pend.clear()
    try { lane.pc.close() } catch { /* 已关闭 */ }
  }

  function closePool (peerId) {
    const p = pools.get(peerId)
    if (!p) return
    clearTimeout(p.idleTimer)
    for (const l of [...p.lanes]) killLane(p, l, '连接已关闭')
    pools.delete(peerId)
  }

  async function openLane (peerId, pool) {
    const id = Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 6)
    const pc = new RTCPeerConnection({ iceServers })
    const ch = pc.createDataChannel('bulk', { ordered: true })
    ch.binaryType = 'arraybuffer'
    const lane = { id, pc, ch, pend: new Map(), dead: false }
    try {
      await pc.setLocalDescription()
      await waitGather(pc)
      const answer = new Promise((resolve, reject) => {
        answers.set(id, { peerId, resolve })
        setTimeout(() => reject(new Error('对方未响应')), OPEN_TIMEOUT_MS)
      }).finally(() => answers.delete(id))
      answer.catch(() => {}) // 发送失败时由下面的 await 抛出，避免未处理的拒绝
      await signal.send({ t: 'offer', id, sdp: pc.localDescription.sdp }, { target: peerId })
      await pc.setRemoteDescription({ type: 'answer', sdp: await answer })
      if (ch.readyState !== 'open') {
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('连接超时')), OPEN_TIMEOUT_MS)
          ch.onopen = () => { clearTimeout(t); resolve() }
          ch.onclose = () => { clearTimeout(t); reject(new Error('连接关闭')) }
        })
      }
    } catch (e) {
      try { pc.close() } catch { /* 已关闭 */ }
      throw e
    }
    ch.onmessage = ev => onLaneData(lane, ev.data)
    ch.onclose = () => killLane(pool, lane, '连接已断开')
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') killLane(pool, lane, '连接已断开')
    })
    pool.lanes.add(lane)
    return lane
  }

  function onLaneData (lane, data) {
    if (typeof data === 'string') {
      let m
      try { m = JSON.parse(data) } catch { return }
      const r = m && lane.pend.get(m.x)
      if (r && m.t === 'err') { lane.pend.delete(m.x); clearTimeout(r.timer); r.reject(new Error(String(m.m || '读取失败').slice(0, 60))) }
      return
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength <= HDR) return
    const v = new DataView(data)
    const x = v.getUint32(0, true)
    const off = v.getUint32(4, true)
    const r = lane.pend.get(x)
    if (!r) return
    const len = data.byteLength - HDR
    if (off + len > r.buf.byteLength) { lane.pend.delete(x); clearTimeout(r.timer); r.reject(new Error('分段数据越界')); return }
    r.buf.set(new Uint8Array(data, HDR), off)
    r.got += len
    if (r.got >= r.buf.byteLength) {
      lane.pend.delete(x)
      clearTimeout(r.timer)
      r.resolve(r.buf)
    } else {
      clearTimeout(r.timer)
      r.timer = setTimeout(() => { lane.pend.delete(x); r.reject(laneError('分段接收超时')) }, REQ_TIMEOUT_MS)
    }
  }

  // 准备好额外连接；返回可用连接数。对方不支持（旧版本）时返回 0
  function ensure (peerId) {
    if (!peerId) return Promise.resolve(0)
    const p = poolOf(peerId)
    touch(peerId)
    if (p.lanes.size >= LANES) return Promise.resolve(p.lanes.size)
    if (p.opening) return p.opening
    if (p.unsupportedAt && Date.now() - p.unsupportedAt < RETRY_UNSUPPORTED_MS) return Promise.resolve(p.lanes.size)
    const need = LANES - p.lanes.size
    p.opening = Promise.allSettled(Array.from({ length: need }, () => openLane(peerId, p))).then(rs => {
      p.opening = null
      if (!rs.some(r => r.status === 'fulfilled') && !p.lanes.size) p.unsupportedAt = Date.now()
      if (!pools.has(peerId)) return 0 // 期间对方已离开
      return p.lanes.size
    })
    return p.opening
  }

  // 可同时在途的分段数（没有额外连接时为 0）
  function capacity (peerId) {
    return (pools.get(peerId)?.lanes.size || 0) * PER_LANE
  }

  // 通过最空闲的一条额外连接取一个分段；没有可用连接时返回 null（调用方回退到原通道）
  // token：本次下载的标识，发送方据此判断这次下载是否已被停止
  function request (peerId, fileId, idx, expect, token = '') {
    const p = pools.get(peerId)
    if (!p || !p.lanes.size || !(expect > 0)) return null
    let best = null
    for (const l of p.lanes) if (l.ch.readyState === 'open' && (!best || l.pend.size < best.pend.size)) best = l
    if (!best) return null
    touch(peerId)
    const x = (seq = (seq + 1) >>> 0)
    return new Promise((resolve, reject) => {
      const r = { buf: new Uint8Array(expect), got: 0, resolve, reject, timer: 0 }
      r.timer = setTimeout(() => { best.pend.delete(x); reject(laneError('分段接收超时')) }, REQ_TIMEOUT_MS)
      best.pend.set(x, r)
      try {
        best.ch.send(JSON.stringify({ t: 'get', x, f: fileId, i: idx, j: token }))
      } catch {
        best.pend.delete(x)
        clearTimeout(r.timer)
        reject(laneError('发送请求失败'))
      }
    })
  }

  // ---------- 提供方 ----------
  async function onOffer (msg, peerId) {
    if (!isId(msg.id) || typeof msg.sdp !== 'string' || msg.sdp.length > MAX_SDP) return
    let m = served.get(peerId)
    if (!m) served.set(peerId, (m = new Map()))
    if (m.has(msg.id)) return
    // 达到上限时关闭最早的连接（对方重连后旧连接可能还没被判定失效）
    while (m.size >= MAX_SERVE) {
      const [oldId, oldPc] = m.entries().next().value
      m.delete(oldId)
      try { oldPc.close() } catch { /* 已关闭 */ }
    }
    const pc = new RTCPeerConnection({ iceServers })
    m.set(msg.id, pc)
    const drop = () => { m.delete(msg.id); if (!m.size) served.delete(peerId); try { pc.close() } catch { /* 已关闭 */ } }
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop()
    })
    pc.ondatachannel = ({ channel }) => serve(channel, pc, peerId, drop)
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp })
      await pc.setLocalDescription()
      await waitGather(pc)
      await signal.send({ t: 'answer', id: msg.id, sdp: pc.localDescription.sdp }, { target: peerId })
    } catch (e) {
      console.warn('[lane] 应答失败', e)
      drop()
    }
  }

  function serve (ch, pc, peerId, drop) {
    ch.binaryType = 'arraybuffer'
    const queue = []
    let busy = false
    ch.onclose = drop
    ch.onmessage = ev => {
      if (typeof ev.data !== 'string' || ev.data.length > 500) return
      let m
      try { m = JSON.parse(ev.data) } catch { return }
      if (m?.t !== 'get' || !Number.isInteger(m.x) || typeof m.f !== 'string' || !Number.isInteger(m.i)) return
      if (queue.length > 64) return // 异常请求过多时忽略
      queue.push(m)
      if (!busy) pump()
    }
    // 逐个分段读取并发送；发送缓冲里始终有数据在路上，读下一段时不会断流
    async function pump () {
      busy = true
      while (queue.length && ch.readyState === 'open') {
        const m = queue.shift()
        try {
          const data = await readChunk(m.f, m.i, peerId, typeof m.j === 'string' ? m.j : '')
          const fb = frameBytes(pc)
          for (let off = 0; off < data.byteLength; off += fb) {
            await drain(ch)
            if (ch.readyState !== 'open') break
            const n = Math.min(fb, data.byteLength - off)
            const frame = new Uint8Array(HDR + n)
            const v = new DataView(frame.buffer)
            v.setUint32(0, m.x, true)
            v.setUint32(4, off, true)
            frame.set(data.subarray(off, off + n), HDR)
            ch.send(frame)
          }
        } catch (e) {
          try { ch.send(JSON.stringify({ t: 'err', x: m.x, m: String(e?.message || e).slice(0, 60) })) } catch { /* 通道已关闭 */ }
        }
      }
      busy = false
    }
  }

  signal.onMessage((msg, ctx) => {
    const peerId = ctx?.peerId
    if (!msg || typeof msg !== 'object' || !peerId) return
    if (msg.t === 'offer') onOffer(msg, peerId)
    else if (msg.t === 'answer' && isId(msg.id) && typeof msg.sdp === 'string' && msg.sdp.length <= MAX_SDP) {
      const w = answers.get(msg.id)
      if (w && w.peerId === peerId) w.resolve(msg.sdp)
    }
  })

  // 对方离开时关闭相关连接
  room.onUserLeave(() => {
    const alive = new Set(Object.values(room.getUsers()).flatMap(u => u?.peerIds || []))
    for (const id of [...pools.keys()]) if (!alive.has(id)) closePool(id)
    for (const [id, m] of [...served]) {
      if (alive.has(id)) continue
      for (const pc of m.values()) { try { pc.close() } catch { /* 已关闭 */ } }
      served.delete(id)
    }
  })

  return {
    ensure,
    capacity,
    request,
    stats: () => ({ pools: [...pools].map(([id, p]) => ({ id, lanes: p.lanes.size })), served: [...served].map(([id, m]) => ({ id, lanes: m.size })) })
  }
}
