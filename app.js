// 传输工具：纯静态网页，浏览器之间通过 WebRTC 点对点传输文字和文件
// 信令借助 Trystero 默认的公共 Nostr 中继，只交换加密后的连接信息，数据不经过中继

// 依赖从多个 CDN 依次尝试，避免某个 CDN 在部分网络下不可达导致整页不可用
const TRYSTERO_URLS = [
  'https://esm.run/trystero@0.27.0',
  'https://cdn.jsdelivr.net/npm/trystero@0.27.0/+esm',
  'https://esm.sh/trystero@0.27.0'
]
const QR_URLS = [
  'https://esm.run/qrcode-generator@2.0.4',
  'https://esm.sh/qrcode-generator@2.0.4'
]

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

// ===== 配置 =====
// 公共中继是全局共享命名空间，fork 后建议改成 '<你的GitHub用户名>/传输工具'
const APP_ID = '1678662676/lan-transfer'
const MAX_FILE_BYTES = 1024 * 1024 * 1024 // 单文件上限 1 GiB（接收端在内存中重组）
const MAX_CLIPS = 50 // 文字面板最多保留条数
const MAX_CLIP_CHARS = 10000 // 单条文字最大字符数
const CLIPS_MAX_BYTES = 60000 // 共享文字记录 JSON 体积上限（库限制 64 KiB）
const FILES_MAX_BYTES = 48000 // 本人文件清单 JSON 体积上限（每用户总计 64 KiB）
const REQ_TIMEOUT_MS = 30000 // 下载请求无响应超时
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

// ===== 工具函数 =====
const $ = sel => document.querySelector(sel)
const encoder = new TextEncoder()
const jsonBytes = v => encoder.encode(JSON.stringify(v)).length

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
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v)
  }
  for (const c of children) if (c != null) node.append(c)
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
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function safeFileName (name) {
  const s = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 200)
  return s || 'file'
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
  const a = el('a', { href: url, download: name })
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

function errText (e) {
  switch (e && e.kind) {
    case 'disconnected': return '对方已断开'
    case 'rejected': return '对方拒绝接收'
    case 'timeout': return '传输超时'
    case 'aborted': return '已取消'
    default: return (e && e.message) || '未知错误'
  }
}

// ===== 房间号 =====
function parseRoomCode () {
  const m = location.hash.match(/r=([A-Za-z0-9]{4,32})/)
  return m ? m[1].toUpperCase() : null
}

let roomCode = parseRoomCode()
if (!roomCode) {
  roomCode = randomStr(6, ROOM_CHARS)
  history.replaceState(null, '', '#r=' + roomCode)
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

function readStore (k) { try { return localStorage.getItem(k) } catch { return null } }
function writeStore (k, v) { try { localStorage.setItem(k, v) } catch { /* 隐私模式下忽略 */ } }

let myName = (readStore('ld.name') || '').trim().slice(0, 40) || defaultName()

// 房间号先显示出来，依赖加载失败时用户也能看到房间号
$('#roomCode').textContent = roomCode

// ===== 环境检查与加载依赖 =====
if (!window.isSecureContext || !window.crypto?.subtle) {
  throw new Error('当前页面不是 HTTPS 安全环境，请使用 https:// 地址打开')
}
if (typeof RTCPeerConnection === 'undefined') {
  throw new Error('当前浏览器不支持 WebRTC，请换用系统浏览器、Chrome 或 Safari 打开')
}
setBootStep('正在加载组件…')
const { joinRoom } = await importFirst(TRYSTERO_URLS)
setBootStep('正在连接，其他设备进入同一房间后会显示在这里…')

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

const isArr = v => Array.isArray(v)

// 每个用户自己的资料和文件清单，用户离开后自动清除
const profileState = room.makeUserState('profile', { name: myName, device: deviceType }, {
  validate: v => !!v && typeof v.name === 'string' && v.name.length <= 40
})
const filesState = room.makeUserState('files', [], { maxBytes: 65536, validate: isArr })
// 整个房间共享的文字记录，后加入的人也能看到
const clipsState = room.makeState('clips', [], { maxBytes: 65536, validate: isArr })

// 文件控制消息（请求/错误）与文件数据分两个通道
const fileCtl = room.makeAction('file-ctl')
const fileData = room.makeAction('file-data')

let selfId = null
const myFiles = new Map() // fileId -> { file, time }
const transfers = new Map() // key -> { dir, name, pct, status, msg }
const pendingDownloads = new Map() // fileId -> { ownerId, key, timer }

// ===== 连接状态 =====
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
    toast('与某台设备直连失败，可能被网络防火墙拦截')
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
  renderFiles()
})

