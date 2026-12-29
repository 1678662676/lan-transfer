// 连接诊断：判断每台设备的连接方式（内网直连 / 外网打洞 / 中转），连不上时给出具体原因和建议
// 数据来源：RTCPeerConnection.getStats()、Trystero 的 room.onError 和中继连接状态、本机 STUN 探测

const POLL_MS = 5000 // 刷新连接方式的间隔
const ALONE_HINT_MS = 25000 // 信令正常但长时间没有设备加入时给出提示
const PROBE_MS = 4000 // 本机网络探测超时

// 候选地址类型 → 连接方式
function routeOf (local, remote) {
  if (!local || !remote) return null
  if (local.candidateType === 'relay' || remote.candidateType === 'relay') return { key: 'relay', label: '中转', icon: '🟠' }
  if (local.candidateType === 'host' && remote.candidateType === 'host') return { key: 'lan', label: '内网直连', icon: '🟢' }
  return { key: 'p2p', label: '外网直连', icon: '🔵' }
}

// 读取一条连接当前选中的候选对
export async function readLink (pc) {
  if (!pc || typeof pc.getStats !== 'function') return null
  const stats = await pc.getStats()
  const byId = new Map()
  stats.forEach(s => byId.set(s.id, s))
  let pair = null
  stats.forEach(s => {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId) || pair
  })
  if (!pair) stats.forEach(s => { if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pair = pair || s })
  if (!pair) return { state: pc.iceConnectionState || pc.connectionState || 'new' }
  const local = byId.get(pair.localCandidateId)
  const remote = byId.get(pair.remoteCandidateId)
  return {
    state: pc.iceConnectionState || pc.connectionState,
    route: routeOf(local, remote),
    rtt: Number.isFinite(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : null,
    protocol: local?.protocol || '',
    localType: local?.candidateType || '',
    remoteType: remote?.candidateType || ''
  }
}

// 本机网络探测：能否拿到内网地址、能否通过 STUN 拿到公网地址、是否为对称型 NAT
export async function probeNetwork (iceServers) {
  const servers = (iceServers || []).filter(s => String(s.urls).startsWith('stun:')).slice(0, 4)
  const pc = new RTCPeerConnection({ iceServers: servers })
  const cands = []
  try {
    pc.createDataChannel('probe')
    pc.onicecandidate = e => { if (e.candidate) cands.push(e.candidate) }
    await pc.setLocalDescription(await pc.createOffer())
    await new Promise(resolve => {
      const t = setTimeout(resolve, PROBE_MS)
      pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve() } }
    })
  } finally {
    pc.close()
  }
  const parsed = cands.map(c => {
    const parts = String(c.candidate).split(' ')
    const typ = parts[parts.indexOf('typ') + 1]
    const raddr = parts.includes('rport') ? parts[parts.indexOf('rport') + 1] : ''
    return { type: c.type || typ, address: c.address || parts[4], port: Number(c.port || parts[5]), protocol: (c.protocol || parts[2] || '').toLowerCase(), rport: raddr, url: c.url || '' }
  })
  const host = parsed.filter(c => c.type === 'host')
  const srflx = parsed.filter(c => c.type === 'srflx' && c.protocol === 'udp')
  // 同一个本地端口经不同 STUN 服务器映射出不同公网端口，说明是对称型 NAT，打洞成功率低
  const byBase = new Map()
  for (const c of srflx) {
    const k = c.rport || '?'
    if (!byBase.has(k)) byBase.set(k, new Set())
    byBase.get(k).add(c.address + ':' + c.port)
  }
  const symmetric = [...byBase.values()].some(s => s.size > 1)
  return {
    hostOk: host.length > 0,
    stunOk: srflx.length > 0,
    symmetric,
    publicAddr: srflx[0] ? srflx[0].address : '',
    udpBlocked: parsed.length > 0 && !parsed.some(c => c.protocol === 'udp')
  }
}

