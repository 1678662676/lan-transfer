// 传输工具：纯静态网页，浏览器之间通过 WebRTC 点对点传输文字和文件
// 信令借助 Trystero 默认的公共 Nostr 中继，只交换加密后的连接信息，数据不经过中继

import { $, encoder, jsonBytes, isArr, num, randomStr, newId, el, formatSize, formatTime, formatDuration, safeFileName, safeMime, withTimeout, toast, copyText, saveBlob, errText, readStore, writeStore, KIND_ICON, PREVIEWABLE, TEXT_EXT, kindOf, drawThumb, makeImageMeta, makeVideoMeta, makeMeta } from './js/util.js'
import { setupCall } from './js/call.js'
import { setupDiag } from './js/diag.js'
import { setupInstall, takeSharedItems, setupNetBanner } from './js/mobile.js'
import { setupFolders } from './js/folders.js'
import { setupLanes } from './js/lanes.js'
import { setupFast } from './js/fast.js'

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
const STOPPED_MSG = '对方已停止发送'
const FATAL_ERRORS = new Set(['文件已移除', '文件已被移除', STOPPED_MSG]) // 这些错误重试也没用，直接结束
const XFER_HISTORY_MAX = 30 // 传输列表保留的已结束记录数
const DL_MARK_MAX = 500 // 本机记住的「已下载」文件数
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
const fastReq = room.makeAction('fast-lan', { kind: 'request' })

let selfId = null
let hasFileItems = false // 消息流里有文件时显示「多选」
let netBanner = null // 顶部提示条（mobile.js）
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
const fastUploads = new Set()
const batchQueue = new Map()
let batchRunning = false
let batchCurrent = null
let fastIssue = ''
const fast = setupFast({
  onState: s => {
    const bar = $('#fastStatus')
    bar.classList.toggle('hidden', !s.enabled)
    bar.textContent = s.enabled
      ? `⚡ 局域网高速已启用 · 已准备 ${s.staged} 个文件${s.preparing ? ` · 正在准备 ${s.current ? s.current.name + ' ' + s.current.pct + '%' : s.preparing + ' 个'}` : ''}。${fastIssue || '实际线路显示在下载进度中。'}`
      : ''
    $('#fastBtn').classList.toggle('fast-on', s.enabled)
  },
  onStaged: () => { fastIssue = ''; publishFiles() },
  onStageError: name => {
    fastIssue = '暂存失败，请检查磁盘空间或重启助手。'
    $('#fastStatus').textContent = '⚡ ' + name + ' 暂存失败，仍可使用网页传输。请检查磁盘空间或重启助手。'
  },
  onProgress: (id, peer, bytes) => {
    const size = myFiles.get(id)?.file.size
    if (size) {
      fastUploads.add(id + '|' + peer)
      setUp(id, peer, Math.min(1, bytes / size))
    }
  },
  onEnd: (id, peer) => {
    fastUploads.delete(id + '|' + peer)
    setUp(id, peer, null)
  }
})
$('#fastBtn').addEventListener('click', async () => {
  const probe = $('#fastProbe')
  $('#fastEnable').textContent = fast.enabled ? '关闭高速模式' : '启用高速模式'
  probe.textContent = fast.enabled ? '当前已启用' : '正在连接本机助手…'
  $('#fastDialog').showModal()
  if (!fast.enabled) {
    try { probe.textContent = await fast.probe() ? '✓ 已发现本机助手' : '助手版本不匹配，请重新下载' }
    catch { probe.textContent = '未发现助手。请运行助手，或允许浏览器访问本机。' }
  }
})
$('#fastClose').addEventListener('click', () => $('#fastDialog').close())
$('#fastEnable').addEventListener('click', async () => {
  if (fast.enabled) {
    writeStore('ld.fast', '0')
    await fast.disable()
    publishFiles()
    $('#fastDialog').close()
    toast('已关闭高速模式')
    return
  }
  try {
    await connectFast()
    writeStore('ld.fast', '1')
    $('#fastDialog').close()
    toast('高速模式已启用，正在暂存共享文件')
  } catch { toast('未连接到助手，请先运行传输助手并允许浏览器访问本机') }
})

let fastConnecting = false
async function connectFast () {
  await fast.enable()
  for (const [id, entry] of myFiles) fast.stage(id, entry.file)
}
async function checkFast () {
  if (readStore('ld.fast') !== '1' || fastConnecting) return
  fastConnecting = true
  try {
    if (fast.enabled && await fast.alive().catch(() => false)) return
    if (fast.enabled) { await fast.disable(); publishFiles() }
    await connectFast()
  } catch {
    const bar = $('#fastStatus')
    bar.classList.remove('hidden')
    bar.textContent = '局域网助手未连接，当前使用 WebRTC。启动助手后会自动恢复高速模式。'
  } finally { fastConnecting = false }
}
setInterval(checkFast, 15000)
if (readStore('ld.fast') === '1') setTimeout(checkFast, 0)

const peerOf = userId => room.getUsers()[userId]?.peerIds?.[0]
const nameOf = userId => {
  const name = (userId === selfId ? myName : profileState.get(userId)?.name) || '未知设备'
  const peers = Object.keys(room.getUsers()).filter(id => profileState.get(id)?.name === name)
  return peers.length + Number(myName === name) > 1 ? name + ' · ' + String(userId).slice(-4) : name
}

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
    fast: f.fast === true,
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
      icon(p?.device) + ' ' + (p?.name ? nameOf(uid) : '连接中…'),
      link ? el('span', { class: 'link-tag ' + link.key, text: link.label }) : null,
      el('span', { class: 'call-hint', text: '📞' })))
  }
  chips.push(el('span', { class: 'peer invite', onclick: openSheet }, '＋ 邀请设备'))
  // 传输列表、多选入口：内容由 renderXferChip / renderFeed 更新
  bar.replaceChildren(...chips)
  renderXferChip()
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
    w: e.w || 0, h: e.h || 0, dur: e.dur || 0, thumb: !!e.thumb, ...(e.b ? { b: e.b } : {}),
    ...(fast.sizeOf(id) ? { fast: true } : {})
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
    fast.stage(id, file)
    publishFiles()
    renderFeed(true)
  }
}

