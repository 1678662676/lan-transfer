import { OUT, BASE, CDP } from './env.mjs'
// 边下边播测试：A 录制约 4 MB 的视频并共享，B 预览时应通过分段流播放，而不是整段下载
import { writeFileSync } from 'node:fs'
const URL_ = BASE + '/#r=ST' + Math.random().toString(36).slice(2, 7).toUpperCase()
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
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url: URL_ }, sessionId)
  const evalJs = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }, sessionId); return r.result?.result?.value }
  return { evalJs, sessionId }
}
async function waitFor (p, e, ms, what) {
  const t = Date.now()
  while (Date.now() - t < ms) { try { if (await p.evalJs(e)) { out(`✔ ${what}（${Date.now() - t} ms）`); return true } } catch {} await sleep(400) }
  out(`✘ ${what} 超时`)
  return false
}

const R = {}
try {
  out('测试地址: ' + URL_)
  const A = await openPage('A')
  const B = await openPage('B')
  await waitFor(A, 'window.__appReady===true', 30000, 'A 初始化')
  await waitFor(B, 'window.__appReady===true', 30000, 'B 初始化')
  R.sw = await waitFor(B, '!!navigator.serviceWorker.controller', 15000, 'B 页面受 Service Worker 控制')
  R.peers = await waitFor(A, "document.querySelectorAll('#peerBar .peer:not(.me):not(.invite)').length>=1", 60000, 'A 看到 B')
  await waitFor(B, "document.querySelectorAll('#peerBar .peer:not(.me):not(.invite)').length>=1", 20000, 'B 看到 A')

  // A 置于前台：后台标签页的定时器和视频解码会被限速，影响录制时长和封面生成
  await send('Page.bringToFront', {}, A.sessionId)
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }, A.sessionId)
  // A 用 MediaRecorder 录一段 4 秒、高码率的视频
  const size = await A.evalJs(`(async()=>{
    const c=document.createElement('canvas');c.width=1280;c.height=720;const x=c.getContext('2d');
    const s=c.captureStream(30);const rec=new MediaRecorder(s,{mimeType:'video/webm',videoBitsPerSecond:10000000});
    const parts=[];rec.ondataavailable=e=>parts.push(e.data);
    let n=0;const t=setInterval(()=>{n++;for(let i=0;i<40;i++){x.fillStyle='hsl('+((n*7+i*9)%360)+',80%,'+(30+Math.random()*40)+'%)';x.fillRect(Math.random()*1280,Math.random()*720,200,200)}x.fillStyle='#fff';x.font='80px sans-serif';x.fillText('帧 '+n,50,120)},33);
    rec.start(500);await new Promise(r=>setTimeout(r,4000));rec.stop();clearInterval(t);await new Promise(r=>rec.onstop=r);
    const blob=new Blob(parts,{type:'video/webm'});window.__vid=blob;
    const dt=new DataTransfer();dt.items.add(new File([blob],'测试视频.webm',{type:'video/webm'}));
    const i=document.querySelector('#fileInput');i.files=dt.files;i.dispatchEvent(new Event('change'));return blob.size})()`)
  out('A 视频大小: ' + (size / 1024 / 1024).toFixed(2) + ' MB')
  R.list = await waitFor(B, "[...document.querySelectorAll('.file-name')].some(n=>n.textContent==='测试视频.webm')", 20000, 'B 看到视频')
  R.cover = await waitFor(B, "(()=>{const i=document.querySelector('.media-card img[data-thumb]:not(.hidden)');return !!i&&i.naturalWidth>0})()", 20000, 'B 显示视频封面')

  await B.evalJs("document.querySelector('.media-card .thumb').click(),1")
  R.streamSrc = await waitFor(B, "(document.querySelector('#viewerBody video')||{}).src?.includes('__stream__')", 5000, 'B 预览使用分段流地址')
  R.buffered = await waitFor(B, "(()=>{const v=document.querySelector('#viewerBody video');return !!v&&v.readyState>=3})()", 30000, 'B 视频缓冲到可播放')
  await B.evalJs("(()=>{const v=document.querySelector('#viewerBody video');v.muted=true;return v.play().then(()=>'ok',e=>e.message)})()").then(r => out('play(): ' + r))
  R.playing = await waitFor(B, "(()=>{const v=document.querySelector('#viewerBody video');return !!v&&v.currentTime>1})()", 20000, 'B 视频播放超过 1 秒')
  // 录制时长受机器负载影响，拖动目标取实际时长的 80%（最多 3 秒），并先暂停避免播放结束干扰
  await B.evalJs("(()=>{const v=document.querySelector('#viewerBody video');v.pause();window.__seekTo=Math.min(3,(Number.isFinite(v.duration)?v.duration:2)*0.8);v.currentTime=0;v.currentTime=window.__seekTo;return 1})()")
  R.seek = await waitFor(B, "(()=>{const v=document.querySelector('#viewerBody video');return !!v&&Math.abs(v.currentTime-window.__seekTo)<0.3&&!v.seeking})()", 20000, 'B 拖动到指定位置')
  out('B 流视频 duration: ' + await B.evalJs("String(document.querySelector('#viewerBody video')?.duration)"))
  // 对照：同一文件用本地 blob 地址拖动
  out('A 本地 blob 对照: ' + await A.evalJs(`(async()=>{const v=document.createElement('video');v.muted=true;v.src=URL.createObjectURL(window.__vid);
    await new Promise(r=>v.onloadedmetadata=r);const d=String(v.duration);v.currentTime=3;
    const ok=await Promise.race([new Promise(r=>v.onseeked=()=>r(true)),new Promise(r=>setTimeout(()=>r(false),8000))]);
    return 'duration='+d+' seeked='+ok+' time='+v.currentTime.toFixed(2)})()`))
  out('B 播放时卡片是否在整段接收: ' + await B.evalJs("[...document.querySelectorAll('.prog-text')].map(t=>t.textContent).filter(Boolean).join('|')||'否'"))
  out('B 视频状态: ' + await B.evalJs("(()=>{const v=document.querySelector('#viewerBody video');return v?`readyState=${v.readyState} time=${v.currentTime.toFixed(2)} err=${v.error&&v.error.code}`:'无'})()"))
  await B.evalJs("document.querySelector('#viewerClose').click(),1")
  R.closed = await waitFor(B, "document.querySelector('#viewer').classList.contains('hidden')", 3000, '预览器关闭')
  R.saveIcon = await B.evalJs("!!document.querySelector('#viewerSave svg')")
  R.favicon = await B.evalJs("fetch('icon.svg').then(r=>r.ok)")
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
writeFileSync(OUT + '/ld_e2e_stream_result.txt', log.join('\n'), 'utf8')
process.exit(0)