// 根据错误码与探测结果给出原因和建议
export function explain (code, probe) {
  switch (code) {
    case 'relay-failed':
      return { title: '连不上信令服务器', why: '用来"互相找到对方"的公共中继全部连接失败。可能是当前网络屏蔽了这些服务，或者开着代理 / VPN。', fix: '换一个网络（例如手机流量）再试；关闭代理或 VPN；公司网络可能需要联系网管放行 WebSocket。' }
    case 'decrypt-failed':
      return { title: '房间号不一致', why: '收到了对方的连接请求，但双方的房间号不同，无法解密。', fix: '确认两边打开的是同一个链接（地址栏 #r= 后面的房间号一致）。' }
    case 'peer-connect-failed': {
      const why = ['找到了对方，但两台设备之间建立不了直连。']
      if (probe && !probe.stunOk) why.push('本机拿不到公网地址（STUN 不通），只能和同一局域网内的设备直连。')
      else if (probe?.symmetric) why.push('本机网络是"对称型 NAT"（常见于公司网络、部分运营商），两边都是这种网络时打洞会失败。')
      if (probe?.udpBlocked) why.push('当前网络可能屏蔽了 UDP。')
      return { title: '直连失败', why: why.join(''), fix: '让两台设备连同一个 Wi-Fi 最稳定；或者其中一台换成手机流量 / 家里宽带再试；关闭"AP 隔离"或访客网络。' }
    }
    case 'handshake-failed':
      return { title: '握手失败', why: '连接已建立，但安全校验没有通过或超时。', fix: '两边都刷新页面后重试。' }
    case 'peer-error':
      return { title: '连接异常断开', why: '传输过程中连接出错。', fix: '通常会自动重连；若一直不恢复，刷新页面。' }
    case 'alone':
      return { title: '还没有其他设备', why: '信令服务器已连上，但这个房间里暂时没有其他设备。', fix: '确认对方打开了同一个房间号；对方页面需要保持打开，手机不要锁屏。' }
    case 'offline':
      return { title: '本机已断网', why: '浏览器检测到网络已断开。', fix: '恢复网络后会自动重新连接。' }
    default:
      return { title: '连接问题', why: String(code), fix: '刷新页面后重试。' }
  }
}