function removeMyFile (id) {
  fast.remove(id)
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
const upSeen = new Map() // 'fileId|peerId' -> { set, timer, token }
const stoppedUploads = new Map() // 'fileId|peerId' -> 被停止的那次下载的 token
async function readMyChunk (fileId, idxRaw, peerId, tokenRaw) {
  const e = myFiles.get(fileId)
  if (!e) throw new Error('文件已移除')
  const token = typeof tokenRaw === 'string' ? tokenRaw.slice(0, 32) : ''
  // 发送方点了「停止」：拒绝这一次下载的后续分段；对方重新点下载会换新 token，不受影响
  if (stoppedUploads.get(fileId + '|' + peerId) === token) throw new Error(STOPPED_MSG)
  const idx = Number(idxRaw)
  const start = idx * CHUNK_BYTES
  if (!Number.isInteger(idx) || idx < 0 || (start >= e.file.size && !(idx === 0 && e.file.size === 0))) throw new Error('分段越界')
  const end = Math.min(e.file.size, start + CHUNK_BYTES)
  const buf = new Uint8Array(await e.file.slice(start, end).arrayBuffer())
  trackUpload(fileId, peerId || '?', idx, Math.max(1, Math.ceil(e.file.size / CHUNK_BYTES)), token)
  return buf
}
rangeReq.onRequest((d, ctx) => readMyChunk(d?.fileId, d?.idx, ctx?.peerId, d?.j))

// 停止给某台设备发送某个文件（peerId 省略时停止给所有设备发送）
function stopUpload (fileId, peerId = null) {
  for (const g of fast.stop(fileId, peerId)) stoppedUploads.set(fileId + '|' + g.peer, g.transfer)
  for (const [k, s] of [...upSeen]) {
    const [fid, pid] = k.split('|')
    if (fid !== fileId || (peerId && pid !== peerId)) continue
    stoppedUploads.set(k, s.token)
    clearTimeout(s.timer)
    upSeen.delete(k)
    setUp(fileId, pid, null)
  }
}

fastReq.onRequest(async (d, { peerId }) => {
  if (!d || typeof d.fileId !== 'string' || typeof d.token !== 'string' ||
      !ID_RE.test(d.token) || !userOfPeer(peerId)) throw new Error('请求无效')
  const k = d.fileId + '|' + peerId
  if (d.op === 'release') { fast.revoke(d.fileId, peerId, d.token); return { ok: true } }
  if (d.op !== 'grant' || stoppedUploads.get(k) === d.token) throw new Error(STOPPED_MSG)
  const g = await fast.grant(d.fileId, peerId, d.token)
  if (!g) throw new Error('高速模式不可用')
  return g
})

// 由 peerId 找到对应设备的 userId
function userOfPeer (peerId) {
  for (const [uid, u] of Object.entries(room.getUsers())) if (u?.peerIds?.includes(peerId)) return uid
  return null
}
const peerName = peerId => { const uid = userOfPeer(peerId); return uid ? nameOf(uid) : '已离开的设备' }

// 大文件额外建立多条连接并行传输（同一连接的吞吐有上限）
const lanes = setupLanes({ room, iceServers: ICE_SERVERS, readChunk: readMyChunk })
window.__lanes = lanes // 便于测试和排查

function trackUpload (fileId, peerId, idx, total, token = '') {
  const k = fileId + '|' + peerId
  let s = upSeen.get(k)
  if (!s || s.token !== token) {
    // 新的一次下载：重新统计进度
    if (s) clearTimeout(s.timer)
    upSeen.set(k, (s = { set: new Set(), timer: 0, token }))
  }
  s.set.add(idx)
  clearTimeout(s.timer)
  const done = s.set.size >= total
  setUp(fileId, peerId, done ? null : s.set.size / total)
  // 完成或 15 秒没有新请求（预览只取部分分段）时清除进度
  s.timer = setTimeout(() => { upSeen.delete(k); setUp(fileId, peerId, null) }, done ? 0 : 15000)
  if (done) upSeen.delete(k)
}

function chunkPut (key, data) {
  const old = chunkCache.get(key)
  if (old) { chunkCacheBytes -= old.byteLength; chunkCache.delete(key) }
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
  const old = blobCache.get(fileId)
  if (old) { blobCacheBytes -= old.size; blobCache.delete(fileId) }
  blobCache.set(fileId, blob)
  blobCacheBytes += blob.size
  // 超出上限时淘汰最早的缓存，至少保留当前这一个
  for (const [k, b] of blobCache) {
    if (blobCacheBytes <= CACHE_MAX_BYTES || k === fileId) break
    blobCache.delete(k)
    blobCacheBytes -= b.size
  }
}

function getBlob (item, purpose = 'preview') {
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
  return fetchFile(item.ownerId, item.f, null, purpose)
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

// purpose：'preview'（只为预览，关闭预览时自动取消）或 'download'（用户要保存）
function fetchFile (ownerId, f, sinkFactory = null, purpose = 'preview') {
  const cached = !sinkFactory && blobCache.get(f.id)
  if (cached) return Promise.resolve(cached)
  const existing = inflight.get(f.id)
  if (existing) {
    existing.purposes.add(purpose)
    if (existing.paused && peerOf(existing.ownerId)) resumeFetch(f.id) // 再次点下载等于继续 / 重试
    return existing.promise
  }
  if (!peerOf(ownerId)) return Promise.reject(new Error('对方已离线'))

  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  promise.catch(() => {}) // 调用方各自处理；取消预览时没有人等待结果
  const total = Math.max(1, Math.ceil(f.size / CHUNK_BYTES))
  const entry = {
    ownerId, f, resolve, reject, promise, total, done: new Set(), pending: new Set(), retry: new Set(), next: 0, active: 0, paused: false, failed: false, epoch: 0,
    window: DL_CONCURRENCY, tuneAt: 0, latency: 0, bestRate: 0, windowBytes: 0, failures: new Map(),
    toMemory: !sinkFactory, sinkP: Promise.resolve(sinkFactory ? sinkFactory() : memorySink(f.type)),
    purposes: new Set([purpose]),
    ownerName: nameOf(ownerId), // 对方离线后传输列表仍能显示来源
    startedAt: Date.now(),
    token: newId(), // 本次下载的标识：发送方「停止」只针对这一次，重新下载会换新标识
    samples: [] // [时间, 累计字节]，用于计算速度
  }
  inflight.set(f.id, entry)
  setDown(f.id, { pct: 0, status: 'active', speed: 0, eta: 0, route: '', routeNote: '', msg: '' })
  entry.sinkP.then(() => { pumpFetch(f.id); prepareLanes(f.id) }, err => finishFetch(f.id, err))
  return promise
}

// 大文件：建立额外连接，建好后提高并发；先用原通道开始传，不等待
function prepareLanes (fileId) {
  const e = inflight.get(fileId)
  if (!e || e.f.size < LANE_MIN_BYTES || (fast.enabled && e.f.fast && !e.fastFailed)) return
  lanes.ensure(peerOf(e.ownerId)).then(count => {
    if (inflight.get(fileId) !== e || e.paused) return
    if (count && !e.failures.size) e.window = Math.max(e.window, Math.min(12, lanes.capacity(peerOf(e.ownerId))))
    pumpFetch(fileId)
  }).catch(() => {})
}

function concurrencyOf (e) {
  return Math.min(12, Math.max(2, e.window))
}

// 根据近期分段延迟和吞吐逐步调整并发，限制弱网和移动设备的压力。
function tuneFetch (e, bytes, elapsed) {
  if (elapsed > 0) e.latency = e.latency ? 0.8 * e.latency + 0.2 * elapsed : elapsed
  const now = Date.now()
  if (!e.tuneAt) e.tuneAt = now
  e.windowBytes += bytes
  const duration = now - e.tuneAt
  if (duration < 1500) return
  const rate = e.windowBytes * 1000 / duration
  const cap = Math.min(12, Math.max(DL_CONCURRENCY, lanes.capacity(peerOf(e.ownerId)) + 4))
  if (e.bestRate && rate < e.bestRate * 0.7) e.window = Math.max(2, Math.floor(e.window / 2))
  else if ((!e.bestRate || rate >= e.bestRate * 0.9) && e.latency < 30000) e.window = Math.min(cap, e.window + 1)
  e.bestRate = Math.max(rate, e.bestRate * 0.9)
  e.tuneAt = now
  e.windowBytes = 0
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
    let idx
    for (const candidate of e.retry) {
      e.retry.delete(candidate)
      if (!e.done.has(candidate) && !e.pending.has(candidate)) { idx = candidate; break }
    }
    if (idx === undefined) {
      while (e.next < e.total && (e.done.has(e.next) || e.pending.has(e.next))) e.next++
      if (e.next >= e.total) break
      idx = e.next++
    }
    e.pending.add(idx)
    e.active++
    const started = Date.now()
    const epoch = e.epoch
    loadChunk(e, idx, epoch).then(bytes => {
      e.active--
      e.pending.delete(idx)
      if (inflight.get(fileId) !== e || e.cancelled) return // 已取消或已结束
      if (bytes === null) {
        e.retry.add(idx)
        if (!e.paused) pumpFetch(fileId)
        return
      }
      e.failures.delete(idx)
      e.done.add(idx)
      tuneFetch(e, bytes, Date.now() - started)
      const speed = noteSpeed(e, bytes)
      const patch = { pct: e.done.size / e.total }
      if (speed) {
        patch.speed = speed
        patch.eta = Math.max(0, e.f.size - e.done.size * CHUNK_BYTES) / speed
      }
      setDown(fileId, patch)
      if (e.done.size === e.total) finishFetch(fileId, null)
      else pumpFetch(fileId)
    }, err => {
      e.active--
      e.pending.delete(idx)
      if (inflight.get(fileId) !== e || e.cancelled) return // 已取消或已结束
      if (e.paused || e.epoch !== epoch) { e.retry.add(idx); if (!e.paused) pumpFetch(fileId); return }
      e.window = Math.max(2, Math.floor(e.window / 2))
      if (!peerOf(e.ownerId) || err?.kind === 'disconnected') { pauseFetch(fileId); return }
      if (isFatal(err)) { finishFetch(fileId, err); return }
      const failures = (e.failures.get(idx) || 0) + 1
      e.failures.set(idx, failures)
      if (failures > DL_RETRIES) { failFetch(fileId, err); return }
      setTimeout(() => {
        if (inflight.get(fileId) !== e || e.done.has(idx) || e.pending.has(idx)) return
        e.retry.add(idx)
        pumpFetch(fileId)
      }, 800 * failures)
    })
  }
}

function setRoute (e, route) {
  if (e.route === route || e.paused || e.cancelled) return
  e.route = route
  setDown(e.f.id, { route, routeNote: e.routeNote || '' })
}

async function loadChunk (e, idx, epoch) {
  const stale = () => e.cancelled || e.paused || e.epoch !== epoch
  if (stale()) return null
  const peerId = peerOf(e.ownerId)
  if (!peerId) { const err = new Error('对方已断开'); err.kind = 'disconnected'; throw err }
  const key = e.f.id + ':' + idx
  const expect = Math.min(CHUNK_BYTES, e.f.size - idx * CHUNK_BYTES)
  let data = chunkCache.get(key)
  if (!data && fast.enabled && e.f.fast && e.f.size >= LANE_MIN_BYTES && !e.fastFailed) {
    if (!e.fastReader) {
      const token = e.token
      const controller = new AbortController()
      e.fastAbort = controller
      e.fastReader = fastReq.request({ op: 'grant', fileId: e.f.id, token }, { target: peerId, timeoutMs: 5000 })
        .then(g => {
          const release = () => fastReq.request({ op: 'release', fileId: e.f.id, token }, { target: peerId, timeoutMs: 5000 }).catch(() => {})
          if (stale() || inflight.get(e.f.id) !== e) { release(); throw new Error('下载已暂停') }
          e.fastRelease = release
          return fast.reader(g, e.f.size, controller.signal)
        })
    }
    try {
      const read = await e.fastReader
      data = await read(idx, CHUNK_BYTES)
      if (!stale()) setRoute(e, '局域网直传')
    } catch {
      if (stale()) return null
      if (!e.fastFailed) {
        e.fastFailed = true
        e.routeNote = '局域网助手连接失败或对方未准备好，已回退 WebRTC'
        toast(e.routeNote)
        e.fastRelease?.()
        prepareLanes(e.f.id)
      }
    }
  }
  if (stale()) return null
  if (!data) {
    setRoute(e, 'WebRTC')
    // 优先走额外连接；没有可用连接或连接中途断开时改走原通道
    const viaLane = lanes.request(peerId, e.f.id, idx, expect, e.token)
    if (viaLane) data = await viaLane.catch(err => { if (err?.kind === 'lane') return null; throw err })
    if (!data) data = await rangeReq.request({ fileId: e.f.id, idx, j: e.token }, { target: peerId, timeoutMs: REQ_TIMEOUT_MS })
    if (!(data instanceof Uint8Array)) throw new Error('分段数据无效')
  }
  if (stale()) return null
  if (data.byteLength !== expect && e.f.size > 0) throw new Error('分段长度不一致')
  if (e.cancelled) return 0 // 取消后到达的数据不再写入
  await (await e.sinkP).writeChunk(idx * CHUNK_BYTES, data)
  return data.byteLength
}

// 用户取消下载：停止拉取，丢弃已收到的部分（写入文件夹的半成品由 sink.abort 清理）
// quiet：关闭预览时自动取消，不记入传输列表
function cancelFetch (fileId, quiet = false) {
  const e = inflight.get(fileId)
  if (!e) return
  e.cancelled = true
  e.quiet = quiet
  const err = new Error('已取消')
  err.cancelled = true
  finishFetch(fileId, err)
}

// 只为预览发起的下载：关闭预览或切到下一个时停止，不在后台继续占用带宽
function dropPreviewFetch (fileId) {
  const e = inflight.get(fileId)
  if (e && e.purposes.size === 1 && e.purposes.has('preview')) cancelFetch(fileId, true)
}

// ===== 传输记录（传输列表里「已结束」部分） =====
const xferHistory = [] // { id, name, from, status: 'done'|'error'|'cancelled', msg, time }
function addHistory (e, status, msg = '') {
  const i = xferHistory.findIndex(h => h.id === e.f.id)
  if (i >= 0) xferHistory.splice(i, 1)
  xferHistory.unshift({ id: e.f.id, name: e.f.name, from: e.ownerName, size: e.f.size, status, msg, time: Date.now() })
  xferHistory.length = Math.min(xferHistory.length, XFER_HISTORY_MAX)
}

function pauseFetch (fileId, manual = false) {
  const e = inflight.get(fileId)
  if (!e || e.paused) return
  e.paused = true
  e.manualPause = manual
  e.epoch++
  e.fastAbort?.abort()
  e.fastRelease?.()
  e.fastRelease = null
  e.fastReader = null
  e.fastAbort = null
  setDown(fileId, { status: 'paused', speed: 0, eta: 0, msg: manual ? '已保留下载进度' : '对方已断开，连接后自动继续' })
}

// 分段多次失败：保留已收到的部分，等用户点「重试」从断点继续
function failFetch (fileId, err) {
  const e = inflight.get(fileId)
  if (!e || e.paused) return
  e.paused = true
  e.failed = true
  setDown(fileId, { status: 'failed', speed: 0, eta: 0, msg: errText(err) })
}

// 错误信息可能被库包装过，按包含判断
const isFatal = err => { const m = String(err?.message || err || ''); return [...FATAL_ERRORS].some(x => m.includes(x)) }

// 用户点「继续」「重试」：对方不在线时给出原因
function userResume (fileId) {
  const e = inflight.get(fileId)
  if (!e) return
  if (!peerOf(e.ownerId)) {
    // 刷新后身份会改变；名称相同只能作为重新进入的线索。
    const reentered = Object.keys(room.getUsers()).some(id => id !== e.ownerId && profileState.get(id)?.name === e.ownerName)
    toast(reentered ? '对方可能已重新进入，请让对方重新发送' : '对方不在线。若已重新进入，请让对方重新发送')
    return
  }
  resumeFetch(fileId)
}

function resumeFetch (fileId) {
  const e = inflight.get(fileId)
  if (!e || !e.paused) return
  e.paused = false
  if (e.manualPause) e.token = newId()
  e.manualPause = false
  e.failed = false
  e.failures.clear()
  e.next = 0
  e.samples = []
  e.tuneAt = 0
  e.windowBytes = 0
  e.bestRate = 0
  setDown(fileId, { status: 'active', msg: '', speed: 0 })
  pumpFetch(fileId)
  prepareLanes(fileId)
}

// 同一设备重新连上（网络恢复、手机回到前台）时继续暂停的下载
room.onUserJoin(({ userId }) => {
  for (const [id, e] of inflight) if (e.paused && !e.failed && !e.manualPause && e.ownerId === userId) setTimeout(() => resumeFetch(id), 600)
})

async function finishFetch (fileId, err) {
  const e = inflight.get(fileId)
  if (!e) return
  inflight.delete(fileId)
  e.fastAbort?.abort()
  e.fastRelease?.()
  const sink = await e.sinkP.catch(() => null)
  if (err) {
    if (err.cancelled) {
      // 取消时立即收起进度条，不显示成失败
      downProg.delete(fileId)
      paintProgress(fileId)
      if (viewerItem?.f.id === fileId) paintViewerProgress()
      if (!e.quiet) addHistory(e, 'cancelled', '已取消')
      onTransferChange()
    } else {
      setDown(fileId, { status: 'error', msg: errText(err) })
      addHistory(e, 'error', errText(err))
    }
    await sink?.abort().catch(() => {})
    e.reject(err)
    return
  }
  try {
    const result = await sink.close()
    if (e.toMemory) cachePut(fileId, result)
    setDown(fileId, { pct: 1, status: 'done' })
    if (e.purposes.has('download')) addHistory(e, 'done')
    noteFinished()
    e.resolve(result)
  } catch (closeErr) {
    setDown(fileId, { status: 'error', msg: errText(closeErr) })
    addHistory(e, 'error', errText(closeErr))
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
  if (next.status === 'done') {
    setTimeout(() => {
      const s = downProg.get(fileId)?.status
      if (s === 'done') { downProg.delete(fileId); paintProgress(fileId); onTransferChange() }
    }, 4000)
  }
  paintProgress(fileId)
  if (viewerItem?.f.id === fileId) paintViewerProgress()
  onTransferChange()
}

function setUp (fileId, key, pct) {
  let m = upProg.get(fileId)
  if (!m) upProg.set(fileId, (m = new Map()))
  if (pct == null) m.delete(key)
  else m.set(key, pct)
  if (!m.size) upProg.delete(fileId)
  paintProgress(fileId)
  onTransferChange()
}

// 剩余时间：40 秒 / 3 分 20 秒 / 1 小时 5 分
function formatEta (sec) {
  const s = Math.max(1, Math.round(sec))
  if (s < 60) return s + ' 秒'
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
}

// 下载进度文字与可用操作；acts：cancel 取消 / resume 继续 / retry 重试 / stop 停止发送
function downInfo (fileId) {
  const d = downProg.get(fileId)
  if (!d) return null
  const pct = Math.round((d.pct || 0) * 100)
  if (d.status === 'error') return { cls: 'error', pct: d.pct || 0, acts: ['retry'], text: d.msg || '失败' }
  if (d.status === 'done') return { cls: 'done', pct: 1, acts: [], text: d.msg || '已完成' }
  if (d.status === 'paused') return { cls: 'paused', pct: d.pct || 0, acts: ['resume', 'cancel'], text: `已暂停 ${pct}% · ${d.msg}` }
  if (d.status === 'failed') return { cls: 'error', pct: d.pct || 0, acts: ['retry', 'cancel'], text: `下载中断 ${pct}% · ${d.msg}，可重试从断点继续` }
  const parts = ['接收中 ' + pct + '%']
  if (d.route) parts.push(d.route)
  if (d.routeNote) parts.push(d.routeNote)
  if (d.speed > 0) parts.push(formatSize(Math.round(d.speed)) + '/s')
  if (d.speed > 0 && d.eta > 0 && d.pct < 1) parts.push('剩余 ' + formatEta(d.eta))
  return { cls: '', pct: d.pct || 0, acts: inflight.has(fileId) ? ['pause', 'cancel'] : [], text: parts.join(' · ') }
}

// 上传：正在下载这个文件的设备 [{ peerId, name, pct }]
function uploadsOf (fileId) {
  const m = upProg.get(fileId)
  if (!m) return []
  return [...m].map(([key, pct]) => { const peerId = String(key).split(':')[0]; return { peerId, name: peerName(peerId), pct } })
}

function upInfo (fileId) {
  const list = uploadsOf(fileId)
  if (!list.length) return null
  const avg = list.reduce((a, b) => a + b.pct, 0) / list.length
  const names = list.map(u => u.name)
  const who = names.length > 2 ? `${names.slice(0, 2).join('、')} 等 ${names.length} 台设备` : names.join('、')
  const lan = list.some(u => fastUploads.has(fileId + '|' + u.peerId))
  return { cls: '', pct: avg, acts: ['stop'], text: `正在发送给 ${who} ${Math.round(avg * 100)}%${lan ? ' · 含局域网直传' : ''}` }
}

const progressInfo = fileId => downInfo(fileId) || upInfo(fileId)

const ACT_LABEL = { pause: '暂停', cancel: '取消', resume: '继续', retry: '重试', stop: '停止发送' }
function runAct (act, fileId) {
  if (act === 'pause') pauseFetch(fileId, true)
  else if (act === 'cancel') {
    const e = inflight.get(fileId)
    if (e?.done.size && !confirm('取消会丢弃已接收的进度。想保留进度可以选择暂停。确定取消？')) return
    cancelFetch(fileId)
  }
  else if (act === 'retry' && !inflight.has(fileId)) {
    const item = feedItemOf(fileId)
    if (item) downloadItem(item)
    else toast('对方已不再共享这个文件')
  }
  else if (act === 'resume' || act === 'retry') userResume(fileId)
  else if (act === 'stop') {
    const list = uploadsOf(fileId)
    if (!list.length) return
    const names = list.map(u => `「${u.name}」`).join('、')
    if (confirm(`停止给 ${names} 发送这个文件？\n对方的下载会中断，需要时可以重新点下载。`)) {
      stopUpload(fileId)
      toast('已停止发送')
    }
  }
}

// 进度条右侧的操作按钮：只在按钮组合变化时重建
function paintActs (box, fileId, acts) {
  const wrap = box.querySelector('.prog-acts')
  if (!wrap) return
  const sig = fileId + ':' + acts.join(',')
  if (wrap.dataset.sig === sig) return
  wrap.dataset.sig = sig
  wrap.replaceChildren(...acts.map(a => el('button', {
    class: 'link-btn prog-act prog-' + a + (a === 'cancel' || a === 'stop' ? ' danger' : ''),
    text: ACT_LABEL[a],
    onclick: ev => { ev.stopPropagation(); runAct(a, fileId) }
  })))
}

function paintProgress (fileId) {
  // 相册成员的进度显示在相册卡片上
  const c = nodeCache.get(albumOf.get(fileId)) || nodeCache.get('f:' + fileId)
  if (!c) return
  const ids = String(c.node.dataset.fids || '').split(',')
  c.node.classList.toggle('is-transferring', ids.some(id => inflight.has(id)))
  paintDlMark(c.node)
  const box = c.node.querySelector('.prog')
  if (!box) return
  const info = progressInfo(fileId)
  box.classList.toggle('hidden', !info)
  if (!info) return
  box.className = 'prog ' + info.cls
  box.dataset.fid = fileId
  box.querySelector('.prog-bar > div').style.width = Math.round(info.pct * 100) + '%'
  box.querySelector('.prog-text').textContent = info.text
  paintActs(box, fileId, info.acts)
}

// ===== 已下载标记：记在本机，避免重复下载 =====
const downloaded = new Set(isArr(readStore('ld.dl')) ? readStore('ld.dl').filter(x => typeof x === 'string') : [])
function markDownloaded (fileId) {
  downloaded.delete(fileId)
  downloaded.add(fileId)
  while (downloaded.size > DL_MARK_MAX) downloaded.delete(downloaded.values().next().value)
  writeStore('ld.dl', [...downloaded])
  const c = nodeCache.get(albumOf.get(fileId)) || nodeCache.get('f:' + fileId)
  if (c) paintDlMark(c.node)
}
function paintDlMark (node) {
  const mark = node.querySelector('.dl-mark')
  if (!mark) return
  const ids = String(node.dataset.fids || '').split(',').filter(Boolean)
  const n = ids.filter(id => downloaded.has(id)).length
  mark.classList.toggle('hidden', !n)
  mark.textContent = !n ? '' : ids.length > 1 ? ` · ✓ 已下载 ${n}/${ids.length}` : ' · ✓ 已下载'
}

// ===== 标签页标题、屏幕常亮、传输列表随传输状态更新 =====
const BASE_TITLE = '传输工具'
let wakeLock = null
let finishedWhileHidden = false
let activityTimer = 0

function noteFinished () {
  if (document.hidden) finishedWhileHidden = true
}

function onTransferChange () {
  // 合并同一帧内的多次更新
  if (activityTimer) return
  activityTimer = requestAnimationFrame(() => { activityTimer = 0; updateActivity() })
}

function transferSummary () {
  let total = 0
  let got = 0
  let active = 0
  for (const e of inflight.values()) {
    if (e.paused || !e.purposes.has('download')) continue
    active++
    total += e.f.size
    got += Math.min(e.f.size, e.done.size * CHUNK_BYTES)
  }
  let uploads = 0
  for (const m of upProg.values()) uploads += m.size
  return { active, pct: total ? got / total : 0, uploads }
}

function updateActivity () {
  const s = transferSummary()
  // 来电时 call.js 会改标题，不覆盖
  if (!document.title.startsWith('📞')) {
    let t = BASE_TITLE
    if (s.active) t = `⬇ ${Math.round(s.pct * 100)}% · ${BASE_TITLE}`
    else if (s.uploads) t = `⬆ 发送中 · ${BASE_TITLE}`
    else if (finishedWhileHidden) t = `✅ 传输完成 · ${BASE_TITLE}`
    if (document.title !== t) document.title = t
  }
  // 有传输进行时保持屏幕常亮，避免手机锁屏导致断开
  const busy = s.active > 0 || s.uploads > 0
  if (busy && !wakeLock && document.visibilityState === 'visible' && navigator.wakeLock) {
    wakeLock = 'pending'
    navigator.wakeLock.request('screen').then(l => {
      wakeLock = l
      l.addEventListener('release', () => { if (wakeLock === l) wakeLock = null })
      if (!transferBusy()) releaseWake()
    }).catch(() => { wakeLock = null })
  } else if (!busy) releaseWake()
  renderXferChip()
  if (!$('#xferSheet').classList.contains('hidden')) renderXfer()
}

const transferBusy = () => { const s = transferSummary(); return s.active > 0 || s.uploads > 0 }
function releaseWake () {
  if (wakeLock && wakeLock !== 'pending') wakeLock.release().catch(() => {})
  if (wakeLock !== 'pending') wakeLock = null
}

// 回到前台：屏幕常亮锁会被系统释放，需要重新申请；清除「传输完成」提示
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  finishedWhileHidden = false
  updateActivity()
})
window.__wake = () => !!wakeLock && wakeLock !== 'pending' // 便于测试

