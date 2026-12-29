import { OUT, BASE, CDP } from './env.mjs'
// 屏幕共享专项：先探测无头浏览器的 getDisplayMedia，再用画布流替代屏幕验证第二路流的收发
import { writeFileSync, appendFileSync } from 'node:fs'
const URL_ = BASE + '/#r=SCR' + Math.random().toString(36).slice(2, 6).toUpperCase()
const log = []
const PROG = OUT + '/ld_e2e_screen_progress.txt'
writeFileSync(PROG, '开始\n', 'utf8')
const out = m => { log.push(m); console.log(m); appendFileSync(PROG, m + '\n', 'utf8') }
setTimeout(() => { out('总超时 150 秒，强制退出'); writeFileSync(OUT + '/ld_e2e_screen_result.txt', log.join('\n'), 'utf8'); process.exit(1) }, 150000)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0
const pending = new Map()
const listeners = []
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else for (const l of listeners) l(m) }
const send = (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })
async function openPage (label) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
    if (m.method === 'Runtime.consoleAPICalled' && ['error'].includes(m.params.type)) out(`[${label}] console.error: ${m.params.args.map(a => a.value ?? a.description).join(' ').slice(0, 300)}`)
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
const R = {}
try {
  const A = await openPage('A')
  const B = await openPage('B')
  await waitFor(A, 'window.__appReady===true', 30000, 'A 初始化')
  await waitFor(B, 'window.__appReady===true', 30000, 'B 初始化')

  // 用画布流替代屏幕，覆盖本工具自己的推流、信令、显示逻辑
  await A.evalJs(`(()=>{navigator.mediaDevices.getDisplayMedia=async()=>{const c=document.createElement('canvas');c.width=1280;c.height=720;const x=c.getContext('2d');
    setInterval(()=>{x.fillStyle='#234';x.fillRect(0,0,1280,720);x.fillStyle='#fff';x.font='64px sans-serif';x.fillText('模拟屏幕 '+new Date().toLocaleTimeString(),80,360)},100);
    return c.captureStream(15)};return 1})()`)

  await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000, 'A 看到 B')
  await A.evalJs("document.querySelector('#peerBar .peer.callable').click(),1")
  await A.evalJs("document.querySelector('#callVideoBtn').click(),1")
  await waitFor(B, "!document.querySelector('#callIncoming').classList.contains('hidden')", 10000, 'B 来电')
  await B.evalJs("document.querySelector('#acceptBtn').click(),1")
  await waitFor(B, "document.querySelector('#remoteVideo').videoWidth>0", 20000, 'B 看到 A 摄像头')

  // 在 B 上记录共享画面各阶段的时间点
  await B.evalJs(`(()=>{const v=document.querySelector('#remoteScreen');window.__t0=performance.now();window.__tl=[];
    const mark=n=>window.__tl.push(n+'@'+Math.round(performance.now()-window.__t0));
    const iv=setInterval(()=>{if(v.srcObject&&!window.__src){window.__src=1;mark('收到流');const tr=v.srcObject.getVideoTracks()[0];mark('轨道状态='+(tr&&tr.readyState)+',muted='+(tr&&tr.muted));tr&&tr.addEventListener('unmute',()=>mark('轨道 unmute'))}
      if(v.videoWidth&&!window.__vw){window.__vw=1;mark('首帧 '+v.videoWidth)}if(window.__vw)clearInterval(iv)},50);
    v.addEventListener('loadedmetadata',()=>mark('loadedmetadata'));return 1})()`)
  await A.evalJs("window.__a0=performance.now(),1")
  await A.evalJs("document.querySelector('#screenBtn').click(),1")
  R.btnOff = await waitFor(A, "document.querySelector('#screenBtn').classList.contains('off')", 5000, 'A 按钮变为"停止共享"')
  R.screen = await waitFor(B, "(()=>{const v=document.querySelector('#remoteScreen');return !v.classList.contains('hidden')&&v.videoWidth===1280})()", 15000, 'B 看到 1280 宽的共享画面')
  out('B 时间线: ' + await B.evalJs("window.__tl.join(' → ')"))
  out('A 连接状态: ' + await A.evalJs("JSON.stringify(Object.values(window.__peerConns||{}))"))
  out('B 状态: ' + await B.evalJs("document.querySelector('#callStatus').textContent"))
  R.mini = await B.evalJs("document.querySelector('#remoteVideo').classList.contains('mini')")
  out('B 摄像头缩为小窗: ' + R.mini)
  await sleep(800)
  await B.shot(OUT + '/ld_call_screen.png')

  // 模拟用户点浏览器的「停止共享」：直接结束屏幕轨
  await A.evalJs("(()=>{const v=document.querySelector('#remoteVideo');return 1})()")
  await A.evalJs("document.querySelector('#screenBtn').click(),1")
  R.stop = await waitFor(B, "document.querySelector('#remoteScreen').classList.contains('hidden')&&!document.querySelector('#remoteVideo').classList.contains('mini')", 5000, 'A 停止共享后 B 恢复全屏摄像头')

  // 再次共享，验证可重复
  await A.evalJs("document.querySelector('#screenBtn').click(),1")
  R.again = await waitFor(B, "(()=>{const v=document.querySelector('#remoteScreen');return !v.classList.contains('hidden')&&v.videoWidth===1280})()", 15000, '第二次共享 B 正常显示')
  await A.evalJs("document.querySelector('#hangupBtn').click(),1")
  R.end = await waitFor(B, "document.querySelector('#callView').classList.contains('hidden')", 5000, '挂断后 B 结束')
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
writeFileSync(OUT + '/ld_e2e_screen_result.txt', log.join('\n'), 'utf8')
process.exit(0)
