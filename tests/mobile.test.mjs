import { OUT, BASE, CDP } from './env.mjs'
// 手机端：回到上次房间、系统分享菜单接收文件和文字、断线提示、安装引导
import { writeFileSync } from 'node:fs'
const ROOM = 'MB' + Math.random().toString(36).slice(2, 7).toUpperCase()
const out = m => console.log(m)
setTimeout(() => { out('总超时，强制退出'); process.exit(1) }, 180000)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0
const pending = new Map()
const listeners = []
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else for (const l of listeners) l(m) }
const send = (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })
async function openPage (label, url, mobile) {
  const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
    if (m.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true }, sessionId)
  })
  if (mobile) {
    await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0 Mobile Safari/537.36' }, sessionId)
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId)
  }
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url }, sessionId)
  const evalJs = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId); return r.result?.result?.value }
  const nav = async u => send('Page.navigate', { url: u }, sessionId)
  const shot = async f => { const r = await send('Page.captureScreenshot', { format: 'png' }, sessionId); writeFileSync(f, Buffer.from(r.result.data, 'base64')) }
  const close = () => send('Target.closeTarget', { targetId })
  return { evalJs, nav, shot, close }
}
async function waitFor (p, e, ms, what) {
  const t = Date.now()
  while (Date.now() - t < ms) { try { if (await p.evalJs(e)) { out(`✔ ${what}（${Date.now() - t} ms）`); return true } } catch {} await sleep(300) }
  out(`✘ ${what} 超时`)
  return false
}
const R = {}
try {
  const B = await openPage('B', BASE + '/#r=' + ROOM)
  const M = await openPage('M', BASE + '/#r=' + ROOM, true)
  await waitFor(B, 'window.__appReady===true', 30000, 'B 初始化')
  await waitFor(M, 'window.__appReady===true', 30000, 'M（手机）初始化')

  // 0. 安装按钮：手机一直显示「添加到桌面」，电脑没有安装提示时隐藏；各浏览器给出对应步骤
  R.mobileInstallBtn = await M.evalJs("(()=>{const b=document.querySelector('#installBtn');return !b.classList.contains('hidden')&&b.textContent.includes('添加到桌面')})()")
  R.desktopInstallHidden = await B.evalJs("document.querySelector('#installBtn').classList.contains('hidden')")
  R.installGuide = await M.evalJs(`import('./js/mobile.js').then(({installGuide:g})=>[
    g('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36 MicroMessenger/8.0').includes('在浏览器中打开'),
    g('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0').includes('Safari'),
    g('Mozilla/5.0 (Linux; Android 12; HarmonyOS) AppleWebKit/537.36 Chrome/99 HuaweiBrowser/14.0 Mobile Safari/537.36').startsWith('华为浏览器'),
    g('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/100 Mobile Safari/537.36 XiaoMi/MiuiBrowser/18.0').startsWith('小米浏览器'),
    g('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/100 Mobile Safari/537.36 Quark/6.0').startsWith('夸克'),
    g('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1').includes('Safari 底部'),
    g('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/132.0 Mobile Safari/537.36').startsWith('Chrome')
  ].every(Boolean))`)
  await M.evalJs("document.querySelector('#installBtn').click(),1") // 弹出说明（测试中自动确认）
  out(`手机显示添加到桌面: ${R.mobileInstallBtn}，电脑默认隐藏: ${R.desktopInstallHidden}，浏览器说明: ${R.installGuide}`)

  // 1. 打开不带房间号的地址（主屏幕图标），回到上次的房间
  await M.nav(BASE + '/')
  await waitFor(M, 'window.__appReady===true', 30000, 'M 打开首页')
  R.lastRoom = await M.evalJs(`location.hash==='#r=${ROOM}'&&document.querySelector('#roomCode').textContent==='${ROOM}'`)
  out('首页自动回到上次房间: ' + R.lastRoom)
  await waitFor(M, "!!navigator.serviceWorker.controller", 10000, 'M 页面受 Service Worker 控制')
  await waitFor(B, "document.querySelectorAll('#peerBar .peer.callable').length>=1", 60000, 'B 看到 M')

  // 2. 模拟系统分享菜单：以表单 POST 到 share-target（与安卓分享到 PWA 的请求一致）
  await M.evalJs(`(()=>{const f=document.createElement('form');f.method='POST';f.action='./share-target';f.enctype='multipart/form-data';
    const inp=document.createElement('input');inp.type='file';inp.name='files';inp.multiple=true;const dt=new DataTransfer();
    dt.items.add(new File(['分享的文件内容'],'分享文档.txt',{type:'text/plain'}));dt.items.add(new File([new Uint8Array(2048)],'分享数据.bin'));inp.files=dt.files;
    const t=document.createElement('input');t.name='text';t.value='https://example.com 分享的链接';f.append(inp,t);document.body.append(f);f.submit();return 1})()`)
  await sleep(1500)
  await waitFor(M, 'window.__appReady===true', 30000, 'M 分享后回到页面')
  R.shareUrlClean = await M.evalJs("!location.search.includes('share')&&location.hash.includes('" + ROOM + "')")
  R.shareFiles = await waitFor(B, "['分享文档.txt','分享数据.bin'].every(n=>[...document.querySelectorAll('.file-name')].some(x=>x.textContent===n))", 20000, 'B 收到分享的 2 个文件')
  R.shareText = await waitFor(B, "[...document.querySelectorAll('.clip-text')].some(p=>p.textContent.includes('分享的链接'))", 15000, 'B 收到分享的文字')
  R.cacheCleared = await M.evalJs("caches.has('ld-share').then(h=>!h)")
  out(`地址已去掉 ?share=1: ${R.shareUrlClean}，暂存已清理: ${R.cacheCleared}`)
  await sleep(300)
  await M.shot(OUT + '/ld_mobile_share.png')

  // 3. 断线提示：网络断开、对方离开
  await B.evalJs("window.dispatchEvent(new Event('offline')),1")
  R.offline = await waitFor(B, "!document.querySelector('#netBanner').classList.contains('hidden')&&document.querySelector('#netBanner').textContent.includes('网络已断开')", 3000, '断网提示')
  await B.evalJs("window.dispatchEvent(new Event('online')),1")
  await M.close()
  R.left = await waitFor(B, "document.querySelector('#netBanner').textContent.includes('已离开或断开连接')", 30000, '对方离开后提示')

  // 4. 安装引导：浏览器发出安装提示时显示「安装」按钮，点击调起安装
  await B.evalJs(`(()=>{const e=new Event('beforeinstallprompt',{cancelable:true});e.prompt=()=>{window.__prompted=true};e.userChoice=Promise.resolve({outcome:'accepted'});window.dispatchEvent(e);return 1})()`)
  R.installShown = await waitFor(B, "!document.querySelector('#installBtn').classList.contains('hidden')", 3000, '显示「📲 安装」按钮')
  await B.evalJs("document.querySelector('#installBtn').click(),1")
  R.installPrompt = await waitFor(B, "window.__prompted===true&&document.querySelector('#installBtn').classList.contains('hidden')", 3000, '点击后调起安装并隐藏按钮')
  const mf = await B.evalJs("fetch('manifest.webmanifest').then(r=>r.json())")
  R.manifestShare = mf?.share_target?.action === './share-target' && mf.share_target.params.files[0].name === 'files'
} catch (e) { out('脚本异常: ' + (e.stack || e)) }
out('结果: ' + JSON.stringify(R))
process.exit(0)