// ===== 传输列表 =====
// 列出用户发起的下载（含暂停、中断）、正在给别人发送的文件、最近结束的记录；行按 key 复用，避免进度刷新时按钮被重建点不中
const xferRows = new Map() // key -> { node, sig }

function xferDownloads () {
  return [...inflight.values()].filter(e => e.purposes.has('download'))
}

function renderXferChip () {
  const chip = $('#xferChip')
  if (!chip) return
  const downs = xferDownloads()
  let ups = 0
  for (const m of upProg.values()) ups += m.size
  const stuck = downs.filter(e => e.paused).length
  chip.classList.toggle('hidden', !downs.length && !ups && !xferHistory.length && !batchQueue.size)
  chip.classList.toggle('warn', stuck > 0)
  const s = transferSummary()
  const parts = []
  if (s.active) parts.push(`⬇ ${Math.round(s.pct * 100)}%`)
  if (stuck) parts.push(`${stuck} 个暂停`)
  if (batchQueue.size) parts.push(`${batchQueue.size} 个排队`)
  if (ups) parts.push(`⬆ ${ups}`)
  chip.textContent = '⇅ 传输' + (parts.length ? ' ' + parts.join(' · ') : '')
}

function xferRow (key, { icon, name, sub, info, acts, onAct }) {
  const sig = (acts || []).join(',')
  let r = xferRows.get(key)
  if (!r || r.sig !== sig) {
    const node = el('div', { class: 'xfer-row', 'data-key': key },
      el('div', { class: 'xfer-icon' }),
      el('div', { class: 'xfer-main' },
        el('div', { class: 'xfer-name' }),
        el('div', { class: 'xfer-sub' }),
        el('div', { class: 'prog' }, el('div', { class: 'prog-bar' }, el('div')), el('div', { class: 'prog-text' }))),
      el('div', { class: 'xfer-acts' }, ...(acts || []).map(a => el('button', {
        class: 'link-btn xfer-act xfer-' + a.id + (a.danger ? ' danger' : ''),
        text: a.label,
        onclick: () => onAct(a.id)
      }))))
    r = { node, sig }
    xferRows.set(key, r)
  }
  const n = r.node
  n.querySelector('.xfer-icon').textContent = icon
  n.querySelector('.xfer-name').textContent = name
  n.querySelector('.xfer-name').title = name
  n.querySelector('.xfer-sub').textContent = sub
  const box = n.querySelector('.prog')
  box.classList.toggle('hidden', !info)
  if (info) {
    box.className = 'prog ' + (info.cls || '')
    box.querySelector('.prog-bar > div').style.width = Math.round((info.pct || 0) * 100) + '%'
    box.querySelector('.prog-text').textContent = info.text
  }
  return n
}

