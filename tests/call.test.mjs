import { OUT, BASE, CDP } from './env.mjs'
// 通话端到端测试：Edge 使用假摄像头/麦克风，自动授权
import { writeFileSync } from 'node:fs'
const URL_ = BASE + '/#r=CALL' + Math.random().toString(36).slice(2, 6).toUpperCase()
const log = []
const out = m => { log.push(m); console.log(m) }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0
const pending = new Map()
const listeners = []
ws.onmessage = ev => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else for (const l of listeners) l(m)
}
const send = (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })

async function openPage (label) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) out(`[${label}] console.${m.params.type}: ${m.params.args.map(a => a.value ?? a.description).join(' ').slice(0, 300)}`)
  })
  await send('Browser.grantPermissions', { browserContextId, origin: BASE, permissions: ['audioCapture', 'videoCapture'] })
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url: URL_ }, sessionId)
  const evalJs = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId); return r.result?.result?.value }
  const shot = async f => { const r = await send('Page.captureScreenshot', { format: 'png' }, sessionId); writeFileSync(f, Buffer.from(r.result.data, 'base64')) }
  return { evalJs, shot }
}
async function waitFor (p, e, ms, what) {
  const t = Date.now()
  while (Date.now() - t < ms) { try { if (await p.evalJs(e)) { out(`✔ ${what}（${Date.now() - t} ms）`); return true } } catch {} await sleep(300) }
  out(`✘ ${what} 超时`)
  return false
}
const visible = sel => `(()=>{const e=document.querySelector('${sel}');return !!e&&!e.classList.contains('hidden')&&!e.closest('.hidden')})()`
const status = p => p.evalJs("document.querySelector('#callStatus').textContent")

