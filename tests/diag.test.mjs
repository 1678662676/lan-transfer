import { OUT, BASE, CDP } from './env.mjs'
// 连接诊断：设备条显示连接方式、诊断面板内容、本机网络探测、错误原因说明
import { writeFileSync } from 'node:fs'
const URL_ = BASE + '/#r=DG' + Math.random().toString(36).slice(2, 7).toUpperCase()
const out = m => console.log(m)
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
async function openPage (label) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
  })
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId)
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
  await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000, 'A 看到 B')
  R.chipTag = await waitFor(A, "document.querySelector('#peerBar .peer.callable .link-tag')?.textContent==='内网直连'", 15000, '设备条显示「内网直连」')

  await A.evalJs("document.querySelector('#status').click(),1")
  R.sheet = await waitFor(A, "!document.querySelector('#diagSheet').classList.contains('hidden')", 3000, '点状态灯打开诊断面板（不打开房间设置）')
  R.notRoomSheet = await A.evalJs("document.querySelector('#sheet').classList.contains('hidden')")
  R.relay = await waitFor(A, "/已连接 [1-9]\\d* \\/ \\d+/.test(document.querySelector('#diagBody').textContent)", 10000, '显示信令服务器已连接数量')
  R.device = await waitFor(A, "[...document.querySelectorAll('#diagBody .diag-row.ok')].some(r=>r.textContent.includes('🟢 内网直连')&&/延迟 \\d+ ms/.test(r.textContent))", 10000, '设备行显示「🟢 内网直连 · 延迟」')
  R.probe = await waitFor(A, "/局域网地址/.test(document.querySelector('#diagBody').textContent)", 10000, '本机网络探测完成')
  out('诊断面板: ' + (await A.evalJs("document.querySelector('#diagBody').innerText")).replace(/\n+/g, ' | '))
  await A.shot(OUT + '/ld_diag.png')
  await A.evalJs("document.querySelector('#diagClose').click(),1")

  // 房间设置里的入口
  await A.evalJs("document.querySelector('#roomBtn').click();document.querySelector('#diagOpenBtn').click();1")
  R.entry = await waitFor(A, "!document.querySelector('#diagSheet').classList.contains('hidden')&&document.querySelector('#sheet').classList.contains('hidden')", 3000, '房间设置里的「连接诊断」入口')
  await A.evalJs("document.querySelector('#diagClose').click(),1")

  // 错误原因说明（结合本机探测结果）
  const ex = await A.evalJs(`import('./js/diag.js').then(m=>({
    relay: m.explain('relay-failed').title,
    noStun: m.explain('peer-connect-failed',{stunOk:false}).why,
    sym: m.explain('peer-connect-failed',{stunOk:true,symmetric:true}).why,
    room: m.explain('decrypt-failed').fix,
    route1: m.readLink && true }))`)
  out('原因说明: ' + JSON.stringify(ex))
  R.explain = ex.relay === '连不上信令服务器' && ex.noStun.includes('STUN 不通') && ex.sym.includes('对称型 NAT') && ex.room.includes('房间号')
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
process.exit(0)
