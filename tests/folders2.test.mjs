import { OUT, BASE, CDP } from './env.mjs'
// 文件夹互访 v2 端到端测试：预览、地址栏、重名处理、拖放、记住文件夹、排序筛选、快捷键
import { writeFileSync, appendFileSync } from 'node:fs'
const TMP = OUT
const ROOM = 'F4' + Math.random().toString(36).slice(2, 7).toUpperCase()
const URL_ = BASE + '/#r=' + ROOM
const PROG = TMP + '/ld_e2e_fs4_progress.txt'
writeFileSync(PROG, '开始\n', 'utf8')
const out = m => { console.log(m); appendFileSync(PROG, m + '\n', 'utf8') }
setTimeout(() => { out('总超时，强制退出'); process.exit(1) }, 300000)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0
const pending = new Map()
const listeners = []
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else for (const l of listeners) l(m) }
const send = (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })

const HELPERS = `(()=>{
  const root=()=>navigator.storage.getDirectory();
  const dirOf=async(p)=>{let d=await root();for(const s of p)d=await d.getDirectoryHandle(s,{create:true});return d};
  window.__write=async(p,data)=>{const d=await dirOf(p.slice(0,-1));const w=await (await d.getFileHandle(p.at(-1),{create:true})).createWritable();await w.write(data);await w.close()};
  window.__read=async(p)=>{try{let d=await root();for(const s of p.slice(0,-1))d=await d.getDirectoryHandle(s);return await (await (await d.getFileHandle(p.at(-1))).getFile()).text()}catch{return 'missing'}};
  window.__hash=async(p)=>{try{let d=await root();for(const s of p.slice(0,-1))d=await d.getDirectoryHandle(s);const f=await (await d.getFileHandle(p.at(-1))).getFile();
    const h=await crypto.subtle.digest('SHA-256',await f.arrayBuffer());return f.size+':'+[...new Uint8Array(h)].slice(0,8).map(b=>b.toString(16).padStart(2,'0')).join('')}catch(e){return 'missing'}};
  window.__ls=async(p)=>{try{let d=await root();for(const s of p)d=await d.getDirectoryHandle(s);const o=[];for await(const [n,h] of d.entries())o.push(n+(h.kind==='directory'?'/':''));return o.sort().join(',')}catch{return 'missing'}};
  window.showDirectoryPicker=async()=>dirOf([window.__pickNext]);
  window.__btn=(t,scope='#fsView')=>{const b=[...document.querySelectorAll(scope+' button')].find(b=>b.textContent.includes(t)&&!b.disabled);if(!b)return false;b.click();return true};
  window.__btnState=(t,scope='#fsView')=>{const b=[...document.querySelectorAll(scope+' button')].find(b=>b.textContent.includes(t));return b?(b.disabled?'disabled':'enabled'):'none'};
  window.__rowEl=(sec,name)=>[...document.querySelectorAll(sec+' .fs-row[data-name]')].find(r=>r.dataset.name===name);
  window.__dbl=(sec,name)=>{const r=__rowEl(sec,name);if(!r)return false;r.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));return true};
  window.__click=(sec,name,opt={})=>{const r=__rowEl(sec,name);if(!r)return false;r.dispatchEvent(new MouseEvent('click',{bubbles:true,...opt}));return true};
  window.__names=(sec)=>[...document.querySelectorAll(sec+' .fs-row[data-name]')].map(r=>r.dataset.name).join(',');
  window.__sel=(sec)=>[...document.querySelectorAll(sec+' .fs-row.sel')].map(r=>r.dataset.name).join(',');
  window.__chip=(t)=>{const c=[...document.querySelectorAll('#fsRemote .fs-chip')].find(c=>c.textContent.includes(t));if(!c)return false;c.click();return true};
  window.__tasks=()=>[...document.querySelectorAll('#fsTasks .fs-task')].map(t=>t.className.replace('fs-task ','')+':'+t.querySelector('.fs-task-info').textContent);
  window.__openTasks=()=>{if(!document.querySelector('#fsTasks.open'))document.querySelector('#fsTasks .fs-tasks-head')?.click();return 1};
  window.__addr=(sec,v)=>{const a=document.querySelector(sec+' .fs-addr');a.value=v;a.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));return 1};
  window.__dropInternal=(fromSec,toSec,onDir)=>{const dt=new DataTransfer();dt.setData('application/x-ld-fs',fromSec);const t=onDir?__rowEl('#'+toSec,onDir):document.querySelector('#'+toSec+' .fs-table');
    t.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return 1};
  window.__dropFiles=(toSec,files)=>{const dt=new DataTransfer();for(const [n,c] of files)dt.items.add(new File([c],n));document.querySelector('#'+toSec+' .fs-table').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return 1};
  return 1})()`