// 在消息流里找到文件对应的条目（用于「重新下载」）
const feedItemOf = fileId => lastFlat.find(i => i.type === 'file' && !i.mine && i.f.id === fileId)

function renderXfer () {
  $('#batchCancel').classList.toggle('hidden', !batchRunning && !batchQueue.size)
  const box = $('#xferBody')
  const used = new Set()
  const secs = []
  const row = (key, opts) => { used.add(key); return xferRow(key, opts) }

  const downs = xferDownloads()
  if (downs.length) {
    secs.push(el('div', { class: 'xfer-sec-title', text: `下载（${downs.length}）` }))
    for (const e of downs) {
      const info = downInfo(e.f.id) || { pct: 0, text: '准备中…', acts: ['cancel'] }
      secs.push(row('d:' + e.f.id, {
        icon: '⬇',
        name: e.f.name,
        sub: `来自 ${e.ownerName} · ${formatSize(e.f.size)}`,
        info,
        acts: info.acts.map(a => ({ id: a, label: ACT_LABEL[a], danger: a === 'cancel' })),
        onAct: a => runAct(a, e.f.id)
      }))
    }
  }

  if (batchQueue.size) {
    secs.push(el('div', { class: 'xfer-sec-title', text: `等待下载（${batchQueue.size}）` }))
    for (const [id, it] of batchQueue) {
      secs.push(row('q:' + id, {
        icon: '◷', name: it.f.name, sub: formatSize(it.f.size),
        info: { pct: 0, text: '排队中' },
        acts: [{ id: 'cancel', label: '移出队列' }],
        onAct: () => { batchQueue.delete(id); onTransferChange() }
      }))
    }
  }

  const ups = []
  for (const fileId of upProg.keys()) for (const u of uploadsOf(fileId)) ups.push({ fileId, ...u })
  if (ups.length) {
    secs.push(el('div', { class: 'xfer-sec-title', text: `发送（${ups.length}）` }))
    for (const u of ups) {
      const f = myFiles.get(u.fileId)?.file
      secs.push(row('u:' + u.fileId + '|' + u.peerId, {
        icon: '⬆',
        name: f?.name || '文件',
        sub: `发送给 ${u.name}${f ? ' · ' + formatSize(f.size) : ''}${fastUploads.has(u.fileId + '|' + u.peerId) ? ' · 局域网直传' : ''}`,
        info: { pct: u.pct, text: `${Math.round(u.pct * 100)}%` },
        acts: [{ id: 'stop', label: '停止', danger: true }],
        onAct: () => {
          if (!confirm(`停止给「${u.name}」发送「${f?.name || '文件'}」？`)) return
          stopUpload(u.fileId, u.peerId)
          toast('已停止发送')
        }
      }))
    }
  }

  // 正在下载的文件不重复出现在「已结束」里
  const hist = xferHistory.filter(h => !inflight.has(h.id))
  if (hist.length) {
    secs.push(el('div', { class: 'xfer-sec-title', text: `已结束（${hist.length}）` }))
    for (const h of hist) {
      const it = h.status !== 'done' ? feedItemOf(h.id) : null
      const icon = h.status === 'done' ? '✅' : h.status === 'cancelled' ? '⏹' : '⚠️'
      const text = h.status === 'done' ? '已完成' : h.msg || (h.status === 'cancelled' ? '已取消' : '失败')
      secs.push(row('h:' + h.id + ':' + h.time, {
        icon,
        name: h.name,
        sub: `来自 ${h.from} · ${formatSize(h.size)} · ${formatTime(h.time)}`,
        info: { cls: h.status === 'done' ? 'done' : h.status === 'error' ? 'error' : 'paused', pct: h.status === 'done' ? 1 : 0, text },
        acts: it ? [{ id: 'again', label: '重新下载' }] : [],
        onAct: () => { const cur = feedItemOf(h.id); if (cur) downloadItem(cur, false); else toast('对方已不再共享这个文件') }
      }))
    }
  }

  if (!secs.length) secs.push(el('div', { class: 'diag-empty', text: '暂无传输。点文件卡片上的「下载」开始下载。' }))
  for (const k of [...xferRows.keys()]) if (!used.has(k)) xferRows.delete(k)
  // 只在顺序或内容变化时替换，避免打断正在进行的点击
  const nodes = secs
  const same = box.childNodes.length === nodes.length && nodes.every((n, i) => box.childNodes[i] === n)
  if (!same) box.replaceChildren(...nodes)
}

