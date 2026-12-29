import { OUT, BASE, CDP } from './env.mjs'
// 声音输出测试：A 电脑、B 安卓手机（UA 模拟），验证输出设备列表、扬声器/听筒切换、外放增强
import { writeFileSync, appendFileSync } from 'node:fs'
const TMP = OUT
const URL_ = BASE + '/#r=AUD' + Math.random().toString(36).slice(2, 6).toUpperCase()
const PROG = TMP + '/ld_e2e_audio_progress.txt'
writeFileSync(PROG, '开始\n', 'utf8')
const out = m => { console.log(m); appendFileSync(PROG, m + '\n', 'utf8') }
setTimeout(() => { out('总超时，强制退出'); process.exit(1) }, 150000)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0
const pending = new Map()
const listeners = []
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else for (const l of listeners) l(m) }
const send = (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })
async function openPage (label, mobile) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') out(`[${label}] console.error: ${m.params.args.map(a => a.value ?? a.description).join(' ').slice(0, 300)}`)
  })
  await send('Browser.grantPermissions', { browserContextId, origin: BASE, permissions: ['audioCapture', 'videoCapture'] })
  if (mobile) {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId)
    await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36' }, sessionId)
  }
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
const R = {}
try {
  const A = await openPage('A', false)
  const B = await openPage('B', true)
  await waitFor(A, 'window.__appReady===true', 30000, 'A 初始化')
  await waitFor(B, 'window.__appReady===true', 30000, 'B 初始化')
  await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000, 'A 看到 B')

  // B 模拟安卓 Chrome：把两个假麦克风命名为 Speakerphone / Headset earpiece
  await B.evalJs(`(()=>{const orig=navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    navigator.mediaDevices.enumerateDevices=async()=>{const ds=await orig();const ins=ds.filter(d=>d.kind==='audioinput'&&d.deviceId!=='default'&&d.deviceId!=='communications');
      const names=['Speakerphone','Headset earpiece'];window.__fakeIds=ins.slice(0,2).map(d=>d.deviceId);
      return ds.map(d=>{const i=window.__fakeIds.indexOf(d.deviceId);return i>=0?{kind:d.kind,deviceId:d.deviceId,groupId:d.groupId,label:names[i]}:d})};return 1})()`)

  await A.evalJs("document.querySelector('#peerBar .peer.callable').click(),1")
  await A.evalJs("document.querySelector('#callVoiceBtn').click(),1")
  await waitFor(B, "!document.querySelector('#callIncoming').classList.contains('hidden')", 10000, 'B 来电')
  R.btnHiddenRinging = await B.evalJs("document.querySelector('#audioBtn').classList.contains('hidden')||document.querySelector('#callControls').classList.contains('hidden')")
  out('响铃时不显示声音按钮: ' + R.btnHiddenRinging)
  await B.evalJs("document.querySelector('#acceptBtn').click(),1")
  await waitFor(B, "(document.querySelector('#remoteVideo').srcObject?.getAudioTracks().length||0)>0", 15000, 'B 收到 A 的声音')
  await waitFor(A, "(document.querySelector('#remoteVideo').srcObject?.getAudioTracks().length||0)>0", 15000, 'A 收到 B 的声音')

  // ---- 电脑端：输出设备列表 ----
  await A.evalJs("document.querySelector('#audioBtn').click(),1")
  R.aPanel = await waitFor(A, "document.querySelectorAll('#audioList .audio-opt').length>0||document.querySelector('#audioHint').textContent.length>0", 5000, 'A 打开声音面板')
  out('A 选项: ' + await A.evalJs("[...document.querySelectorAll('#audioList .audio-opt')].map(b=>b.textContent).join(' | ')||'（无）'"))
  out('A 提示: ' + await A.evalJs("document.querySelector('#audioHint').textContent||'（无）'"))
  out('A 设备: ' + await A.evalJs("document.querySelector('#audioDevs').textContent.replace(/\\n/g,' / ')"))
  const aOpts = await A.evalJs("document.querySelectorAll('#audioList .audio-opt').length")
  if (aOpts > 1) {
    await A.evalJs("document.querySelectorAll('#audioList .audio-opt')[1].click(),1")
    R.sink = await waitFor(A, "(()=>{const v=document.querySelector('#remoteVideo');return !!v.sinkId&&v.sinkId!=='default'})()", 5000, 'A 切换输出设备（sinkId 已变化）')
  }
  await A.evalJs("document.querySelector('.call-stage').click(),1")
  R.aClose = await waitFor(A, "document.querySelector('#audioPanel').classList.contains('hidden')", 2000, '点画面空白处收起面板')

  // ---- 手机端：扬声器 / 听筒 ----
  await B.evalJs("document.querySelector('#audioBtn').click(),1")
  R.bRoutes = await waitFor(B, "[...document.querySelectorAll('#audioList .audio-opt')].some(b=>b.textContent.includes('扬声器'))&&[...document.querySelectorAll('#audioList .audio-opt')].some(b=>b.textContent.includes('听筒'))", 5000, 'B 列出扬声器和听筒')
  out('B 选项: ' + await B.evalJs("[...document.querySelectorAll('#audioList .audio-opt')].map(b=>b.textContent).join(' | ')"))
  await sleep(500)
  await B.shot(TMP + '/ld_audio_panel.png')
  const before = await B.evalJs("document.querySelector('#localVideo').srcObject.getAudioTracks()[0].getSettings().deviceId")
  const target = await B.evalJs("(()=>{const cur=document.querySelector('#localVideo').srcObject.getAudioTracks()[0].getSettings().deviceId;return window.__fakeIds.find(id=>id!==cur)})()")
  const targetName = await B.evalJs(`window.__fakeIds.indexOf(${JSON.stringify(target)})===0?'扬声器':'听筒'`)
  await B.evalJs(`[...document.querySelectorAll('#audioList .audio-opt')].find(b=>b.textContent.includes('${targetName}')).click(),1`)
  R.switched = await waitFor(B, `document.querySelector('#localVideo').srcObject.getAudioTracks()[0].getSettings().deviceId===${JSON.stringify(target)}`, 8000, `B 切换到${targetName}（麦克风设备已变化）`)
  R.oneTrack = await B.evalJs("document.querySelector('#localVideo').srcObject.getAudioTracks().length===1")
  out(`B 切换前后设备不同: ${before !== target}，本地仅一条音轨: ${R.oneTrack}`)
  R.marked = await waitFor(B, `[...document.querySelectorAll('#audioList .audio-opt')].find(b=>b.textContent.includes('${targetName}'))?.textContent.includes('当前')`, 3000, 'B 面板标记当前选项')
  // A 仍然收到 B 的音频轨（换轨后不中断）
  R.stillAudio = await A.evalJs("document.querySelector('#remoteVideo').srcObject.getAudioTracks().some(t=>t.readyState==='live')")
  out('换轨后 A 仍有活动音轨: ' + R.stillAudio)

  // ---- 外放增强 ----
  await B.evalJs("[...document.querySelectorAll('#audioList .audio-opt')].find(b=>b.textContent.includes('外放增强')).click(),1")
  R.boostOn = await waitFor(B, "document.querySelector('#remoteVideo').muted===true&&[...document.querySelectorAll('#audioList .audio-opt')].find(b=>b.textContent.includes('外放增强')).textContent.includes('已开启')", 3000, 'B 开启外放增强（元素静音，改走 Web Audio）')
  await B.evalJs("[...document.querySelectorAll('#audioList .audio-opt')].find(b=>b.textContent.includes('外放增强')).click(),1")
  R.boostOff = await waitFor(B, "document.querySelector('#remoteVideo').muted===false", 3000, 'B 关闭外放增强')
  await B.evalJs("[...document.querySelectorAll('#audioList .audio-opt')].find(b=>b.textContent.includes('外放增强')).click(),1")
  await sleep(300)

  // 挂断后清理
  await A.evalJs("document.querySelector('#hangupBtn').click(),1")
  R.end = await waitFor(B, "document.querySelector('#callView').classList.contains('hidden')", 5000, '挂断后 B 结束')
  R.cleanBoost = await B.evalJs("document.querySelector('#remoteVideo').muted===false&&document.querySelector('#audioPanel').classList.contains('hidden')")
  out('挂断后外放增强已复位、面板已收起: ' + R.cleanBoost)
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
process.exit(0)