async function openPage (label, mobile = false) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') out(`[${label}] console.error: ${m.params.args.map(a => a.value ?? a.description).join(' ').slice(0, 300)}`)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'warning') {
      const t = m.params.args.map(a => a.value ?? a.description ?? JSON.stringify(a.preview?.properties)).join(' ')
      if (/stream|sw|分段/.test(t)) out(`[${label}] console.warn: ${t.slice(0, 400)}`)
    }
  })
  if (mobile) {
    await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0 Mobile Safari/537.36' }, sessionId)
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId)
  } else {
    await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 820, deviceScaleFactor: 1, mobile: false }, sessionId)
  }
  // 刷新时页面会弹「确定离开」确认（共享中或有任务），测试里自动确认
  listeners.push(m => {
    if (m.sessionId === sessionId && m.method === 'Page.javascriptDialogOpening') {
      out(`[${label}] 自动确认对话框: ${m.params.type}`)
      send('Page.handleJavaScriptDialog', { accept: true }, sessionId)
    }
  })
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url: URL_ }, sessionId)
  const evalJs = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId); return r.result?.result?.value }
  const shot = async f => { const r = await send('Page.captureScreenshot', { format: 'png' }, sessionId); writeFileSync(f, Buffer.from(r.result.data, 'base64')) }
  const reload = async () => { await send('Page.reload', { ignoreCache: true }, sessionId) }
  const key = async (k, mods = 0) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code: k.length === 1 ? 'Key' + k.toUpperCase() : k, modifiers: mods, windowsVirtualKeyCode: k === 'Backspace' ? 8 : k.toUpperCase().charCodeAt(0) }, sessionId)
  }
  return { evalJs, shot, reload, key }
}
async function waitFor (p, e, ms, what) {
  const t = Date.now()
  while (Date.now() - t < ms) { try { if (await p.evalJs(e)) { out(`✔ ${what}（${Date.now() - t} ms）`); return true } } catch {} await sleep(300) }
  out(`✘ ${what} 超时`)
  return false
}
const waitTask = async (p, what) => (await sleep(500), waitFor(p, "(()=>{__openTasks();const t=window.__tasks();return t.length>0&&/^(done|error|cancelled)/.test(t[0])})()", 60000, what))
const closeViewer = p => p.evalJs("document.querySelector('#viewerClose').click(),1")
const R = {}

