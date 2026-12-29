import { OUT, BASE, CDP } from './env.mjs'
// 端到端测试：两个隔离的浏览器上下文模拟两台设备
import { writeFileSync } from 'node:fs'

const PORT = process.argv[2] || '9333'
const URL_ = process.argv[3] || BASE + '/#r=E2E' + Math.random().toString(36).slice(2, 7).toUpperCase()
const log = []
const out = m => { log.push(m); console.log(m) }
const sleep = ms => new Promise(r => setTimeout(r, ms))

const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })

let seq = 0
const pending = new Map()
const listeners = []
ws.onmessage = ev => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id)
    pending.delete(m.id)
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
  } else {
    for (const l of listeners) l(m)
  }
}
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params, sessionId }))
})

async function openPage (label) {
  const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true })
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  listeners.push(m => {
    if (m.sessionId !== sessionId) return
    if (m.method === 'Runtime.exceptionThrown') out(`[${label}] 异常: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`)
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) {
      out(`[${label}] console.${m.params.type}: ${m.params.args.map(a => a.value ?? a.description).join(' ').slice(0, 300)}`)
    }
  })
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url: URL_ }, sessionId)
  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  return { label, evalJs }
}

async function waitFor (page, expr, ms, what) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try { if (await page.evalJs(expr)) { out(`✔ ${what}（${Date.now() - t0} ms）`); return true } } catch {}
    await sleep(500)
  }
  out(`✘ ${what} 超时 ${ms} ms`)
  return false
}

const results = {}
try {
  out('测试地址: ' + URL_)
  const A = await openPage('A')
  const B = await openPage('B')

  results.boot = await waitFor(A, 'window.__appReady === true', 30000, 'A 页面初始化')
  await waitFor(B, 'window.__appReady === true', 30000, 'B 页面初始化')
  results.peers = await waitFor(A, "document.querySelectorAll('#peerBar .peer:not(.me):not(.invite)').length >= 1", 60000, 'A 看到 B 在线') &&
    await waitFor(B, "document.querySelectorAll('#peerBar .peer:not(.me):not(.invite)').length >= 1", 20000, 'B 看到 A 在线')

  // 文字同步
  await A.evalJs(`(()=>{const t=document.querySelector('#clipInput');t.value='你好 e2e 测试';document.querySelector('#sendBtn').click();return true})()`)
  results.clip = await waitFor(B, "[...document.querySelectorAll('.clip-text')].some(p=>p.textContent==='你好 e2e 测试')", 15000, 'B 收到文字')

  // A 共享一张图片和一个文本文件
  await A.evalJs(`(async()=>{
    const c=document.createElement('canvas');c.width=800;c.height=600;const x=c.getContext('2d');
    x.fillStyle='#e33';x.fillRect(0,0,800,600);x.fillStyle='#fff';x.font='80px sans-serif';x.fillText('E2E',300,320);
    const blob=await new Promise(r=>c.toBlob(r,'image/png'));
    const dt=new DataTransfer();
    dt.items.add(new File([blob],'测试图片.png',{type:'image/png'}));
    dt.items.add(new File(['第一行\\n第二行 hello'],'说明.txt',{type:'text/plain'}));
    const i=document.querySelector('#fileInput');i.files=dt.files;i.dispatchEvent(new Event('change'));return true})()`)
  await waitFor(A, "document.querySelectorAll('.feed img[data-thumb]:not(.hidden)').length >= 1", 10000, 'A 本地生成缩略图')
  results.list = await waitFor(B, "[...document.querySelectorAll('.file-name')].some(n=>n.textContent==='说明.txt')", 15000, 'B 看到文件列表')
  results.thumb = await waitFor(B, "(()=>{const i=document.querySelector('.feed img[data-thumb]:not(.hidden)');return !!i && i.complete && i.naturalWidth>0})()", 20000, 'B 显示远端缩略图')
  out('B 缩略图尺寸: ' + await B.evalJs("(()=>{const i=document.querySelector('.feed img[data-thumb]:not(.hidden)');return i? i.naturalWidth+'x'+i.naturalHeight : '无'})()"))
  out('B 图片卡片说明: ' + await B.evalJs("[...document.querySelectorAll('.file-sub')].map(s=>s.textContent).join(' | ')"))

  // 图片预览
  await B.evalJs("document.querySelector('.media-card .thumb').click(), true")
  results.previewImg = await waitFor(B, "(()=>{const i=document.querySelector('#viewerBody > img');return !!i && i.complete && i.naturalWidth===800})()", 30000, 'B 预览原图（800 宽）')
  await B.evalJs("document.querySelector('#viewerClose').click(), true")
  await sleep(500)

  // 文本预览
  await B.evalJs("[...document.querySelectorAll('.file-card')].find(c=>c.textContent.includes('说明.txt')).querySelector('.thumb').click(), true")
  results.previewText = await waitFor(B, "(document.querySelector('#viewerBody pre')||{}).textContent?.includes('第二行 hello')", 20000, 'B 预览文本内容')
  await B.evalJs("document.querySelector('#viewerClose').click(), true")

  results.viewerClosed = await waitFor(B, "document.querySelector('#viewer').classList.contains('hidden')", 3000, '预览器关闭')
  const err = await B.evalJs("document.querySelector('#bootError').classList.contains('hidden')")
  results.noBootError = err
  out('B 无启动错误框: ' + err)
} catch (e) {
  out('脚本异常: ' + (e.stack || e))
}
out('结果: ' + JSON.stringify(results))
writeFileSync(OUT + '/ld_e2e_result.txt', log.join('\n'), 'utf8')
process.exit(0)
