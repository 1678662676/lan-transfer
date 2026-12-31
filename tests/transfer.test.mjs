import { OUT, BASE, CDP } from './env.mjs'
// 传输体验：相册卡片、分段下载内容校验、写入默认下载文件夹、断线暂停与自动续传
import { writeFileSync } from 'node:fs'
const URL_ = BASE + '/#r=TR' + Math.random().toString(36).slice(2, 7).toUpperCase()
const out = m => console.log(m)
setTimeout(() => { out('总超时，强制退出'); process.exit(1) }, 240000)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0
const pending = new Map()
const listeners = []
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else for (const l of listeners) l(m) }
const send = (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })
const dialogs = []
// 记录页面创建的 RTCPeerConnection，便于模拟断线
const PC_HOOK = `(()=>{const O=window.RTCPeerConnection;window.__pcs=[];window.RTCPeerConnection=function(...a){const p=new O(...a);window.__pcs.push(p);return p};window.RTCPeerConnection.prototype=O.prototype;Object.setPrototypeOf(window.RTCPeerConnection,O)})()`
async function openPage (label) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') out(`[${label}] console.error: ${m.params.args.map(a => a.value ?? a.description).join(' ').slice(0, 300)}`)
    // 确认框（重复下载、停止发送、移除）自动点「确定」，并记录内容
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push(label + ':' + m.params.message)
      send('Page.handleJavaScriptDialog', { accept: true }, sessionId)
    }
  })
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 860, deviceScaleFactor: 1, mobile: false }, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.addScriptToEvaluateOnNewDocument', { source: PC_HOOK }, sessionId)
  await send('Page.navigate', { url: URL_ }, sessionId)
  const evalJs = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId); return r.result?.result?.value }
  const shot = async f => { const r = await send('Page.captureScreenshot', { format: 'png' }, sessionId); writeFileSync(f, Buffer.from(r.result.data, 'base64')) }
  return { evalJs, shot }
}
async function waitFor (p, e, ms, what) {
  const t = Date.now()
  while (Date.now() - t < ms) { try { if (await p.evalJs(e)) { out(`✔ ${what}（${Date.now() - t} ms）`); return true } } catch {} await sleep(250) }
  out(`✘ ${what} 超时`)
  return false
}
const HASH = `window.__hashBuf=async b=>{const h=await crypto.subtle.digest('SHA-256',b);return b.byteLength+':'+[...new Uint8Array(h)].slice(0,8).map(x=>x.toString(16).padStart(2,'0')).join('')};1`
const R = {}
try {
  const A = await openPage('A')
  const B = await openPage('B')
  await waitFor(A, 'window.__appReady===true', 30000, 'A 初始化')
  await waitFor(B, 'window.__appReady===true', 30000, 'B 初始化')
  await A.evalJs(HASH); await B.evalJs(HASH)
  await B.evalJs(`(()=>{window.__dl=[];HTMLAnchorElement.prototype.click=function(){window.__dl.push({href:this.href,name:this.download})};return 1})()`)
  await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000, 'A 看到 B')

  // 1. 一次发送 3 张图片 → 相册卡片
  await A.evalJs(`(async()=>{const dt=new DataTransfer();for(const [i,c] of ['#e44','#4a4','#48f'].entries()){const cv=document.createElement('canvas');cv.width=400;cv.height=300;const x=cv.getContext('2d');x.fillStyle=c;x.fillRect(0,0,400,300);
    dt.items.add(new File([await new Promise(r=>cv.toBlob(r,'image/png'))],'照片'+(i+1)+'.png',{type:'image/png'}))}
    const inp=document.querySelector('#fileInput');inp.files=dt.files;inp.dispatchEvent(new Event('change'));return 1})()`)
  R.albumA = await waitFor(A, "document.querySelectorAll('.album-card .album-cell').length===3", 10000, 'A 端 3 张图片合并为相册')
  R.albumB = await waitFor(B, "document.querySelectorAll('.album-card .album-cell img:not(.hidden)').length===3", 20000, 'B 端相册显示 3 张缩略图')
  R.albumDesc = await B.evalJs("document.querySelector('.album-card .file-name').textContent==='3 张图片'")
  await B.evalJs("document.querySelectorAll('.album-cell')[1].click(),1")
  R.albumView = await waitFor(B, "document.querySelector('#viewerTitle').textContent==='照片2.png'&&document.querySelector('#viewerBody > img')?.naturalWidth===400", 10000, '点相册第 2 张打开预览')
  await B.evalJs("document.querySelector('#viewerNext').click(),1")
  R.albumNext = await waitFor(B, "document.querySelector('#viewerTitle').textContent==='照片3.png'", 5000, '预览中切到下一张')
  await B.evalJs("document.querySelector('#viewerClose').click(),1")
  await sleep(300)
  await B.shot(OUT + '/ld_album.png')
  await B.evalJs("[...document.querySelectorAll('.album-card button')].find(b=>b.textContent==='全部下载').click(),1")
  R.albumDl = await waitFor(B, "window.__dl.filter(d=>/^照片\\d\\.png$/.test(d.name)).length===3", 20000, '相册「全部下载」下载 3 个文件')

  // 2. 分段下载：6.5 MB 文件内容一致
  await A.evalJs(`(()=>{const b=new Uint8Array(6.5*1024*1024);for(let i=0;i<b.length;i+=65536)crypto.getRandomValues(b.subarray(i,i+65536));window.__big=b;
    const dt=new DataTransfer();dt.items.add(new File([b],'big.bin'));const inp=document.querySelector('#fileInput');inp.files=dt.files;inp.dispatchEvent(new Event('change'));return 1})()`)
  await waitFor(B, "[...document.querySelectorAll('.file-name')].some(n=>n.textContent==='big.bin')", 15000, 'B 看到 big.bin')
  const hA = await A.evalJs('__hashBuf(window.__big)')
  const n0 = await B.evalJs('window.__dl.length')
  await B.evalJs("[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('big.bin')).querySelector('.card-actions button').click(),1")
  await waitFor(B, `window.__dl.length>${n0}`, 30000, 'B 分段下载 big.bin 完成')
  const hB = await B.evalJs(`(async()=>__hashBuf(await (await fetch(window.__dl.at(-1).href)).arrayBuffer()))()`)
  R.chunkHash = hA === hB
  out(`分段下载内容一致: ${R.chunkHash}（${hA}）`)
  R.upProg = await A.evalJs("true") // 发送端进度在下面的慢速传输中检查

  // 3. 设置默认下载文件夹后，下载直接写入该文件夹
  await B.evalJs(`(()=>{window.showDirectoryPicker=async()=>{const r=await navigator.storage.getDirectory();return r.getDirectoryHandle('dl',{create:true})};
    document.querySelector('#fsBtn').click();[...document.querySelectorAll('#fsLocal button')].find(b=>b.textContent.includes('选择')).click();return 1})()`)
  await waitFor(B, "document.querySelector('#fsLocal .fs-addr')?.value==='dl'", 5000, 'B 选择本机文件夹 dl')
  await B.evalJs("[...document.querySelectorAll('#fsLocal button')].find(b=>b.textContent.includes('设为默认')).click();document.querySelector('#fsClose').click();1")
  await sleep(300)
  const n1 = await B.evalJs('window.__dl.length')
  await B.evalJs("[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('big.bin')).querySelector('.card-actions button').click(),1")
  R.toFolder = await waitFor(B, "document.querySelector('#toast').textContent.includes('已保存到「dl」')", 30000, '下载提示「已保存到「dl」」')
  const hDir = await B.evalJs(`(async()=>{const r=await navigator.storage.getDirectory();const d=await r.getDirectoryHandle('dl');return __hashBuf(await (await (await d.getFileHandle('big.bin')).getFile()).arrayBuffer())})()`)
  R.folderHash = hDir === hA
  R.noBrowserDl = (await B.evalJs('window.__dl.length')) === n1
  out(`写入文件夹内容一致: ${R.folderHash}，没有走浏览器下载: ${R.noBrowserDl}`)

  // 4. 断点续传：A 端放慢读取，下载过程中断开连接，重新连上后自动继续
  await A.evalJs(`(()=>{const orig=Blob.prototype.arrayBuffer;Blob.prototype.arrayBuffer=function(){return new Promise(r=>setTimeout(r,120)).then(()=>orig.call(this))};
    const b=new Uint8Array(24*1024*1024);for(let i=0;i<b.length;i+=65536)crypto.getRandomValues(b.subarray(i,i+65536));window.__slow=b;
    const dt=new DataTransfer();dt.items.add(new File([b],'slow.bin'));const inp=document.querySelector('#fileInput');inp.files=dt.files;inp.dispatchEvent(new Event('change'));return 1})()`)
  const hSlow = await A.evalJs('__hashBuf(window.__slow)')
  await waitFor(B, "[...document.querySelectorAll('.file-name')].some(n=>n.textContent==='slow.bin')", 15000, 'B 看到 slow.bin')
  await B.evalJs("[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('slow.bin')).querySelector('.card-actions button').click(),1")
  await waitFor(B, "/接收中 (2|3|4)\\d%/.test([...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('slow.bin'))?.querySelector('.prog-text')?.textContent||'')", 30000, 'B 接收到 20% 以上')
  R.senderProg = await A.evalJs("/正在发送给 \\S+ \\d+%/.test([...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('slow.bin'))?.querySelector('.prog-text')?.textContent||'')")
  out('A 端显示发送进度: ' + R.senderProg)
  await B.evalJs('window.__pcs.forEach(p=>{try{p.close()}catch{}}),1')
  R.paused = await waitFor(B, "/已暂停/.test([...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('slow.bin'))?.querySelector('.prog-text')?.textContent||'')", 30000, '断线后下载显示「已暂停」')
  R.resumed = await waitFor(B, "/已保存到/.test([...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('slow.bin'))?.querySelector('.prog-text')?.textContent||'')", 120000, '重新连上后自动续传并完成')
  const hSlowB = await B.evalJs(`(async()=>{const r=await navigator.storage.getDirectory();const d=await r.getDirectoryHandle('dl');for await(const [n] of d.entries()) if(n.startsWith('slow'))return __hashBuf(await (await (await d.getFileHandle(n)).getFile()).arrayBuffer());return 'missing'})()`)
  R.resumeHash = hSlowB === hSlow
  out(`续传后内容一致: ${R.resumeHash}（A=${hSlow} B=${hSlowB}）`)

  // 5. 多连接并行：大文件下载时额外建立连接，进度显示实时速度，内容一致（A 端读取仍被放慢）
  await A.evalJs(`(()=>{const orig=Blob.prototype.arrayBuffer;Blob.prototype.arrayBuffer=function(){return new Promise(r=>setTimeout(r,180)).then(()=>orig.call(this))};
    const b=new Uint8Array(64*1024*1024);for(let i=0;i<b.length;i+=65536)crypto.getRandomValues(b.subarray(i,i+65536));window.__lane=b;
    const dt=new DataTransfer();dt.items.add(new File([b],'lane.bin'));const inp=document.querySelector('#fileInput');inp.files=dt.files;inp.dispatchEvent(new Event('change'));return 1})()`)
  const hLane = await A.evalJs('__hashBuf(window.__lane)')
  await waitFor(B, "[...document.querySelectorAll('.file-name')].some(n=>n.textContent==='lane.bin')", 15000, 'B 看到 lane.bin')
  await B.evalJs("[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('lane.bin')).querySelector('.card-actions button').click(),1")
  const laneText = "([...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('lane.bin'))?.querySelector('.prog-text')?.textContent||'')"
  R.speedShown = await waitFor(B, `/接收中 \\d+% · [\\d.]+ (KB|MB)\\/s · 剩余 /.test(${laneText})`, 15000, '进度显示实时速度和剩余时间')
  out('进度文字: ' + await B.evalJs(laneText))
  R.titleProg = await B.evalJs("/^⬇ \\d+% · 传输工具$/.test(document.title)")
  R.upNames = await A.evalJs(`/正在发送给 .+ \\d+%/.test(([...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('lane.bin'))?.querySelector('.prog-text')?.textContent||'')) && !!document.querySelector('.prog-stop')`)
  out(`标签标题: ${await B.evalJs('document.title')}，发送方显示设备名并有「停止发送」: ${R.upNames}，屏幕常亮: ${await B.evalJs('window.__wake()')}`)
  // 传输列表：入口显示进度，面板里有这一行
  R.xferChip = await B.evalJs("(()=>{const c=document.querySelector('#xferChip');return !!c&&!c.classList.contains('hidden')&&/⇅ 传输 ⬇ \\d+%/.test(c.textContent)})()")
  await B.evalJs("document.querySelector('#xferChip').click(),1")
  R.xferRow = await waitFor(B, "[...document.querySelectorAll('#xferBody .xfer-row')].some(r=>r.textContent.includes('lane.bin')&&r.querySelector('.xfer-cancel'))", 3000, '传输列表显示下载中的 lane.bin')
  await B.evalJs("document.querySelector('#xferClose').click(),1")
  R.lanesUsed = await waitFor(B, "window.__lanes.stats().pools.some(p=>p.lanes>0)", 20000, '大文件启用多连接并行传输')
  R.laneDone = await waitFor(B, `/已保存到/.test(${laneText})`, 120000, 'lane.bin 下载完成')
  const hLaneB = await B.evalJs(`(async()=>{const r=await navigator.storage.getDirectory();const d=await r.getDirectoryHandle('dl');return __hashBuf(await (await (await d.getFileHandle('lane.bin')).getFile()).arrayBuffer())})()`)
  R.laneHash = hLaneB === hLane
  out(`多连接下载内容一致: ${R.laneHash}，提供方连接数: ${await A.evalJs('JSON.stringify(window.__lanes.stats().served)')}`)

  // 6. 取消下载：下载中点「取消」，进度条收起，文件夹里不留半成品，之后可以重新下载
  const cancelCard = "[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('lane.bin'))"
  const countLane = `(async()=>{const r=await navigator.storage.getDirectory();const d=await r.getDirectoryHandle('dl');let n=0;for await(const [k] of d.entries()) if(k.startsWith('lane'))n++;return n})()`
  const before = await B.evalJs(countLane)
  await B.evalJs(`${cancelCard}.querySelector('.card-actions button').click(),1`)
  R.cancelShown = await waitFor(B, `(()=>{const b=${cancelCard}.querySelector('.prog-cancel');return b&&!b.classList.contains('hidden')&&/接收中/.test(${laneText})})()`, 15000, '下载中显示「取消」按钮')
  await B.evalJs(`${cancelCard}.querySelector('.prog-cancel').click(),1`)
  R.cancelHidden = await waitFor(B, `${cancelCard}.querySelector('.prog').classList.contains('hidden')&&document.querySelector('#toast').textContent.includes('已取消下载')`, 5000, '取消后进度条收起并提示')
  await sleep(1500)
  R.cancelClean = (await B.evalJs(countLane)) === before
  // 还有分段在写入或进度被更新时进度条会重新出现
  R.cancelStopped = await B.evalJs(`${cancelCard}.querySelector('.prog').classList.contains('hidden')`)
  out(`取消后没有残留文件: ${R.cancelClean}，没有继续下载: ${R.cancelStopped}`)
  R.dlMark = await B.evalJs(`${cancelCard}.querySelector('.dl-mark')?.textContent.includes('✓ 已下载')`)
  R.redownloadAsk = dialogs.some(d => d.startsWith('B:') && d.includes('lane.bin') && d.includes('已经下载过'))
  out(`已下载标记: ${R.dlMark}，重复下载先确认: ${R.redownloadAsk}`)
  await B.evalJs(`${cancelCard}.querySelector('.card-actions button').click(),1`)
  R.redownload = await waitFor(B, `/已保存到/.test(${laneText})`, 120000, '取消后可以重新下载')

  // 7. 预览没加载完就关闭：停止只为预览发起的下载
  const addFile = (name, mb) => A.evalJs(`(()=>{const b=new Uint8Array(${mb}*1024*1024);for(let i=0;i<b.length;i+=65536)crypto.getRandomValues(b.subarray(i,i+65536));
    const dt=new DataTransfer();dt.items.add(new File([b],'${name}'));const inp=document.querySelector('#fileInput');inp.files=dt.files;inp.dispatchEvent(new Event('change'));return 1})()`)
  const cardOf = name => `[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('${name}'))`
  const textOf = name => `(${cardOf(name)}?.querySelector('.prog-text')?.textContent||'')`
  await addFile('pv.txt', 40)
  await waitFor(B, `!!${cardOf('pv.txt')}`, 15000, 'B 看到 pv.txt')
  await B.evalJs(`${cardOf('pv.txt')}.querySelector('.thumb').click(),1`)
  await waitFor(B, `/接收中/.test(${textOf('pv.txt')})`, 10000, '预览开始加载 pv.txt')
  await B.evalJs("document.querySelector('#viewerClose').click(),1")
  R.previewStop = await waitFor(B, `${cardOf('pv.txt')}.querySelector('.prog').classList.contains('hidden')`, 3000, '关闭预览后停止下载')
  await sleep(1500)
  R.previewStopped = await B.evalJs(`${cardOf('pv.txt')}.querySelector('.prog').classList.contains('hidden')`)

  // 8. 发送方停止给某台设备发送：接收方下载结束并说明原因
  await addFile('stop.bin', 48)
  await waitFor(B, `!!${cardOf('stop.bin')}`, 15000, 'B 看到 stop.bin')
  await B.evalJs(`${cardOf('stop.bin')}.querySelector('.card-actions button').click(),1`)
  await waitFor(A, `!!${cardOf('stop.bin')}?.querySelector('.prog-stop')`, 15000, 'A 显示「停止发送」')
  await A.evalJs(`${cardOf('stop.bin')}.querySelector('.prog-stop').click(),1`)
  R.stopped = await waitFor(B, `/对方已停止发送/.test(${textOf('stop.bin')})||document.querySelector('#toast').textContent.includes('对方已停止发送')`, 20000, 'B 显示「对方已停止发送」')
  R.stopAsk = dialogs.some(d => d.startsWith('A:') && d.includes('停止给'))

  // 9. 分段多次失败：保留进度，点「重试」从断点继续
  await addFile('fail.bin', 24)
  await waitFor(B, `!!${cardOf('fail.bin')}`, 15000, 'B 看到 fail.bin')
  await B.evalJs(`${cardOf('fail.bin')}.querySelector('.card-actions button').click(),1`)
  await waitFor(B, `/接收中 [1-9]\\d?%/.test(${textOf('fail.bin')})`, 20000, 'fail.bin 开始接收')
  await A.evalJs("(()=>{window.__ab=Blob.prototype.arrayBuffer;Blob.prototype.arrayBuffer=function(){return Promise.reject(new Error('磁盘读取失败'))};return 1})()")
  R.failed = await waitFor(B, `/下载中断 \\d+%/.test(${textOf('fail.bin')})&&!!${cardOf('fail.bin')}.querySelector('.prog-retry')`, 40000, '多次失败后显示「下载中断」和「重试」')
  out('中断时: ' + await B.evalJs(textOf('fail.bin')))
  await A.evalJs('(()=>{Blob.prototype.arrayBuffer=window.__ab;return 1})()')
  await B.evalJs(`${cardOf('fail.bin')}.querySelector('.prog-retry').click(),1`)
  R.retried = await waitFor(B, `/已保存到/.test(${textOf('fail.bin')})`, 60000, '重试后从断点继续并完成')

  // 10. 多选：A 选中自己的 pv.txt 批量移除；B 选中两个文件，按钮显示数量
  await B.evalJs("document.querySelector('#selectChip').click(),1")
  await B.evalJs(`${cardOf('pv.txt')}.click();${cardOf('stop.bin')}.click();1`)
  R.selectB = await B.evalJs("document.querySelector('#selectCount').textContent==='已选 2 个'&&document.querySelector('#selectDlBtn').textContent==='下载（2）'&&document.querySelectorAll('#feed .file-item.selected').length===2&&document.querySelector('.composer').offsetParent===null")
  await B.evalJs("document.querySelector('#selectDoneBtn').click(),1")
  R.selectExit = await B.evalJs("!document.body.classList.contains('selecting')&&!document.querySelectorAll('#feed .file-item.selected').length")
  await A.evalJs("document.querySelector('#selectChip').click(),1")
  await A.evalJs(`${cardOf('pv.txt')}.click();document.querySelector('#selectRmBtn').click();1`)
  R.selectRemove = await waitFor(B, `!${cardOf('pv.txt')}`, 15000, 'A 多选移除后 B 不再看到 pv.txt')
  out(`多选：B 选中 2 个 ${R.selectB}，退出 ${R.selectExit}，对话框: ${dialogs.length} 次`)
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
process.exit(0)
