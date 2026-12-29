// 传输工具：纯静态网页，浏览器之间通过 WebRTC 点对点传输文字和文件
// 信令借助 Trystero 默认的公共 Nostr 中继，只交换加密后的连接信息，数据不经过中继

// 依赖从多个 CDN 依次尝试，避免某个 CDN 在部分网络下不可达导致整页不可用
const TRYSTERO_URLS = [
  'https://esm.run/trystero@0.27.0',
  'https://cdn.jsdelivr.net/npm/trystero@0.27.0/+esm',
  'https://esm.sh/trystero@0.27.0'
]
import { setupFolders } from './folders.js'

const QR_URLS = [
  'https://esm.run/qrcode-generator@2.0.4',
  'https://esm.sh/qrcode-generator@2.0.4'
]

// ===== 配置 =====
// 公共中继是全局共享命名空间，appId 需全局唯一
const APP_ID = '1678662676/lan-transfer'
const MAX_FILE_BYTES = 1024 * 1024 * 1024 // 单文件上限 1 GiB（接收端在内存中重组）
const MAX_CLIPS = 50 // 文字记录最多保留条数
const MAX_CLIP_CHARS = 10000 // 单条文字最大字符数
const CLIPS_MAX_BYTES = 60000 // 共享文字记录 JSON 体积上限（库限制 64 KiB）
const FILES_MAX_BYTES = 48000 // 本人文件清单 JSON 体积上限（每用户总计 64 KiB）
const REQ_TIMEOUT_MS = 30000 // 下载请求无响应超时
const THUMB_SIZE = 320 // 缩略图长边像素
const THUMB_CONCURRENCY = 3 // 同时拉取缩略图的数量
const CACHE_MAX_BYTES = 300 * 1024 * 1024 // 已下载文件的内存缓存上限
const TEXT_PREVIEW_BYTES = 2 * 1024 * 1024 // 文本预览最多读取字节数
const CHUNK_BYTES = 1024 * 1024 // 边下边播的分段大小，需与 sw.js 的 MAX_RANGE 一致
const CHUNK_CACHE_MAX = 200 * 1024 * 1024 // 分段缓存上限
const PREFETCH_CHUNKS = 2 // 播放时预读后续分段数
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const ID_RE = /^[a-z0-9]{8,32}$/

async function importFirst (urls) {
  let lastErr
  for (const url of urls) {
    try {
      return await import(url)
    } catch (e) {
      lastErr = e
      console.warn('[import] 加载失败', url, e)
    }
  }
  throw lastErr
}

// ===== 工具函数 =====
const $ = sel => document.querySelector(sel)
const encoder = new TextEncoder()
const jsonBytes = v => encoder.encode(JSON.stringify(v)).length
const isArr = v => Array.isArray(v)
const num = v => (Number.isFinite(v) && v >= 0 ? v : 0)

function randomStr (len, chars) {
  const buf = new Uint32Array(len)
  crypto.getRandomValues(buf)
  return Array.from(buf, n => chars[n % chars.length]).join('')
}
const newId = () => randomStr(16, 'abcdefghijklmnopqrstuvwxyz0123456789')

function el (tag, props = {}, ...children) {
  // 统一用 textContent 写入远端数据，避免 XSS
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v)
  }
  for (const c of children) if (c != null && c !== false) node.append(c)
  return node
}