function openXfer () {
  $('#xferSheet').classList.remove('hidden')
  renderXfer()
}
$('#xferChip').addEventListener('click', openXfer)
function closeXfer () { $('#xferSheet').classList.add('hidden') }
$('#xferClose').addEventListener('click', closeXfer)
$('#batchCancel').addEventListener('click', () => {
  if (!confirm('取消当前批量下载及剩余队列？已完成的文件会保留。')) return
  batchQueue.clear()
  if (batchCurrent && inflight.has(batchCurrent)) cancelFetch(batchCurrent)
  onTransferChange()
})
$('#xferSheet').addEventListener('click', e => { if (e.target.id === 'xferSheet') closeXfer() })
$('#xferClear').addEventListener('click', () => {
  xferHistory.length = 0
  renderXfer()
  renderXferChip()
})

// ===== 多选：批量下载 / 移除 =====
let selecting = false
const selected = new Set() // fileId
let lastFlat = [] // 最近一次渲染的文件条目（未合并相册）

function setSelecting (on) {
  selecting = on
  selected.clear()
  document.body.classList.toggle('selecting', on)
  $('#selectBar').classList.toggle('hidden', !on)
  $('#selectTop').textContent = on ? '退出多选' : '☑ 多选'
  $('#selectTop').setAttribute('aria-pressed', String(on))
  if (on && viewerItem) closeViewer()
  if (on) toast('点文件或相册选择，再点底部按钮批量操作')
  applySelection()
}
$('#selectTop').addEventListener('click', () => setSelecting(!selecting))