const R = {}
try {
  out('测试地址: ' + URL_)
  const A = await openPage('A')
  const B = await openPage('B')
  await waitFor(A, 'window.__appReady===true', 30000, 'A 初始化')
  await waitFor(B, 'window.__appReady===true', 30000, 'B 初始化')
  R.peers = await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000, 'A 看到可呼叫的 B')
  await waitFor(B, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 20000, 'B 看到 A')

  // ---- 视频通话 ----
  await A.evalJs("document.querySelector('#peerBar .peer.callable').click(),1")
  R.menu = await waitFor(A, visible('#callMenu'), 3000, 'A 弹出通话方式选择')
  await A.evalJs("document.querySelector('#callVideoBtn').click(),1")
  R.calling = await waitFor(A, "document.querySelector('#callStatus').textContent.includes('正在呼叫')", 8000, 'A 显示正在呼叫')
  R.localPreview = await waitFor(A, "(()=>{const v=document.querySelector('#localVideo');return v.videoWidth>0&&!v.classList.contains('hidden')})()", 8000, 'A 本地预览有画面')
  R.incoming = await waitFor(B, visible('#callIncoming'), 10000, 'B 收到来电并显示接听按钮')
  out('B 来电文案: ' + await status(B))
  await B.shot(OUT + '/ld_call_incoming.png')
  await B.evalJs("document.querySelector('#acceptBtn').click(),1")
  R.aRemote = await waitFor(A, "(()=>{const v=document.querySelector('#remoteVideo');return v.videoWidth>0&&!v.classList.contains('invisible')})()", 20000, 'A 看到 B 的视频')
  R.bRemote = await waitFor(B, "(()=>{const v=document.querySelector('#remoteVideo');return v.videoWidth>0&&!v.classList.contains('invisible')})()", 20000, 'B 看到 A 的视频')
  R.audio = await A.evalJs("document.querySelector('#remoteVideo').srcObject.getAudioTracks().length>0")
  out('A 收到 B 的音频轨: ' + R.audio)
  R.timer = await waitFor(A, "/\\d+:\\d{2}/.test(document.querySelector('#callStatus').textContent)", 5000, 'A 显示通话计时')
  await sleep(1200)
  await A.shot(OUT + '/ld_call_active.png')

  // 静音同步
  await A.evalJs("document.querySelector('#micBtn').click(),1")
  R.mute = await waitFor(B, "document.querySelector('#callStatus').textContent.includes('对方已静音')", 5000, 'B 看到"对方已静音"')
  R.muteTrack = await A.evalJs("document.querySelector('#localVideo').srcObject.getAudioTracks().every(t=>!t.enabled)")
  out('A 本地音轨已禁用: ' + R.muteTrack)
  await A.evalJs("document.querySelector('#micBtn').click(),1")

  // 关摄像头同步：B 显示头像
  await A.evalJs("document.querySelector('#camBtn').click(),1")
  R.camOff = await waitFor(B, visible('#callAvatar'), 5000, 'A 关摄像头后 B 显示头像')
  await A.evalJs("document.querySelector('#camBtn').click(),1")
  await waitFor(B, "!document.querySelector('#callAvatar').classList.contains('hidden')===false", 5000, 'A 重开摄像头后 B 恢复画面')

  // 屏幕共享
  R.screenBtn = await A.evalJs(visible('#screenBtn'))
  out('A 显示共享屏幕按钮: ' + R.screenBtn)
  await A.evalJs("document.querySelector('#screenBtn').click(),1")
  R.screen = await waitFor(B, "(()=>{const v=document.querySelector('#remoteScreen');return !v.classList.contains('hidden')&&v.videoWidth>0})()", 15000, 'B 看到 A 共享的屏幕')
  if (R.screen) {
    out('B 状态: ' + await status(B))
    R.camMini = await B.evalJs("document.querySelector('#remoteVideo').classList.contains('mini')")
    out('B 摄像头画面缩为小窗: ' + R.camMini)
    await B.shot(OUT + '/ld_call_screen.png')
    await A.evalJs("document.querySelector('#screenBtn').click(),1")
    R.screenStop = await waitFor(B, "document.querySelector('#remoteScreen').classList.contains('hidden')", 5000, 'A 停止共享后 B 恢复摄像头画面')
  }

  // 挂断
  await A.evalJs("document.querySelector('#hangupBtn').click(),1")
  R.hangA = await waitFor(A, "document.querySelector('#callView').classList.contains('hidden')", 3000, 'A 挂断后关闭通话界面')
  R.hangB = await waitFor(B, "document.querySelector('#callView').classList.contains('hidden')", 5000, 'B 同步结束通话')
  R.tracksStopped = await A.evalJs("document.querySelector('#localVideo').srcObject===null")
  out('A 本地流已释放: ' + R.tracksStopped)

  // ---- 语音通话：B 呼叫 A ----
  await sleep(800)
  await B.evalJs("document.querySelector('#peerBar .peer.callable').click(),1")
  await B.evalJs("document.querySelector('#callVoiceBtn').click(),1")
  R.voiceIncoming = await waitFor(A, visible('#callIncoming'), 10000, 'A 收到语音来电')
  out('A 来电文案: ' + await status(A))
  await A.evalJs("document.querySelector('#acceptBtn').click(),1")
  R.voiceActive = await waitFor(B, "/\\d+:\\d{2}/.test(document.querySelector('#callStatus').textContent)", 15000, '语音通话接通')
  R.voiceAudio = await waitFor(B, "(document.querySelector('#remoteVideo').srcObject?.getAudioTracks().length||0)>0", 10000, 'B 收到 A 的音频')
  R.voiceAvatar = await B.evalJs(visible('#callAvatar'))
  R.voiceNoCam = !(await B.evalJs(visible('#camBtn')))
  out(`语音通话显示头像: ${R.voiceAvatar}，无摄像头按钮: ${R.voiceNoCam}`)
  await B.evalJs("document.querySelector('#hangupBtn').click(),1")
  R.voiceEnd = await waitFor(A, "document.querySelector('#callView').classList.contains('hidden')", 5000, 'B 挂断后 A 结束')

  // ---- 拒接 ----
  await sleep(800)
  await A.evalJs("document.querySelector('#peerBar .peer.callable').click(),1")
  await A.evalJs("document.querySelector('#callVoiceBtn').click(),1")
  await waitFor(B, visible('#callIncoming'), 10000, 'B 收到第三次来电')
  await B.evalJs("document.querySelector('#rejectBtn').click(),1")
  R.reject = await waitFor(A, "document.querySelector('#callView').classList.contains('hidden')", 5000, 'B 拒接后 A 结束呼叫')
  out('A 提示: ' + await A.evalJs("document.querySelector('#toast').textContent"))
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
writeFileSync(OUT + '/ld_e2e_call_result.txt', log.join('\n'), 'utf8')
process.exit(0)