function formatSize (n) {
  if (!Number.isFinite(n) || n < 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return (i === 0 ? n : n.toFixed(1)) + ' ' + units[i]
}

function formatTime (ts) {
  const d = new Date(ts)
  if (isNaN(d)) return ''
  const pad = x => String(x).padStart(2, '0')
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`
}

function formatDuration (s) {
  s = Math.round(num(s))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

function safeFileName (name) {
  const s = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 200)
  return s || 'file'
}

function safeMime (t) {
  return typeof t === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(t) ? t : ''
}

function withTimeout (p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('处理超时')), ms))])
}

let toastTimer = 0
function toast (msg) {
  const t = $('#toast')
  t.textContent = msg
  t.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2500)
}

async function copyText (text) {
  // HTTPS 下优先用剪贴板 API，失败时退回 execCommand
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = el('textarea', { style: 'position:fixed;top:0;left:0;opacity:0' })
    ta.value = text
    document.body.append(ta)
    ta.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch { ok = false }
    ta.remove()
    return ok
  }
}

function saveBlob (blob, name) {
  const url = URL.createObjectURL(blob)
  const a = el('a', { href: url, download: safeFileName(name) })
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

function errText (e) {
  switch (e && e.kind) {
    case 'disconnected': return '对方已断开'
    case 'rejected': return '对方拒绝'
    case 'timeout': return '传输超时'
    case 'aborted': return '已取消'
    default: return (e && e.message) || '未知错误'
  }
}

function readStore (k) { try { return localStorage.getItem(k) } catch { return null } }
function writeStore (k, v) { try { localStorage.setItem(k, v) } catch { /* 隐私模式下忽略 */ } }

// ===== 文件类型 =====
const KIND_ICON = { image: '🖼️', video: '🎬', audio: '🎵', pdf: '📕', text: '📄', archive: '📦', doc: '📘', apk: '📲', other: '📎' }
const PREVIEWABLE = new Set(['image', 'video', 'audio', 'pdf', 'text'])
const TEXT_EXT = /\.(txt|md|log|json|csv|tsv|xml|ya?ml|ini|conf|cfg|toml|js|mjs|ts|py|java|kt|c|cc|cpp|h|hpp|cs|go|rs|sh|bat|ps1|sql|html?|css|vue)$/i

function kindOf (name, type) {
  name = String(name || '')
  type = String(type || '')
  if (type.startsWith('image/') || /\.(jpe?g|png|gif|webp|bmp|svg|heic|heif|avif|ico)$/i.test(name)) return 'image'
  if (type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi|3gp)$/i.test(name)) return 'video'
  if (type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|flac|ogg|opus|amr)$/i.test(name)) return 'audio'
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf'
  if (type.startsWith('text/') || type === 'application/json' || TEXT_EXT.test(name)) return 'text'
  if (/\.(zip|rar|7z|tar|gz|tgz|bz2|xz)$/i.test(name)) return 'archive'
  if (/\.(docx?|xlsx?|pptx?|wps|et|dps|odt|ods|odp|rtf)$/i.test(name)) return 'doc'
  if (/\.(apk|ipa|exe|msi|dmg)$/i.test(name)) return 'apk'
  return 'other'
}

// ===== 缩略图生成（上传方本地完成） =====
function drawThumb (src, w, h) {
  const s = Math.min(1, THUMB_SIZE / Math.max(w, h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(w * s))
  canvas.height = Math.max(1, Math.round(h * s))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff' // 透明 PNG 转 JPEG 时避免黑底
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height)
  return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.72))
}

async function makeImageMeta (file) {
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const w = img.naturalWidth
    const h = img.naturalHeight
    if (!w || !h) return {}
    return { w, h, thumb: await drawThumb(img, w, h) }
  } finally {
    URL.revokeObjectURL(url)
  }
}

function makeVideoMeta (file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.preload = 'auto'
    const done = (res, err) => {
      v.removeAttribute('src')
      v.load()
      URL.revokeObjectURL(url)
      err ? reject(err) : resolve(res)
    }
    v.onerror = () => done(null, new Error('视频无法解码'))
    v.onloadedmetadata = () => {
      const d = Number.isFinite(v.duration) ? v.duration : 0
      v.currentTime = d ? Math.min(1, d / 10) : 0.1
    }
    v.onseeked = async () => {
      try {
        const w = v.videoWidth
        const h = v.videoHeight
        const dur = Number.isFinite(v.duration) ? v.duration : 0
        done({ w, h, dur, thumb: w && h ? await drawThumb(v, w, h) : null })
      } catch (e) {
        done(null, e)
      }
    }
    v.src = url
  })
}

async function makeMeta (file, kind) {
  if (kind === 'image') return makeImageMeta(file)
  if (kind === 'video') return makeVideoMeta(file)
  return {}
}

// ===== 房间号 =====
function parseRoomCode () {
  const m = location.hash.match(/r=([A-Za-z0-9]{4,32})/)
  return m ? m[1].toUpperCase() : null
}

let roomCode = parseRoomCode()
if (!roomCode) {
  roomCode = randomStr(6, ROOM_CHARS)
  history.replaceState(history.state, '', '#r=' + roomCode)
}

function gotoRoom (code) {
  location.hash = 'r=' + code
  location.reload()
}

window.addEventListener('hashchange', () => {
  const c = parseRoomCode()
  if (c && c !== roomCode) location.reload()
})

// ===== 本机信息 =====
const ua = navigator.userAgent
const isMobile = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(ua)
const deviceType = isMobile ? 'mobile' : 'desktop'

function defaultName () {
  let base = '设备'
  if (/iPhone/i.test(ua)) base = 'iPhone'
  else if (/iPad/i.test(ua)) base = 'iPad'
  else if (/HarmonyOS/i.test(ua)) base = '鸿蒙'
  else if (/Android/i.test(ua)) base = 'Android'
  else if (/Windows/i.test(ua)) base = 'Windows'
  else if (/Mac/i.test(ua)) base = 'Mac'
  else if (/Linux/i.test(ua)) base = 'Linux'
  return base + '-' + randomStr(3, ROOM_CHARS)
}

let myName = (readStore('ld.name') || '').trim().slice(0, 40) || defaultName()

// 房间号先显示出来，依赖加载失败时用户也能看到房间号
for (const id of ['#roomCode', '#roomCodeEmpty', '#roomCodeSheet']) $(id).textContent = roomCode
const shareUrl = location.origin + location.pathname + '#r=' + roomCode
$('#shareLink').value = shareUrl

// ===== 二维码 =====
let qrLib = null
async function renderQr (target) {
  if (target.dataset.done) return
  target.dataset.done = '1'
  try {
    if (!qrLib) {
      const mod = await importFirst(QR_URLS)
      qrLib = mod.default || mod.qrcode || mod
    }
    const qr = qrLib(0, 'M')
    qr.addData(shareUrl)
    qr.make()
    // createSvgTag 输出的是库自己生成的 SVG，内容只有本页链接
    target.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
  } catch (e) {
    console.warn('[qr]', e)
    target.replaceChildren(el('p', { class: 'muted small', text: '二维码加载失败，请复制链接' }))
  }
}
renderQr($('#qrEmpty'))

// ===== 赞赏（与 PDF 工具一致） =====
// 放在加载 Trystero 之前，组件加载失败时赞赏弹窗也能用
function setDonate (open) {
  const mask = $('#donateMask')
  mask.hidden = !open
  document.body.style.overflow = open ? 'hidden' : ''
  if (open) $('#donateClose').focus()
}

$('#donateBtn').addEventListener('click', () => setDonate(true))
$('#donateClose').addEventListener('click', () => setDonate(false))
$('#donateMask').addEventListener('click', e => { if (e.target === $('#donateMask')) setDonate(false) })
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#donateMask').hidden) setDonate(false) })

// ===== 环境检查与加载依赖 =====
if (!window.isSecureContext || !window.crypto?.subtle) {
  throw new Error('当前页面不是 HTTPS 安全环境，请使用 https:// 地址打开')
}
if (typeof RTCPeerConnection === 'undefined') {
  throw new Error('当前浏览器不支持 WebRTC，请换用系统浏览器、Chrome 或 Safari 打开')
}
setBootStep('正在加载组件…')
const { joinRoom } = await importFirst(TRYSTERO_URLS)
setBootStep('正在连接…')

// ===== 加入房间 =====
const room = joinRoom({
  appId: APP_ID,
  password: 'ld:' + roomCode, // 用房间号加密信令，不知道房间号的人无法加入
  identity: 'none', // 每个标签页都是独立设备，刷新即新身份
  maxReceiveBytes: MAX_FILE_BYTES + 1024 * 1024,
  // 默认的 Google STUN 在国内不可达，优先使用国内可访问的 STUN 服务器
  rtcConfig: {
    iceServers: [
      { urls: 'stun:stun.miwifi.com:3478' },
      { urls: 'stun:stun.qq.com:3478' },
      { urls: 'stun:stun.chat.bilibili.com:3478' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.l.google.com:19302' }
    ]
  }
}, roomCode)

// 每个用户自己的资料和文件清单，用户离开后自动清除
const profileState = room.makeUserState('profile', { name: myName, device: deviceType }, {
  validate: v => !!v && typeof v.name === 'string' && v.name.length <= 40
})
const filesState = room.makeUserState('files', [], { maxBytes: 65536, validate: isArr })
// 整个房间共享的文字记录，后加入的人也能看到
const clipsState = room.makeState('clips', [], { maxBytes: 65536, validate: isArr })

// 文件控制消息、文件数据、缩略图分三个通道
const fileCtl = room.makeAction('file-ctl')
const fileData = room.makeAction('file-data')
const thumbReq = room.makeAction('thumb', { kind: 'request' })
const rangeReq = room.makeAction('range', { kind: 'request' }) // 按分段取文件，用于边下边播

let selfId = null
const myFiles = new Map() // fileId -> { file, time, kind, w, h, dur, thumb }
const thumbUrls = new Map() // fileId -> 缩略图 objectURL（含自己的）
const thumbState = new Map() // fileId -> 'queued' | 'failed'
const thumbQueue = []
let thumbActive = 0
const blobCache = new Map() // fileId -> Blob，已下载的远端文件
let blobCacheBytes = 0
const inflight = new Map() // fileId -> { ownerId, resolve, reject, promise, timer, started }
const downProg = new Map() // fileId -> { pct, status, msg }
const upProg = new Map() // fileId -> Map(key -> pct)

const peerOf = userId => room.getUsers()[userId]?.peerIds?.[0]
const nameOf = userId => (userId === selfId ? myName : profileState.get(userId)?.name) || '未知设备'

// ===== 远端数据清洗 =====
function cleanFile (f) {
  if (!f || typeof f.id !== 'string' || !ID_RE.test(f.id)) return null
  const name = String(f.name || 'file').slice(0, 255)
  const type = safeMime(f.type)
  return {
    id: f.id,
    name,
    type,
    size: num(f.size),
    time: num(f.time),
    kind: kindOf(name, type),
    w: num(f.w),
    h: num(f.h),
    dur: num(f.dur),
    thumb: f.thumb === true
  }
}

function cleanClip (c) {
  if (!c || typeof c.text !== 'string' || typeof c.id !== 'string') return null
  return {
    id: c.id.slice(0, 32),
    text: c.text.slice(0, MAX_CLIP_CHARS),
    from: String(c.from || '').slice(0, 40),
    uid: typeof c.uid === 'string' ? c.uid : '',
    time: num(c.time)
  }
}

// ===== 连接状态与设备条 =====
function setStatus (state, title) {
  const s = $('#status')
  s.className = 'status ' + state
  s.title = title
}
setStatus('', '正在连接')

room.onError(err => {
  if (err.code === 'relay-failed') {
    setStatus('error', '信令中继全部连接失败')
    toast('无法连接信令中继，请检查网络')
  } else if (err.code === 'peer-connect-failed') {
    toast('与某台设备直连失败，请确认在同一 Wi-Fi 下')
  } else if (err.code === 'decrypt-failed') {
    toast('房间密钥不匹配')
  }
  console.warn('[room]', err)
})

room.onUserJoin(({ userId }) => {
  setStatus('online', '已连接')
  const name = profileState.get(userId)?.name
  if (name) toast(name + ' 加入了房间')
  renderPeers()
  renderFeed()
})

room.onUserLeave(({ userId }) => {
  // 对方离开后，从对方那里的下载全部失败
  for (const [fileId, e] of inflight) {
    if (e.ownerId === userId) finishFetch(fileId, new Error('对方已离开'))
  }
  if (Object.keys(room.getUsers()).length === 0) setStatus('', '等待其他设备')
  renderPeers()
  renderFeed()
})

function renderPeers () {
  const bar = $('#peerBar')
  const profiles = profileState.getAll()
  const chips = []
  const icon = d => (d === 'mobile' ? '📱' : '💻')
  chips.push(el('span', { class: 'peer me', title: '点击修改名称', onclick: renameSelf },
    icon(deviceType) + ' ' + myName + '（我）'))
  for (const uid of Object.keys(room.getUsers())) {
    const p = profiles[uid]
    // 点击其他设备可发起通话
    chips.push(el('span', { class: 'peer callable', title: '点击发起语音或视频通话', onclick: () => openCallMenu(uid) },
      icon(p?.device) + ' ' + (p?.name || '连接中…'),
      el('span', { class: 'call-hint', text: '📞' })))
  }
  chips.push(el('span', { class: 'peer invite', onclick: openSheet }, '＋ 邀请设备'))
  // 文件夹互访入口：有设备共享时显示数量
  chips.push(el('span', { class: 'peer folders' + (fsShareCount ? ' has' : ''), title: '浏览、下载、上传对方共享的文件夹', onclick: () => $('#fsBtn').click() },
    '📁 文件夹' + (fsShareCount ? ` ${fsShareCount}` : '')))
  bar.replaceChildren(...chips)
}

function setMyName (v) {
  v = String(v || '').trim().slice(0, 40)
  if (!v || v === myName) return
  myName = v
  writeStore('ld.name', v)
  $('#nameInput').value = v
  profileState.set({ name: v, device: deviceType })
  renderPeers()
}

function renameSelf () {
  const v = prompt('修改我的名称', myName)
  if (v != null) setMyName(v)
}

profileState.onChange(() => { renderPeers(); renderFeed() })

// ===== 文件清单（自己） =====
function myFileList () {
  return [...myFiles].map(([id, e]) => ({
    id, name: e.file.name, size: e.file.size, type: e.file.type, time: e.time,
    w: e.w || 0, h: e.h || 0, dur: e.dur || 0, thumb: !!e.thumb
  }))
}

function publishFiles () {
  return filesState.set(myFileList()).catch(e => console.warn('[files]', e))
}

async function addFiles (fileList) {
  const files = [...fileList]
  if (!files.length) return
  if (files.length > 3) toast(`正在处理 ${files.length} 个文件…`)
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      toast(`${file.name} 超过 ${formatSize(MAX_FILE_BYTES)}，已跳过`)
      continue
    }
    const id = newId()
    const kind = kindOf(file.name, file.type)
    const entry = { file, time: Date.now(), kind, w: 0, h: 0, dur: 0, thumb: null }
    try {
      Object.assign(entry, await withTimeout(makeMeta(file, kind), kind === 'video' ? 5000 : 10000))
    } catch (e) {
      console.warn('[thumb] 生成失败', file.name, e) // HEIC 等格式浏览器可能无法解码，只显示图标
    }
    myFiles.set(id, entry)
    if (jsonBytes(myFileList()) > FILES_MAX_BYTES) {
      myFiles.delete(id)
      toast('共享的文件数量已达上限，请先移除一些')
      break
    }
    if (entry.thumb) thumbUrls.set(id, URL.createObjectURL(entry.thumb))
    publishFiles()
    renderFeed(true)
  }
}

function removeMyFile (id) {
  const url = thumbUrls.get(id)
  if (url) URL.revokeObjectURL(url)
  thumbUrls.delete(id)
  myFiles.delete(id)
  publishFiles()
  renderFeed()
  if (viewerItem?.f.id === id) closeViewer()
}

filesState.onChange(() => renderFeed())

// ===== 缩略图拉取（下载方） =====
function wantThumb (ownerId, fileId) {
  if (thumbUrls.has(fileId) || thumbState.has(fileId)) return
  thumbState.set(fileId, 'queued')
  thumbQueue.push({ ownerId, fileId })
  pumpThumbs()
}

function pumpThumbs () {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
    const job = thumbQueue.shift()
    thumbActive++
    loadThumb(job).finally(() => { thumbActive--; pumpThumbs() })
  }
}

async function loadThumb ({ ownerId, fileId }) {
  const peerId = peerOf(ownerId)
  if (!peerId) { thumbState.delete(fileId); return }
  try {
    const bytes = await thumbReq.request({ fileId }, { target: peerId, timeoutMs: 15000 })
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error('缩略图为空')
    // 强制按 JPEG 解析，不使用对方声明的类型
    thumbUrls.set(fileId, URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })))
    thumbState.delete(fileId)
    applyThumb(fileId)
  } catch (e) {
    thumbState.set(fileId, 'failed')
    console.warn('[thumb] 拉取失败', fileId, e)
  }
}

function applyThumb (fileId) {
  const url = thumbUrls.get(fileId)
  if (!url) return
  for (const img of document.querySelectorAll(`img[data-thumb="${fileId}"]`)) {
    img.src = url
    img.classList.remove('hidden')
  }
}

thumbReq.onRequest(async data => {
  const e = myFiles.get(data?.fileId)
  if (!e?.thumb) throw new Error('无缩略图')
  return new Uint8Array(await e.thumb.arrayBuffer())
})

// ===== 边下边播：分段拉取与缓存 =====
const chunkCache = new Map() // 'fileId:idx' -> Uint8Array，Map 顺序即 LRU 顺序
let chunkCacheBytes = 0
const chunkInflight = new Map() // 'fileId:idx' -> Promise<Uint8Array>

// 提供方：按请求返回文件的一个分段
rangeReq.onRequest(async d => {
  const e = myFiles.get(d?.fileId)
  if (!e) throw new Error('文件已移除')
  const idx = Number(d.idx)
  const start = idx * CHUNK_BYTES
  if (!Number.isInteger(idx) || idx < 0 || start >= e.file.size) throw new Error('分段越界')
  const end = Math.min(e.file.size, start + CHUNK_BYTES)
  return new Uint8Array(await e.file.slice(start, end).arrayBuffer())
})

function chunkPut (key, data) {
  chunkCache.set(key, data)
  chunkCacheBytes += data.byteLength
  for (const [k, v] of chunkCache) {
    if (chunkCacheBytes <= CHUNK_CACHE_MAX || k === key) break
    chunkCache.delete(k)
    chunkCacheBytes -= v.byteLength
  }
}

function fetchChunk (ownerId, fileId, idx) {
  const key = fileId + ':' + idx
  const hit = chunkCache.get(key)
  if (hit) {
    chunkCache.delete(key) // 命中后移到末尾，最近使用的最后淘汰
    chunkCache.set(key, hit)
    return Promise.resolve(hit)
  }
  const running = chunkInflight.get(key)
  if (running) return running
  const peerId = peerOf(ownerId)
  if (!peerId) return Promise.reject(new Error('对方已离线'))
  const p = rangeReq.request({ fileId, idx }, { target: peerId, timeoutMs: 30000 })
    .then(data => {
      if (!(data instanceof Uint8Array)) throw new Error('分段数据无效')
      chunkPut(key, data)
      return data
    })
    .finally(() => chunkInflight.delete(key))
  chunkInflight.set(key, p)
  return p
}

// 文件夹互访文件的分段读取，与远端文件共用分段缓存
function customChunk (item, idx) {
  const key = item.f.id + ':' + idx
  const hit = chunkCache.get(key)
  if (hit) {
    chunkCache.delete(key)
    chunkCache.set(key, hit)
    return Promise.resolve(hit)
  }
  const running = chunkInflight.get(key)
  if (running) return running
  const p = Promise.resolve(item.custom.readChunk(idx))
    .then(d => {
      if (!(d instanceof Uint8Array)) throw new Error('分段数据无效')
      chunkPut(key, d)
      return d
    })
    .finally(() => chunkInflight.delete(key))
  chunkInflight.set(key, p)
  return p
}

// 返回 [start, end] 范围内的数据，最多到所在分段末尾
async function readRange (item, start, end) {
  const f = item.f
  const idx = Math.floor(start / CHUNK_BYTES)
  const load = i => (item.custom ? customChunk(item, i) : fetchChunk(item.ownerId, f.id, i))
  const chunk = await load(idx)
  const offset = start - idx * CHUNK_BYTES
  const len = Math.min(end - start + 1, chunk.byteLength - offset)
  if (!(len > 0)) throw new Error('分段长度无效')
  const total = Math.ceil(f.size / CHUNK_BYTES)
  for (let i = 1; i <= PREFETCH_CHUNKS && idx + i < total; i++) {
    load(idx + i).catch(() => {})
  }
  return chunk.slice(offset, offset + len).buffer // slice 复制一份，便于转移给 Service Worker
}

// Service Worker 注册与消息处理
const streamItems = new Map() // streamId -> item
let swReady = false

if ('serviceWorker' in navigator) {
  // 首次访问时页面要等 Service Worker 执行 clients.claim 后才受控，先挂监听再注册
  navigator.serviceWorker.addEventListener('controllerchange', () => { swReady = !!navigator.serviceWorker.controller })
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready).then(() => {
    swReady = !!navigator.serviceWorker.controller
  }).catch(e => console.warn('[sw] 注册失败，视频将整段下载后播放', e))

  navigator.serviceWorker.addEventListener('message', async e => {
    const d = e.data
    const port = e.ports[0]
    if (!port || d?.type !== 'range') return
    const item = streamItems.get(d.id)
    if (!item) { port.postMessage({ ok: false, error: '流已关闭' }); return }
    try {
      const buf = await readRange(item, Number(d.start), Number(d.end))
      port.postMessage({ ok: true, buf }, [buf])
    } catch (err) {
      port.postMessage({ ok: false, error: errText(err) })
    }
  })
}

function openStream (item) {
  const id = newId()
  streamItems.set(id, item)
  const mime = safeMime(item.f.type) || (item.f.kind === 'audio' ? 'audio/mpeg' : 'video/mp4')
  navigator.serviceWorker.controller.postMessage({ type: 'register', id, size: item.f.size, mime })
  return { id, url: new URL('./__stream__/' + id, location.href).href }
}

function closeStream (id) {
  if (!id) return
  streamItems.delete(id)
  navigator.serviceWorker.controller?.postMessage({ type: 'unregister', id })
}

// ===== 文件拉取（下载和预览共用） =====
function cachePut (fileId, blob) {
  blobCache.set(fileId, blob)
  blobCacheBytes += blob.size
  // 超出上限时淘汰最早的缓存，至少保留当前这一个
  for (const [k, b] of blobCache) {
    if (blobCacheBytes <= CACHE_MAX_BYTES || k === fileId) break
    blobCache.delete(k)
    blobCacheBytes -= b.size
  }
}

function getBlob (item) {
  // 文件夹互访里的文件：由 folders.js 提供读取方式；本机文件不进缓存
  if (item.custom) {
    const cached = blobCache.get(item.f.id)
    if (cached) return Promise.resolve(cached)
    return item.custom.getBlob().then(b => { if (!item.custom.local) cachePut(item.f.id, b); return b })
  }
  if (item.mine) {
    const e = myFiles.get(item.f.id)
    return e ? Promise.resolve(e.file) : Promise.reject(new Error('文件已移除'))
  }
  return fetchFile(item.ownerId, item.f)
}

function fetchFile (ownerId, f) {
  const cached = blobCache.get(f.id)
  if (cached) return Promise.resolve(cached)
  const existing = inflight.get(f.id)
  if (existing) return existing.promise
  const peerId = peerOf(ownerId)
  if (!peerId) return Promise.reject(new Error('对方已离线'))

  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  const entry = { ownerId, resolve, reject, promise, started: false, name: f.name, type: f.type }
  entry.timer = setTimeout(() => {
    if (!entry.started) finishFetch(f.id, new Error('对方无响应'))
  }, REQ_TIMEOUT_MS)
  inflight.set(f.id, entry)
  setDown(f.id, { pct: 0, status: 'active' })

  fileCtl.send({ op: 'req', fileId: f.id }, { target: peerId })
    .catch(e => finishFetch(f.id, new Error(errText(e))))
  return promise
}

function finishFetch (fileId, err, blob) {
  const e = inflight.get(fileId)
  if (!e) return
  clearTimeout(e.timer)
  inflight.delete(fileId)
  if (err) {
    setDown(fileId, { status: 'error', msg: err.message })
    e.reject(err)
  } else {
    cachePut(fileId, blob)
    setDown(fileId, { pct: 1, status: 'done' })
    e.resolve(blob)
  }
}

// onReceive 必须在 onMessage 之前注册：只接收自己请求过的文件
fileData.onReceive(({ byteLength, metadata, userId }) => {
  const e = inflight.get(metadata?.fileId)
  return !!e && e.ownerId === userId && byteLength <= MAX_FILE_BYTES
})

fileData.onReceiveProgress((pct, { metadata }) => {
  const e = inflight.get(metadata?.fileId)
  if (!e) return
  e.started = true
  setDown(metadata.fileId, { pct: clampPct(pct) })
})

fileData.onMessage((bytes, { userId, metadata }) => {
  const fileId = metadata?.fileId
  const e = inflight.get(fileId)
  if (!e || e.ownerId !== userId) return
  finishFetch(fileId, null, new Blob([bytes], { type: safeMime(e.type) || 'application/octet-stream' }))
})

// 提供方：响应下载请求
fileCtl.onMessage(async (msg, { peerId, userId }) => {
  if (!msg || typeof msg !== 'object' || typeof msg.fileId !== 'string') return

  if (msg.op === 'err') {
    const e = inflight.get(msg.fileId)
    if (e && e.ownerId === userId) finishFetch(msg.fileId, new Error(String(msg.msg || '对方拒绝').slice(0, 60)))
    return
  }
  if (msg.op !== 'req') return

  const entry = myFiles.get(msg.fileId)
  if (!entry) {
    fileCtl.send({ op: 'err', fileId: msg.fileId, msg: '文件已被移除' }, { target: peerId }).catch(() => {})
    return
  }

  const key = peerId + ':' + Date.now()
  setUp(msg.fileId, key, 0)
  try {
    await fileData.send(entry.file, {
      target: peerId,
      metadata: { fileId: msg.fileId },
      onProgress: p => setUp(msg.fileId, key, clampPct(p))
    })
  } catch (e) {
    console.warn('[send]', errText(e))
  } finally {
    setUp(msg.fileId, key, null)
  }
})

// ===== 传输进度 =====
const clampPct = p => Math.max(0, Math.min(1, Number(p) || 0))

function setDown (fileId, patch) {
  const next = { ...(downProg.get(fileId) || {}), ...patch }
  downProg.set(fileId, next)
  if (next.status !== 'active') {
    setTimeout(() => {
      if (downProg.get(fileId)?.status !== 'active') { downProg.delete(fileId); paintProgress(fileId) }
    }, 4000)
  }
  paintProgress(fileId)
  if (viewerItem?.f.id === fileId) paintViewerProgress()
}

function setUp (fileId, key, pct) {
  let m = upProg.get(fileId)
  if (!m) upProg.set(fileId, (m = new Map()))
  if (pct == null) m.delete(key)
  else m.set(key, pct)
  if (!m.size) upProg.delete(fileId)
  paintProgress(fileId)
}

function progressInfo (fileId) {
  const d = downProg.get(fileId)
  if (d) {
    if (d.status === 'error') return { cls: 'error', pct: 1, text: d.msg || '失败' }
    if (d.status === 'done') return { cls: 'done', pct: 1, text: '已完成' }
    return { cls: '', pct: d.pct || 0, text: '接收中 ' + Math.round((d.pct || 0) * 100) + '%' }
  }
  const u = upProg.get(fileId)
  if (u && u.size) {
    const avg = [...u.values()].reduce((a, b) => a + b, 0) / u.size
    return { cls: '', pct: avg, text: `正在发送给 ${u.size} 台设备 ${Math.round(avg * 100)}%` }
  }
  return null
}

function paintProgress (fileId) {
  const c = nodeCache.get('f:' + fileId)
  if (!c) return
  const box = c.node.querySelector('.prog')
  if (!box) return
  const info = progressInfo(fileId)
  box.classList.toggle('hidden', !info)
  if (!info) return
  box.className = 'prog ' + info.cls
  box.querySelector('.prog-bar > div').style.width = Math.round(info.pct * 100) + '%'
  box.querySelector('.prog-text').textContent = info.text
}

// ===== 消息流 =====
const nodeCache = new Map() // key -> { sig, node }
let gallery = [] // 可左右切换的图片和视频
let firstFeed = true

function collectItems () {
  const items = []
  const clips = clipsState.get()
  if (isArr(clips)) {
    for (const raw of clips) {
      const c = cleanClip(raw)
      if (!c) continue
      items.push({ key: 'c:' + c.id, type: 'clip', time: c.time, mine: !!selfId && c.uid === selfId, c })
    }
  }
  for (const f of myFileList()) {
    items.push({ key: 'f:' + f.id, type: 'file', time: f.time, mine: true, ownerId: selfId, f: cleanFile(f) })
  }
  const online = room.getUsers()
  for (const [uid, list] of Object.entries(filesState.getAll())) {
    if (uid === selfId || !online[uid] || !isArr(list)) continue
    for (const raw of list) {
      const f = cleanFile(raw)
      if (f) items.push({ key: 'f:' + f.id, type: 'file', time: f.time, mine: false, ownerId: uid, f })
    }
  }
  items.sort((a, b) => a.time - b.time)
  return items
}

function isNearBottom () {
  const t = $('#timeline')
  return t.scrollHeight - t.scrollTop - t.clientHeight < 80
}

function scrollToBottom () {
  const t = $('#timeline')
  requestAnimationFrame(() => { t.scrollTop = t.scrollHeight })
}

function renderFeed (forceScroll = false) {
  const near = isNearBottom()
  const items = collectItems()
  const nodes = []
  const used = new Set()
  for (const it of items) {
    const owner = it.mine ? '我' : (it.type === 'clip' ? it.c.from : nameOf(it.ownerId))
    const sig = JSON.stringify([it.mine, owner, it.c || it.f])
    let c = nodeCache.get(it.key)
    if (!c || c.sig !== sig) {
      c = { sig, node: it.type === 'clip' ? buildClip(it, owner) : buildFile(it, owner) }
      nodeCache.set(it.key, c)
    }
    used.add(it.key)
    nodes.push(c.node)
  }
  for (const k of nodeCache.keys()) if (!used.has(k)) nodeCache.delete(k)

  // 回收已消失文件的缩略图
  for (const [id, url] of thumbUrls) {
    if (!used.has('f:' + id)) { URL.revokeObjectURL(url); thumbUrls.delete(id); thumbState.delete(id) }
  }

  $('#feed').replaceChildren(...nodes)
  for (const it of items) if (it.type === 'file') paintProgress(it.f.id)
  gallery = items.filter(i => i.type === 'file' && (i.f.kind === 'image' || i.f.kind === 'video'))
  $('#emptyState').classList.toggle('hidden', items.length > 0)

  if (forceScroll || firstFeed || near) scrollToBottom()
  firstFeed = false
}

function buildClip (it, owner) {
  const c = it.c
  return el('div', { class: 'item' + (it.mine ? ' mine' : '') },
    el('div', { class: 'item-meta', text: `${owner} · ${formatTime(c.time)}` }),
    el('div', { class: 'bubble' },
      el('pre', { class: 'clip-text', text: c.text }),
      el('div', { class: 'bubble-actions' },
        el('button', {
          class: 'link-btn danger',
          text: '删除',
          onclick: () => clipsState.set(prev => (isArr(prev) ? prev : []).filter(x => x && x.id !== c.id))
        }),
        el('button', {
          class: 'link-btn',
          text: '复制',
          onclick: async () => toast(await copyText(c.text) ? '已复制' : '复制失败，请长按文字手动复制')
        })
      )
    )
  )
}

function buildThumb (it) {
  const f = it.f
  const img = el('img', { 'data-thumb': f.id, alt: '', class: 'hidden', loading: 'lazy' })
  const url = thumbUrls.get(f.id)
  if (url) {
    img.src = url
    img.classList.remove('hidden')
  } else if (!it.mine && f.thumb) {
    wantThumb(it.ownerId, f.id)
  }
  return el('div', { class: 'thumb', onclick: () => openViewer(it) },
    el('span', { text: KIND_ICON[f.kind] }),
    img,
    f.kind === 'video' ? el('span', { class: 'play', text: '▶' }) : null,
    f.kind === 'video' && f.dur ? el('span', { class: 'badge', text: formatDuration(f.dur) }) : null
  )
}

function buildFile (it, owner) {
  const f = it.f
  const sub = [formatSize(f.size)]
  if (f.w && f.h) sub.push(`${f.w}×${f.h}`)
  const info = el('div', { class: 'file-info' },
    el('div', { class: 'file-name', title: f.name, text: f.name }),
    el('div', { class: 'file-sub', text: sub.join(' · ') }),
    el('div', { class: 'prog hidden' }, el('div', { class: 'prog-bar' }, el('div')), el('div', { class: 'prog-text' }))
  )
  const actions = el('div', { class: 'card-actions' },
    it.mine
      ? el('button', { class: 'link-btn danger', text: '移除', onclick: () => removeMyFile(f.id) })
      : el('button', { class: 'link-btn', text: '下载', onclick: () => downloadItem(it) })
  )
  const isMedia = f.kind === 'image' || f.kind === 'video'
  const card = isMedia
    ? el('div', { class: 'bubble media-card' }, buildThumb(it), el('div', { class: 'media-foot' }, info, actions))
    : el('div', { class: 'bubble file-card' }, buildThumb(it), info, actions)
  return el('div', { class: 'item' + (it.mine ? ' mine' : '') },
    el('div', { class: 'item-meta', text: `${owner} · ${formatTime(f.time)}` }),
    card
  )
}

async function downloadItem (it) {
  try {
    const blob = await getBlob(it)
    saveBlob(blob, it.f.name)
  } catch (e) {
    toast('下载失败：' + errText(e))
  }
}

clipsState.onChange(() => renderFeed())

// ===== 预览器 =====
let viewerItem = null
let viewerUrl = null
let viewerStreamId = null

function releaseViewerMedia () {
  if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null }
  closeStream(viewerStreamId)
  viewerStreamId = null
}

function openViewer (it) {
  const first = !viewerItem
  viewerItem = it
  $('#viewer').classList.remove('hidden')
  $('#viewerTitle').textContent = it.f.name
  const idx = gallery.findIndex(g => g.key === it.key)
  const nav = idx >= 0 && gallery.length > 1
  $('#viewerPrev').classList.toggle('hidden', !nav)
  $('#viewerNext').classList.toggle('hidden', !nav)
  if (first) history.pushState({ viewer: 1 }, '') // 手机返回键关闭预览
  showViewerContent(it)
}

function closeViewer (fromPop = false) {
  if (!viewerItem) return
  viewerItem = null
  $('#viewer').classList.add('hidden')
  $('#viewerBody').replaceChildren()
  releaseViewerMedia()
  if (!fromPop && history.state?.viewer) history.back()
}

window.addEventListener('popstate', () => closeViewer(true))

function viewerMsg (...children) {
  $('#viewerBody').replaceChildren(el('div', { class: 'viewer-msg' }, ...children))
}

function paintViewerProgress () {
  const box = $('#viewerBody .viewer-msg .prog')
  if (!box || !viewerItem) return
  const info = progressInfo(viewerItem.f.id)
  if (!info) return
  box.className = 'prog ' + info.cls
  box.querySelector('.prog-bar > div').style.width = Math.round(info.pct * 100) + '%'
  box.querySelector('.prog-text').textContent = info.text
}

// 远端视频/音频：通过 Service Worker 边下边播，失败时回退到整段下载
function tryStreamMedia (it) {
  const f = it.f
  if (it.mine || it.custom?.local || (f.kind !== 'video' && f.kind !== 'audio')) return false
  if (!swReady || !navigator.serviceWorker.controller || blobCache.has(f.id)) return false
  const { id, url } = openStream(it)
  viewerStreamId = id
  const media = el(f.kind, { src: url, controls: '', autoplay: '', playsinline: '', preload: 'auto' })
  let fellBack = false
  media.addEventListener('error', () => {
    if (fellBack || viewerItem?.key !== it.key || viewerStreamId !== id) return
    fellBack = true
    console.warn('[stream] 边下边播失败，改为整段下载', media.error)
    closeStream(id)
    viewerStreamId = null
    showViewerContent(it, true)
  })
  $('#viewerBody').replaceChildren(media)
  media.play().catch(() => {}) // 部分浏览器 autoplay 属性不生效，点击预览本身是用户手势，可直接播放
  return true
}

async function showViewerContent (it, noStream = false) {
  const f = it.f
  releaseViewerMedia()

  if (!noStream && tryStreamMedia(it)) return

  if (!PREVIEWABLE.has(f.kind)) {
    viewerMsg(
      el('div', { class: 'big', text: KIND_ICON[f.kind] }),
      el('div', { text: '该类型无法在网页中预览' }),
      el('div', { class: 'muted', text: formatSize(f.size) + '，点右上角「保存」下载' })
    )
    return
  }

  // 加载中：先显示缩略图和进度
  const thumb = thumbUrls.get(f.id)
  viewerMsg(
    thumb ? el('img', { src: thumb, alt: '' }) : el('div', { class: 'big', text: KIND_ICON[f.kind] }),
    el('div', { class: 'prog' }, el('div', { class: 'prog-bar' }, el('div')), el('div', { class: 'prog-text', text: '正在加载…' }))
  )

  let blob
  try {
    blob = await getBlob(it)
  } catch (e) {
    if (viewerItem?.key === it.key) viewerMsg(el('div', { class: 'big', text: '⚠️' }), el('div', { text: '加载失败：' + errText(e) }))
    return
  }
  if (viewerItem?.key !== it.key) return // 用户已切换或关闭

  const body = $('#viewerBody')
  if (f.kind === 'text') {
    const text = await blob.slice(0, TEXT_PREVIEW_BYTES).text()
    const pre = el('pre', { text: text + (blob.size > TEXT_PREVIEW_BYTES ? '\n\n…… 文件过大，仅显示前 2 MB' : '') })
    body.replaceChildren(pre)
    return
  }

  // 按本地判断的类型重新包装 Blob：PDF 强制 application/pdf，防止伪装成 HTML 在本站执行脚本
  const typed = f.kind === 'pdf' ? new Blob([blob], { type: 'application/pdf' }) : blob
  viewerUrl = URL.createObjectURL(typed)
  if (f.kind === 'image') {
    const img = el('img', { src: viewerUrl, alt: f.name })
    img.onerror = () => viewerMsg(
      el('div', { class: 'big', text: '🖼️' }),
      el('div', { text: '浏览器无法显示此图片格式（如 HEIC）' }),
      el('div', { class: 'muted', text: '点右上角「保存」后用系统相册打开' })
    )
    body.replaceChildren(img)
  } else if (f.kind === 'video') {
    body.replaceChildren(el('video', { src: viewerUrl, controls: '', autoplay: '', playsinline: '' }))
  } else if (f.kind === 'audio') {
    body.replaceChildren(el('audio', { src: viewerUrl, controls: '', autoplay: '' }))
  } else if (f.kind === 'pdf') {
    body.replaceChildren(el('iframe', { src: viewerUrl, title: f.name }))
  }
}

function stepViewer (delta) {
  if (!viewerItem || gallery.length < 2) return
  const idx = gallery.findIndex(g => g.key === viewerItem.key)
  if (idx < 0) return
  openViewer(gallery[(idx + delta + gallery.length) % gallery.length])
}

$('#viewerClose').addEventListener('click', () => closeViewer())
$('#viewerPrev').addEventListener('click', () => stepViewer(-1))
$('#viewerNext').addEventListener('click', () => stepViewer(1))
$('#viewerSave').addEventListener('click', () => { if (viewerItem) downloadItem(viewerItem) })

window.addEventListener('keydown', e => {
  if (!viewerItem) return
  if (e.key === 'Escape') closeViewer()
  else if (e.key === 'ArrowLeft') stepViewer(-1)
  else if (e.key === 'ArrowRight') stepViewer(1)
})

// 手机左右滑动切换
let touchX = null
$('#viewerBody').addEventListener('touchstart', e => { touchX = e.touches.length === 1 ? e.touches[0].clientX : null }, { passive: true })
$('#viewerBody').addEventListener('touchend', e => {
  if (touchX == null) return
  const dx = e.changedTouches[0].clientX - touchX
  touchX = null
  if (Math.abs(dx) > 60 && viewerItem && viewerItem.f.kind === 'image') stepViewer(dx < 0 ? 1 : -1)
})

// ===== 输入栏 =====
const clipInput = $('#clipInput')

function autosize () {
  clipInput.style.height = 'auto'
  clipInput.style.height = Math.min(clipInput.scrollHeight + 2, 150) + 'px'
}
clipInput.addEventListener('input', autosize)

function sendClip () {
  const text = clipInput.value
  if (!text.trim()) return
  if (text.length > MAX_CLIP_CHARS) {
    toast(`单条最多 ${MAX_CLIP_CHARS} 字，长文本请存成文件发送`)
    return
  }
  const item = { id: newId(), text, from: myName, uid: selfId || '', time: Date.now() }
  clipsState.set(prev => {
    const next = [...(isArr(prev) ? prev : []), item]
    // 超过条数或体积上限时丢弃最早的记录
    while (next.length > MAX_CLIPS || (next.length > 1 && jsonBytes(next) > CLIPS_MAX_BYTES)) next.shift()
    return next
  }).catch(e => toast('发送失败：' + errText(e)))
  clipInput.value = ''
  autosize()
  if (!isMobile) clipInput.focus()
  renderFeed(true)
}

$('#sendBtn').addEventListener('click', sendClip)
clipInput.addEventListener('keydown', e => {
  // 电脑上 Enter 发送、Shift+Enter 换行；手机上回车只换行
  if (e.key === 'Enter' && !e.isComposing && ((!isMobile && !e.shiftKey) || e.ctrlKey || e.metaKey)) {
    e.preventDefault()
    sendClip()
  }
})

$('#fileInput').addEventListener('change', e => {
  addFiles(e.target.files)
  e.target.value = ''
})

// 拖拽到页面任意位置
let dragDepth = 0
const dropMask = $('#dropMask')
// 文件夹面板打开时，拖放与粘贴交给面板处理
const fsOpen = () => !$('#fsView').classList.contains('hidden')
window.addEventListener('dragenter', e => {
  if (fsOpen()) return
  if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; dropMask.classList.remove('hidden') }
})
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dropMask.classList.add('hidden')
})
window.addEventListener('dragover', e => e.preventDefault())
window.addEventListener('drop', e => {
  e.preventDefault()
  dragDepth = 0
  dropMask.classList.add('hidden')
  if (fsOpen()) return
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files)
})

// 粘贴文件或截图
window.addEventListener('paste', e => {
  const files = e.clipboardData?.files
  if (files && files.length && !fsOpen()) {
    e.preventDefault()
    addFiles(files)
  }
})

// 自己还在共享文件时，关闭页面前提醒
window.addEventListener('beforeunload', e => {
  if (myFiles.size) { e.preventDefault(); e.returnValue = '' }
})

// ===== 房间设置面板 =====
function openSheet () {
  $('#sheet').classList.remove('hidden')
  renderQr($('#qr'))
}
function closeSheet () { $('#sheet').classList.add('hidden') }

$('#roomBtn').addEventListener('click', openSheet)
$('#sheetClose').addEventListener('click', closeSheet)
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet() })
$('#copyLinkBtn').addEventListener('click', async () => {
  toast(await copyText(shareUrl) ? '链接已复制' : '复制失败')
})
$('#nameInput').value = myName
$('#nameInput').addEventListener('change', e => {
  setMyName(e.target.value)
  e.target.value = myName
})
$('#joinBtn').addEventListener('click', () => {
  const code = $('#joinInput').value.trim().toUpperCase()
  if (!/^[A-Z0-9]{4,32}$/.test(code)) { toast('房间号为 4~32 位字母或数字'); return }
  gotoRoom(code)
})
$('#joinInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#joinBtn').click() })
$('#newRoomBtn').addEventListener('click', () => gotoRoom(randomStr(6, ROOM_CHARS)))
$('#clearClipsBtn').addEventListener('click', () => {
  if (confirm('清空房间内所有人的文字记录？')) {
    clipsState.set([]).catch(() => {})
    closeSheet()
  }
})

// ===== 通话（一对一语音/视频 + 电脑共享屏幕） =====
// 信令走 call 通道：invite / accept / reject / busy / hangup / state
// 媒体用 room.addStream 只推给通话对象，屏幕共享是第二路独立的流
const callCtl = room.makeAction('call')
const CALL_RING_MS = 45000 // 无人接听超时
const canScreenShare = !isMobile && !!navigator.mediaDevices?.getDisplayMedia
let call = null
// call = { id, uid, peerId, video, role: 'caller'|'callee', state: 'calling'|'ringing'|'active',
//          local, screen, remoteStream, remoteScreen, micOn, camOn, facing,
//          remoteMic, remoteCam, remoteScreenOn, startedAt, ringTimer, tick, wakeLock }

function mediaErrText (e) {
  switch (e && e.name) {
    case 'NotAllowedError': return '未授权使用麦克风或摄像头'
    case 'NotFoundError': return '没有找到麦克风或摄像头'
    case 'NotReadableError': return '设备被其他程序占用'
    case 'OverconstrainedError': return '设备不支持所需参数'
    default: return (e && e.message) || '未知错误'
  }
}

function stopStream (s) {
  if (s) for (const t of s.getTracks()) t.stop()
}

async function getLocalMedia (video, facing = 'user') {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  // 和微信一致：手机视频通话默认外放。安卓 Chrome 按所选麦克风决定输出（扬声器/听筒），
  // 用 ideal 而不是 exact，找不到扬声器时自动退回默认设备，不会导致通话失败
  if (isMobile && video) {
    try {
      const sp = (await navigator.mediaDevices.enumerateDevices())
        .find(d => d.kind === 'audioinput' && classifyRoute(d.label)?.key === 'speaker')
      if (sp) audio.deviceId = { ideal: sp.deviceId }
    } catch { /* 首次使用尚未授权时拿不到设备名称，按默认处理 */ }
  }
  return navigator.mediaDevices.getUserMedia({
    audio,
    video: video ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false
  })
}

function sendCall (msg, peerId) {
  return callCtl.send(msg, { target: peerId }).catch(e => console.warn('[call] 信令发送失败', e))
}

function sendCallState () {
  if (!call) return
  sendCall({ op: 'state', callId: call.id, mic: call.micOn, cam: call.camOn, screen: !!call.screen }, call.peerId)
}

// 来电提示音（WebAudio 生成，无需音频文件）
let ringCtx = null
let ringTimer = 0
function startRing () {
  document.title = '📞 来电 - 传输工具'
  try {
    ringCtx = new (window.AudioContext || window.webkitAudioContext)()
    const beep = () => {
      for (const off of [0, 0.25]) {
        const o = ringCtx.createOscillator()
        const g = ringCtx.createGain()
        o.frequency.value = 480
        g.gain.value = 0.08
        o.connect(g).connect(ringCtx.destination)
        const t = ringCtx.currentTime + off
        o.start(t)
        o.stop(t + 0.18)
      }
      navigator.vibrate?.([300, 150, 300])
    }
    beep()
    ringTimer = setInterval(beep, 1600)
  } catch (e) {
    console.warn('[call] 提示音不可用', e)
  }
}
function stopRing () {
  document.title = '传输工具'
  clearInterval(ringTimer)
  ringTimer = 0
  ringCtx?.close().catch(() => {})
  ringCtx = null
  try { navigator.vibrate?.(0) } catch { /* 部分浏览器不支持 */ }
}

function requestWakeLock () {
  // 通话中保持屏幕常亮，减少手机锁屏导致的中断
  navigator.wakeLock?.request('screen').then(l => {
    if (call) call.wakeLock = l
    else l.release().catch(() => {})
  }).catch(() => {})
}

// --- 发起 ---
let callMenuUid = null
function openCallMenu (uid) {
  if (call) { renderCall(); return }
  callMenuUid = uid
  $('#callMenuTitle').textContent = '与 ' + nameOf(uid) + ' 通话'
  $('#callMenu').classList.remove('hidden')
}
function closeCallMenu () { $('#callMenu').classList.add('hidden') }

async function startCall (uid, video) {
  closeCallMenu()
  if (call) { toast('正在通话中'); return }
  if (!navigator.mediaDevices?.getUserMedia) { toast('当前浏览器不支持通话'); return }
  const peerId = peerOf(uid)
  if (!peerId) { toast('对方已离线'); return }

  const id = newId()
  call = { id, uid, peerId, video, role: 'caller', state: 'calling', micOn: true, camOn: video, facing: 'user' }
  renderCall()
  let stream
  try {
    stream = await getLocalMedia(video)
  } catch (e) {
    toast('无法开始通话：' + mediaErrText(e))
    endCall(false)
    return
  }
  if (call?.id !== id) { stopStream(stream); return } // 等待授权期间已取消
  call.local = stream
  attachLocal()
  sendCall({ op: 'invite', callId: id, video }, peerId)
  call.ringTimer = setTimeout(() => {
    if (call?.id === id && call.state === 'calling') {
      toast('对方无应答')
      endCall(true)
    }
  }, CALL_RING_MS)
  renderCall()
}

// --- 接听 / 拒绝 ---
async function acceptCall () {
  if (!call || call.state !== 'ringing') return
  stopRing()
  const id = call.id
  $('#callStatus').textContent = '正在接通…'
  let stream
  try {
    stream = await getLocalMedia(call.video)
  } catch (e) {
    toast('无法接听：' + mediaErrText(e))
    sendCall({ op: 'reject', callId: id, reason: 'media' }, call.peerId)
    endCall(false)
    return
  }
  if (call?.id !== id) { stopStream(stream); return }
  call.local = stream
  attachLocal()
  sendCall({ op: 'accept', callId: id }, call.peerId)
  room.addStream(stream, { target: call.peerId, metadata: { callId: id, kind: 'cam' } })
    .catch(e => console.warn('[call] 推流失败', e))
  goActive()
}

function rejectCall () {
  if (!call) return
  sendCall({ op: 'reject', callId: call.id }, call.peerId)
  endCall(false)
}

function goActive () {
  clearTimeout(call.ringTimer)
  call.state = 'active'
  call.startedAt = Date.now()
  call.tick = setInterval(renderCallStatus, 1000)
  requestWakeLock()
  renderCall()
}

// --- 结束 ---
function endCall (notify = true) {
  if (!call) return
  const c = call
  call = null
  if (notify) sendCall({ op: 'hangup', callId: c.id }, c.peerId)
  clearTimeout(c.ringTimer)
  clearInterval(c.tick)
  stopRing()
  for (const s of [c.screen, c.local]) {
    if (!s) continue
    try { room.removeStream(s, { target: c.peerId }) } catch { /* 对方可能已断开 */ }
    stopStream(s)
  }
  c.wakeLock?.release?.().catch(() => {})
  stopBoost()
  $('#audioPanel').classList.add('hidden')
  for (const id of ['#remoteVideo', '#remoteScreen', '#localVideo']) $(id).srcObject = null
  $('#callUnmute').classList.add('hidden')
  $('#callView').classList.add('hidden')
  if (c.startedAt) toast('通话结束 ' + formatDuration((Date.now() - c.startedAt) / 1000))
}

// --- 信令处理 ---
callCtl.onMessage((msg, { peerId, userId }) => {
  if (!msg || typeof msg !== 'object' || typeof msg.callId !== 'string') return

  if (msg.op === 'invite') {
    if (call) { sendCall({ op: 'busy', callId: msg.callId }, peerId); return }
    call = {
      id: msg.callId, uid: userId, peerId, video: !!msg.video, role: 'callee', state: 'ringing',
      micOn: true, camOn: !!msg.video, facing: 'user'
    }
    startRing()
    renderCall()
    const id = call.id
    call.ringTimer = setTimeout(() => {
      if (call?.id === id && call.state === 'ringing') {
        toast('未接来电：' + nameOf(userId))
        endCall(false)
      }
    }, CALL_RING_MS)
    return
  }

  // 其余消息必须属于当前通话
  if (!call || call.id !== msg.callId || call.peerId !== peerId) return
  switch (msg.op) {
    case 'accept':
      if (call.role !== 'caller' || call.state !== 'calling' || !call.local) return
      room.addStream(call.local, { target: peerId, metadata: { callId: call.id, kind: 'cam' } })
        .catch(e => console.warn('[call] 推流失败', e))
      goActive()
      break
    case 'reject':
      toast(msg.reason === 'media' ? '对方设备无法接听' : '对方已拒绝')
      endCall(false)
      break
    case 'busy':
      toast('对方正在通话中')
      endCall(false)
      break
    case 'hangup':
      if (call.state !== 'active') toast(call.role === 'callee' ? '对方已取消' : '对方已挂断')
      endCall(false)
      break
    case 'state':
      call.remoteMic = msg.mic !== false
      call.remoteCam = msg.cam !== false
      call.remoteScreenOn = msg.screen === true
      if (!call.remoteScreenOn) { call.remoteScreen = null; $('#remoteScreen').srcObject = null }
      renderCall()
      break
  }
})

// 远端媒体流：按 metadata.callId 匹配当前通话，kind 区分摄像头和屏幕
room.onPeerStream((stream, { peerId, metadata }) => {
  if (!call || metadata?.callId !== call.id || peerId !== call.peerId) return
  if (metadata.kind === 'screen') {
    call.remoteScreen = stream
    call.remoteScreenOn = true
    $('#remoteScreen').srcObject = stream
    $('#remoteScreen').play().catch(() => {})
  } else {
    call.remoteStream = stream
    const v = $('#remoteVideo')
    v.srcObject = stream
    if (boost && boost.stream !== stream) startBoost() // 远端流更换后重建外放增强
    v.play().then(() => $('#callUnmute').classList.add('hidden'))
      .catch(() => $('#callUnmute').classList.remove('hidden')) // 自动播放被拦截时让用户点一下
  }
  renderCall()
})

room.onUserLeave(({ userId }) => {
  if (call && call.uid === userId) {
    toast('对方已断开，通话结束')
    endCall(false)
  }
})

// --- 通话中操作 ---
function attachLocal () {
  const v = $('#localVideo')
  v.srcObject = call?.local || null
  v.play().catch(() => {})
  renderCall()
}

function toggleMic () {
  if (!call?.local) return
  call.micOn = !call.micOn
  for (const t of call.local.getAudioTracks()) t.enabled = call.micOn
  sendCallState()
  renderCall()
}

function toggleCam () {
  if (!call?.local || !call.video) return
  call.camOn = !call.camOn
  for (const t of call.local.getVideoTracks()) t.enabled = call.camOn
  sendCallState()
  renderCall()
}

async function flipCam () {
  if (!call?.local || !call.video) return
  const c = call
  const old = c.local.getVideoTracks()[0]
  const facing = c.facing === 'user' ? 'environment' : 'user'
  // 很多手机不能同时打开两个摄像头，先停掉旧的再开新的
  old?.stop()
  let track
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing } } })
    track = s.getVideoTracks()[0]
    c.facing = facing
  } catch (e) {
    toast('切换摄像头失败：' + mediaErrText(e))
    try {
      track = (await navigator.mediaDevices.getUserMedia({ video: { facingMode: c.facing } })).getVideoTracks()[0]
    } catch { return }
  }
  if (call !== c) { track.stop(); return }
  track.enabled = c.camOn
  if (old) {
    if (c.state === 'active') await room.replaceTrack(old, track, { target: c.peerId }).catch(e => console.warn('[call] 换轨失败', e))
    c.local.removeTrack(old)
  }
  c.local.addTrack(track)
  attachLocal()
}

async function toggleScreen () {
  if (!call || call.state !== 'active' || !canScreenShare) return
  if (call.screen) { stopScreen(); return }
  let s
  try {
    s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false })
  } catch (e) {
    if (e?.name !== 'NotAllowedError') toast('无法共享屏幕：' + mediaErrText(e))
    return
  }
  if (!call || call.state !== 'active') { stopStream(s); return }
  const c = call
  c.screen = s
  // 屏幕内容以文字为主，让编码器优先保证清晰度而不是帧率
  const st = s.getVideoTracks()[0]
  if (st && 'contentHint' in st) st.contentHint = 'detail'
  // 用户点浏览器自带的「停止共享」时同步结束
  s.getVideoTracks()[0]?.addEventListener('ended', () => { if (call === c && c.screen === s) stopScreen() })
  try {
    await room.addStream(s, { target: c.peerId, metadata: { callId: c.id, kind: 'screen' } })
  } catch (e) {
    toast('共享屏幕失败：' + errText(e))
    stopScreen()
    return
  }
  sendCallState()
  renderCall()
}

function stopScreen () {
  if (!call?.screen) return
  const s = call.screen
  call.screen = null
  try { room.removeStream(s, { target: call.peerId }) } catch { /* 忽略 */ }
  stopStream(s)
  sendCallState()
  renderCall()
}

// --- 声音输出（扬声器 / 听筒 / 耳机） ---
// 安卓 Chrome 不支持 setSinkId，但会把扬声器、听筒、耳机列为不同的麦克风，
// 切换麦克风时声音输出会跟着切换；电脑浏览器用 setSinkId 直接切换输出设备
const ROUTE_RULES = [
  { key: 'bt', name: '🎧 蓝牙耳机', re: /bluetooth|蓝牙/i },
  { key: 'earpiece', name: '📱 听筒', re: /earpiece|听筒|handset|receiver/i },
  { key: 'speaker', name: '🔊 扬声器（外放）', re: /speaker|扬声器|免提/i },
  { key: 'headset', name: '🎧 有线耳机', re: /headset|wired|usb|耳机/i }
]
const classifyRoute = label => ROUTE_RULES.find(r => r.re.test(label || '')) || null
let boost = null // { ctx, stream }：外放增强时远端声音改走 Web Audio

function startBoost () {
  const st = call?.remoteStream
  if (!st?.getAudioTracks().length) { toast('还没有收到对方的声音'); return }
  stopBoost()
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)()
    const gain = ctx.createGain()
    gain.gain.value = 2
    ctx.createMediaStreamSource(st).connect(gain).connect(ctx.destination)
    ctx.resume().catch(() => {})
    // Chrome 要求远端流仍挂在媒体元素上才会出声，所以元素保留、只静音
    $('#remoteVideo').muted = true
    boost = { ctx, stream: st }
  } catch (e) {
    toast('外放增强不可用：' + (e?.message || e))
  }
}

function stopBoost () {
  if (!boost) return
  boost.ctx.close().catch(() => {})
  boost = null
  $('#remoteVideo').muted = false
}

async function switchMic (deviceId) {
  const c = call
  if (!c?.local) return
  const old = c.local.getAudioTracks()[0]
  const constraints = { audio: { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }
  let s
  try {
    s = await navigator.mediaDevices.getUserMedia(constraints)
  } catch (e) {
    // 部分手机不允许同时打开两个麦克风，先关旧的再重试
    if (e?.name !== 'NotReadableError' || !old) { toast('切换失败：' + mediaErrText(e)); return }
    old.stop()
    try { s = await navigator.mediaDevices.getUserMedia(constraints) } catch (e2) { toast('切换失败：' + mediaErrText(e2)); return }
  }
  if (call !== c) { stopStream(s); return }
  const t = s.getAudioTracks()[0]
  t.enabled = c.micOn
  if (old) {
    if (c.state === 'active') await room.replaceTrack(old, t, { target: c.peerId }).catch(e => console.warn('[call] 换轨失败', e))
    c.local.removeTrack(old)
    old.stop()
  }
  c.local.addTrack(t)
  toast('已切换到 ' + (classifyRoute(t.label)?.name || t.label || '新设备'))
}

async function renderAudioPanel () {
  if (!call) return
  const list = $('#audioList')
  const v = $('#remoteVideo')
  let devs = []
  try { devs = await navigator.mediaDevices.enumerateDevices() } catch { /* 忽略 */ }
  const curMic = call.local?.getAudioTracks()[0]?.getSettings?.().deviceId
  const items = []

  if (isMobile) {
    const seen = new Set()
    for (const d of devs) {
      if (d.kind !== 'audioinput') continue
      const r = classifyRoute(d.label)
      if (!r || seen.has(r.key)) continue
      seen.add(r.key)
      items.push({ label: r.name, active: d.deviceId === curMic, run: () => switchMic(d.deviceId) })
    }
  } else if (typeof v.setSinkId === 'function') {
    const cur = v.sinkId || 'default'
    for (const d of devs) {
      if (d.kind !== 'audiooutput') continue
      items.push({
        label: d.label || (d.deviceId === 'default' ? '系统默认设备' : '输出设备'),
        active: d.deviceId === cur,
        run: () => v.setSinkId(d.deviceId).then(() => toast('已切换输出设备')).catch(e => toast('切换失败：' + (e?.message || e)))
      })
    }
  }
  if (isMobile) {
    items.push({ label: '📢 外放增强（音量×2）', toggle: true, active: !!boost, run: () => (boost ? stopBoost() : startBoost()) })
  }

  list.replaceChildren(...items.map(it => el('button', {
    class: 'audio-opt' + (it.active ? ' active' : ''),
    onclick: async () => { await it.run(); renderAudioPanel() }
  }, el('span', { text: it.label }), el('span', { class: 'mark', text: it.toggle ? (it.active ? '已开启' : '关闭') : (it.active ? '✓ 当前' : '') }))))

  const hasRoute = items.some(i => !i.toggle)
  $('#audioHint').textContent = hasRoute
    ? ''
    : isMobile
      ? '当前浏览器没有提供扬声器/听筒选项。如果声音从听筒出来，可以打开「外放增强」试试。'
      : '当前浏览器不支持切换输出设备，请在系统声音设置中切换。'
  $('#audioDevs').textContent = devs.filter(d => d.kind !== 'videoinput')
    .map(d => `${d.kind === 'audioinput' ? '输入' : '输出'}：${d.label || '（未授权，无名称）'}`).join('\n') || '无'
}

function toggleAudioPanel (show) {
  const p = $('#audioPanel')
  const open = show ?? p.classList.contains('hidden')
  p.classList.toggle('hidden', !open)
  if (open) renderAudioPanel()
}

// --- 界面 ---
function setCallBtn (sel, { show = true, off = false, ico, lbl }) {
  const b = $(sel)
  b.classList.toggle('hidden', !show)
  b.classList.toggle('off', off)
  if (ico) b.querySelector('.ico').textContent = ico
  if (lbl) b.querySelector('.lbl').textContent = lbl
}

function renderCallStatus () {
  if (!call) return
  let text
  if (call.state === 'calling') text = `正在呼叫…（${call.video ? '视频' : '语音'}通话）`
  else if (call.state === 'ringing') text = `邀请你${call.video ? '视频' : '语音'}通话`
  else {
    text = formatDuration((Date.now() - call.startedAt) / 1000)
    if (call.remoteMic === false) text += ' · 对方已静音'
    if (call.screen) text += ' · 你正在共享屏幕'
    if (call.remoteScreenOn) text += ' · 对方正在共享屏幕'
  }
  $('#callStatus').textContent = text
}

function renderCall () {
  if (!call) return
  $('#callView').classList.remove('hidden')
  const name = nameOf(call.uid)
  $('#callPeerTitle').textContent = name
  $('#callPeerName').textContent = name

  const ringing = call.role === 'callee' && call.state === 'ringing'
  const active = call.state === 'active'
  $('#callIncoming').classList.toggle('hidden', !ringing)
  $('#callControls').classList.toggle('hidden', ringing)

  const remoteVideoOn = active && call.video && call.remoteCam !== false && !!call.remoteStream?.getVideoTracks().length
  const screenOn = active && !!call.remoteScreenOn && !!call.remoteScreen
  $('#remoteScreen').classList.toggle('hidden', !screenOn)
  $('#remoteVideo').classList.toggle('invisible', !remoteVideoOn) // 只隐藏画面，声音继续播放
  $('#remoteVideo').classList.toggle('mini', screenOn && remoteVideoOn)
  $('#callAvatar').classList.toggle('hidden', remoteVideoOn || screenOn)

  const lv = $('#localVideo')
  lv.classList.toggle('hidden', !(call.video && call.local && call.camOn))
  lv.classList.toggle('mirror', call.facing === 'user')

  setCallBtn('#micBtn', { off: !call.micOn, ico: call.micOn ? '🎤' : '🔇', lbl: call.micOn ? '静音' : '取消静音' })
  setCallBtn('#camBtn', { show: call.video, off: !call.camOn, lbl: call.camOn ? '关摄像头' : '开摄像头' })
  setCallBtn('#flipBtn', { show: call.video && isMobile })
  setCallBtn('#screenBtn', { show: canScreenShare && active, off: !!call.screen, lbl: call.screen ? '停止共享' : '共享屏幕' })
  setCallBtn('#audioBtn', { show: active })
  if (!active) $('#audioPanel').classList.add('hidden')
  setCallBtn('#hangupBtn', { lbl: active ? '挂断' : '取消' })
  renderCallStatus()
}

$('#callMenuClose').addEventListener('click', closeCallMenu)
$('#callMenu').addEventListener('click', e => { if (e.target.id === 'callMenu') closeCallMenu() })
$('#callVoiceBtn').addEventListener('click', () => startCall(callMenuUid, false))
$('#callVideoBtn').addEventListener('click', () => startCall(callMenuUid, true))
$('#acceptBtn').addEventListener('click', acceptCall)
$('#rejectBtn').addEventListener('click', rejectCall)
$('#hangupBtn').addEventListener('click', () => endCall(true))
$('#micBtn').addEventListener('click', toggleMic)
$('#camBtn').addEventListener('click', toggleCam)
$('#flipBtn').addEventListener('click', flipCam)
$('#screenBtn').addEventListener('click', toggleScreen)
$('#audioBtn').addEventListener('click', () => toggleAudioPanel())
$('.call-stage').addEventListener('click', () => toggleAudioPanel(false)) // 点画面空白处收起声音面板
$('#callUnmute').addEventListener('click', () => {
  $('#remoteVideo').play().then(() => $('#callUnmute').classList.add('hidden')).catch(() => {})
})
// 关闭页面时通知对方挂断
window.addEventListener('pagehide', () => { if (call) endCall(true) })

// ===== 文件夹互访 =====
// 文件夹里的文件没有 MIME 类型，按扩展名推断，保证播放器和预览器能正确识别
const EXT_MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/plain', json: 'application/json', csv: 'text/csv'
}
const mimeOf = name => EXT_MIME[String(name).toLowerCase().split('.').pop()] || ''

// 文件夹里的文件交给主预览器打开：图片/PDF/文本整段读取，视频/音频边下边播
function openCustomPreview ({ id, name, size, getBlob, readChunk, local }) {
  openViewer({
    key: 'fs:' + id,
    type: 'file',
    mine: false,
    ownerId: null,
    custom: { getBlob, readChunk, local: !!local },
    f: { id: 'fs:' + id, name: String(name), type: mimeOf(name), size: num(size), kind: kindOf(name, mimeOf(name)), w: 0, h: 0, dur: 0, thumb: false, time: 0 }
  })
}

let fsShareCount = 0
setupFolders({
  room, $, el, toast, formatSize, formatTime, nameOf, peerOf, newId, saveBlob, errText, isMobile,
  openPreview: openCustomPreview,
  canPreview: name => PREVIEWABLE.has(kindOf(name, '')),
  onShareCount: n => { if (n !== fsShareCount) { fsShareCount = n; renderPeers() } }
})

// ===== 初始化 =====
renderPeers()
renderFeed()

room.getSelf().then(self => {
  selfId = self.userId
  profileState.set({ name: myName, device: deviceType })
  publishFiles()
  setStatus('', '已连接信令，等待其他设备')
  setBootStep('等待其他设备加入…')
  renderPeers()
  renderFeed()
  window.__appReady = true
}).catch(e => {
  setStatus('error', '初始化失败')
  toast('初始化失败：' + (e?.message || e))
})