room.onUserLeave(({ userId }) => {
  // 对方离开后，从对方那里的下载全部失败
  for (const [fileId, p] of pendingDownloads) {
    if (p.ownerId === userId) failDownload(fileId, '对方已离开')
  }
  if (Object.keys(room.getUsers()).length === 0) setStatus('', '等待其他设备')
  renderPeers()
  renderFiles()
})

// ===== 设备列表 =====
function renderPeers () {
  const list = $('#peerList')
  list.replaceChildren()
  const all = profileState.getAll()
  const online = room.getUsers()
  const ids = [selfId, ...Object.keys(online)].filter(Boolean)
  for (const id of ids) {
    const p = all[id] || (id === selfId ? { name: myName, device: deviceType } : null)
    const icon = p?.device === 'mobile' ? '📱' : '💻'
    list.append(el('li', {},
      el('span', { text: icon }),
      el('span', { text: p?.name || '连接中…' }),
      id === selfId ? el('span', { class: 'me', text: '（我）' }) : null
    ))
  }
  const others = Object.keys(online).length
  $('#peerCount').textContent = String(ids.length)
  $('#connHint').classList.toggle('hidden', others > 0)
}

profileState.onChange(() => { renderPeers(); renderFiles(); renderClips() })

$('#nameInput').value = myName
$('#nameInput').addEventListener('change', e => {
  const v = e.target.value.trim().slice(0, 40)
  if (!v) { e.target.value = myName; return }
  myName = v
  writeStore('ld.name', v)
  profileState.set({ name: v, device: deviceType })
  renderPeers()
})

// ===== 文字面板 =====
function renderClips () {
  const list = $('#clipList')
  list.replaceChildren()
  const clips = clipsState.get()
  if (!isArr(clips)) return
  for (const c of clips) {
    if (!c || typeof c.text !== 'string') continue
    const copyBtn = el('button', {
      class: 'btn small primary',
      text: '复制',
      onclick: async () => toast(await copyText(c.text) ? '已复制' : '复制失败，请长按文字手动复制')
    })
    const delBtn = el('button', {
      class: 'btn small ghost danger',
      text: '删除',
      onclick: () => clipsState.set(prev => (isArr(prev) ? prev : []).filter(x => x && x.id !== c.id))
    })
    list.append(el('li', {},
      el('pre', { class: 'clip-text', text: c.text }),
      el('div', { class: 'clip-meta' },
        el('span', { text: String(c.from || '') }),
        el('span', { text: formatTime(c.time) }),
        el('span', { class: 'spacer' }),
        delBtn,
        copyBtn
      )
    ))
  }
}

clipsState.onChange(renderClips)

function sendClip () {
  const input = $('#clipInput')
  const text = input.value
  if (!text.trim()) return
  if (text.length > MAX_CLIP_CHARS) {
    toast(`单条最多 ${MAX_CLIP_CHARS} 字，长文本请存成文件发送`)
    return
  }
  const item = { id: newId(), text, from: myName, time: Date.now() }
  clipsState.set(prev => {
    const next = [item, ...(isArr(prev) ? prev : [])].slice(0, MAX_CLIPS)
    // 超过体积上限时丢弃最旧的记录
    while (next.length > 1 && jsonBytes(next) > CLIPS_MAX_BYTES) next.pop()
    return next
  })
  input.value = ''
  input.focus()
}

$('#sendClipBtn').addEventListener('click', sendClip)
$('#clipInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault()
    sendClip()
  }
})
$('#clearClipsBtn').addEventListener('click', () => {
  if (confirm('清空所有人的文字记录？')) clipsState.set([])
})

// ===== 文件：共享 =====
function publishFiles () {
  const list = [...myFiles].map(([id, { file, time }]) => ({
    id, name: file.name, size: file.size, type: file.type, time
  }))
  return filesState.set(list)
}

function addFiles (fileList) {
  let added = 0
  for (const file of fileList) {
    if (file.size > MAX_FILE_BYTES) {
      toast(`${file.name} 超过 ${formatSize(MAX_FILE_BYTES)}，已跳过`)
      continue
    }
    const id = newId()
    myFiles.set(id, { file, time: Date.now() })
    const preview = [...myFiles].map(([i, { file: f, time }]) => ({ id: i, name: f.name, size: f.size, type: f.type, time }))
    if (jsonBytes(preview) > FILES_MAX_BYTES) {
      myFiles.delete(id)
      toast('共享的文件数量已达上限')
      break
    }
    added++
  }
  if (added) {
    publishFiles()
    renderFiles()
    toast(`已共享 ${added} 个文件`)
  }
}