function applySelection () {
  for (const node of document.querySelectorAll('#feed .file-item')) {
    const ids = String(node.dataset.fids || '').split(',').filter(Boolean)
    node.classList.toggle('selected', selecting && ids.length > 0 && ids.every(id => selected.has(id)))
    node.classList.toggle('part-selected', selecting && ids.some(id => selected.has(id)) && !ids.every(id => selected.has(id)))
    if (selecting) {
      node.tabIndex = 0
      node.setAttribute('role', 'button')
      node.setAttribute('aria-pressed', String(ids.length > 0 && ids.every(id => selected.has(id))))
    } else {
      node.removeAttribute('tabindex')
      node.removeAttribute('role')
      node.removeAttribute('aria-pressed')
    }
    for (const cell of node.querySelectorAll('.album-cell[data-fid]')) {
      cell.classList.toggle('cell-selected', selecting && selected.has(cell.dataset.fid))
    }
  }
  const files = lastFlat.filter(i => i.type === 'file' && selected.has(i.f.id))
  const remote = files.filter(i => !i.mine).length
  const mine = files.length - remote
  $('#selectCount').textContent = `已选 ${files.length} 个`
  $('#selectDlBtn').disabled = !remote
  $('#selectDlBtn').textContent = remote ? `下载（${remote}）` : '下载'
  $('#selectRmBtn').disabled = !mine
  $('#selectRmBtn').textContent = mine ? `移除我的（${mine}）` : '移除'
}