export function setupDiag (ctx) {
  const { room, $, el, toast, nameOf, getRelaySockets, iceServers, roomCode, onLinksChange } = ctx
  const links = new Map() // userId -> readLink() 结果
  const events = [] // { time, code, info }
  let probe = null
  let probing = null
  let firstAloneTimer = 0

  function addEvent (code) {
    const last = events[0]
    if (last && last.code === code && Date.now() - last.time < 3000) return
    events.unshift({ time: Date.now(), code, info: explain(code, probe) })
    events.length = Math.min(events.length, 20)
    render()
  }

  function runProbe () {
    probing = probing || probeNetwork(iceServers).then(p => { probe = p; return p }).catch(() => null).finally(() => { probing = null; render() })
    return probing
  }

  room.onError(err => {
    if (['relay-failed', 'peer-connect-failed', 'decrypt-failed', 'handshake-failed', 'peer-error'].includes(err.code)) {
      if (err.code === 'peer-connect-failed' && !probe) runProbe().then(() => { addEvent(err.code); showTip(err.code) })
      else { addEvent(err.code); showTip(err.code) }
    }
  })

  // 主界面提示：给出一句话原因，点击查看诊断详情
  let tipShown = new Set()
  function showTip (code) {
    if (tipShown.has(code)) return
    tipShown.add(code)
    const info = explain(code, probe)
    toast(`${info.title}：点右上角状态灯查看原因`)
    const dot = $('#status')
    if (dot) dot.classList.add('warn')
  }

  async function poll () {
    const peers = room.getPeers()
    const seen = new Set()
    for (const [, p] of Object.entries(peers)) {
      if (!p?.userId || seen.has(p.userId)) continue
      seen.add(p.userId)
      try { links.set(p.userId, await readLink(p.connection)) } catch { /* 连接可能已关闭 */ }
    }
    for (const k of [...links.keys()]) if (!seen.has(k)) links.delete(k)
    onLinksChange?.()
    if ($('#diagSheet') && !$('#diagSheet').classList.contains('hidden')) render()
  }
  setInterval(poll, POLL_MS)
  room.onUserJoin(() => { clearTimeout(firstAloneTimer); setTimeout(poll, 800) })
  room.onUserLeave(() => setTimeout(poll, 300))

  firstAloneTimer = setTimeout(() => {
    if (!Object.keys(room.getUsers()).length) addEvent('alone')
  }, ALONE_HINT_MS)
  window.addEventListener('offline', () => addEvent('offline'))

  function relayInfo () {
    let open = 0
    let total = 0
    try {
      for (const ws of Object.values(getRelaySockets?.() || {})) { total++; if (ws.readyState === 1) open++ }
    } catch { /* 部分版本不提供 */ }
    return { open, total }
  }

  // ---------- 诊断面板 ----------
  function row (label, value, cls = '') {
    return el('div', { class: 'diag-row ' + cls }, el('span', { class: 'diag-k', text: label }), el('span', { class: 'diag-v', text: value }))
  }

  function render () {
    const box = $('#diagBody')
    if (!box) return
    const r = relayInfo()
    const parts = []
    parts.push(el('div', { class: 'diag-sec' }, el('b', { text: '本机' }),
      row('网络', navigator.onLine ? '在线' : '已断网', navigator.onLine ? 'ok' : 'bad'),
      row('信令服务器', r.total ? `已连接 ${r.open} / ${r.total}` : '连接中…', r.open ? 'ok' : (r.total ? 'bad' : '')),
      row('房间号', roomCode),
      probe
        ? row('本机网络', [probe.hostOk ? '有局域网地址' : '无局域网地址', probe.stunOk ? '可获取公网地址' : 'STUN 不通', probe.symmetric ? '对称型 NAT（打洞困难）' : (probe.stunOk ? 'NAT 友好' : '')].filter(Boolean).join(' · '), probe.stunOk && !probe.symmetric ? 'ok' : 'warn')
        : row('本机网络', probing ? '检测中…' : '未检测')))
    const users = Object.keys(room.getUsers())
    const devs = el('div', { class: 'diag-sec' }, el('b', { text: `在线设备（${users.length}）` }))
    if (!users.length) devs.append(el('div', { class: 'diag-empty', text: '暂无其他设备' }))
    for (const uid of users) {
      const l = links.get(uid)
      const route = l?.route
      const text = route ? `${route.icon} ${route.label}${l.rtt != null ? ` · 延迟 ${l.rtt} ms` : ''}${l.protocol ? ` · ${l.protocol.toUpperCase()}` : ''}` : (l ? `连接中（${l.state}）` : '获取中…')
      devs.append(row(nameOf(uid), text, route ? 'ok' : ''))
    }
    parts.push(devs)
    if (events.length) {
      const ev = el('div', { class: 'diag-sec' }, el('b', { text: '问题与建议' }))
      for (const e of events.slice(0, 6)) {
        const d = new Date(e.time)
        ev.append(el('div', { class: 'diag-ev' },
          el('div', { class: 'diag-ev-title', text: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}  ${e.info.title}` }),
          el('div', { class: 'diag-ev-why', text: e.info.why }),
          el('div', { class: 'diag-ev-fix', text: '建议：' + e.info.fix })))
      }
      parts.push(ev)
    }
    parts.push(el('div', { class: 'diag-legend', text: '🟢 内网直连：同一局域网，最快　🔵 外网直连：跨网络打洞成功　🟠 中转：经服务器转发' }))
    box.replaceChildren(...parts)
  }

  function open () {
    $('#diagSheet').classList.remove('hidden')
    $('#status')?.classList.remove('warn')
    render()
    runProbe()
    poll()
  }
  function close () { $('#diagSheet').classList.add('hidden') }
  $('#diagClose')?.addEventListener('click', close)
  $('#diagSheet')?.addEventListener('click', e => { if (e.target.id === 'diagSheet') close() })
  $('#diagRerun')?.addEventListener('click', () => { probe = null; runProbe(); poll() })

  return { open, linkOf: uid => links.get(uid) || null, events: () => events, probe: () => probe }
}