function removeMyFile (id) {
  myFiles.delete(id)
  publishFiles()
  renderFiles()
}

function renderFiles () {
  const list = $('#fileList')
  list.replaceChildren()
  const all = filesState.getAll()
  const profiles = profileState.getAll()
  const online = room.getUsers()
  let count = 0

  // 自己的文件以本地 Map 为准，其他人的以同步状态为准
  const mine = [...myFiles].map(([id, { file, time }]) => ({ id, name: file.name, size: file.size, time }))
  const groups = [[selfId, mine]]
  for (const [uid, items] of Object.entries(all)) {
    if (uid === selfId || !online[uid] || !isArr(items)) continue
    groups.push([uid, items])
  }

  for (const [uid, items] of groups) {
    for (const f of items) {
      if (!f || typeof f.id !== 'string') continue
      count++
      const isMine = uid === selfId
      const owner = isMine ? '我' : (profiles[uid]?.name || '未知设备')
      const action = isMine
        ? el('button', { class: 'btn small ghost danger', text: '移除', onclick: () => removeMyFile(f.id) })
        : el('button', { class: 'btn small primary', text: '下载', onclick: () => requestDownload(uid, f) })
      list.append(el('li', {},
        el('span', { class: 'file-name', title: String(f.name), text: String(f.name) }),
        el('span', { class: 'file-sub', text: `${formatSize(f.size)} · ${owner}` }),
        action
      ))
    }
  }
  $('#fileEmpty').classList.toggle('hidden', count > 0)
}

filesState.onChange(renderFiles)

$('#fileInput').addEventListener('change', e => {
  addFiles(e.target.files)
  e.target.value = ''
})

// 拖拽到页面任意位置
let dragDepth = 0
window.addEventListener('dragenter', e => {
  if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dragging') }
})
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) document.body.classList.remove('dragging')
})
window.addEventListener('dragover', e => e.preventDefault())
window.addEventListener('drop', e => {
  e.preventDefault()
  dragDepth = 0
  document.body.classList.remove('dragging')
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files)
})

// 粘贴文件或截图
window.addEventListener('paste', e => {
  const files = e.clipboardData?.files
  if (files && files.length) {
    e.preventDefault()
    addFiles(files)
  }
})

// 自己还在共享文件时，关闭页面前提醒
window.addEventListener('beforeunload', e => {
  if (myFiles.size) { e.preventDefault(); e.returnValue = '' }
})

// ===== 文件：传输进度 =====
let transferRaf = 0
function setTransfer (key, patch) {
  transfers.set(key, { ...(transfers.get(key) || {}), ...patch })
  const t = transfers.get(key)
  if (t.status !== 'active') {
    // 结束的任务保留 8 秒后移除
    setTimeout(() => {
      if (transfers.get(key)?.status !== 'active') { transfers.delete(key); scheduleTransfers() }
    }, 8000)
  }
  scheduleTransfers()
}

function scheduleTransfers () {
  if (transferRaf) return
  transferRaf = requestAnimationFrame(() => { transferRaf = 0; renderTransfers() })
}

function renderTransfers () {
  const list = $('#transferList')
  list.replaceChildren()
  for (const t of transfers.values()) {
    const pct = Math.round((t.pct || 0) * 100)
    const state = t.status === 'done' ? '完成' : t.status === 'error' ? (t.msg || '失败') : pct + '%'
    const bar = el('div')
    bar.style.width = (t.status === 'error' ? 100 : pct) + '%'
    list.append(el('li', { class: t.status },
      el('span', { class: 'file-name', text: (t.dir === 'up' ? '⬆ ' : '⬇ ') + t.name }),
      el('span', { class: 'file-sub', text: state }),
      el('div', { class: 'progress' }, bar)
    ))
  }
}

const clampPct = p => Math.max(0, Math.min(1, Number(p) || 0))

// ===== 文件：下载方 =====
function requestDownload (ownerId, item) {
  if (pendingDownloads.has(item.id)) { toast('正在下载中'); return }
  const peerId = room.getUsers()[ownerId]?.peerIds?.[0]
  if (!peerId) { toast('对方已离线'); return }

  const key = 'down:' + item.id
  setTransfer(key, { dir: 'down', name: String(item.name), pct: 0, status: 'active' })
  const timer = setTimeout(() => {
    if ((transfers.get(key)?.pct || 0) === 0) failDownload(item.id, '对方无响应')
  }, REQ_TIMEOUT_MS)
  pendingDownloads.set(item.id, { ownerId, key, timer })

  fileCtl.send({ op: 'req', fileId: item.id }, { target: peerId })
    .catch(e => failDownload(item.id, errText(e)))
}