try {
  const A = await openPage('A')
  const B = await openPage('B')
  const C = await openPage('C')
  for (const [p, n] of [[A, 'A'], [B, 'B'], [C, 'C']]) { await waitFor(p, 'window.__appReady===true', 30000, n + ' 初始化'); await p.evalJs(HELPERS) }
  await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=2", 60000, 'A 看到 B 和 C')

  await A.evalJs(`(async()=>{const big=new Uint8Array(3.5*1024*1024);for(let i=0;i<big.length;i+=65536)crypto.getRandomValues(big.subarray(i,i+65536));
    await __write(['share1','a.txt'],'hello 你好');await __write(['share1','sub','b.bin'],big);await __write(['share1','sub','deep','c.txt'],'深层文件');
    await __write(['share2','x.txt'],'xx');return 1})()`)
  await A.evalJs("document.querySelector('#fsBtn').click();document.querySelector('#fsSharesBtn').click();window.__pickNext='share1';__btn('＋ 共享文件夹')")
  await waitFor(A, "document.querySelectorAll('#fsShares .fs-share').length===1", 5000, 'A 共享 share1（只读）')
  await A.evalJs("window.__pickNext='share2';__btn('＋ 共享文件夹')")
  await waitFor(A, "document.querySelectorAll('#fsShares .fs-share').length===2", 5000, 'A 再共享 share2')
  await A.evalJs("[...document.querySelectorAll('#fsShares .fs-share')].find(r=>r.textContent.includes('share2')).querySelector('.fs-seg-btn.rw').click();1")
  R.two = await waitFor(A, "[...document.querySelectorAll('#fsShares .fs-share')].find(r=>r.textContent.includes('share2')).querySelector('.fs-seg-btn.on').textContent==='可读写'", 5000, 'share2 切换为可读写')

  // 只读共享：没有新建、上传按钮；拖入被拒绝
  await B.evalJs("document.querySelector('#fsBtn').click();1")
  await waitFor(B, "document.querySelectorAll('#fsRemote .fs-chip').length===2", 15000, 'B 看到 2 个共享标签')
  await B.evalJs("__chip('share1')")
  R.roList = await waitFor(B, "__names('#fsRemote')==='sub,a.txt'", 10000, 'B 浏览只读 share1')
  R.roNoBtns = await B.evalJs("![...document.querySelectorAll('#fsRemote button')].some(b=>/新建文件夹|上传到当前目录/.test(b.title))&&document.querySelector('#fsRemote .fs-mode-tag').textContent==='只读'")
  out('只读：无新建/上传按钮且标记只读: ' + R.roNoBtns)
  await B.evalJs("window.__pickNext='dl';__btn('选择文件夹','#fsLocal')")
  await waitFor(B, "document.querySelector('#fsLocal .fs-addr')?.value==='dl'", 5000, 'B 选择本机文件夹 dl')
  R.roMidDisabled = await B.evalJs("(()=>{__write(['dl','t.txt'],'t');return 1})()").then(() => sleep(300)).then(() => B.evalJs("__btn('⟳','#fsLocal')")).then(() => sleep(500)).then(() => B.evalJs("__click('#fsLocal','t.txt');document.querySelector('#fsMid button').disabled"))
  out('只读共享时中间「上传 →」按钮禁用: ' + R.roMidDisabled)
  const nBefore = await B.evalJs('__tasks().length')
  await B.evalJs("__dropInternal('local','fsRemote')")
  await sleep(500)
  R.roDrop = (await B.evalJs('__tasks().length')) === nBefore && (await B.evalJs("document.querySelector('#toast').textContent")).includes('只读')
  out('只读共享拖入被拒绝并提示: ' + R.roDrop)

  // 下载 a.txt 和整个 sub（含 3.5 MB 文件与深层目录）到本机，校验哈希
  await B.evalJs("__click('#fsRemote','sub');__click('#fsRemote','a.txt',{ctrlKey:true});document.querySelector('#fsMid button:nth-child(2)').click();1")
  await waitTask(B, '下载 a.txt 和 sub')
  const hA = await A.evalJs("Promise.all([__hash(['share1','a.txt']),__hash(['share1','sub','b.bin']),__hash(['share1','sub','deep','c.txt'])])")
  const hB = await B.evalJs("Promise.all([__hash(['dl','a.txt']),__hash(['dl','sub','b.bin']),__hash(['dl','sub','deep','c.txt'])])")
  R.dlHash = JSON.stringify(hA) === JSON.stringify(hB)
  out(`下载内容一致: ${R.dlHash}  A=${hA}`)

  // C 没选本机文件夹：下载整个 sub 打包为 ZIP；单个文件直接下载
  await C.evalJs(`(()=>{window.__dl=[];HTMLAnchorElement.prototype.click=function(){window.__dl.push({href:this.href,name:this.download})};return 1})()`)
  await C.evalJs("document.querySelector('#fsBtn').click();1")
  await waitFor(C, "document.querySelectorAll('#fsRemote .fs-chip').length===2", 15000, 'C 看到共享')
  await C.evalJs("__chip('share1')")
  await waitFor(C, "__names('#fsRemote')==='sub,a.txt'", 10000, 'C 浏览 share1')
  R.cMidLabel = await C.evalJs("document.querySelector('#fsMid button:nth-child(2)').textContent")
  out('C 中间下载按钮: ' + R.cMidLabel)
  await C.evalJs("__click('#fsRemote','sub');document.querySelector('#fsMid button:nth-child(2)').click();1")
  await waitFor(C, 'window.__dl.length>=1', 30000, 'C 触发 ZIP 下载')
  const zip = await C.evalJs(`(async()=>{const d=window.__dl[0];const b=new Uint8Array(await (await fetch(d.href)).arrayBuffer());
    const v=new DataView(b.buffer);const eo=b.length-22;const n=v.getUint16(eo+10,true);let p=v.getUint32(eo+16,true);const names=[];
    for(let i=0;i<n;i++){const nl=v.getUint16(p+28,true);names.push(new TextDecoder().decode(b.subarray(p+46,p+46+nl))+'='+v.getUint32(p+24,true));p+=46+nl}
    return {name:d.name,sig:v.getUint32(0,true)===0x04034b50,names}})()`)
  out('ZIP: ' + JSON.stringify(zip))
  R.zip = zip.sig && zip.name === 'sub.zip' && zip.names.includes('sub/b.bin=3670016') && zip.names.includes('sub/deep/c.txt=12')
  await C.evalJs("__rowEl('#fsRemote','a.txt').querySelector('.fs-acts button:last-child').click();1")
  await waitFor(C, 'window.__dl.length>=2', 15000, 'C 点行尾 ⬇ 单个文件直接下载')
  R.single = await C.evalJs("window.__dl[1].name==='a.txt'")

  // A 把 share2 改为只读：B 的标记同步；A 停止 share1：C 的右栏清空
  await B.evalJs("__chip('share2')")
  await waitFor(B, "document.querySelector('#fsRemote .fs-mode-tag')?.textContent==='可读写'", 8000, 'B 打开可读写的 share2')
  await A.evalJs("[...document.querySelectorAll('#fsShares .fs-share')].find(r=>r.textContent.includes('share2')).querySelector('.fs-seg-btn:not(.rw)').click(),1")
  R.toRO = await waitFor(B, "document.querySelector('#fsRemote .fs-mode-tag')?.textContent==='只读'", 8000, 'A 改为只读后 B 同步显示只读')
  await A.evalJs("[...document.querySelectorAll('#fsShares .fs-share')].find(r=>r.textContent.includes('share1')).querySelector('.btn.danger').click(),1")
  R.stop = await waitFor(C, "!document.querySelector('#fsRemote .fs-table')&&![...document.querySelectorAll('#fsRemote .fs-chip')].some(c=>c.textContent.includes('share1'))", 8000, 'A 停止 share1 后 C 的右栏清空')

  // 手机 M：模拟不支持文件夹的浏览器（调用立刻取消）→ 隐藏「本机」标签，改用「共享选中的文件」
  const M = await openPage('M', true)
  await waitFor(M, 'window.__appReady===true', 30000, 'M 初始化')
  await M.evalJs(HELPERS)
  await M.evalJs("window.showDirectoryPicker=async()=>{const e=new Error('a');e.name='AbortError';throw e};document.querySelector('#fsBtn').click();document.querySelector('#fsTabs [data-tab=shares]').click();__btn('＋ 共享文件夹');1")
  R.mHideLocal = await waitFor(M, "document.querySelector('#fsTabs [data-tab=local]').classList.contains('hidden')&&[...document.querySelectorAll('#fsShares button')].some(b=>b.textContent.includes('共享选中的文件'))", 5000, 'M 判定不支持后隐藏「本机」标签，保留选文件共享')
  await M.evalJs(`(()=>{const big=new Uint8Array(1.5*1024*1024);crypto.getRandomValues(big.subarray(0,65536));window.__big=big;const dt=new DataTransfer();
    dt.items.add(new File([big],'photo.jpg',{type:'image/jpeg'}));dt.items.add(new File(['备注'],'备注.txt'));const i=document.querySelector('#fsShareFiles');i.files=dt.files;i.dispatchEvent(new Event('change'));return 1})()`)
  await waitFor(B, "[...document.querySelectorAll('#fsRemote .fs-chip')].some(c=>c.textContent.includes('选中的文件'))", 15000, 'B 看到 M 共享的「选中的文件」')
  await B.evalJs("__chip('选中的文件')")
  await waitFor(B, "__names('#fsRemote').includes('photo.jpg')", 10000, 'B 浏览 M 的文件')
  await B.evalJs("__rowEl('#fsRemote','photo.jpg').querySelector('.fs-acts button:last-child').click();1")
  await waitTask(B, 'B 下载 M 的 photo.jpg 到本机')
  const mh = await M.evalJs("crypto.subtle.digest('SHA-256',window.__big).then(h=>[...new Uint8Array(h)].slice(0,8).map(b=>b.toString(16).padStart(2,'0')).join(''))")
  R.memHash = (await B.evalJs("__hash(['dl','photo.jpg'])")) === `${1.5 * 1024 * 1024}:${mh}`
  out('手机共享的文件下载内容一致: ' + R.memHash)
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
process.exit(0)
