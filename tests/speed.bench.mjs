import { OUT, BASE, CDP } from './env.mjs'
// 测速（不在常规测试中）：本工具实际下载速度 vs 浏览器原生数据通道上限
// 用法：node tests/run.mjs speed.bench
//   LD_MB=200        文件大小（MB）
//   LD_APP_ONLY=1    只测本工具
//   LD_TWO=1         接收方放在另一个独立的浏览器进程（更接近两台设备，同一进程内收发共用网络线程）
//   LD_LANES=0       关闭多连接并行，对比单连接速度
import { spawn } from 'node:child_process'
import { existsSync, rmSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
const MB = Number(process.env.LD_MB || 200)
const APP_ONLY = !!process.env.LD_APP_ONLY
const TWO = !!process.env.LD_TWO
const NO_LANES = process.env.LD_LANES === '0'
const URL_ = BASE + '/#r=SP' + Math.random().toString(36).slice(2, 7).toUpperCase()
const out = m => console.log(m)
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 第二个浏览器进程
let second = null
const CDP2 = 'http://127.0.0.1:9334'
if (TWO) {
  const exe = [process.env.LD_BROWSER, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && existsSync(p))
  const prof = join(OUT, 'profile2')
  rmSync(prof, { recursive: true, force: true })
  second = spawn(exe, ['--headless=new', '--remote-debugging-port=9334', `--user-data-dir=${prof}`, '--no-first-run', '--no-default-browser-check', '--no-sandbox', 'about:blank'], { stdio: 'ignore' })
  for (let i = 0; i < 40; i++) { try { await fetch(CDP2 + '/json/version'); break } catch { await sleep(250) } }
}
const quit = code => { try { second?.kill() } catch {} process.exit(code) }
setTimeout(() => { out('总超时，强制退出'); quit(1) }, 300000)

async function connect (cdp) {
  const ver = await (await fetch(cdp + '/json/version')).json()
  const ws = new WebSocket(ver.webSocketDebuggerUrl)
  await new Promise(r => { ws.onopen = r })
  let seq = 0
  const pending = new Map()
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
  return (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })
}
async function openPage (send) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Runtime.enable', {}, sessionId)
  await send('Page.navigate', { url: URL_ }, sessionId)
  return async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId); return r.result?.result?.value ?? r.result?.exceptionDetails?.exception?.description }
}
async function waitFor (ev, e, ms) {
  const t = Date.now()
  while (Date.now() - t < ms) { try { if (await ev(e)) return true } catch {} await sleep(100) }
  return false
}
const GATHER = pc => `new Promise(r=>{if(${pc}.iceGatheringState==='complete')r();else ${pc}.onicegatheringstatechange=()=>${pc}.iceGatheringState==='complete'&&r()})`

const R = {}
try {
  const sendA = await connect(CDP)
  const sendB = TWO ? await connect(CDP2) : sendA
  const A = await openPage(sendA)
  const B = await openPage(sendB)
  await waitFor(A, 'window.__appReady===true', 30000)
  await waitFor(B, 'window.__appReady===true', 30000)
  await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000)

  // 1. 浏览器原生数据通道：pcs 条独立连接，每条 1 个通道，256 KB 消息，按 bufferedAmount 流控
  for (const pcs of (APP_ONLY ? [] : [1, 2, 4])) {
    await A('window.__p=[];window.__c=[];1'); await B('window.__p=[];window.__got=0;1')
    for (let i = 0; i < pcs; i++) {
      const offer = await A(`(async()=>{const pc=new RTCPeerConnection();window.__p.push(pc);const ch=pc.createDataChannel('x');ch.binaryType='arraybuffer';window.__c.push(ch);
        await pc.setLocalDescription();await ${GATHER('pc')};return JSON.stringify(pc.localDescription)})()`)
      const answer = await B(`(async()=>{const pc=new RTCPeerConnection();window.__p.push(pc);pc.ondatachannel=({channel})=>{channel.binaryType='arraybuffer';channel.onmessage=e=>{window.__got+=e.data.byteLength}};
        await pc.setRemoteDescription(${offer});await pc.setLocalDescription();await ${GATHER('pc')};return JSON.stringify(pc.localDescription)})()`)
      await A(`window.__p[${i}].setRemoteDescription(${answer}).then(()=>1)`)
    }
    await A('Promise.all(window.__c.map(ch=>ch.readyState===\'open\'?1:new Promise(r=>ch.onopen=r))).then(()=>1)')
    const t = Date.now()
    await A(`(async()=>{const per=Math.ceil(${MB}*1048576/window.__c.length/262144);const buf=new Uint8Array(262144);
      await Promise.all(window.__c.map(async ch=>{ch.bufferedAmountLowThreshold=2*1048576;for(let s=0;s<per;s++){if(ch.bufferedAmount>4*1048576)await new Promise(r=>ch.onbufferedamountlow=r);ch.send(buf)}}));return 1})()`)
    const ok = await waitFor(B, `window.__got>=${MB}*1048576`, 120000)
    R['raw_pc' + pcs] = ok ? +(MB / ((Date.now() - t) / 1000)).toFixed(1) : 0
    await A('window.__p.forEach(p=>p.close()),1'); await B('window.__p.forEach(p=>p.close()),1')
    out(`原生数据通道 ${pcs} 条连接: ${R['raw_pc' + pcs]} MB/s`)
  }

  // 2. 本工具实际下载（A 发送 → B 点下载，数据收进内存）
  if (NO_LANES) await B('window.__lanes.ensure=()=>Promise.resolve(0),1')
  await B(`(()=>{window.__dl=[];HTMLAnchorElement.prototype.click=function(){window.__dl.push(this.download)};return 1})()`)
  await A(`(()=>{const b=new Uint8Array(${MB}*1048576);for(let i=0;i<b.length;i+=65536)crypto.getRandomValues(b.subarray(i,i+65536));
    const dt=new DataTransfer();dt.items.add(new File([b],'speed.bin'));const inp=document.querySelector('#fileInput');inp.files=dt.files;inp.dispatchEvent(new Event('change'));return 1})()`)
  await waitFor(B, "[...document.querySelectorAll('.file-name')].some(n=>n.textContent==='speed.bin')", 20000)
  const t0 = Date.now()
  await B("[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('speed.bin')).querySelector('.card-actions button').click(),1")
  const ok = await waitFor(B, "window.__dl.includes('speed.bin')", 240000)
  R.app = ok ? +(MB / ((Date.now() - t0) / 1000)).toFixed(1) : 0
  R.lanes = await B('(window.__lanes?.stats().pools||[]).map(p=>p.lanes).join(",")||"0"')
  out(`本工具实际下载${NO_LANES ? '（单连接）' : ''}: ${R.app} MB/s（${MB} MB 用时 ${((Date.now() - t0) / 1000).toFixed(1)} s，额外连接 ${R.lanes}）`)
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
appendFileSync(join(OUT, 'speed.log'), `${new Date().toISOString()} MB=${MB} two=${TWO} lanes=${!NO_LANES} ${JSON.stringify(R)}\n`)
quit(0)