// 多选模式下点卡片任意位置都是选择，不打开预览、不触发按钮
$('#feed').addEventListener('click', e => {
  if (Date.now() < suppressFileClickUntil) {
    e.preventDefault()
    e.stopImmediatePropagation()
    suppressFileClickUntil = 0
    return
  }
  if (!selecting) return
  const node = e.target.closest('.file-item')
  e.preventDefault()
  e.stopPropagation()
  if (!node) return
  const cell = e.target.closest('.album-cell[data-fid]')
  const ids = cell ? [cell.dataset.fid] : String(node.dataset.fids || '').split(',').filter(Boolean)
  const all = ids.every(id => selected.has(id))
  for (const id of ids) all ? selected.delete(id) : selected.add(id)
  applySelection()
}, true)
$('#feed').addEventListener('keydown', e => {
  if (selecting && e.target.matches('.file-item') && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault()
    e.target.click()
  }
})

// 触屏长按文件进入多选，移动手指滚动时取消长按。
let pressTimer = 0
let pressStart = null
let suppressFileClickUntil = 0
function clearFilePress () {
  clearTimeout(pressTimer)
  pressTimer = 0
  pressStart = null
}
$('#feed').addEventListener('pointerdown', e => {
  clearFilePress()
  const node = e.target.closest('.file-item')
  if (selecting || e.pointerType !== 'touch' || !node) return
  pressStart = { x: e.clientX, y: e.clientY, id: e.pointerId }
  pressTimer = setTimeout(() => {
    if (!node.isConnected) { clearFilePress(); return }
    setSelecting(true)
    const cell = e.target.closest('.album-cell[data-fid]')
    for (const id of cell ? [cell.dataset.fid] : String(node.dataset.fids || '').split(',').filter(Boolean)) selected.add(id)
    applySelection()
    suppressFileClickUntil = Date.now() + 1000
    clearFilePress()
  }, 550)
}, { passive: true })
window.addEventListener('pointermove', e => {
  if (pressStart && e.pointerId === pressStart.id && Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) > 10) clearFilePress()
}, { passive: true })
window.addEventListener('pointerup', clearFilePress, { passive: true })
window.addEventListener('pointercancel', clearFilePress, { passive: true })
$('#feed').addEventListener('contextmenu', e => {
  if (e.target.closest('.file-item') && (pressStart || Date.now() < suppressFileClickUntil)) e.preventDefault()
})

$('#selectDoneBtn').addEventListener('click', () => setSelecting(false))
$('#selectDlBtn').addEventListener('click', () => {
  const list = lastFlat.filter(i => i.type === 'file' && !i.mine && selected.has(i.f.id))
  if (!list.length) return
  setSelecting(false)
  downloadMany(list)
})
$('#selectRmBtn').addEventListener('click', () => {
  const ids = lastFlat.filter(i => i.type === 'file' && i.mine && selected.has(i.f.id)).map(i => i.f.id)
  if (!ids.length || !confirm(`移除我共享的 ${ids.length} 个文件？其他设备将无法再下载它们。`)) return
  for (const id of ids) removeMyFile(id)
  setSelecting(false)
  toast(`已移除 ${ids.length} 个文件`)
})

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
  lastFlat = flat
  // 多选：去掉已消失的文件，恢复选中样式
  const ids = new Set(flat.filter(i => i.type === 'file').map(i => i.f.id))
  for (const id of [...selected]) if (!ids.has(id)) selected.delete(id)
  hasFileItems = ids.size > 0
  $('#selectTop').classList.toggle('hidden', !hasFileItems)
  if (selecting && !hasFileItems) setSelecting(false)
  else applySelection()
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

// 卡片上的进度条；右侧按状态显示「取消 / 继续 / 重试 / 停止发送」，作用于当前显示进度的那个文件（相册里是正在传的那张）
function progBox () {
  return el('div', { class: 'prog hidden' },
    el('div', { class: 'prog-bar' }, el('div')),
    el('div', { class: 'prog-row' }, el('div', { class: 'prog-text' }), el('div', { class: 'prog-acts' })))
}

function buildFile (it, owner) {
  const f = it.f
  const sub = [formatSize(f.size)]
  if (f.w && f.h) sub.push(`${f.w}×${f.h}`)
  const info = el('div', { class: 'file-info' },
    el('div', { class: 'file-name', title: f.name, text: f.name }),
    el('div', { class: 'file-sub' }, sub.join(' · '), it.mine ? null : el('span', { class: 'dl-mark hidden' })),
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
  card.addEventListener('click', e => {
    if (!e.target.closest('button, .thumb, .prog, .card-actions')) openViewer(it)
  })
  const node = el('div', { class: 'item file-item' + (it.mine ? ' mine' : ''), 'data-fids': f.id },
    el('div', { class: 'item-meta', text: `${owner} · ${formatTime(f.time)}` }),
    card
  )
  paintDlMark(node)
  return node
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
    grid.append(el('div', { class: 'album-cell', 'data-fid': f.id, title: f.name, onclick: () => openViewer(it) },
      el('span', { text: KIND_ICON[f.kind] }), img,
      f.kind === 'video' ? el('span', { class: 'play', text: '▶' }) : null,
      i === 8 && ms.length > 9 ? el('span', { class: 'more', text: '+' + (ms.length - 9) }) : null))
  })
  const size = ms.reduce((s, m) => s + m.f.size, 0)
  const imgs = ms.filter(m => m.f.kind === 'image').length
  const desc = [imgs && `${imgs} 张图片`, ms.length - imgs && `${ms.length - imgs} 个视频`].filter(Boolean).join('、')
  const info = el('div', { class: 'file-info' },
    el('div', { class: 'file-name', text: desc }),
    el('div', { class: 'file-sub' }, formatSize(size), a.mine ? null : el('span', { class: 'dl-mark hidden' })),
    progBox())
  const act = a.mine
    ? el('button', { class: 'link-btn danger', text: '全部移除', onclick: () => { for (const m of ms) removeMyFile(m.f.id) } })
    : el('button', { class: 'link-btn', text: '全部下载', onclick: () => downloadAlbum(a) })
  const node = el('div', { class: 'item file-item' + (a.mine ? ' mine' : ''), 'data-fids': ms.map(m => m.f.id).join(',') },
    el('div', { class: 'item-meta', text: `${owner} · ${formatTime(a.time)}` }),
    el('div', { class: 'bubble album-card' }, grid, el('div', { class: 'album-foot' }, info, act)))
  paintDlMark(node)
  return node
}