function failDownload (fileId, msg) {
  const p = pendingDownloads.get(fileId)
  if (!p) return
  clearTimeout(p.timer)
  pendingDownloads.delete(fileId)
  setTransfer(p.key, { status: 'error', msg })
}

// onReceive 必须在 onMessage 之前注册：只接收自己请求过的文件
fileData.onReceive(({ byteLength, metadata, userId }) => {
  const p = pendingDownloads.get(metadata?.fileId)
  return !!p && p.ownerId === userId && byteLength <= MAX_FILE_BYTES
})

fileData.onReceiveProgress((pct, { metadata }) => {
  const p = pendingDownloads.get(metadata?.fileId)
  if (p) setTransfer(p.key, { pct: clampPct(pct) })
})

fileData.onMessage((bytes, { userId, metadata }) => {
  const fileId = metadata?.fileId
  const p = pendingDownloads.get(fileId)
  if (!p || p.ownerId !== userId) return
  clearTimeout(p.timer)
  pendingDownloads.delete(fileId)
  const type = typeof metadata.type === 'string' ? metadata.type : ''
  saveBlob(new Blob([bytes], { type: type || 'application/octet-stream' }), safeFileName(metadata.name))
  setTransfer(p.key, { pct: 1, status: 'done' })
})

// ===== 文件：提供方 =====
fileCtl.onMessage(async (msg, { peerId, userId }) => {
  if (!msg || typeof msg !== 'object' || typeof msg.fileId !== 'string') return

  if (msg.op === 'err') {
    failDownload(msg.fileId, String(msg.msg || '对方拒绝'))
    return
  }
  if (msg.op !== 'req') return

  const entry = myFiles.get(msg.fileId)
  if (!entry) {
    fileCtl.send({ op: 'err', fileId: msg.fileId, msg: '文件已被移除' }, { target: peerId }).catch(() => {})
    return
  }

  const who = profileState.get(userId)?.name || '对方'
  const key = `up:${msg.fileId}:${peerId}:${Date.now()}`
  setTransfer(key, { dir: 'up', name: `${entry.file.name} → ${who}`, pct: 0, status: 'active' })
  try {
    await fileData.send(entry.file, {
      target: peerId,
      metadata: { fileId: msg.fileId, name: entry.file.name, type: entry.file.type },
      onProgress: p => setTransfer(key, { pct: clampPct(p) })
    })
    setTransfer(key, { pct: 1, status: 'done' })
  } catch (e) {
    setTransfer(key, { status: 'error', msg: errText(e) })
  }
})

// ===== 邀请面板 =====
const shareUrl = location.origin + location.pathname + '#r=' + roomCode
$('#roomCode').textContent = roomCode
$('#shareLink').value = shareUrl

let qrRendered = false
async function renderQr () {
  if (qrRendered) return
  qrRendered = true
  try {
    const mod = await importFirst(QR_URLS)
    const qrcode = mod.default || mod.qrcode || mod
    const qr = qrcode(0, 'M')
    qr.addData(shareUrl)
    qr.make()
    // createSvgTag 输出的是库自己生成的 SVG，不含远端数据
    $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
  } catch (e) {
    console.warn('[qr]', e)
    $('#qr').replaceChildren(el('p', { class: 'muted', text: '二维码加载失败，请复制链接' }))
  }
}

$('#shareBtn').addEventListener('click', () => {
  const panel = $('#sharePanel')
  panel.classList.toggle('hidden')
  if (!panel.classList.contains('hidden')) renderQr()
})
$('#copyLinkBtn').addEventListener('click', async () => {
  toast(await copyText(shareUrl) ? '链接已复制' : '复制失败')
})
$('#joinBtn').addEventListener('click', () => {
  const code = $('#joinInput').value.trim().toUpperCase()
  if (!/^[A-Z0-9]{4,32}$/.test(code)) { toast('房间号为 4~32 位字母或数字'); return }
  gotoRoom(code)
})
$('#joinInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#joinBtn').click() })
$('#newRoomBtn').addEventListener('click', () => gotoRoom(randomStr(6, ROOM_CHARS)))

// ===== 初始化 =====
renderPeers()
renderFiles()
renderClips()

room.getSelf().then(self => {
  selfId = self.userId
  profileState.set({ name: myName, device: deviceType })
  publishFiles()
  setStatus('', '已连接信令，等待其他设备')
  renderPeers()
  renderFiles()
}).catch(e => {
  setStatus('error', '初始化失败')
  toast('初始化失败：' + (e?.message || e))
})
