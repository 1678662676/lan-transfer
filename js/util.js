// 通用工具：DOM、格式化、文件类型、缩略图生成（与房间无关，可单独测试）

export const THUMB_SIZE = 320 // 缩略图长边像素

// ===== 工具函数 =====
export const $ = sel => document.querySelector(sel)
export const encoder = new TextEncoder()
export const jsonBytes = v => encoder.encode(JSON.stringify(v)).length
export const isArr = v => Array.isArray(v)
export const num = v => (Number.isFinite(v) && v >= 0 ? v : 0)

export function randomStr (len, chars) {
  const buf = new Uint32Array(len)
  crypto.getRandomValues(buf)
  return Array.from(buf, n => chars[n % chars.length]).join('')
}
export const newId = () => randomStr(16, 'abcdefghijklmnopqrstuvwxyz0123456789')

export function el (tag, props = {}, ...children) {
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

export function formatSize (n) {
  if (!Number.isFinite(n) || n < 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return (i === 0 ? n : n.toFixed(1)) + ' ' + units[i]
}

export function formatTime (ts) {
  const d = new Date(ts)
  if (isNaN(d)) return ''
  const pad = x => String(x).padStart(2, '0')
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`
}

export function formatDuration (s) {
  s = Math.round(num(s))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

export function safeFileName (name) {
  const s = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 200)
  return s || 'file'
}

export function safeMime (t) {
  return typeof t === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(t) ? t : ''
}

export function withTimeout (p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('处理超时')), ms))])
}

let toastTimer = 0
export function toast (msg) {
  const t = $('#toast')
  if (!t.classList.contains('hidden') && t.textContent === msg) return
  t.textContent = msg
  t.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2500)
}

export async function copyText (text) {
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

export function saveBlob (blob, name) {
  const url = URL.createObjectURL(blob)
  const a = el('a', { href: url, download: safeFileName(name) })
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

export function errText (e) {
  switch (e && e.kind) {
    case 'disconnected': return '对方已断开'
    case 'rejected': return '对方拒绝'
    case 'timeout': return '传输超时'
    case 'aborted': return '已取消'
    default: return (e && e.message) || '未知错误'
  }
}

export function readStore (k) { try { return localStorage.getItem(k) } catch { return null } }
export function writeStore (k, v) { try { localStorage.setItem(k, v) } catch { /* 隐私模式下忽略 */ } }

// ===== 文件类型 =====
export const KIND_ICON = { image: '🖼️', video: '🎬', audio: '🎵', pdf: '📕', text: '📄', archive: '📦', doc: '📘', apk: '📲', other: '📎' }
export const PREVIEWABLE = new Set(['image', 'video', 'audio', 'pdf', 'text'])
export const TEXT_EXT = /\.(txt|md|log|json|csv|tsv|xml|ya?ml|ini|conf|cfg|toml|js|mjs|ts|py|java|kt|c|cc|cpp|h|hpp|cs|go|rs|sh|bat|ps1|sql|html?|css|vue)$/i

export function kindOf (name, type) {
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
export function drawThumb (src, w, h) {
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

export async function makeImageMeta (file) {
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

export function makeVideoMeta (file) {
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

export async function makeMeta (file, kind) {
  if (kind === 'image') return makeImageMeta(file)
  if (kind === 'video') return makeVideoMeta(file)
  return {}
}
