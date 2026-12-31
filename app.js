// 传输工具：纯静态网页，浏览器之间通过 WebRTC 点对点传输文字和文件
// 信令借助 Trystero 默认的公共 Nostr 中继，只交换加密后的连接信息，数据不经过中继

import { $, encoder, jsonBytes, isArr, num, randomStr, newId, el, formatSize, formatTime, formatDuration, safeFileName, safeMime, withTimeout, toast, copyText, saveBlob, errText, readStore, writeStore, KIND_ICON, PREVIEWABLE, TEXT_EXT, kindOf, drawThumb, makeImageMeta, makeVideoMeta, makeMeta } from './js/util.js'
import { setupCall } from './js/call.js'
import { setupDiag } from './js/diag.js'
import { setupInstall, takeSharedItems, setupNetBanner } from './js/mobile.js'
import { setupFolders } from './js/folders.js'
import { setupLanes } from './js/lanes.js'

// 依赖优先使用仓库内 vendor/ 的固定版本，失败时再依次尝试多个 CDN
const TRYSTERO_URLS = [
  './vendor/trystero.mjs',
  'https://esm.run/trystero@0.27.0',
  'https://cdn.jsdelivr.net/npm/trystero@0.27.0/+esm',
  'https://esm.sh/trystero@0.27.0'
]

const QR_URLS = [
  './vendor/qrcode.mjs',
  'https://esm.run/qrcode-generator@2.0.4',
  'https://esm.sh/qrcode-generator@2.0.4'
]

// ===== 配置 =====
// 公共中继是全局共享命名空间，appId 需全局唯一
const APP_ID = '1678662676/lan-transfer'
const MAX_FILE_BYTES = 20 * 1024 * 1024 * 1024 // 单文件上限 20 GiB（分段传输，存到本机文件夹时不占内存）
const MEMORY_WARN_BYTES = 1024 * 1024 * 1024 // 超过 1 GiB 且未设置默认下载文件夹时提示
const DL_CONCURRENCY = 4 // 下载时同时在途的分段数（单连接）
const LANE_MIN_BYTES = 8 * 1024 * 1024 // 超过这个大小的文件启用多连接并行传输
const SPEED_WINDOW_MS = 3000 // 速度按最近 3 秒统计
const DL_RETRIES = 5 // 单个分段连续失败的重试次数
const MAX_CLIPS = 50 // 文字记录最多保留条数
const MAX_CLIP_CHARS = 10000 // 单条文字最大字符数
const CLIPS_MAX_BYTES = 60000 // 共享文字记录 JSON 体积上限（库限制 64 KiB）
const FILES_MAX_BYTES = 48000 // 本人文件清单 JSON 体积上限（每用户总计 64 KiB）
const REQ_TIMEOUT_MS = 30000 // 下载请求无响应超时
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

// ===== 房间号 =====
function parseRoomCode () {
  const m = location.hash.match(/r=([A-Za-z0-9]{4,32})/)
  return m ? m[1].toUpperCase() : null
}

// 地址里没有房间号（从主屏幕图标、系统分享菜单打开）时回到上次的房间
let roomCode = parseRoomCode()
if (!roomCode) {
  const last = String(readStore('ld.lastRoom') || '')
  roomCode = /^[A-Z0-9]{4,32}$/.test(last) ? last : randomStr(6, ROOM_CHARS)
  history.replaceState(history.state, '', '#r=' + roomCode)
}
writeStore('ld.lastRoom', roomCode)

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
const { joinRoom, getRelaySockets } = await importFirst(TRYSTERO_URLS)
setBootStep('正在连接…')

// 默认的 Google STUN 在国内不可达，优先使用国内可访问的 STUN 服务器
const ICE_SERVERS = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' }
]

