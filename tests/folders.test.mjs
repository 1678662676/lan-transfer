import { OUT, BASE, CDP } from './env.mjs'
// 文件夹互访 v2 端到端测试：预览、地址栏、重名处理、拖放、记住文件夹、排序筛选、快捷键
import { writeFileSync, appendFileSync } from 'node:fs'
const TMP = OUT
const ROOM = 'F3' + Math.random().toString(36).slice(2, 7).toUpperCase()
const URL_ = BASE + '/#r=' + ROOM
const PROG = TMP + '/ld_e2e_fs3_progress.txt'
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
  await waitFor(A, 'window.__appReady===true', 30000, 'A 初始化')
  await waitFor(B, 'window.__appReady===true', 30000, 'B 初始化')
  await A.evalJs(HELPERS); await B.evalJs(HELPERS)
  await waitFor(A, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000, 'A 看到 B')

  // A 准备可读写共享 share2：文本、图片、视频、子目录
  await A.evalJs(`(async()=>{
    await __write(['share2','note.txt'],'原始内容 OLD');await __write(['share2','sub','in.txt'],'in');
    const c=document.createElement('canvas');c.width=640;c.height=480;const x=c.getContext('2d');x.fillStyle='#3b82f6';x.fillRect(0,0,640,480);
    await __write(['share2','pic.png'],await new Promise(r=>c.toBlob(r,'image/png')));
    const s=c.captureStream(30);const rec=new MediaRecorder(s,{mimeType:'video/webm',videoBitsPerSecond:4000000});const parts=[];rec.ondataavailable=e=>parts.push(e.data);
    let n=0;const t=setInterval(()=>{n++;x.fillStyle='hsl('+(n*9%360)+',80%,50%)';x.fillRect(0,0,640,480)},33);rec.start(300);await new Promise(r=>setTimeout(r,2500));rec.stop();clearInterval(t);await new Promise(r=>rec.onstop=r);
    await __write(['share2','clip.webm'],new Blob(parts,{type:'video/webm'}));return 1})()`)
  await A.evalJs("document.querySelector('#fsBtn').click();document.querySelector('#fsSharesBtn').click();window.__pickNext='share2';__btn('＋ 共享文件夹')")
  await waitFor(A, "document.querySelectorAll('#fsShares .fs-share').length===1", 5000, 'A 从顶栏下拉面板添加共享（默认只读）')
  R.segDefault = await A.evalJs("document.querySelector('#fsShares .fs-seg-btn.on').textContent==='只读'")
  await A.evalJs("[...document.querySelectorAll('#fsShares .fs-seg-btn')].find(b=>b.textContent==='可读写').click();1")
  R.share = await waitFor(A, "document.querySelector('#fsShares .fs-seg-btn.on')?.textContent==='可读写'", 5000, 'A 点分段开关切换为可读写（高亮跟随）')
  await A.evalJs("window.__pickNext='share2';__btn('＋ 共享文件夹')")
  R.dupFlash = await waitFor(A, "!!document.querySelector('#fsShares .fs-share.flash')&&document.querySelector('#toast').textContent.includes('已在共享中')", 3000, '重复选同一文件夹：提示并闪烁已有行')
  await sleep(400)
  await A.shot(TMP + '/ld_fs5_shares.png')
  R.sharesBtn = await A.evalJs("document.querySelector('#fsSharesBtn').textContent.includes('（1')")

  // 主界面设备条的「📁 文件夹」入口显示数量
  R.peerChip = await waitFor(B, "[...document.querySelectorAll('#peerBar .peer.folders')].some(c=>c.textContent.includes('文件夹 1'))", 15000, 'B 设备条出现「📁 文件夹 1」')
  await B.evalJs("document.querySelector('#peerBar .peer.folders').click(),1")
  await B.evalJs("__chip('share2')")
  R.list = await waitFor(B, "__names('#fsRemote')==='sub,clip.webm,note.txt,pic.png'", 10000, 'B 列出共享（文件夹在前，按名称排序）')

  // 预览：文本、图片、视频（边下边播）
  await B.evalJs("__dbl('#fsRemote','note.txt')")
  R.pvText = await waitFor(B, "(document.querySelector('#viewerBody pre')||{}).textContent==='原始内容 OLD'", 10000, '双击预览文本')
  await closeViewer(B)
  await B.evalJs("__dbl('#fsRemote','pic.png')")
  R.pvImg = await waitFor(B, "(()=>{const i=document.querySelector('#viewerBody > img');return !!i&&i.complete&&i.naturalWidth===640})()", 10000, '双击预览图片（640 宽）')
  await closeViewer(B)
  await B.evalJs("__rowEl('#fsRemote','clip.webm').querySelector('.fs-acts button').click(),1")
  R.pvVideo = await waitFor(B, "(()=>{const v=document.querySelector('#viewerBody video');return !!v&&v.src.includes('__stream__')&&v.readyState>=2})()", 15000, '点 👁 预览视频（边下边播）')
  out('视频状态: ' + await B.evalJs("(()=>{const v=document.querySelector('#viewerBody video');return v?`src=${v.src.slice(0,60)} readyState=${v.readyState} err=${v.error&&v.error.code} sw=${!!navigator.serviceWorker.controller}`:'无 video：'+document.querySelector('#viewerBody').textContent.slice(0,80)})()"))
  await sleep(500)
  await B.shot(TMP + '/ld_fs3_video.png')
  await closeViewer(B)
  await sleep(300)

  // 排序与筛选
  await B.evalJs("[...document.querySelectorAll('#fsRemote .fs-col')].find(c=>c.textContent.startsWith('大小')).click(),1")
  out('按大小升序: ' + await B.evalJs("__names('#fsRemote')"))
  await B.evalJs("[...document.querySelectorAll('#fsRemote .fs-col')].find(c=>c.textContent.startsWith('大小')).click(),1")
  out('按大小降序: ' + await B.evalJs("__names('#fsRemote')"))
  R.sort = (await B.evalJs("__names('#fsRemote')")).startsWith('sub,clip.webm')
  await B.evalJs("(()=>{const f=document.querySelector('#fsRemote .fs-filter');f.value='pic';f.dispatchEvent(new Event('input'));return 1})()")
  R.filter = await waitFor(B, "__names('#fsRemote')==='pic.png'&&document.activeElement!==null", 3000, '筛选只显示 pic.png')
  await B.evalJs("(()=>{const f=document.querySelector('#fsRemote .fs-filter');f.value='';f.dispatchEvent(new Event('input'));return 1})()")

  // 地址栏：直接输入子路径；不存在时确认新建多级目录（反斜杠也可以）
  await B.evalJs("__addr('#fsRemote','share2/sub')")
  R.addr = await waitFor(B, "__names('#fsRemote')==='in.txt'&&document.querySelector('#fsRemote .fs-addr').value==='share2/sub'", 8000, '地址栏输入 share2/sub 跳转')
  await B.evalJs("window.confirm=()=>true;__addr('#fsRemote','share2\\\\新建\\\\第二层')")
  R.addrMk = await waitFor(B, "document.querySelector('#fsRemote .fs-addr').value==='share2/新建/第二层'", 8000, '输入不存在的多级路径 → 确认后逐级新建并跳转')
  out('A 端 share2/新建: ' + await A.evalJs("__ls(['share2','新建'])"))
  await B.evalJs("__addr('#fsRemote','share2')")
  await waitFor(B, "__names('#fsRemote').includes('note.txt')", 8000, '回到根目录')

  // 本机文件夹：选择并设为默认
  await B.evalJs("window.__pickNext='dl';__btn('选择文件夹','#fsLocal')")
  await waitFor(B, "document.querySelector('#fsLocal .fs-addr')?.value==='dl'", 5000, 'B 选择本机文件夹 dl')
  await B.evalJs("__btn('设为默认','#fsLocal')")
  R.default = await waitFor(B, "__btnState('默认下载位置','#fsLocal')==='enabled'", 3000, '设为默认下载位置')

  // 重名处理：第一次正常下载 → 跳过 → 覆盖（二次确认）→ 改名
  await B.evalJs("__click('#fsRemote','note.txt');document.querySelector('#fsMid button:nth-child(2)').click();1")
  await waitTask(B, '下载 note.txt')
  R.dl1 = (await B.evalJs("__read(['dl','note.txt'])")) === '原始内容 OLD'
  const dlAgain = async (action) => {
    await B.evalJs("__click('#fsRemote','note.txt');document.querySelector('#fsMid button:nth-child(2)').click();1")
    const ok = await waitFor(B, "!!document.querySelector('.fs-modal')", 8000, `重名弹出对话框（${action}）`)
    await B.evalJs(`window.confirm=()=>{window.__confirmed=(window.__confirmed||0)+1;return true};[...document.querySelectorAll('.fs-modal button')].find(b=>b.textContent.includes('${action}')).click();1`)
    await waitTask(B, `重名选择「${action}」后任务结束`)
    return ok
  }
  R.cSkip = await dlAgain('跳过')
  out('跳过后任务信息: ' + (await B.evalJs('__tasks()'))[0])
  R.skipKeep = (await B.evalJs("__ls(['dl'])")) === 'note.txt'
  await A.evalJs("__write(['share2','note.txt'],'对方改过 NEW')")
  R.cOver = await dlAgain('覆盖')
  R.overConfirm = (await B.evalJs('window.__confirmed')) === 1
  R.overContent = (await B.evalJs("__read(['dl','note.txt'])")) === '对方改过 NEW'
  out(`覆盖：二次确认 ${R.overConfirm}，本机内容已更新 ${R.overContent}，目录 ${await B.evalJs("__ls(['dl'])")}`)
  R.cRename = await dlAgain('改名')
  R.renameFile = (await B.evalJs("__ls(['dl'])")) === 'note (1).txt,note.txt'
  out('改名后本机目录: ' + await B.evalJs("__ls(['dl'])"))

  // 上传覆盖：本机 up.txt 先上传，再修改后上传 → 对方可读写共享被覆盖
  await B.evalJs("__write(['dl','up.txt'],'B 第一版')")
  await B.evalJs("__btn('⟳','#fsLocal')")
  await waitFor(B, "__names('#fsLocal').includes('up.txt')", 5000, 'B 本机栏刷新出 up.txt')
  await B.evalJs("__click('#fsLocal','up.txt');document.querySelector('#fsMid button:nth-child(1)').click();1")
  await waitTask(B, '上传 up.txt')
  await B.evalJs("__write(['dl','up.txt'],'B 第二版')")
  await B.evalJs("__click('#fsLocal','up.txt');document.querySelector('#fsMid button:nth-child(1)').click();1")
  await waitFor(B, "!!document.querySelector('.fs-modal')", 8000, '上传重名弹出对话框')
  await B.evalJs("window.confirm=()=>true;[...document.querySelectorAll('.fs-modal button')].find(b=>b.textContent.includes('覆盖')).click();1")
  await waitTask(B, '上传覆盖完成')
  R.upOver = (await A.evalJs("__read(['share2','up.txt'])")) === 'B 第二版'
  R.upOverNoDup = !(await A.evalJs("__ls(['share2'])")).includes('up (1)')
  out(`对方 up.txt 已覆盖为第二版: ${R.upOver}，没有多出副本: ${R.upOverNoDup}`)
  R.overLog = await waitFor(A, "document.querySelector('#fsShares .fs-log')?.textContent.includes('覆盖了')", 5000, 'A 共享日志记录"覆盖了"')

  // 拖放：系统文件拖入右栏；左栏选中项拖到右栏的子文件夹上；右栏选中项拖到左栏
  await B.evalJs("__dropFiles('fsRemote',[['拖入1.txt','D1'],['拖入2.txt','D2'],['拖入3.txt','D3'],['拖入4.txt','D4']])")
  await waitTask(B, '拖入 4 个文件上传')
  R.dropExt = (await A.evalJs("Promise.all(['拖入1.txt','拖入4.txt'].map(n=>__read(['share2',n])))")).join() === 'D1,D4'
  await B.evalJs("__click('#fsLocal','up.txt');__dropInternal('local','fsRemote','sub')")
  await waitTask(B, '把本机 up.txt 拖到对方 sub 文件夹上')
  R.dropToDir = (await A.evalJs("__read(['share2','sub','up.txt'])")) === 'B 第二版'
  await B.evalJs("__click('#fsRemote','pic.png');__dropInternal('remote','fsLocal')")
  await waitTask(B, '把对方 pic.png 拖到本机栏')
  R.dropToLocal = (await B.evalJs("__hash(['dl','pic.png'])")) === (await A.evalJs("__hash(['share2','pic.png'])"))
  out(`拖放：系统文件上传 ${R.dropExt}，拖到子文件夹 ${R.dropToDir}，拖到本机 ${R.dropToLocal}`)

  // 多选与快捷键：Shift 区间选、Ctrl+A、Backspace 返回上一级
  await B.evalJs("document.querySelector('#fsRemote').dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));__click('#fsRemote','clip.webm');__click('#fsRemote','pic.png',{shiftKey:true});1")
  // 当前按大小降序（sub, clip.webm, pic.png, note.txt），从 clip.webm 到 pic.png 的区间就是这两项
  R.shift = (await B.evalJs("__sel('#fsRemote')")) === 'clip.webm,pic.png'
  out('Shift 区间选中: ' + await B.evalJs("__sel('#fsRemote')"))
  await B.key('a', 2)
  R.ctrlA = await waitFor(B, "__sel('#fsRemote').split(',').length===__names('#fsRemote').split(',').length", 3000, 'Ctrl+A 全选')
  await B.evalJs("__dbl('#fsRemote','sub')")
  await waitFor(B, "document.querySelector('#fsRemote .fs-addr').value==='share2/sub'", 5000, '双击进入 sub')
  await B.evalJs("document.activeElement?.blur?.();1")
  await B.key('Backspace')
  R.backspace = await waitFor(B, "document.querySelector('#fsRemote .fs-addr').value==='share2'", 5000, 'Backspace 返回上一级')
  await B.evalJs("__openTasks();1")
  await sleep(400)
  await B.shot(TMP + '/ld_fs3_desktop.png')

  // 记住文件夹：B 刷新后默认本机文件夹自动恢复；A 刷新后共享自动恢复（已有授权时无需确认）
  await B.reload()
  await waitFor(B, 'window.__appReady===true', 30000, 'B 刷新后初始化')
  await B.evalJs(HELPERS)
  await B.evalJs("document.querySelector('#fsBtn').click(),1")
  R.localRestore = await waitFor(B, "document.querySelector('#fsLocal .fs-addr')?.value==='dl'&&__names('#fsLocal').includes('up.txt')", 10000, 'B 刷新后自动恢复默认本机文件夹 dl')
  R.recent = await B.evalJs("[...document.querySelectorAll('#fsLocal .fs-recent option')].some(o=>o.textContent.includes('★ dl'))")
  out('常用文件夹下拉包含「★ dl」: ' + R.recent)
  await A.reload()
  await waitFor(A, 'window.__appReady===true', 30000, 'A 刷新后初始化')
  R.shareRestore = await waitFor(B, "[...document.querySelectorAll('#fsRemote .fs-chip')].some(c=>c.textContent.includes('share2'))", 30000, 'A 刷新后共享自动恢复，B 重新看到 share2')
  await A.evalJs(HELPERS)
  await A.evalJs("document.querySelector('#fsBtn').click();document.querySelector('#fsSharesBtn').click();1")
  R.restoreLog = await waitFor(A, "document.querySelector('#fsShares .fs-log')?.textContent.includes('恢复共享')", 5000, 'A 共享日志显示"恢复共享「share2」"')
  await sleep(300)
  await A.shot(TMP + '/ld_fs3_shares.png')

  // 手机布局截图
  const M = await openPage('M', true)
  await waitFor(M, 'window.__appReady===true', 30000, 'M（手机）初始化')
  await M.evalJs(HELPERS)
  await waitFor(M, "!!document.querySelector('#peerBar .peer.folders.has')", 30000, 'M 看到共享')
  await M.evalJs("document.querySelector('#peerBar .peer.folders').click();1")
  await M.evalJs("__chip('share2')")
  await waitFor(M, "__names('#fsRemote').includes('pic.png')", 10000, 'M 浏览 share2')
  R.mobileTabs = await M.evalJs("[...document.querySelectorAll('#fsTabs button')].filter(b=>!b.classList.contains('hidden')).map(b=>b.textContent).join('|')")
  out('M 标签页: ' + R.mobileTabs)
  await M.evalJs("__click('#fsRemote','pic.png')")
  R.mobileTapPreview = await waitFor(M, "(()=>{const i=document.querySelector('#viewerBody > img');return !!i&&i.naturalWidth>0})()", 10000, '手机点一下图片直接预览')
  await closeViewer(M)
  await sleep(400)
  await M.shot(TMP + '/ld_fs3_mobile.png')
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
process.exit(0)