// 批量下载（相册、多选）：依次下载避免一次占满带宽；已下载过的默认跳过，全部下载过时确认后重新下载
async function downloadMany (list) {
  let todo = list.filter(m => !downloaded.has(m.f.id))
  if (!todo.length) {
    if (!confirm(`这 ${list.length} 个文件都已下载过，要重新下载吗？`)) return
    todo = list
  } else if (todo.length < list.length) {
    toast(`已跳过 ${list.length - todo.length} 个已下载的文件`)
  }
  for (const m of todo) {
    if (m.f.id !== batchCurrent && !inflight.has(m.f.id)) batchQueue.set(m.f.id, m)
  }
  onTransferChange()
  if (batchRunning) { toast('已加入下载队列'); return }
  batchRunning = true
  try {
    while (batchQueue.size) {
      const [id, m] = batchQueue.entries().next().value
      batchQueue.delete(id)
      batchCurrent = id
      onTransferChange()
      await downloadItem(m, false)
    }
  } finally {
    batchCurrent = null
    batchRunning = false
    onTransferChange()
  }
}
const downloadAlbum = a => downloadMany(a.members)

function chooseLargeSave (file) {
  if (readStore('ld.largeSave') === 'browser') return Promise.resolve('browser')
  const dialog = $('#saveChoice')
  const disk = $('#saveDisk')
  $('#saveChoiceInfo').textContent = file.name + ' · ' + formatSize(file.size)
  $('#saveRemember').checked = false
  disk.classList.toggle('hidden', typeof window.showSaveFilePicker !== 'function')
  return new Promise(resolve => {
    function finish (value) {
      disk.onclick = $('#saveBrowser').onclick = $('#saveBack').onclick = dialog.oncancel = null
      dialog.close()
      resolve(value)
    }
    disk.onclick = async () => {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: safeFileName(file.name) })
        finish(handle)
      } catch (e) {
        if (e.name !== 'AbortError') $('#saveChoiceInfo').textContent = '无法选择位置，请使用浏览器下载。'
      }
    }
    $('#saveBrowser').onclick = () => {
      if ($('#saveRemember').checked) writeStore('ld.largeSave', 'browser')
      finish('browser')
    }
    $('#saveBack').onclick = () => finish(null)
    dialog.oncancel = e => { e.preventDefault(); finish(null) }
    dialog.showModal()
  })
}

function confirmRedownload (id) {
  const node = nodeCache.get(albumOf.get(id))?.node || nodeCache.get('f:' + id)?.node
  const actions = node?.querySelector('.card-actions')
  if (!actions) return Promise.resolve(confirm('这个文件已下载过，要重新下载吗？'))
  return new Promise(resolve => {
    const original = [...actions.childNodes]
    const finish = value => { actions.replaceChildren(...original); resolve(value) }
    actions.replaceChildren(
      el('button', { class: 'link-btn', text: '重新下载', onclick: () => finish(true) }),
      el('button', { class: 'link-btn', text: '返回', onclick: () => finish(false) })
    )
  })
}

async function fileHandleWriter (handle) {
  const stream = await handle.createWritable()
  return {
    writeChunk: (pos, data) => stream.write({ type: 'write', position: pos, data }),
    close: () => stream.close(),
    abort: () => stream.abort().catch(() => {})
  }
}

// ask=false：批量下载时已统一确认过，不再逐个询问
async function downloadItem (it, ask = true) {
  if (ask && !it.mine && !it.custom && downloaded.has(it.f.id) && !inflight.has(it.f.id) &&
      !await confirmRedownload(it.f.id)) return 'skipped'
  try {
    const dir = !it.mine && !it.custom && !inflight.has(it.f.id) ? await fsApi?.defaultDir(true) : null
    if (!dir && !it.mine && !it.custom && !inflight.has(it.f.id) && it.f.size > MEMORY_WARN_BYTES) {
      const choice = await chooseLargeSave(it.f)
      if (!choice) return 'cancelled'
      if (choice !== 'browser') {
        await fetchFile(it.ownerId, it.f, () => fileHandleWriter(choice), 'download')
        markDownloaded(it.f.id)
        toast('已保存到「' + choice.name + '」')
        return
      }
    }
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
        await fetchFile(it.ownerId, it.f, async () => (w = await fsApi.openDefaultWriter(dir, it.f.name)), 'download')
      }
      const msg = `已保存到「${w.dirName}」${w.name !== it.f.name ? `（${w.name}）` : ''}`
      setDown(it.f.id, { status: 'done', msg })
      markDownloaded(it.f.id)
      toast(msg)
      w.refresh()
      return
    }
    const blob = await getBlob(it, 'download')
    saveBlob(blob, it.f.name)
    if (!it.mine && !it.custom) markDownloaded(it.f.id)
  } catch (e) {
    if (e?.cancelled) { toast('已取消下载'); return 'cancelled' }
    if (!it.mine && !it.custom && !inflight.has(it.f.id)) {
      setDown(it.f.id, { status: 'error', msg: '下载失败：' + errText(e) })
    }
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
  if (viewerItem && viewerItem.f.id !== it.f.id) dropPreviewFetch(viewerItem.f.id) // 切到下一个：停止上一个只为预览的下载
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
  const fid = viewerItem.f.id
  viewerItem = null
  dropPreviewFetch(fid) // 没加载完就关闭：停止只为预览发起的下载；点过「保存」的继续下载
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
    if (viewerItem?.key === it.key) viewerMsg(el('div', { class: 'big', text: '⚠️' }), el('div', { text: e?.cancelled ? '已取消' : '加载失败：' + errText(e) }))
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

// 关闭页面前提醒：正在下载、正在给别人发送、或还在共享文件时
// 浏览器只允许显示自带的提示文字，所以同时在页面顶部写明正在进行的传输
window.addEventListener('beforeunload', e => {
  const s = transferSummary()
  const stuck = xferDownloads().length
  if (!s.uploads && !stuck) return
  const who = [...new Set([...upProg.keys()].flatMap(id => uploadsOf(id).map(u => u.name)))]
  const parts = []
  if (who.length) parts.push(`正在给 ${who.join('、')} 发送文件`)
  if (stuck) parts.push(`还有 ${stuck} 个下载未完成`)
  if (parts.length) netBanner?.show(`⚠️ ${parts.join('，')}，关闭页面会中断`, false, 8000)
  e.preventDefault()
  e.returnValue = ''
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
netBanner = setupNetBanner({ room, $, nameOf, pausedCount: () => [...inflight.values()].filter(e => e.paused).length })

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