// ===== 加入房间 =====
const room = joinRoom({
  appId: APP_ID,
  password: 'ld:' + roomCode, // 用房间号加密信令，不知道房间号的人无法加入
  identity: 'none', // 每个标签页都是独立设备，刷新即新身份
  maxReceiveBytes: 64 * 1024 * 1024, // 文件按 1 MB 分段传输，接收缓冲不需要很大
  rtcConfig: { iceServers: ICE_SERVERS }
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
let fsApi = null // 文件夹互访模块，提供默认下载文件夹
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

// ===== 连接诊断 =====
// 点状态灯或房间设置里的「连接诊断」打开；设备条上显示每台设备的连接方式
const diag = setupDiag({
  room, $, el, toast, nameOf, getRelaySockets, iceServers: ICE_SERVERS, roomCode,
  onLinksChange: () => renderPeers()
})
$('#status').addEventListener('click', e => { e.stopPropagation(); diag.open() })
$('#diagOpenBtn').addEventListener('click', () => { $('#sheet').classList.add('hidden'); diag.open() })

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
    thumb: f.thumb === true,
    b: typeof f.b === 'string' && ID_RE.test(f.b) ? f.b : ''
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

// 具体原因与建议由连接诊断模块给出，这里只更新状态灯
room.onError(err => {
  if (err.code === 'relay-failed') setStatus('error', '信令中继全部连接失败，点击查看原因')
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
  // 对方离开后，从对方那里的下载暂停，重新连上后继续
  for (const [fileId, e] of inflight) {
    if (e.ownerId === userId) pauseFetch(fileId)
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
    const link = diag?.linkOf(uid)?.route
    chips.push(el('span', { class: 'peer callable', title: '点击发起语音或视频通话' + (link ? `（${link.label}）` : ''), onclick: () => callApi.openCallMenu(uid) },
      icon(p?.device) + ' ' + (p?.name || '连接中…'),
      link ? el('span', { class: 'link-tag ' + link.key, text: link.label }) : null,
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
    w: e.w || 0, h: e.h || 0, dur: e.dur || 0, thumb: !!e.thumb, ...(e.b ? { b: e.b } : {})
  }))
}

function publishFiles () {
  return filesState.set(myFileList()).catch(e => console.warn('[files]', e))
}

async function addFiles (fileList) {
  const files = [...fileList]
  if (!files.length) return
  if (files.length > 3) toast(`正在处理 ${files.length} 个文件…`)
  // 同一批发送的多张图片/视频在消息流里合并为一张相册卡片
  const batch = files.filter(f => ['image', 'video'].includes(kindOf(f.name, f.type))).length > 1 ? newId() : ''
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      toast(`${file.name} 超过 ${formatSize(MAX_FILE_BYTES)}，已跳过`)
      continue
    }
    const id = newId()
    const kind = kindOf(file.name, file.type)
    const entry = { file, time: Date.now(), kind, w: 0, h: 0, dur: 0, thumb: null, b: (kind === 'image' || kind === 'video') ? batch : '' }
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

// 提供方：按请求返回文件的一个分段，并按对方记录发送进度
const upSeen = new Map() // 'fileId|peerId' -> { set, timer }
async function readMyChunk (fileId, idxRaw, peerId) {
  const e = myFiles.get(fileId)
  if (!e) throw new Error('文件已移除')
  const idx = Number(idxRaw)
  const start = idx * CHUNK_BYTES
  if (!Number.isInteger(idx) || idx < 0 || (start >= e.file.size && !(idx === 0 && e.file.size === 0))) throw new Error('分段越界')
  const end = Math.min(e.file.size, start + CHUNK_BYTES)
  const buf = new Uint8Array(await e.file.slice(start, end).arrayBuffer())
  trackUpload(fileId, peerId || '?', idx, Math.max(1, Math.ceil(e.file.size / CHUNK_BYTES)))
  return buf
}
rangeReq.onRequest((d, ctx) => readMyChunk(d?.fileId, d?.idx, ctx?.peerId))

// 大文件额外建立多条连接并行传输（同一连接的吞吐有上限）
const lanes = setupLanes({ room, iceServers: ICE_SERVERS, readChunk: readMyChunk })
window.__lanes = lanes // 便于测试和排查

function trackUpload (fileId, peerId, idx, total) {
  const k = fileId + '|' + peerId
  let s = upSeen.get(k)
  if (!s) upSeen.set(k, (s = { set: new Set(), timer: 0 }))
  s.set.add(idx)
  clearTimeout(s.timer)
  const done = s.set.size >= total
  setUp(fileId, peerId, done ? null : s.set.size / total)
  // 完成或 15 秒没有新请求（预览只取部分分段）时清除进度
  s.timer = setTimeout(() => { upSeen.delete(k); setUp(fileId, peerId, null) }, done ? 0 : 15000)
  if (done) upSeen.delete(k)
}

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

// 分段下载：按 1 MB 分段向上传方请求，同时 DL_CONCURRENCY 个分段在途
// 对方断开时任务暂停，同一设备重新连上后从未完成的分段继续（断点续传）
// sink 决定数据去向：内存（预览 / 浏览器下载）或本机默认文件夹（边收边写，不占内存）
function memorySink (type) {
  const parts = []
  return {
    writeChunk: async (pos, data) => { parts[pos / CHUNK_BYTES] = data },
    close: async () => new Blob(parts, { type: safeMime(type) || 'application/octet-stream' }),
    abort: async () => {}
  }
}

function fetchFile (ownerId, f, sinkFactory = null) {
  const cached = !sinkFactory && blobCache.get(f.id)
  if (cached) return Promise.resolve(cached)
  const existing = inflight.get(f.id)
  if (existing) {
    if (existing.paused) resumeFetch(f.id)
    return existing.promise
  }
  if (!peerOf(ownerId)) return Promise.reject(new Error('对方已离线'))

  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  const total = Math.max(1, Math.ceil(f.size / CHUNK_BYTES))
  const entry = {
    ownerId, f, resolve, reject, promise, total, done: new Set(), next: 0, active: 0, paused: false,
    toMemory: !sinkFactory, sinkP: Promise.resolve(sinkFactory ? sinkFactory() : memorySink(f.type)), retries: 0,
    samples: [] // [时间, 累计字节]，用于计算速度
  }
  inflight.set(f.id, entry)
  setDown(f.id, { pct: 0, status: 'active', speed: 0 })
  entry.sinkP.then(() => { pumpFetch(f.id); prepareLanes(f.id) }, err => finishFetch(f.id, err))
  return promise
}

// 大文件：建立额外连接，建好后提高并发；先用原通道开始传，不等待
function prepareLanes (fileId) {
  const e = inflight.get(fileId)
  if (!e || e.f.size < LANE_MIN_BYTES) return
  lanes.ensure(peerOf(e.ownerId)).then(() => pumpFetch(fileId)).catch(() => {})
}

function concurrencyOf (e) {
  return Math.max(DL_CONCURRENCY, lanes.capacity(peerOf(e.ownerId)))
}

// 记录已收字节，按最近几秒计算速度（字节/秒）
function noteSpeed (e, bytes) {
  const now = Date.now()
  const last = e.samples.length ? e.samples[e.samples.length - 1][1] : 0
  e.samples.push([now, last + bytes])
  while (e.samples.length > 2 && now - e.samples[0][0] > SPEED_WINDOW_MS) e.samples.shift()
  const [t0, b0] = e.samples[0]
  return now - t0 >= 500 ? ((last + bytes - b0) * 1000) / (now - t0) : 0
}

function pumpFetch (fileId) {
  const e = inflight.get(fileId)
  if (!e || e.paused) return
  while (e.active < concurrencyOf(e)) {
    while (e.next < e.total && e.done.has(e.next)) e.next++
    if (e.next >= e.total) break
    const idx = e.next++
    e.active++
    loadChunk(e, idx).then(bytes => {
      e.active--
      if (inflight.get(fileId) !== e) return // 已取消或已结束
      e.retries = 0
      e.done.add(idx)
      const speed = noteSpeed(e, bytes)
      setDown(fileId, speed ? { pct: e.done.size / e.total, speed } : { pct: e.done.size / e.total })
      if (e.done.size === e.total) finishFetch(fileId, null)
      else pumpFetch(fileId)
    }, err => {
      e.active--
      if (inflight.get(fileId) !== e) return // 已取消或已结束
      e.next = Math.min(e.next, idx) // 失败的分段稍后重试
      if (!peerOf(e.ownerId) || err?.kind === 'disconnected') { pauseFetch(fileId); return }
      if (err?.message === '文件已移除' || ++e.retries > DL_RETRIES) { finishFetch(fileId, err); return }
      setTimeout(() => pumpFetch(fileId), 800 * e.retries)
    })
  }
}

async function loadChunk (e, idx) {
  const peerId = peerOf(e.ownerId)
  if (!peerId) { const err = new Error('对方已断开'); err.kind = 'disconnected'; throw err }
  const key = e.f.id + ':' + idx
  const expect = Math.min(CHUNK_BYTES, e.f.size - idx * CHUNK_BYTES)
  let data = chunkCache.get(key)
  if (!data) {
    // 优先走额外连接；没有可用连接或连接中途断开时改走原通道
    const viaLane = lanes.request(peerId, e.f.id, idx, expect)
    if (viaLane) data = await viaLane.catch(err => { if (err?.kind === 'lane') return null; throw err })
    if (!data) data = await rangeReq.request({ fileId: e.f.id, idx }, { target: peerId, timeoutMs: REQ_TIMEOUT_MS })
    if (!(data instanceof Uint8Array)) throw new Error('分段数据无效')
  }
  if (data.byteLength !== expect && e.f.size > 0) throw new Error('分段长度不一致')
  if (e.cancelled) return 0 // 取消后到达的数据不再写入
  await (await e.sinkP).writeChunk(idx * CHUNK_BYTES, data)
  return data.byteLength
}

// 用户取消下载：停止拉取，丢弃已收到的部分（写入文件夹的半成品由 sink.abort 清理）
function cancelFetch (fileId) {
  const e = inflight.get(fileId)
  if (!e) return
  e.cancelled = true
  const err = new Error('已取消')
  err.cancelled = true
  finishFetch(fileId, err)
}

function pauseFetch (fileId) {
  const e = inflight.get(fileId)
  if (!e || e.paused) return
  e.paused = true
  setDown(fileId, { status: 'paused', msg: '对方已断开，重新连上后自动继续' })
}

function resumeFetch (fileId) {
  const e = inflight.get(fileId)
  if (!e || !e.paused) return
  e.paused = false
  e.retries = 0
  e.next = 0
  e.samples = []
  setDown(fileId, { status: 'active', msg: '', speed: 0 })
  pumpFetch(fileId)
  prepareLanes(fileId)
}

// 同一设备重新连上（网络恢复、手机回到前台）时继续暂停的下载
room.onUserJoin(({ userId }) => {
  for (const [id, e] of inflight) if (e.paused && e.ownerId === userId) setTimeout(() => resumeFetch(id), 600)
})

async function finishFetch (fileId, err) {
  const e = inflight.get(fileId)
  if (!e) return
  inflight.delete(fileId)
  const sink = await e.sinkP.catch(() => null)
  if (err) {
    if (err.cancelled) {
      // 取消时立即收起进度条，不显示成失败
      downProg.delete(fileId)
      paintProgress(fileId)
      if (viewerItem?.f.id === fileId) paintViewerProgress()
    } else {
      setDown(fileId, { status: 'error', msg: errText(err) })
    }
    await sink?.abort().catch(() => {})
    e.reject(err)
    return
  }
  try {
    const result = await sink.close()
    if (e.toMemory) cachePut(fileId, result)
    setDown(fileId, { pct: 1, status: 'done' })
    e.resolve(result)
  } catch (closeErr) {
    setDown(fileId, { status: 'error', msg: errText(closeErr) })
    e.reject(closeErr)
  }
}

// 旧版本使用的整段传输通道：只保留提供方，兼容尚未刷新的旧页面
fileData.onReceive(() => false)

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
  if (next.status === 'done' || next.status === 'error') {
    setTimeout(() => {
      const s = downProg.get(fileId)?.status
      if (s === 'done' || s === 'error') { downProg.delete(fileId); paintProgress(fileId) }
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
    if (d.status === 'done') return { cls: 'done', pct: 1, text: d.msg || '已完成' }
    if (d.status === 'paused') return { cls: 'paused', cancel: true, pct: d.pct || 0, text: `已暂停 ${Math.round((d.pct || 0) * 100)}% · ${d.msg}` }
    return { cls: '', cancel: inflight.has(fileId), pct: d.pct || 0, text: '接收中 ' + Math.round((d.pct || 0) * 100) + '%' + (d.speed > 0 ? ` · ${formatSize(Math.round(d.speed))}/s` : '') }
  }
  const u = upProg.get(fileId)
  if (u && u.size) {
    const avg = [...u.values()].reduce((a, b) => a + b, 0) / u.size
    return { cls: '', pct: avg, text: `正在发送给 ${u.size} 台设备 ${Math.round(avg * 100)}%` }
  }
  return null
}

function paintProgress (fileId) {
  // 相册成员的进度显示在相册卡片上
  const c = nodeCache.get(albumOf.get(fileId)) || nodeCache.get('f:' + fileId)
  if (!c) return
  const box = c.node.querySelector('.prog')
  if (!box) return
  const info = progressInfo(fileId)
  box.classList.toggle('hidden', !info)
  if (!info) return
  box.className = 'prog ' + info.cls
  box.dataset.fid = fileId
  box.querySelector('.prog-bar > div').style.width = Math.round(info.pct * 100) + '%'
  box.querySelector('.prog-text').textContent = info.text
  box.querySelector('.prog-cancel')?.classList.toggle('hidden', !info.cancel)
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

// 同一设备、同一批次的图片/视频合并为相册（至少 2 个），放在该批第一个文件的位置
const albumOf = new Map() // fileId -> 相册 key
function groupItems (items) {
  const out = []
  const albums = new Map()
  for (const it of items) {
    const b = it.type === 'file' && it.f.b ? it.ownerId + '|' + it.f.b : null
    if (!b) { out.push(it); continue }
    let a = albums.get(b)
    if (!a) {
      a = { key: 'a:' + b, type: 'album', time: it.time, mine: it.mine, ownerId: it.ownerId, members: [] }
      albums.set(b, a)
      out.push(a)
    }
    a.members.push(it)
  }
  albumOf.clear()
  return out.map(a => {
    if (a.type !== 'album') return a
    if (a.members.length < 2) return a.members[0]
    for (const m of a.members) albumOf.set(m.f.id, a.key)
    return a
  })
}

function renderFeed (forceScroll = false) {
  const near = isNearBottom()
  const flat = collectItems()
  const items = groupItems(flat)
  const nodes = []
  const used = new Set()
  for (const it of items) {
    const owner = it.mine ? '我' : (it.type === 'clip' ? it.c.from : nameOf(it.ownerId))
    const sig = JSON.stringify([it.mine, owner, it.c || it.f || it.members.map(m => m.f)])
    let c = nodeCache.get(it.key)
    if (!c || c.sig !== sig) {
      c = { sig, node: it.type === 'clip' ? buildClip(it, owner) : it.type === 'album' ? buildAlbum(it, owner) : buildFile(it, owner) }
      nodeCache.set(it.key, c)
    }
    used.add(it.key)
    if (it.type === 'album') for (const m of it.members) used.add(m.key) // 保留成员缩略图
    nodes.push(c.node)
  }
  for (const k of nodeCache.keys()) if (!used.has(k)) nodeCache.delete(k)

  // 回收已消失文件的缩略图
  for (const [id, url] of thumbUrls) {
    if (!used.has('f:' + id)) { URL.revokeObjectURL(url); thumbUrls.delete(id); thumbState.delete(id) }
  }

  $('#feed').replaceChildren(...nodes)
  for (const it of flat) if (it.type === 'file') paintProgress(it.f.id)
  gallery = flat.filter(i => i.type === 'file' && (i.f.kind === 'image' || i.f.kind === 'video'))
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

// 卡片上的进度条；下载中或暂停时显示「取消」，取消的是当前显示进度的那个文件（相册里是正在下载的那张）
function progBox () {
  const box = el('div', { class: 'prog hidden' }, el('div', { class: 'prog-bar' }, el('div')))
  const cancel = el('button', {
    class: 'link-btn prog-cancel hidden',
    text: '取消',
    title: '取消下载',
    onclick: ev => { ev.stopPropagation(); if (box.dataset.fid) cancelFetch(box.dataset.fid) }
  })
  box.append(el('div', { class: 'prog-row' }, el('div', { class: 'prog-text' }), cancel))
  return box
}

function buildFile (it, owner) {
  const f = it.f
  const sub = [formatSize(f.size)]
  if (f.w && f.h) sub.push(`${f.w}×${f.h}`)
  const info = el('div', { class: 'file-info' },
    el('div', { class: 'file-name', title: f.name, text: f.name }),
    el('div', { class: 'file-sub', text: sub.join(' · ') }),
    progBox()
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

// 下载：设置了默认下载文件夹时边收边写入该文件夹（不占内存、不限 1 GB）；否则走浏览器下载
function buildAlbum (a, owner) {
  const ms = a.members
  const shown = ms.slice(0, 9)
  const grid = el('div', { class: 'album-grid n' + Math.min(shown.length, 9) })
  shown.forEach((it, i) => {
    const f = it.f
    const img = el('img', { 'data-thumb': f.id, alt: '', class: 'hidden', loading: 'lazy' })
    const url = thumbUrls.get(f.id)
    if (url) { img.src = url; img.classList.remove('hidden') } else if (!it.mine && f.thumb) wantThumb(it.ownerId, f.id)
    grid.append(el('div', { class: 'album-cell', title: f.name, onclick: () => openViewer(it) },
      el('span', { text: KIND_ICON[f.kind] }), img,
      f.kind === 'video' ? el('span', { class: 'play', text: '▶' }) : null,
      i === 8 && ms.length > 9 ? el('span', { class: 'more', text: '+' + (ms.length - 9) }) : null))
  })
  const size = ms.reduce((s, m) => s + m.f.size, 0)
  const imgs = ms.filter(m => m.f.kind === 'image').length
  const desc = [imgs && `${imgs} 张图片`, ms.length - imgs && `${ms.length - imgs} 个视频`].filter(Boolean).join('、')
  const info = el('div', { class: 'file-info' },
    el('div', { class: 'file-name', text: desc }),
    el('div', { class: 'file-sub', text: formatSize(size) }),
    progBox())
  const act = a.mine
    ? el('button', { class: 'link-btn danger', text: '全部移除', onclick: () => { for (const m of ms) removeMyFile(m.f.id) } })
    : el('button', { class: 'link-btn', text: '全部下载', onclick: () => downloadAlbum(a) })
  return el('div', { class: 'item' + (a.mine ? ' mine' : '') },
    el('div', { class: 'item-meta', text: `${owner} · ${formatTime(a.time)}` }),
    el('div', { class: 'bubble album-card' }, grid, el('div', { class: 'album-foot' }, info, act)))
}

// 相册依次下载，避免一次占满带宽
async function downloadAlbum (a) {
  for (const m of a.members) {
    if (await downloadItem(m) === 'cancelled') break // 取消其中一张时，剩下的也不再下载
  }
}

async function downloadItem (it) {
  try {
    const dir = !it.mine && !it.custom && !inflight.has(it.f.id) ? await fsApi?.defaultDir(true) : null
    if (dir) {
      let w = null
      const cached = blobCache.get(it.f.id)
      if (cached) {
        // 已预览过、在内存缓存里：直接写入文件夹，不再重新传输
        w = await fsApi.openDefaultWriter(dir, it.f.name)
        for (let pos = 0; pos < cached.size; pos += CHUNK_BYTES) {
          await w.writeChunk(pos, new Uint8Array(await cached.slice(pos, pos + CHUNK_BYTES).arrayBuffer()))
        }
        await w.close()
      } else {
        await fetchFile(it.ownerId, it.f, async () => (w = await fsApi.openDefaultWriter(dir, it.f.name)))
      }
      const msg = `已保存到「${w.dirName}」${w.name !== it.f.name ? `（${w.name}）` : ''}`
      setDown(it.f.id, { status: 'done', msg })
      toast(msg)
      w.refresh()
      return
    }
    if (!it.mine && !it.custom && it.f.size > MEMORY_WARN_BYTES) {
      toast('文件较大：在「📁 文件夹」里把本机文件夹设为默认下载位置，可直接写入磁盘，更省内存')
    }
    const blob = await getBlob(it)
    saveBlob(blob, it.f.name)
  } catch (e) {
    if (e?.cancelled) { toast('已取消下载'); return 'cancelled' }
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

// 发送一条文字记录；返回是否已发送
function postClip (text) {
  if (!text.trim()) return false
  if (text.length > MAX_CLIP_CHARS) {
    toast(`单条最多 ${MAX_CLIP_CHARS} 字，长文本请存成文件发送`)
    return false
  }
  const item = { id: newId(), text, from: myName, uid: selfId || '', time: Date.now() }
  clipsState.set(prev => {
    const next = [...(isArr(prev) ? prev : []), item]
    // 超过条数或体积上限时丢弃最早的记录
    while (next.length > MAX_CLIPS || (next.length > 1 && jsonBytes(next) > CLIPS_MAX_BYTES)) next.shift()
    return next
  }).catch(e => toast('发送失败：' + errText(e)))
  return true
}

function sendClip () {
  if (!postClip(clipInput.value)) return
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

// ===== 通话 =====
const callApi = setupCall({ room, $, el, toast, nameOf, peerOf, newId, formatDuration, isMobile, errText })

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
fsApi = setupFolders({
  room, $, el, toast, formatSize, formatTime, nameOf, peerOf, newId, saveBlob, errText, isMobile,
  openPreview: openCustomPreview,
  canPreview: name => PREVIEWABLE.has(kindOf(name, '')),
  onShareCount: n => { if (n !== fsShareCount) { fsShareCount = n; renderPeers() } }
})

// ===== 初始化 =====
renderPeers()
renderFeed()

// ===== 手机端：安装引导、断线提示 =====
setupInstall({ $, toast })
setupNetBanner({ room, $, nameOf, pausedCount: () => [...inflight.values()].filter(e => e.paused).length })

room.getSelf().then(async self => {
  selfId = self.userId
  profileState.set({ name: myName, device: deviceType })
  publishFiles()
  setStatus('', '已连接信令，等待其他设备')
  setBootStep('等待其他设备加入…')
  renderPeers()
  renderFeed()
  // 从系统分享菜单进入：导入分享的文件和文字
  try {
    const shared = await takeSharedItems()
    if (shared) {
      if (shared.files.length) await addFiles(shared.files)
      if (shared.text) postClip(shared.text)
      if (shared.files.length || shared.text) toast(`已发送分享的${shared.files.length ? ` ${shared.files.length} 个文件` : ''}${shared.text ? ' 文字' : ''}到房间 ${roomCode}`)
    }
  } catch (e) {
    console.warn('[share]', e)
  }
  window.__appReady = true
}).catch(e => {
  setStatus('error', '初始化失败')
  toast('初始化失败：' + (e?.message || e))
})
