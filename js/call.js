// 通话：一对一语音/视频、电脑共享屏幕、声音输出切换
// 信令走 call 通道，媒体用 room.addStream 只推给通话对象

export function setupCall (ctx) {
  const { room, $, el, toast, nameOf, peerOf, newId, formatDuration, isMobile, errText } = ctx

  // ===== 通话（一对一语音/视频 + 电脑共享屏幕） =====
  // 信令走 call 通道：invite / accept / reject / busy / hangup / state
  // 媒体用 room.addStream 只推给通话对象，屏幕共享是第二路独立的流
  const callCtl = room.makeAction('call')
  const CALL_RING_MS = 45000 // 无人接听超时
  const canScreenShare = !isMobile && !!navigator.mediaDevices?.getDisplayMedia
  let call = null
  // call = { id, uid, peerId, video, role: 'caller'|'callee', state: 'calling'|'ringing'|'active',
  //          local, screen, remoteStream, remoteScreen, micOn, camOn, facing,
  //          remoteMic, remoteCam, remoteScreenOn, startedAt, ringTimer, tick, wakeLock }

  function mediaErrText (e) {
    switch (e && e.name) {
      case 'NotAllowedError': return '未授权使用麦克风或摄像头'
      case 'NotFoundError': return '没有找到麦克风或摄像头'
      case 'NotReadableError': return '设备被其他程序占用'
      case 'OverconstrainedError': return '设备不支持所需参数'
      default: return (e && e.message) || '未知错误'
    }
  }

  function stopStream (s) {
    if (s) for (const t of s.getTracks()) t.stop()
  }

  async function getLocalMedia (video, facing = 'user') {
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    // 和微信一致：手机视频通话默认外放。安卓 Chrome 按所选麦克风决定输出（扬声器/听筒），
    // 用 ideal 而不是 exact，找不到扬声器时自动退回默认设备，不会导致通话失败
    if (isMobile && video) {
      try {
        const sp = (await navigator.mediaDevices.enumerateDevices())
          .find(d => d.kind === 'audioinput' && classifyRoute(d.label)?.key === 'speaker')
        if (sp) audio.deviceId = { ideal: sp.deviceId }
      } catch { /* 首次使用尚未授权时拿不到设备名称，按默认处理 */ }
    }
    return navigator.mediaDevices.getUserMedia({
      audio,
      video: video ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false
    })
  }

  function sendCall (msg, peerId) {
    return callCtl.send(msg, { target: peerId }).catch(e => console.warn('[call] 信令发送失败', e))
  }

  function sendCallState () {
    if (!call) return
    sendCall({ op: 'state', callId: call.id, mic: call.micOn, cam: call.camOn, screen: !!call.screen }, call.peerId)
  }

  // 来电提示音（WebAudio 生成，无需音频文件）
  let ringCtx = null
  let ringTimer = 0
  function startRing () {
    document.title = '📞 来电 - 传输工具'
    try {
      ringCtx = new (window.AudioContext || window.webkitAudioContext)()
      const beep = () => {
        for (const off of [0, 0.25]) {
          const o = ringCtx.createOscillator()
          const g = ringCtx.createGain()
          o.frequency.value = 480
          g.gain.value = 0.08
          o.connect(g).connect(ringCtx.destination)
          const t = ringCtx.currentTime + off
          o.start(t)
          o.stop(t + 0.18)
        }
        navigator.vibrate?.([300, 150, 300])
      }
      beep()
      ringTimer = setInterval(beep, 1600)
    } catch (e) {
      console.warn('[call] 提示音不可用', e)
    }
  }
  function stopRing () {
    document.title = '传输工具'
    clearInterval(ringTimer)
    ringTimer = 0
    ringCtx?.close().catch(() => {})
    ringCtx = null
    try { navigator.vibrate?.(0) } catch { /* 部分浏览器不支持 */ }
  }

  function requestWakeLock () {
    // 通话中保持屏幕常亮，减少手机锁屏导致的中断
    navigator.wakeLock?.request('screen').then(l => {
      if (call) call.wakeLock = l
      else l.release().catch(() => {})
    }).catch(() => {})
  }

  // --- 发起 ---
  let callMenuUid = null
  function openCallMenu (uid) {
    if (call) { renderCall(); return }
    callMenuUid = uid
    $('#callMenuTitle').textContent = '与 ' + nameOf(uid) + ' 通话'
    $('#callMenu').classList.remove('hidden')
  }
  function closeCallMenu () { $('#callMenu').classList.add('hidden') }

  async function startCall (uid, video) {
    closeCallMenu()
    if (call) { toast('正在通话中'); return }
    if (!navigator.mediaDevices?.getUserMedia) { toast('当前浏览器不支持通话'); return }
    const peerId = peerOf(uid)
    if (!peerId) { toast('对方已离线'); return }

    const id = newId()
    call = { id, uid, peerId, video, role: 'caller', state: 'calling', micOn: true, camOn: video, facing: 'user' }
    renderCall()
    let stream
    try {
      stream = await getLocalMedia(video)
    } catch (e) {
      toast('无法开始通话：' + mediaErrText(e))
      endCall(false)
      return
    }
    if (call?.id !== id) { stopStream(stream); return } // 等待授权期间已取消
    call.local = stream
    attachLocal()
    sendCall({ op: 'invite', callId: id, video }, peerId)
    call.ringTimer = setTimeout(() => {
      if (call?.id === id && call.state === 'calling') {
        toast('对方无应答')
        endCall(true)
      }
    }, CALL_RING_MS)
    renderCall()
  }

  // --- 接听 / 拒绝 ---
  async function acceptCall () {
    if (!call || call.state !== 'ringing') return
    stopRing()
    const id = call.id
    $('#callStatus').textContent = '正在接通…'
    let stream
    try {
      stream = await getLocalMedia(call.video)
    } catch (e) {
      toast('无法接听：' + mediaErrText(e))
      sendCall({ op: 'reject', callId: id, reason: 'media' }, call.peerId)
      endCall(false)
      return
    }
    if (call?.id !== id) { stopStream(stream); return }
    call.local = stream
    attachLocal()
    sendCall({ op: 'accept', callId: id }, call.peerId)
    room.addStream(stream, { target: call.peerId, metadata: { callId: id, kind: 'cam' } })
      .catch(e => console.warn('[call] 推流失败', e))
    goActive()
  }

  function rejectCall () {
    if (!call) return
    sendCall({ op: 'reject', callId: call.id }, call.peerId)
    endCall(false)
  }

  function goActive () {
    clearTimeout(call.ringTimer)
    call.state = 'active'
    call.startedAt = Date.now()
    call.tick = setInterval(renderCallStatus, 1000)
    requestWakeLock()
    renderCall()
  }

  // --- 结束 ---
  function endCall (notify = true) {
    if (!call) return
    const c = call
    call = null
    if (notify) sendCall({ op: 'hangup', callId: c.id }, c.peerId)
    clearTimeout(c.ringTimer)
    clearInterval(c.tick)
    stopRing()
    for (const s of [c.screen, c.local]) {
      if (!s) continue
      try { room.removeStream(s, { target: c.peerId }) } catch { /* 对方可能已断开 */ }
      stopStream(s)
    }
    c.wakeLock?.release?.().catch(() => {})
    stopBoost()
    $('#audioPanel').classList.add('hidden')
    for (const id of ['#remoteVideo', '#remoteScreen', '#localVideo']) $(id).srcObject = null
    $('#callUnmute').classList.add('hidden')
    $('#callView').classList.add('hidden')
    if (c.startedAt) toast('通话结束 ' + formatDuration((Date.now() - c.startedAt) / 1000))
  }

  // --- 信令处理 ---
  callCtl.onMessage((msg, { peerId, userId }) => {
    if (!msg || typeof msg !== 'object' || typeof msg.callId !== 'string') return

    if (msg.op === 'invite') {
      if (call) { sendCall({ op: 'busy', callId: msg.callId }, peerId); return }
      call = {
        id: msg.callId, uid: userId, peerId, video: !!msg.video, role: 'callee', state: 'ringing',
        micOn: true, camOn: !!msg.video, facing: 'user'
      }
      startRing()
      renderCall()
      const id = call.id
      call.ringTimer = setTimeout(() => {
        if (call?.id === id && call.state === 'ringing') {
          toast('未接来电：' + nameOf(userId))
          endCall(false)
        }
      }, CALL_RING_MS)
      return
    }

    // 其余消息必须属于当前通话
    if (!call || call.id !== msg.callId || call.peerId !== peerId) return
    switch (msg.op) {
      case 'accept':
        if (call.role !== 'caller' || call.state !== 'calling' || !call.local) return
        room.addStream(call.local, { target: peerId, metadata: { callId: call.id, kind: 'cam' } })
          .catch(e => console.warn('[call] 推流失败', e))
        goActive()
        break
      case 'reject':
        toast(msg.reason === 'media' ? '对方设备无法接听' : '对方已拒绝')
        endCall(false)
        break
      case 'busy':
        toast('对方正在通话中')
        endCall(false)
        break
      case 'hangup':
        if (call.state !== 'active') toast(call.role === 'callee' ? '对方已取消' : '对方已挂断')
        endCall(false)
        break
      case 'state':
        call.remoteMic = msg.mic !== false
        call.remoteCam = msg.cam !== false
        call.remoteScreenOn = msg.screen === true
        if (!call.remoteScreenOn) { call.remoteScreen = null; $('#remoteScreen').srcObject = null }
        renderCall()
        break
    }
  })

  // 远端媒体流：按 metadata.callId 匹配当前通话，kind 区分摄像头和屏幕
  room.onPeerStream((stream, { peerId, metadata }) => {
    if (!call || metadata?.callId !== call.id || peerId !== call.peerId) return
    if (metadata.kind === 'screen') {
      call.remoteScreen = stream
      call.remoteScreenOn = true
      $('#remoteScreen').srcObject = stream
      $('#remoteScreen').play().catch(() => {})
    } else {
      call.remoteStream = stream
      const v = $('#remoteVideo')
      v.srcObject = stream
      if (boost && boost.stream !== stream) startBoost() // 远端流更换后重建外放增强
      v.play().then(() => $('#callUnmute').classList.add('hidden'))
        .catch(() => $('#callUnmute').classList.remove('hidden')) // 自动播放被拦截时让用户点一下
    }
    renderCall()
  })

  room.onUserLeave(({ userId }) => {
    if (call && call.uid === userId) {
      toast('对方已断开，通话结束')
      endCall(false)
    }
  })

  // --- 通话中操作 ---
  function attachLocal () {
    const v = $('#localVideo')
    v.srcObject = call?.local || null
    v.play().catch(() => {})
    renderCall()
  }

  function toggleMic () {
    if (!call?.local) return
    call.micOn = !call.micOn
    for (const t of call.local.getAudioTracks()) t.enabled = call.micOn
    sendCallState()
    renderCall()
  }

  function toggleCam () {
    if (!call?.local || !call.video) return
    call.camOn = !call.camOn
    for (const t of call.local.getVideoTracks()) t.enabled = call.camOn
    sendCallState()
    renderCall()
  }

  async function flipCam () {
    if (!call?.local || !call.video) return
    const c = call
    const old = c.local.getVideoTracks()[0]
    const facing = c.facing === 'user' ? 'environment' : 'user'
    // 很多手机不能同时打开两个摄像头，先停掉旧的再开新的
    old?.stop()
    let track
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing } } })
      track = s.getVideoTracks()[0]
      c.facing = facing
    } catch (e) {
      toast('切换摄像头失败：' + mediaErrText(e))
      try {
        track = (await navigator.mediaDevices.getUserMedia({ video: { facingMode: c.facing } })).getVideoTracks()[0]
      } catch { return }
    }
    if (call !== c) { track.stop(); return }
    track.enabled = c.camOn
    if (old) {
      if (c.state === 'active') await room.replaceTrack(old, track, { target: c.peerId }).catch(e => console.warn('[call] 换轨失败', e))
      c.local.removeTrack(old)
    }
    c.local.addTrack(track)
    attachLocal()
  }

  async function toggleScreen () {
    if (!call || call.state !== 'active' || !canScreenShare) return
    if (call.screen) { stopScreen(); return }
    let s
    try {
      s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false })
    } catch (e) {
      if (e?.name !== 'NotAllowedError') toast('无法共享屏幕：' + mediaErrText(e))
      return
    }
    if (!call || call.state !== 'active') { stopStream(s); return }
    const c = call
    c.screen = s
    // 屏幕内容以文字为主，让编码器优先保证清晰度而不是帧率
    const st = s.getVideoTracks()[0]
    if (st && 'contentHint' in st) st.contentHint = 'detail'
    // 用户点浏览器自带的「停止共享」时同步结束
    s.getVideoTracks()[0]?.addEventListener('ended', () => { if (call === c && c.screen === s) stopScreen() })
    try {
      await room.addStream(s, { target: c.peerId, metadata: { callId: c.id, kind: 'screen' } })
    } catch (e) {
      toast('共享屏幕失败：' + errText(e))
      stopScreen()
      return
    }
    sendCallState()
    renderCall()
  }

  function stopScreen () {
    if (!call?.screen) return
    const s = call.screen
    call.screen = null
    try { room.removeStream(s, { target: call.peerId }) } catch { /* 忽略 */ }
    stopStream(s)
    sendCallState()
    renderCall()
  }

  // --- 声音输出（扬声器 / 听筒 / 耳机） ---
  // 安卓 Chrome 不支持 setSinkId，但会把扬声器、听筒、耳机列为不同的麦克风，
  // 切换麦克风时声音输出会跟着切换；电脑浏览器用 setSinkId 直接切换输出设备
  const ROUTE_RULES = [
    { key: 'bt', name: '🎧 蓝牙耳机', re: /bluetooth|蓝牙/i },
    { key: 'earpiece', name: '📱 听筒', re: /earpiece|听筒|handset|receiver/i },
    { key: 'speaker', name: '🔊 扬声器（外放）', re: /speaker|扬声器|免提/i },
    { key: 'headset', name: '🎧 有线耳机', re: /headset|wired|usb|耳机/i }
  ]
  const classifyRoute = label => ROUTE_RULES.find(r => r.re.test(label || '')) || null
  let boost = null // { ctx, stream }：外放增强时远端声音改走 Web Audio

  function startBoost () {
    const st = call?.remoteStream
    if (!st?.getAudioTracks().length) { toast('还没有收到对方的声音'); return }
    stopBoost()
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)()
      const gain = ctx.createGain()
      gain.gain.value = 2
      ctx.createMediaStreamSource(st).connect(gain).connect(ctx.destination)
      ctx.resume().catch(() => {})
      // Chrome 要求远端流仍挂在媒体元素上才会出声，所以元素保留、只静音
      $('#remoteVideo').muted = true
      boost = { ctx, stream: st }
    } catch (e) {
      toast('外放增强不可用：' + (e?.message || e))
    }
  }

  function stopBoost () {
    if (!boost) return
    boost.ctx.close().catch(() => {})
    boost = null
    $('#remoteVideo').muted = false
  }

  async function switchMic (deviceId) {
    const c = call
    if (!c?.local) return
    const old = c.local.getAudioTracks()[0]
    const constraints = { audio: { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }
    let s
    try {
      s = await navigator.mediaDevices.getUserMedia(constraints)
    } catch (e) {
      // 部分手机不允许同时打开两个麦克风，先关旧的再重试
      if (e?.name !== 'NotReadableError' || !old) { toast('切换失败：' + mediaErrText(e)); return }
      old.stop()
      try { s = await navigator.mediaDevices.getUserMedia(constraints) } catch (e2) { toast('切换失败：' + mediaErrText(e2)); return }
    }
    if (call !== c) { stopStream(s); return }
    const t = s.getAudioTracks()[0]
    t.enabled = c.micOn
    if (old) {
      if (c.state === 'active') await room.replaceTrack(old, t, { target: c.peerId }).catch(e => console.warn('[call] 换轨失败', e))
      c.local.removeTrack(old)
      old.stop()
    }
    c.local.addTrack(t)
    toast('已切换到 ' + (classifyRoute(t.label)?.name || t.label || '新设备'))
  }

  async function renderAudioPanel () {
    if (!call) return
    const list = $('#audioList')
    const v = $('#remoteVideo')
    let devs = []
    try { devs = await navigator.mediaDevices.enumerateDevices() } catch { /* 忽略 */ }
    const curMic = call.local?.getAudioTracks()[0]?.getSettings?.().deviceId
    const items = []

    if (isMobile) {
      const seen = new Set()
      for (const d of devs) {
        if (d.kind !== 'audioinput') continue
        const r = classifyRoute(d.label)
        if (!r || seen.has(r.key)) continue
        seen.add(r.key)
        items.push({ label: r.name, active: d.deviceId === curMic, run: () => switchMic(d.deviceId) })
      }
    } else if (typeof v.setSinkId === 'function') {
      const cur = v.sinkId || 'default'
      for (const d of devs) {
        if (d.kind !== 'audiooutput') continue
        items.push({
          label: d.label || (d.deviceId === 'default' ? '系统默认设备' : '输出设备'),
          active: d.deviceId === cur,
          run: () => v.setSinkId(d.deviceId).then(() => toast('已切换输出设备')).catch(e => toast('切换失败：' + (e?.message || e)))
        })
      }
    }
    if (isMobile) {
      items.push({ label: '📢 外放增强（音量×2）', toggle: true, active: !!boost, run: () => (boost ? stopBoost() : startBoost()) })
    }

    list.replaceChildren(...items.map(it => el('button', {
      class: 'audio-opt' + (it.active ? ' active' : ''),
      onclick: async () => { await it.run(); renderAudioPanel() }
    }, el('span', { text: it.label }), el('span', { class: 'mark', text: it.toggle ? (it.active ? '已开启' : '关闭') : (it.active ? '✓ 当前' : '') }))))

    const hasRoute = items.some(i => !i.toggle)
    $('#audioHint').textContent = hasRoute
      ? ''
      : isMobile
        ? '当前浏览器没有提供扬声器/听筒选项。如果声音从听筒出来，可以打开「外放增强」试试。'
        : '当前浏览器不支持切换输出设备，请在系统声音设置中切换。'
    $('#audioDevs').textContent = devs.filter(d => d.kind !== 'videoinput')
      .map(d => `${d.kind === 'audioinput' ? '输入' : '输出'}：${d.label || '（未授权，无名称）'}`).join('\n') || '无'
  }

  function toggleAudioPanel (show) {
    const p = $('#audioPanel')
    const open = show ?? p.classList.contains('hidden')
    p.classList.toggle('hidden', !open)
    if (open) renderAudioPanel()
  }

  // --- 界面 ---
  function setCallBtn (sel, { show = true, off = false, ico, lbl }) {
    const b = $(sel)
    b.classList.toggle('hidden', !show)
    b.classList.toggle('off', off)
    if (ico) b.querySelector('.ico').textContent = ico
    if (lbl) b.querySelector('.lbl').textContent = lbl
  }

  function renderCallStatus () {
    if (!call) return
    let text
    if (call.state === 'calling') text = `正在呼叫…（${call.video ? '视频' : '语音'}通话）`
    else if (call.state === 'ringing') text = `邀请你${call.video ? '视频' : '语音'}通话`
    else {
      text = formatDuration((Date.now() - call.startedAt) / 1000)
      if (call.remoteMic === false) text += ' · 对方已静音'
      if (call.screen) text += ' · 你正在共享屏幕'
      if (call.remoteScreenOn) text += ' · 对方正在共享屏幕'
    }
    $('#callStatus').textContent = text
  }

  function renderCall () {
    if (!call) return
    $('#callView').classList.remove('hidden')
    const name = nameOf(call.uid)
    $('#callPeerTitle').textContent = name
    $('#callPeerName').textContent = name

    const ringing = call.role === 'callee' && call.state === 'ringing'
    const active = call.state === 'active'
    $('#callIncoming').classList.toggle('hidden', !ringing)
    $('#callControls').classList.toggle('hidden', ringing)

    const remoteVideoOn = active && call.video && call.remoteCam !== false && !!call.remoteStream?.getVideoTracks().length
    const screenOn = active && !!call.remoteScreenOn && !!call.remoteScreen
    $('#remoteScreen').classList.toggle('hidden', !screenOn)
    $('#remoteVideo').classList.toggle('invisible', !remoteVideoOn) // 只隐藏画面，声音继续播放
    $('#remoteVideo').classList.toggle('mini', screenOn && remoteVideoOn)
    $('#callAvatar').classList.toggle('hidden', remoteVideoOn || screenOn)

    const lv = $('#localVideo')
    lv.classList.toggle('hidden', !(call.video && call.local && call.camOn))
    lv.classList.toggle('mirror', call.facing === 'user')

    setCallBtn('#micBtn', { off: !call.micOn, ico: call.micOn ? '🎤' : '🔇', lbl: call.micOn ? '静音' : '取消静音' })
    setCallBtn('#camBtn', { show: call.video, off: !call.camOn, lbl: call.camOn ? '关摄像头' : '开摄像头' })
    setCallBtn('#flipBtn', { show: call.video && isMobile })
    setCallBtn('#screenBtn', { show: canScreenShare && active, off: !!call.screen, lbl: call.screen ? '停止共享' : '共享屏幕' })
    setCallBtn('#audioBtn', { show: active })
    if (!active) $('#audioPanel').classList.add('hidden')
    setCallBtn('#hangupBtn', { lbl: active ? '挂断' : '取消' })
    renderCallStatus()
  }

  $('#callMenuClose').addEventListener('click', closeCallMenu)
  $('#callMenu').addEventListener('click', e => { if (e.target.id === 'callMenu') closeCallMenu() })
  $('#callVoiceBtn').addEventListener('click', () => startCall(callMenuUid, false))
  $('#callVideoBtn').addEventListener('click', () => startCall(callMenuUid, true))
  $('#acceptBtn').addEventListener('click', acceptCall)
  $('#rejectBtn').addEventListener('click', rejectCall)
  $('#hangupBtn').addEventListener('click', () => endCall(true))
  $('#micBtn').addEventListener('click', toggleMic)
  $('#camBtn').addEventListener('click', toggleCam)
  $('#flipBtn').addEventListener('click', flipCam)
  $('#screenBtn').addEventListener('click', toggleScreen)
  $('#audioBtn').addEventListener('click', () => toggleAudioPanel())
  $('.call-stage').addEventListener('click', () => toggleAudioPanel(false)) // 点画面空白处收起声音面板
  $('#callUnmute').addEventListener('click', () => {
    $('#remoteVideo').play().then(() => $('#callUnmute').classList.add('hidden')).catch(() => {})
  })
  // 关闭页面时通知对方挂断
  window.addEventListener('pagehide', () => { if (call) endCall(true) })

  return { openCallMenu }
}
