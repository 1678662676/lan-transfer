// 文件夹互访：共享方可共享多个文件夹（只读/可读写），其他设备可浏览、下载、上传、新建文件夹
// 依赖 File System Access API（Chrome/Edge 桌面、Chrome Android 132+）；不支持时只能作为访问方
// 所有读写都按 1 MB 分段流式进行，不受内存大小限制

const CHUNK = 1024 * 1024 // 分段大小
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024
const READ_AHEAD = 4 // 同时在途的读取分段数
const WRITE_AHEAD = 3 // 同时在途的写入分段数
const MAX_LIST = 5000 // 单个目录最多列出条目数
const MAX_WALK = 20000 // 递归展开最多条目数
const MAX_DEPTH = 32 // 递归最大深度
const MAX_SHARES = 20 // 最多共享文件夹数
const MAX_UPLOADS_PER_PEER = 4 // 每台设备同时上传数
const FILE_CONCURRENCY = 3 // 同时传输的文件数（小文件多时提速）
const RECENT_MAX = 8 // 记住的本机文件夹数
const UPLOAD_IDLE_MS = 60000 // 上传无动静超时
const ZIP_MAX_BYTES = 2 * 1024 * 1024 * 1024 // 打包下载上限（未使用 ZIP64）
const ZIP_MAX_FILES = 65000
const LOG_MAX = 30

// 微信、QQ 等应用内置浏览器会暴露 showDirectoryPicker，但调用后不弹窗、直接返回取消，按不支持处理
const UA = navigator.userAgent
export const inAppBrowser = /MicroMessenger|QQ\/|MQQBrowser|Weibo|DingTalk|AlipayClient|Lark|Feishu|; wv\)/i.test(UA)
export const fsSupported = typeof window.showDirectoryPicker === 'function' && !inAppBrowser

function unsupportedText () {
  return inAppBrowser
    ? '微信、QQ 等应用内置的浏览器不能访问本机文件夹。请点右上角「…」选择「在浏览器打开」，并使用 Chrome 或 Edge。'
    : '当前浏览器不能访问本机文件夹，请使用电脑或安卓上的 Chrome / Edge（安卓 Chrome 需 132 及以上）。'
}

// ===== 内存目录：把选中的文件组织成只读的虚拟文件夹，接口与真实目录句柄一致 =====
function domErr (name) {
  const e = new Error(name)
  e.name = name
  return e
}

function memFile (file) {
  return { kind: 'file', name: file.name, getFile: async () => file }
}

function memDir (name) {
  const children = new Map()
  return {
    kind: 'directory',
    name,
    children,
    async getDirectoryHandle (n, opts = {}) {
      const c = children.get(n)
      if (c?.kind === 'directory') return c
      if (c) throw domErr('TypeMismatchError')
      if (opts.create) { const d = memDir(n); children.set(n, d); return d }
      throw domErr('NotFoundError')
    },
    async getFileHandle (n, opts = {}) {
      const c = children.get(n)
      if (c?.kind === 'file') return c
      if (c) throw domErr('TypeMismatchError')
      throw domErr(opts.create ? 'NotAllowedError' : 'NotFoundError') // 只读，不能新建
    },
    async * entries () { for (const kv of children) yield kv },
    async isSameEntry (o) { return o === this },
    async queryPermission ({ mode }) { return mode === 'read' ? 'granted' : 'denied' }
  }
}

// ===== 名称与路径校验 =====
// 已存在的路径段：只拒绝空、.、..、分隔符，兼容安卓上合法但 Windows 不合法的字符
const segOk = s => typeof s === 'string' && s.length > 0 && s.length <= 255 && s !== '.' && s !== '..' && !/[\\/\x00]/.test(s)
const pathOk = p => Array.isArray(p) && p.length <= 64 && p.every(segOk)

// 新建的文件/文件夹名：去掉 Windows 不允许的字符和保留名
function cleanName (n) {
  let s = String(n || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim().slice(0, 200)
  if (!s || s === '.' || s === '..') s = '未命名'
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = '_' + s
  return s
}

function fsErr (e) {
  switch (e && e.name) {
    case 'NotFoundError': return '文件或文件夹不存在'
    case 'NotAllowedError': case 'SecurityError': return '没有访问权限'
    case 'TypeMismatchError': return '类型不匹配（文件与文件夹同名）'
    case 'InvalidModificationError': return '文件正在被修改'
    case 'QuotaExceededError': return '磁盘空间不足'
    case 'NoModificationAllowedError': return '文件被占用，无法写入'
    case 'AbortError': return '已取消'
    default: return (e && e.message) || '未知错误'
  }
}

const sizeOf = v => (Number.isFinite(v) && v >= 0 ? v : 0)

// 选中的文件（可带 webkitRelativePath 目录结构）→ 内存目录树；全部来自同一顶层文件夹时以它为根
function buildMemShare (files) {
  const items = files.map(f => ({ f, rel: (f.webkitRelativePath || f.name).split('/').filter(Boolean) }))
    .filter(x => x.rel.length && x.rel.every(segOk))
  const tops = new Set(items.map(x => (x.rel.length > 1 ? x.rel[0] : null)))
  const strip = tops.size === 1 && !tops.has(null) ? 1 : 0
  const root = memDir(strip ? [...tops][0] : `选中的文件（${items.length} 个）`)
  for (const { f, rel } of items) {
    const parts = rel.slice(strip)
    let d = root
    for (const s of parts.slice(0, -1)) {
      let c = d.children.get(s)
      if (!c || c.kind !== 'directory') { c = memDir(s); d.children.set(s, c) }
      d = c
    }
    let n = parts[parts.length - 1]
    const dot = n.lastIndexOf('.')
    for (let i = 1; d.children.has(n); i++) n = dot > 0 ? `${parts[parts.length - 1].slice(0, dot)} (${i})${parts[parts.length - 1].slice(dot)}` : `${parts[parts.length - 1]} (${i})`
    d.children.set(n, { ...memFile(f), name: n })
  }
  return { root, count: items.length }
}

// ===== 目录句柄操作（本机与共享方共用） =====
async function resolveDir (root, path) {
  let d = root
  for (const s of path) d = await d.getDirectoryHandle(s)
  return d
}

async function resolveFile (root, path) {
  if (!path.length) throw new Error('路径无效')
  const dir = await resolveDir(root, path.slice(0, -1))
  return dir.getFileHandle(path[path.length - 1])
}

async function listDir (dir) {
  const dirs = []
  const files = []
  for await (const [name, h] of dir.entries()) {
    if (dirs.length + files.length >= MAX_LIST) break
    if (h.kind === 'directory') dirs.push({ name, kind: 'dir' })
    else files.push(h)
  }
  // 分批读取文件大小和修改时间，避免几千个文件时串行太慢
  const fileEntries = []
  for (let i = 0; i < files.length; i += 50) {
    const batch = await Promise.all(files.slice(i, i + 50).map(async h => {
      try {
        const f = await h.getFile()
        return { name: h.name, kind: 'file', size: f.size, mtime: f.lastModified }
      } catch {
        return { name: h.name, kind: 'file', size: 0, mtime: 0 }
      }
    }))
    fileEntries.push(...batch)
  }
  const cmp = (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
  return [...dirs.sort(cmp), ...fileEntries.sort(cmp)]
}

// 递归展开：先列目录本身再列其内容，保证创建目录在写文件之前
async function walkDir (dir, base = [], out = [], depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('文件夹层级过深')
  for await (const [name, h] of dir.entries()) {
    if (out.length >= MAX_WALK) throw new Error(`文件过多（超过 ${MAX_WALK} 个）`)
    const path = [...base, name]
    if (h.kind === 'directory') {
      out.push({ path, kind: 'dir' })
      await walkDir(h, path, out, depth + 1)
    } else {
      let size = 0
      try { size = (await h.getFile()).size } catch { /* 无法读取的文件按 0 处理，复制时会报错 */ }
      out.push({ path, kind: 'file', size })
    }
  }
  return out
}

async function nameExists (dir, name) {
  try {
    await dir.getFileHandle(name)
    return true
  } catch (e) {
    if (e?.name === 'TypeMismatchError') return true // 同名文件夹
    return false
  }
}

// 重名时自动改为「名称 (1).扩展名」，绝不覆盖已有文件
async function uniqueName (dir, name) {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let cand = name
  for (let i = 1; i < 1000; i++) {
    if (!(await nameExists(dir, cand))) return cand
    cand = `${stem} (${i})${ext}`
  }
  throw new Error('重名文件过多')
}

async function hasPerm (handle, mode) {
  if (typeof handle.queryPermission !== 'function') return true
  return (await handle.queryPermission({ mode })) === 'granted'
}

// 本机文件写入器：按位置写入，串行排队保证顺序
// 判断目录下同名条目的类型：'file' / 'dir' / null
async function entryKind (dir, name) {
  try {
    await dir.getFileHandle(name)
    return 'file'
  } catch (e) {
    if (e?.name === 'TypeMismatchError') return 'dir'
    return null
  }
}

// overwrite=true 时写入同名文件：新内容先写入临时文件，close 时才替换原文件，中止不影响原文件
async function openLocalWriter (dir, name, overwrite = false) {
  const finalName = overwrite ? cleanName(name) : await uniqueName(dir, cleanName(name))
  const fh = await dir.getFileHandle(finalName, { create: true })
  const w = await fh.createWritable()
  let chain = Promise.resolve()
  return {
    name: finalName,
    writeChunk: (pos, data) => (chain = chain.then(() => w.write({ type: 'write', position: pos, data }))),
    close: async () => { await chain; await w.close() },
    // 中止后删除这个新建的文件，避免留下 0 字节的残留文件
    abort: async () => {
      await w.abort().catch(() => {})
      if (!overwrite) await dir.removeEntry(finalName).catch(() => {}) // 覆盖模式下保留原文件
    }
  }
}

// ===== 二进制分帧：[4 字节头长度][JSON 头][数据]，用于上传分段 =====
const enc = new TextEncoder()
const dec = new TextDecoder()

function frame (header, data) {
  const h = enc.encode(JSON.stringify(header))
  const out = new Uint8Array(4 + h.length + data.byteLength)
  new DataView(out.buffer).setUint32(0, h.length)
  out.set(h, 4)
  out.set(data, 4 + h.length)
  return out
}

function unframe (buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (buf.byteLength < 4) throw new Error('数据无效')
  const hl = dv.getUint32(0)
  if (hl > 4096 || 4 + hl > buf.byteLength) throw new Error('数据无效')
  return { header: JSON.parse(dec.decode(buf.subarray(4, 4 + hl))), data: buf.subarray(4 + hl) }
}

// ===== ZIP 打包（仅存储不压缩，UTF-8 文件名，数据描述符记录 CRC） =====
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32 (crc, data) {
  let c = crc ^ 0xFFFFFFFF
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function dosTime (d = new Date()) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  }
}

function bytes (size, fill) {
  const b = new Uint8Array(size)
  fill(new DataView(b.buffer))
  return b
}

function createZip () {
  const parts = []
  const central = []
  let offset = 0
  const { time, date } = dosTime()
  const push = b => { parts.push(b); offset += b.byteLength }

  function header (nameBytes) {
    return bytes(30, v => {
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x0808, true)
      v.setUint16(8, 0, true); v.setUint16(10, time, true); v.setUint16(12, date, true)
      v.setUint16(26, nameBytes.length, true)
    })
  }

  function addEntry (rel, isDir) {
    const name = enc.encode(rel.join('/') + (isDir ? '/' : ''))
    const start = offset
    push(header(name))
    push(name)
    const entry = { name, start, crc: 0, size: 0, isDir }
    central.push(entry)
    return entry
  }

  return {
    addDir (rel) {
      const e = addEntry(rel, true)
      push(bytes(16, v => { v.setUint32(0, 0x08074b50, true) }))
      return e
    },
    addFile (rel) {
      const e = addEntry(rel, false)
      return {
        name: rel[rel.length - 1],
        writeChunk: async (pos, data) => { e.crc = crc32(e.crc, data); e.size += data.byteLength; push(data) },
        close: async () => {
          push(bytes(16, v => {
            v.setUint32(0, 0x08074b50, true); v.setUint32(4, e.crc, true)
            v.setUint32(8, e.size, true); v.setUint32(12, e.size, true)
          }))
        },
        abort: async () => {}
      }
    },
    finish () {
      const cdStart = offset
      for (const e of central) {
        push(bytes(46, v => {
          v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, 20, true)
          v.setUint16(8, 0x0808, true); v.setUint16(12, time, true); v.setUint16(14, date, true)
          v.setUint32(16, e.crc, true); v.setUint32(20, e.size, true); v.setUint32(24, e.size, true)
          v.setUint16(28, e.name.length, true); v.setUint32(38, e.isDir ? 0x10 : 0, true); v.setUint32(42, e.start, true)
        }))
        push(e.name)
      }
      const cdSize = offset - cdStart
      push(bytes(22, v => {
        v.setUint32(0, 0x06054b50, true); v.setUint16(8, central.length, true); v.setUint16(10, central.length, true)
        v.setUint32(12, cdSize, true); v.setUint32(16, cdStart, true)
      }))
      return new Blob(parts, { type: 'application/zip' })
    }
  }
}

// ===== 主体 =====
export function setupFolders (ctx) {
  const { room, $, el, toast, formatSize, formatTime, nameOf, peerOf, newId, saveBlob, isMobile } = ctx
  // openPreview：打开主程序的预览器；canPreview：按文件名判断能否预览；onShareCount：通知主界面共享数量
  const openPreview = ctx.openPreview || (() => toast('当前版本不支持预览'))
  const canPreview = ctx.canPreview || (() => false)
  const onShareCount = ctx.onShareCount
  const fsReq = room.makeAction('fs', { kind: 'request' })
  const sharesState = room.makeUserState('shares', [], { maxBytes: 8192, validate: Array.isArray })

  // ---------- 共享方 ----------
  const shares = new Map() // id -> { id, name, handle, writable }
  const uploads = new Map() // uploadId -> { w, chain, peerId, uid, shareId, label, written, timer }
  const logs = [] // { time, text }

  function log (text, notify = false) {
    logs.unshift({ time: Date.now(), text })
    logs.length = Math.min(logs.length, LOG_MAX)
    if (notify) toast(text)
    renderMyShares()
  }

  function publishShares () {
    sharesState.set([...shares.values()].map(s => ({ id: s.id, name: s.name, writable: s.writable })))
      .catch(e => console.warn('[fs] 发布共享列表失败', e))
    saveShares()
    renderAll()
  }

  // 运行时兜底：部分内置浏览器调用后不弹窗、立刻返回取消，判定为不支持
  let fsBroken = false
  const fsOk = () => fsSupported && !fsBroken

  async function pickDir (opts) {
    const t0 = performance.now()
    try {
      return await window.showDirectoryPicker(opts)
    } catch (e) {
      if (e?.name === 'AbortError' && performance.now() - t0 < 400) {
        fsBroken = true
        toast(unsupportedText())
        renderAll()
      } else if (e?.name !== 'AbortError') {
        toast('无法打开文件夹：' + fsErr(e))
      }
      return null
    }
  }

  // 任何浏览器都可用：把选中的文件作为只读共享
  function addFileShare (files) {
    if (!files.length) return
    if (shares.size >= MAX_SHARES) { toast(`最多共享 ${MAX_SHARES} 个文件夹`); return }
    const { root, count } = buildMemShare(files)
    if (!count) { toast('没有可共享的文件'); return }
    const id = newId()
    shares.set(id, { id, name: root.name, handle: root, writable: false, mem: true })
    publishShares()
    log(`开始共享「${root.name}」（${count} 个文件，只读）`)
  }

  // 让已存在的共享行闪烁，作为"已在共享中"的明确反馈
  function flashShare (id) {
    requestAnimationFrame(() => {
      const row = document.querySelector(`#fsShares .fs-share[data-id="${id}"]`)
      if (!row) return
      row.classList.remove('flash')
      void row.offsetWidth
      row.classList.add('flash')
      row.scrollIntoView({ block: 'nearest' })
    })
  }

  // 新共享默认只读，可在列表中切换为可读写
  async function addShare (writable = false) {
    if (shares.size >= MAX_SHARES) { toast(`最多共享 ${MAX_SHARES} 个文件夹`); return }
    const handle = await pickDir({ id: 'ld-share', mode: writable ? 'readwrite' : 'read' })
    if (!handle) return
    for (const s of shares.values()) {
      if (await s.handle.isSameEntry(handle)) {
        toast(`「${handle.name}」已在共享中，可在下方切换权限`)
        sharesOpen = true
        renderAll()
        flashShare(s.id)
        return
      }
    }
    const id = newId()
    shares.set(id, { id, name: handle.name, handle, writable })
    publishShares()
    log(`开始共享「${handle.name}」（${writable ? '可读写' : '只读'}）`)
  }

  async function setWritable (id, writable) {
    const s = shares.get(id)
    if (!s || (writable && s.mem)) return // 选中文件的共享只能只读
    if (writable && typeof s.handle.requestPermission === 'function') {
      // 升级为可读写需要浏览器再次授权
      const p = await s.handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied')
      if (p !== 'granted') { toast('未获得写入授权'); return }
    }
    s.writable = writable
    if (!writable) for (const [uid, u] of uploads) if (u.shareId === id) abortUpload(uid, '共享已改为只读')
    publishShares()
    log(`「${s.name}」改为${writable ? '可读写' : '只读'}`)
  }

  function removeShare (id) {
    const s = shares.get(id)
    if (!s) return
    shares.delete(id)
    for (const [uid, u] of uploads) if (u.shareId === id) abortUpload(uid, '共享已停止')
    publishShares()
    log(`停止共享「${s.name}」`)
  }

  function touchUpload (id) {
    const u = uploads.get(id)
    if (!u) return
    clearTimeout(u.timer)
    u.timer = setTimeout(() => abortUpload(id, '上传超时'), UPLOAD_IDLE_MS)
  }

  function abortUpload (id, reason) {
    const u = uploads.get(id)
    if (!u) return
    uploads.delete(id)
    clearTimeout(u.timer)
    // 中止写入并删除这个新建的文件，不留下写了一半或 0 字节的残留
    u.w.abort().catch(() => {}).then(() => { if (!u.overwrite) return u.dir.removeEntry(u.name).catch(() => {}) })
    if (reason) log(`${nameOf(u.uid)} 上传「${u.label}」中断：${reason}`)
  }

  function getUpload (id, peerId) {
    const u = uploads.get(id)
    if (!u || u.peerId !== peerId) throw new Error('上传会话不存在或已过期')
    return u
  }

  room.onUserLeave(({ userId }) => {
    for (const [id, u] of uploads) if (u.uid === userId) abortUpload(id, '对方已断开')
  })

  function requireShare (data, write) {
    const s = shares.get(data?.share)
    if (!s) throw new Error('该文件夹已停止共享')
    if (write && !s.writable) throw new Error('该文件夹是只读共享')
    const path = data.path ?? []
    if (!pathOk(path)) throw new Error('路径无效')
    return { s, path }
  }

  const labelOf = (s, path, name) => [s.name, ...path, ...(name ? [name] : [])].join('/')

  fsReq.onRequest(async (data, { peerId, userId }) => {
    try {
      return await handleRequest(data, peerId, userId)
    } catch (e) {
      throw new Error(fsErr(e)) // 只把可读的原因返回给对方，不暴露本机路径
    }
  })

  async function handleRequest (data, peerId, userId) {
    const who = nameOf(userId)
    // 上传分段：二进制分帧
    if (data instanceof Uint8Array) {
      const { header, data: payload } = unframe(data)
      if (header.op !== 'wchunk') throw new Error('请求无效')
      const u = getUpload(header.uploadId, peerId)
      const pos = header.pos
      if (!Number.isSafeInteger(pos) || pos < 0) throw new Error('写入位置无效')
      if (u.closing || pos % CHUNK !== 0 || pos >= u.size || payload.byteLength !== Math.min(CHUNK, u.size - pos)) throw new Error('写入范围无效')
      if (u.parts.has(pos)) throw new Error('分段已写入')
      u.parts.add(pos) // 在异步写入前占用位置，防止并发重复写入
      const copy = payload.slice() // 复制一份，避免底层缓冲被复用
      u.chain = u.chain.then(() => u.w.write({ type: 'write', position: pos, data: copy }))
      await u.chain
      u.written += copy.byteLength
      touchUpload(header.uploadId)
      return { ok: true }
    }
    if (!data || typeof data !== 'object') throw new Error('请求无效')

    switch (data.op) {
      case 'list': {
        const { s, path } = requireShare(data, false)
        if (!(await hasPerm(s.handle, 'read'))) throw new Error('共享方需要重新授权')
        return { entries: await listDir(await resolveDir(s.handle, path)) }
      }
      case 'walk': {
        const { s, path } = requireShare(data, false)
        return { items: await walkDir(await resolveDir(s.handle, path)) }
      }
      case 'read': {
        const { s, path } = requireShare(data, false)
        const idx = data.idx
        if (!Number.isInteger(idx) || idx < 0) throw new Error('分段无效')
        const f = await (await resolveFile(s.handle, path)).getFile()
        const start = idx * CHUNK
        if (start > f.size) throw new Error('分段越界')
        if (idx === 0) log(`${who} 正在下载「${labelOf(s, path)}」`)
        return new Uint8Array(await f.slice(start, Math.min(f.size, start + CHUNK)).arrayBuffer())
      }

      case 'mkdir': {
        const { s, path } = requireShare(data, true)
        const name = cleanName(data.name)
        const dir = await resolveDir(s.handle, path)
        await dir.getDirectoryHandle(name, { create: true }) // 已存在则直接合并
        log(`${who} 新建文件夹「${labelOf(s, path, name)}」`)
        return { name }
      }
      case 'wopen': {
        const { s, path } = requireShare(data, true)
        if (!Number.isSafeInteger(data.size) || data.size < 0 || data.size > MAX_UPLOAD_BYTES) throw new Error('文件大小无效')
        if (!(await hasPerm(s.handle, 'readwrite'))) throw new Error('共享方需要重新授权写入')
        let mine = 0
        for (const u of uploads.values()) if (u.peerId === peerId) mine++
        if (mine >= MAX_UPLOADS_PER_PEER) throw new Error('同时上传的文件过多')
        const dir = await resolveDir(s.handle, path)
        const overwrite = data.overwrite === true // 仅可读写共享会走到这里
        const name = overwrite ? cleanName(data.name) : await uniqueName(dir, cleanName(data.name))
        const fh = await dir.getFileHandle(name, { create: true })
        const w = await fh.createWritable()
        const id = newId()
        uploads.set(id, { w, dir, name, overwrite, size: data.size, parts: new Set(), closing: false, chain: Promise.resolve(), peerId, uid: userId, shareId: s.id, label: labelOf(s, path, name), written: 0 })
        touchUpload(id)
        return { uploadId: id, name }
      }
      case 'wclose': {
        const u = getUpload(data.uploadId, peerId)
        if (u.closing) throw new Error('上传正在关闭')
        u.closing = true
        await u.chain
        if (u.written !== u.size) { abortUpload(data.uploadId, '文件分段不完整'); throw new Error('文件分段不完整') }
        await u.w.close()
        uploads.delete(data.uploadId)
        clearTimeout(u.timer)
        log(`${who} ${u.overwrite ? '覆盖了' : '上传了'}「${u.label}」（${formatSize(u.written)}）`, true)
        return { ok: true }
      }
      case 'exists': {
        const { s, path } = requireShare(data, false)
        if (!segOk(data.name)) throw new Error('名称无效')
        return { kind: await entryKind(await resolveDir(s.handle, path), data.name) }
      }
      case 'wabort': {
        const u = uploads.get(data.uploadId)
        if (u && u.peerId === peerId) abortUpload(data.uploadId, '对方取消')
        return { ok: true }
      }
      default:
        throw new Error('不支持的操作')
    }
  }

  // ---------- 访问方：数据源 ----------
  // 统一接口：list / walk / openRead / mkdir / openWrite
  function remoteSource (uid, share) {
    const call = (data, timeoutMs = 30000) => {
      const peerId = peerOf(uid)
      if (!peerId) return Promise.reject(new Error('对方已离线'))
      return fsReq.request(data, { target: peerId, timeoutMs })
    }
    const sid = share.id
    return {
      kind: 'remote',
      key: uid + '|' + sid,
      uid,
      title: `${nameOf(uid)} / ${share.name}`,
      rootName: share.name,
      get writable () { return currentShare(uid, sid)?.writable === true },
      list: async path => (await call({ op: 'list', share: sid, path })).entries,
      walk: async path => (await call({ op: 'walk', share: sid, path }, 120000)).items,
      openRead: async (path, size) => ({
        size,
        readChunk: idx => call({ op: 'read', share: sid, path, idx }, 60000).then(d => {
          if (!(d instanceof Uint8Array)) throw new Error('数据无效')
          return d
        })
      }),
      mkdir: async (path, name) => (await call({ op: 'mkdir', share: sid, path, name })).name,
      exists: async (path, name) => (await call({ op: 'exists', share: sid, path, name })).kind || null,
      openWrite: async (path, name, size, { overwrite = false } = {}) => {
        const r = await call({ op: 'wopen', share: sid, path, name, size, overwrite })
        return {
          name: r.name,
          writeChunk: (pos, data) => call(frame({ op: 'wchunk', uploadId: r.uploadId, pos }, data), 60000),
          close: () => call({ op: 'wclose', uploadId: r.uploadId }, 60000),
          abort: () => call({ op: 'wabort', uploadId: r.uploadId }).catch(() => {})
        }
      }
    }
  }

  function localSource (handle) {
    return {
      kind: 'local',
      key: 'local:' + handle.name,
      handle,
      title: '本机 / ' + handle.name,
      rootName: handle.name,
      writable: true,
      list: async path => listDir(await resolveDir(handle, path)),
      walk: async path => walkDir(await resolveDir(handle, path)),
      openRead: async path => {
        const f = await (await resolveFile(handle, path)).getFile()
        return { size: f.size, readChunk: async idx => new Uint8Array(await f.slice(idx * CHUNK, Math.min(f.size, (idx + 1) * CHUNK)).arrayBuffer()) }
      },
      mkdir: async (path, name) => {
        const n = cleanName(name)
        await (await resolveDir(handle, path)).getDirectoryHandle(n, { create: true })
        return n
      },
      exists: async (path, name) => entryKind(await resolveDir(handle, path), name),
      getFile: async path => (await resolveFile(handle, path)).getFile(),
      openWrite: async (path, name, size, { overwrite = false } = {}) => openLocalWriter(await resolveDir(handle, path), name, overwrite)
    }
  }

  function currentShare (uid, sid) {
    const list = sharesState.getAll()[uid]
    return Array.isArray(list) ? list.find(x => x && x.id === sid) : null
  }

  // 所有在线设备共享出来的文件夹
  function remoteShares () {
    const out = []
    const online = room.getUsers()
    for (const [uid, list] of Object.entries(sharesState.getAll())) {
      if (!online[uid] || !Array.isArray(list)) continue
      for (const s of list) {
        if (!s || typeof s.id !== 'string' || typeof s.name !== 'string') continue
        out.push({ uid, share: { id: s.id.slice(0, 32), name: s.name.slice(0, 120), writable: s.writable === true } })
      }
    }
    return out
  }

  // ---------- 传输引擎 ----------
  const tasks = [] // { id, label, total, done, files, doneFiles, status, msg, cancelled }
  let running = false

  function cancelError () {
    const e = new Error('已取消')
    e.name = 'AbortError'
    return e
  }

  // 读写流水线：最多 READ_AHEAD 个分段在途读取、WRITE_AHEAD 个分段在途写入
  async function pipe (reader, size, writer, task) {
    const n = Math.ceil(size / CHUNK)
    const reads = new Map()
    let next = 0
    const pump = () => {
      while (next < n && reads.size < READ_AHEAD) {
        const p = reader.readChunk(next)
        p.catch(() => {})
        reads.set(next++, p)
      }
    }
    pump()
    const writes = []
    for (let i = 0; i < n; i++) {
      if (task.cancelled) throw cancelError()
      const data = await reads.get(i)
      reads.delete(i)
      pump()
      const wp = writer.writeChunk(i * CHUNK, data).then(() => { task.done += data.byteLength; paintTask(task) })
      wp.catch(() => {})
      writes.push(wp)
      if (writes.length >= WRITE_AHEAD) await writes.shift()
    }
    await Promise.all(writes)
  }

  // 把选中的条目展开为「目录 + 文件」清单，目录总在其内容之前
  async function buildPlan (task) {
    const plan = []
    if (task.picked) {
      const seen = new Set()
      for (const p of task.picked) {
        for (let i = 1; i < p.rel.length; i++) {
          const k = p.rel.slice(0, i).join('\u0000')
          if (!seen.has(k)) { seen.add(k); plan.push({ rel: p.rel.slice(0, i), kind: 'dir' }) }
        }
        plan.push({ rel: p.rel, kind: 'file', size: p.file.size, file: p.file })
      }
      return plan
    }
    for (const e of task.items) {
      if (task.cancelled) throw cancelError()
      if (e.kind !== 'dir') { plan.push({ rel: [e.name], kind: 'file', size: sizeOf(e.size) }); continue }
      plan.push({ rel: [e.name], kind: 'dir' })
      for (const s of await task.src.walk([...task.srcPath, e.name])) {
        if (!pathOk(s?.path)) continue
        plan.push({ rel: [e.name, ...s.path], kind: s.kind === 'dir' ? 'dir' : 'file', size: sizeOf(s.size) })
      }
    }
    return plan
  }

  function openReader (task, p) {
    if (p.file) {
      const f = p.file
      return { size: f.size, readChunk: async idx => new Uint8Array(await f.slice(idx * CHUNK, Math.min(f.size, (idx + 1) * CHUNK)).arrayBuffer()) }
    }
    return task.src.openRead([...task.srcPath, ...p.rel], p.size)
  }

  async function runToBrowser (task, plan, files) {
    if (plan.length === 1 && files.length === 1) {
      const p = files[0]
      const parts = []
      await pipe(await openReader(task, p), p.size, { writeChunk: async (pos, d) => { parts.push(d) } }, task)
      saveBlob(new Blob(parts), p.rel[p.rel.length - 1])
      task.doneFiles = 1
      return
    }
    if (task.total > ZIP_MAX_BYTES) throw new Error(`打包下载最多 ${formatSize(ZIP_MAX_BYTES)}，请先选择本机文件夹再下载`)
    if (plan.length > ZIP_MAX_FILES) throw new Error('文件过多，请先选择本机文件夹再下载')
    const zip = createZip()
    for (const p of plan) {
      if (task.cancelled) throw cancelError()
      if (p.kind === 'dir') { zip.addDir(p.rel); continue }
      const w = zip.addFile(p.rel)
      await pipe(await openReader(task, p), p.size, w, task)
      await w.close()
      task.doneFiles++
      paintTask(task)
    }
    saveBlob(zip.finish(), task.zipName + '.zip')
  }


  // 重名处理：同一任务内的询问串行进行；勾选"全部按此处理"后不再询问
  function resolveConflict (task, name, kind) {
    const run = async () => {
      if (task.policy) return task.policy
      const r = await askConflict(name, kind, task)
      if (r.all) task.policy = r.action
      return r.action
    }
    const p = (task.lock || Promise.resolve()).then(run)
    task.lock = p.catch(() => {})
    return p
  }

  async function copyOne (task, p, parent) {
    if (task.cancelled) throw cancelError()
    const name = cleanName(p.rel[p.rel.length - 1])
    let overwrite = false
    const kind = await task.dst.exists(parent, name).catch(() => null)
    if (kind) {
      const act = await resolveConflict(task, name, kind)
      if (act === 'skip') {
        task.skipped++
        task.total -= p.size
        paintTask(task)
        return
      }
      overwrite = act === 'overwrite' && kind === 'file' // 与同名文件夹冲突时只能改名
    }
    const reader = await openReader(task, p)
    const writer = await task.dst.openWrite(parent, name, p.size, { overwrite })
    try {
      await pipe(reader, p.size, writer, task)
      await writer.close()
    } catch (e) {
      await writer.abort()
      throw e
    }
    if (overwrite) task.overwritten++
    task.doneFiles++
    paintTask(task)
  }

  async function runTask (task) {
    task.status = 'active'
    task.msg = '正在统计文件…'
    task.startedAt = Date.now()
    paintTask(task)
    const plan = await buildPlan(task)
    const files = plan.filter(p => p.kind === 'file')
    task.total = files.reduce((a, p) => a + p.size, 0)
    task.files = files.length
    task.msg = ''
    paintTask(task)
    if (task.dst === 'browser') return runToBrowser(task, plan, files)

    // 第一步：按顺序建好所有目录（目录名可能被清洗，记录映射）
    const keyOf = rel => rel.join('\u0000')
    const map = new Map([['', task.dstPath]])
    const parentOf = rel => map.get(keyOf(rel.slice(0, -1))) ?? task.dstPath
    for (const p of plan) {
      if (task.cancelled) throw cancelError()
      if (p.kind !== 'dir') continue
      const parent = parentOf(p.rel)
      map.set(keyOf(p.rel), [...parent, await task.dst.mkdir(parent, p.rel[p.rel.length - 1])])
    }
    // 第二步：最多 FILE_CONCURRENCY 个文件同时传输
    const queue = files.slice()
    let failed = null
    const worker = async () => {
      while (queue.length && !failed) {
        const p = queue.shift()
        try {
          await copyOne(task, p, parentOf(p.rel))
        } catch (e) {
          failed = failed || e
          task.cancelled = task.cancelled || e?.name === 'AbortError'
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(FILE_CONCURRENCY, queue.length) }, worker))
    if (failed) throw failed
  }

  function enqueue (spec) {
    const task = {
      id: newId(), spec, done: 0, total: 0, files: 0, doneFiles: 0, skipped: 0, overwritten: 0,
      status: 'queued', msg: '等待中', cancelled: false, samples: [], ...spec
    }
    tasks.unshift(task)
    while (tasks.length > 30) {
      const i = tasks.findLastIndex(t => t.status !== 'queued' && t.status !== 'active')
      if (i < 0) break
      tasks.splice(i, 1)
    }
    renderTasks()
    runQueue()
    return task
  }

  async function runQueue () {
    if (running) return
    running = true
    try {
      for (let t; (t = tasks.findLast(x => x.status === 'queued'));) {
        try {
          await runTask(t)
          t.status = 'done'
          const extra = [t.skipped && `跳过 ${t.skipped} 个`, t.overwritten && `覆盖 ${t.overwritten} 个`].filter(Boolean).join('，')
          t.msg = '完成' + (extra ? `（${extra}）` : '')
        } catch (e) {
          t.status = t.cancelled || e?.name === 'AbortError' ? 'cancelled' : 'error'
          t.msg = t.status === 'cancelled' ? '已取消' : fsErr(e)
          console.warn('[fs] 任务失败', e)
        }
        paintTask(t)
        t.onDone?.()
      }
    } finally {
      running = false
    }
  }

  function retryTask (t) {
    tasks.splice(tasks.indexOf(t), 1)
    enqueue({ ...t.spec })
  }

  // ---------- 本地存储：记住本机文件夹与共享文件夹（保存的是授权句柄，不是路径） ----------
  const DB_NAME = 'ld-fs'
  const DB_STORE = 'kv'
  let dbP = null
  function idb () {
    if (!dbP) {
      dbP = new Promise((resolve, reject) => {
        const r = indexedDB.open(DB_NAME, 1)
        r.onupgradeneeded = () => r.result.createObjectStore(DB_STORE)
        r.onsuccess = () => resolve(r.result)
        r.onerror = () => reject(r.error)
      })
    }
    return dbP
  }
  async function kvGet (k) {
    try {
      const db = await idb()
      return await new Promise((resolve, reject) => {
        const q = db.transaction(DB_STORE).objectStore(DB_STORE).get(k)
        q.onsuccess = () => resolve(q.result)
        q.onerror = () => reject(q.error)
      })
    } catch { return undefined }
  }
  async function kvSet (k, v) {
    try {
      const db = await idb()
      await new Promise((resolve, reject) => {
        const t = db.transaction(DB_STORE, 'readwrite')
        t.objectStore(DB_STORE).put(v, k)
        t.oncomplete = resolve
        t.onerror = () => reject(t.error)
      })
    } catch (e) { console.warn('[fs] 保存失败', e) }
  }

  // 已授权直接返回；否则请求授权（需在点击等用户操作中调用）
  async function ensurePerm (handle, mode, ask = true) {
    if (typeof handle.queryPermission !== 'function') return true
    if ((await handle.queryPermission({ mode }).catch(() => 'denied')) === 'granted') return true
    if (!ask || typeof handle.requestPermission !== 'function') return false
    return (await handle.requestPermission({ mode }).catch(() => 'denied')) === 'granted'
  }

  // 常用本机文件夹：[{ handle, name, isDefault }]
  let recent = []
  async function sameEntry (a, b) { try { return await a.isSameEntry(b) } catch { return false } }

  async function rememberLocal (handle) {
    let isDefault = false
    const rest = []
    for (const r of recent) {
      if (await sameEntry(r.handle, handle)) isDefault = r.isDefault
      else rest.push(r)
    }
    recent = [{ handle, name: handle.name, isDefault }, ...rest].slice(0, RECENT_MAX)
    kvSet('recentLocal', recent)
  }

  async function useLocal (handle) {
    if (!(await ensurePerm(handle, 'readwrite'))) { toast('未获得访问授权'); return }
    panes.local.src = localSource(handle)
    await rememberLocal(handle)
    navigate('local', [])
  }

  async function pickLocal () {
    const h = await pickDir({ id: 'ld-local', mode: 'readwrite', startIn: 'downloads' })
    if (h) await useLocal(h)
  }

  async function toggleDefault () {
    const src = panes.local.src
    if (!src) return
    let on = false
    for (const r of recent) {
      const same = await sameEntry(r.handle, src.handle)
      r.isDefault = same ? !r.isDefault : false
      if (same) on = r.isDefault
    }
    kvSet('recentLocal', recent)
    toast(on ? `已设为默认下载位置：${src.rootName}` : '已取消默认下载位置')
    renderPane('local')
  }

  const isDefaultLocal = () => recent.some(r => r.isDefault && panes.local.src && r.name === panes.local.src.rootName)

  // 上次的共享：页面刷新后需要用户点一下恢复（浏览器要求重新确认授权）
  let pendingShares = [] // [{ id, name, handle, writable }]
  function saveShares () {
    const list = [...shares.values()].filter(s => !s.mem).map(s => ({ id: s.id, name: s.name, handle: s.handle, writable: s.writable }))
    kvSet('savedShares', [...list, ...pendingShares])
  }

  async function restoreShare (p, ask = true) {
    if (!(await ensurePerm(p.handle, p.writable ? 'readwrite' : 'read', ask))) {
      if (ask) toast(`未获得「${p.name}」的授权`)
      return false
    }
    pendingShares = pendingShares.filter(x => x !== p)
    shares.set(p.id, { id: p.id, name: p.name, handle: p.handle, writable: p.writable })
    publishShares()
    log(`恢复共享「${p.name}」（${p.writable ? '可读写' : '只读'}）`)
    return true
  }

  async function restoreAll () {
    for (const p of [...pendingShares]) await restoreShare(p)
  }

  function forgetShare (p) {
    pendingShares = pendingShares.filter(x => x !== p)
    saveShares()
    renderMyShares()
  }

  // ---------- 界面状态 ----------
  const newPane = () => ({ src: null, path: [], entries: [], sel: new Set(), anchor: null, loading: false, err: '', sort: { key: 'name', dir: 1 }, filter: '' })
  const panes = { local: newPane(), remote: newPane() }
  let focusPane = 'remote'
  let sharesOpen = false
  let tasksOpen = false

  function cleanEntries (list) {
    if (!Array.isArray(list)) return []
    return list.filter(e => e && segOk(e.name) && (e.kind === 'dir' || e.kind === 'file'))
      .map(e => ({ name: e.name, kind: e.kind, size: sizeOf(e.size), mtime: sizeOf(e.mtime) }))
  }

  // 排序（文件夹始终在前）+ 名称筛选
  function viewEntries (which) {
    const p = panes[which]
    const f = p.filter.trim().toLowerCase()
    const list = f ? p.entries.filter(e => e.name.toLowerCase().includes(f)) : p.entries.slice()
    const { key, dir } = p.sort
    const byName = (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
    list.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      const d = key === 'size' ? a.size - b.size : key === 'mtime' ? a.mtime - b.mtime : byName(a, b)
      return (d || byName(a, b)) * dir
    })
    return list
  }

  async function loadPane (which) {
    const p = panes[which]
    if (!p.src) { renderPane(which); return }
    p.loading = true
    p.err = ''
    renderPane(which)
    const src = p.src
    const path = [...p.path]
    try {
      const entries = cleanEntries(await src.list(path))
      if (p.src !== src || p.path.join('/') !== path.join('/')) return // 加载期间已切换
      p.entries = entries
      for (const n of [...p.sel]) if (!entries.some(e => e.name === n)) p.sel.delete(n)
    } catch (e) {
      if (p.src !== src) return
      p.entries = []
      p.err = fsErr(e)
    }
    p.loading = false
    renderPane(which)
  }

  function navigate (which, path) {
    const p = panes[which]
    p.path = path
    p.sel.clear()
    p.anchor = null
    p.filter = ''
    loadPane(which)
  }

  const goUp = which => { const p = panes[which]; if (p.src && p.path.length) navigate(which, p.path.slice(0, -1)) }
  const pathLabel = (src, path) => [src.rootName, ...path].join('/')

  // 地址栏：可粘贴「根目录/子目录」或「子目录\子目录」，不存在时可选择新建
  async function gotoAddress (which, text) {
    const p = panes[which]
    if (!p.src) return
    let segs = String(text || '').replace(/\\/g, '/').split('/').map(s => s.trim()).filter(Boolean)
    if (segs[0] === p.src.rootName) segs = segs.slice(1)
    if (!segs.every(segOk)) { toast('路径中包含无效的名称'); renderPane(which); return }
    // 逐级检查，找到第一个不存在的位置
    let i = 0
    for (; i < segs.length; i++) {
      const kind = await p.src.exists(segs.slice(0, i), segs[i]).catch(() => null)
      if (kind === 'file') { toast(`「${segs[i]}」是文件，不是文件夹`); renderPane(which); return }
      if (kind !== 'dir') break
    }
    if (i < segs.length) {
      if (!p.src.writable) { toast(`「${segs.slice(0, i + 1).join('/')}」不存在`); renderPane(which); return }
      if (!confirm(`「${segs.slice(i).join('/')}」不存在，是否新建？`)) { renderPane(which); return }
      try {
        const real = segs.slice(0, i)
        for (; i < segs.length; i++) real.push(await p.src.mkdir([...real], segs[i]))
        segs = real
      } catch (e) {
        toast('新建失败：' + fsErr(e))
        renderPane(which)
        return
      }
    }
    navigate(which, segs)
  }

  async function makeDir (which) {
    const p = panes[which]
    if (!p.src?.writable) return
    const name = prompt('新文件夹名称')
    if (name == null || !name.trim()) return
    try {
      const real = await p.src.mkdir([...p.path], name.trim())
      toast(`已创建「${real}」`)
      await loadPane(which)
      p.sel = new Set([real])
      renderPane(which)
    } catch (e) {
      toast('创建失败：' + fsErr(e))
    }
  }

  function selectRemote (key) {
    const hit = remoteShares().find(r => r.uid + '|' + r.share.id === key)
    panes.remote.src = hit ? remoteSource(hit.uid, hit.share) : null
    panes.remote.entries = []
    navigate('remote', [])
  }

  const selected = which => panes[which].entries.filter(e => panes[which].sel.has(e.name))
  const describe = items => (items.length === 1 ? `「${items[0].name}」` : `${items.length} 项`)
  const sumSize = items => items.reduce((a, e) => a + (e.kind === 'file' ? e.size : 0), 0)

  // ---------- 传输动作 ----------
  // 下载：对方 → 本机当前目录（或指定子目录）；未选本机文件夹时走浏览器下载
  function downloadItems (items, sub = null) {
    const r = panes.remote
    const l = panes.local
    if (!r.src || !items.length) return
    const dst = l.src || 'browser'
    const dstPath = l.src ? [...l.path, ...(sub ? [sub] : [])] : []
    const dstKey = l.src ? pathLabel(l.src, dstPath) : ''
    enqueue({
      label: `⬇ ${describe(items)} ← ${r.src.title}` + (l.src ? ` → 本机/${dstKey}` : '（浏览器下载）'),
      src: r.src, srcPath: [...r.path], items, dst, dstPath,
      zipName: items.length === 1 ? items[0].name : (r.path[r.path.length - 1] || r.src.rootName),
      onDone: () => { if (l.src && l.src === dst) loadPane('local') }
    })
  }

  // 上传：本机选中项 / 选取或拖入的文件 → 对方当前目录（或指定子目录）
  function uploadTo (spec, sub = null) {
    const r = panes.remote
    if (!r.src) { toast('请先选择对方的共享文件夹'); return }
    if (!r.src.writable) { toast('对方是只读共享，不能上传'); return }
    const dst = r.src
    const dstPath = [...r.path, ...(sub ? [sub] : [])]
    enqueue({
      ...spec, dst, dstPath,
      label: `⬆ ${spec.desc} → ${dst.title}/${dstPath.join('/')}`,
      onDone: () => { if (r.src === dst) loadPane('remote') }
    })
  }

  // 本机内部复制：拖入的文件 → 本机当前目录
  function copyToLocal (picked, desc, sub = null) {
    const l = panes.local
    if (!l.src) return
    const dst = l.src
    const dstPath = [...l.path, ...(sub ? [sub] : [])]
    enqueue({ picked, dst, dstPath, label: `📥 ${desc} → 本机/${pathLabel(dst, dstPath)}`, onDone: () => { if (l.src === dst) loadPane('local') } })
  }

  function doDownload () { const it = selected('remote'); if (it.length) downloadItems(it) }
  function doUpload () {
    const l = panes.local
    const it = selected('local')
    if (l.src && it.length) uploadTo({ src: l.src, srcPath: [...l.path], items: it, desc: describe(it) })
  }

  const pickedDesc = picked => {
    const top = new Set(picked.map(p => p.rel[0]))
    return top.size === 1 ? `「${[...top][0]}」` : `${picked.length} 个文件`
  }

  // 从系统拖入：优先用 FileSystemHandle（可拿到整个文件夹），否则用 webkitGetAsEntry，最后退回文件列表
  function collectDrop (dt) {
    const items = [...(dt.items || [])].filter(i => i.kind === 'file')
    const handles = items.map(i => (typeof i.getAsFileSystemHandle === 'function' ? i.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)))
    const entries = items.map(i => (typeof i.webkitGetAsEntry === 'function' ? i.webkitGetAsEntry() : null))
    const files = [...(dt.files || [])]
    return (async () => {
      const out = []
      for (let k = 0; k < items.length; k++) {
        const h = await handles[k]
        if (h) await collectHandle(h, [], out)
        else if (entries[k]) await collectEntry(entries[k], [], out)
      }
      if (!out.length) for (const f of files) out.push({ rel: [f.name], file: f })
      return out.filter(p => pathOk(p.rel))
    })()
  }

  async function collectHandle (h, base, out) {
    if (out.length >= MAX_WALK) throw new Error(`文件过多（超过 ${MAX_WALK} 个）`)
    if (h.kind === 'file') { out.push({ rel: [...base, h.name], file: await h.getFile() }); return }
    if (base.length > MAX_DEPTH) throw new Error('文件夹层级过深')
    for await (const [, c] of h.entries()) await collectHandle(c, [...base, h.name], out)
  }

  async function collectEntry (en, base, out) {
    if (out.length >= MAX_WALK) throw new Error(`文件过多（超过 ${MAX_WALK} 个）`)
    if (en.isFile) {
      out.push({ rel: [...base, en.name], file: await new Promise((resolve, reject) => en.file(resolve, reject)) })
      return
    }
    if (base.length > MAX_DEPTH) throw new Error('文件夹层级过深')
    const reader = en.createReader()
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch.length) break
      for (const c of batch) await collectEntry(c, [...base, en.name], out)
    }
  }

  // ---------- 预览：图片/视频/音频/PDF/文本直接打开，视频音频边下边播 ----------
  function previewEntry (which, e) {
    const p = panes[which]
    const src = p.src
    if (!src || e.kind !== 'file') return
    const path = [...p.path, e.name]
    let readerP = null
    const reader = () => (readerP = readerP || src.openRead(path, e.size))
    openPreview({
      id: `fs:${src.key}:${path.join('/')}:${e.size}:${e.mtime}`,
      name: e.name,
      size: e.size,
      local: src.kind === 'local',
      readChunk: async idx => (await reader()).readChunk(idx),
      getBlob: async () => {
        if (src.getFile) return src.getFile(path)
        const parts = []
        await pipe(await reader(), e.size, { writeChunk: async (pos, d) => { parts.push(d) } }, { cancelled: false, done: 0 })
        return new Blob(parts)
      }
    })
  }

  // 双击 / 回车：文件夹进入；可预览的文件打开预览；其他文件在对方栏下载
  function openEntry (which, e) {
    if (e.kind === 'dir') { navigate(which, [...panes[which].path, e.name]); return }
    if (canPreview(e.name)) { previewEntry(which, e); return }
    if (which === 'remote') downloadItems([e])
  }

  // ---------- 界面部件 ----------
  const paneBox = which => $(which === 'local' ? '#fsLocal' : '#fsRemote')

  function btn (text, onclick, { disabled = false, primary = false, title, cond } = {}) {
    const b = el('button', { class: 'btn small' + (primary ? ' primary' : ''), text, onclick, title, 'data-cond': cond })
    b.disabled = disabled || (cond ? !canDo(cond) : false)
    return b
  }
  const iconBtn = (text, title, onclick, opts = {}) => {
    const b = btn(text, onclick, { ...opts, title })
    b.classList.add('fs-icon')
    return b
  }

  // 依赖选中状态的按钮：dl=下载选中，up=上传选中
  function canDo (cond) {
    const l = panes.local
    const r = panes.remote
    if (cond === 'dl') return !!r.src && r.sel.size > 0
    if (cond === 'up') return !!l.src && l.sel.size > 0 && !!r.src?.writable
    return true
  }

  function fileIcon (e) {
    if (e.kind === 'dir') return '📁'
    const n = e.name.toLowerCase()
    if (/\.(jpe?g|png|gif|webp|bmp|heic|svg|avif)$/.test(n)) return '🖼️'
    if (/\.(mp4|mov|mkv|avi|webm|m4v)$/.test(n)) return '🎬'
    if (/\.(mp3|wav|flac|m4a|aac|ogg)$/.test(n)) return '🎵'
    if (/\.(zip|rar|7z|tar|gz)$/.test(n)) return '📦'
    if (/\.pdf$/.test(n)) return '📕'
    if (/\.(docx?|xlsx?|pptx?|wps)$/.test(n)) return '📘'
    if (/\.(txt|md|log|json|csv|xml|ini)$/.test(n)) return '📄'
    return '📎'
  }

  function statusText (which) {
    const p = panes[which]
    const sel = selected(which)
    if (sel.length) return `已选 ${sel.length} 项 · ${formatSize(sumSize(sel))}`
    const list = viewEntries(which)
    const dirs = list.filter(e => e.kind === 'dir').length
    const tip = isMobile ? '' : which === 'remote' ? '　｜　双击预览或下载，可把文件拖进来上传' : '　｜　可把文件拖到右侧上传'
    return `${list.length} 项（文件夹 ${dirs}，文件 ${list.length - dirs}）${p.filter ? '（已筛选）' : ''}${tip}`
  }

  // 只更新选中样式，不重建列表（保证双击、拖拽不被打断）
  function paintSel (which) {
    const box = paneBox(which)
    const p = panes[which]
    for (const r of box.querySelectorAll('.fs-row[data-name]')) {
      const on = p.sel.has(r.dataset.name)
      r.classList.toggle('sel', on)
      const c = r.querySelector('input')
      if (c) c.checked = on
    }
    const all = box.querySelector('.fs-head-cb')
    if (all) { const v = viewEntries(which); all.checked = v.length > 0 && v.every(e => p.sel.has(e.name)) }
    const st = box.querySelector('.fs-status')
    if (st) st.textContent = statusText(which)
    for (const b of document.querySelectorAll('#fsView [data-cond]')) b.disabled = !canDo(b.dataset.cond)
  }

  function clickRow (which, e, idx, list, ev) {
    focusPane = which
    const p = panes[which]
    if (isMobile) {
      // 手机：已有选中时点按切换选中；否则点文件夹进入、点文件预览
      if (p.sel.size) { p.sel.has(e.name) ? p.sel.delete(e.name) : p.sel.add(e.name) } else if (e.kind === 'dir') { navigate(which, [...p.path, e.name]); return } else if (canPreview(e.name)) { previewEntry(which, e); return } else p.sel.add(e.name)
    } else if (ev.shiftKey && p.anchor) {
      const a = list.findIndex(x => x.name === p.anchor)
      const [s, t] = a < idx ? [a, idx] : [idx, a]
      if (!(ev.ctrlKey || ev.metaKey)) p.sel.clear()
      for (let i = Math.max(0, s); i <= t; i++) p.sel.add(list[i].name)
    } else if (ev.ctrlKey || ev.metaKey) {
      p.sel.has(e.name) ? p.sel.delete(e.name) : p.sel.add(e.name)
      p.anchor = e.name
    } else {
      p.sel = new Set([e.name])
      p.anchor = e.name
    }
    paintSel(which)
  }

  function rowEl (which, e, idx, list) {
    const p = panes[which]
    const cb = el('input', { type: 'checkbox' })
    cb.checked = p.sel.has(e.name)
    cb.addEventListener('click', ev => {
      ev.stopPropagation()
      cb.checked ? p.sel.add(e.name) : p.sel.delete(e.name)
      p.anchor = e.name
      paintSel(which)
    })
    const acts = el('span', { class: 'fs-acts' })
    const stop = fn => ev => { ev.stopPropagation(); fn() }
    if (e.kind === 'file' && canPreview(e.name)) acts.append(iconBtn('👁', '预览', stop(() => previewEntry(which, e))))
    if (which === 'remote') acts.append(iconBtn('⬇', panes.local.src ? '下载到本机当前目录' : '下载', stop(() => downloadItems([e]))))
    if (which === 'local' && panes.remote.src?.writable) acts.append(iconBtn('⬆', '上传到对方当前目录', stop(() => uploadTo({ src: p.src, srcPath: [...p.path], items: [e], desc: `「${e.name}」` }))))
    const row = el('div', { class: 'fs-row' + (cb.checked ? ' sel' : ''), draggable: isMobile ? null : 'true', 'data-name': e.name, 'data-kind': e.kind },
      cb,
      el('span', { class: 'fs-ico', text: fileIcon(e) }),
      el('span', { class: 'fs-name', text: e.name, title: e.name }),
      el('span', { class: 'fs-size', text: e.kind === 'dir' ? '' : formatSize(e.size) }),
      el('span', { class: 'fs-time', text: e.mtime ? formatTime(e.mtime) : '' }),
      acts)
    row.addEventListener('click', ev => clickRow(which, e, idx, list, ev))
    row.addEventListener('dblclick', () => openEntry(which, e))
    // 手机长按：进入多选
    row.addEventListener('contextmenu', ev => {
      if (!isMobile) return
      ev.preventDefault()
      p.sel.has(e.name) ? p.sel.delete(e.name) : p.sel.add(e.name)
      paintSel(which)
    })
    row.addEventListener('dragstart', ev => {
      if (!p.sel.has(e.name)) { p.sel = new Set([e.name]); p.anchor = e.name; paintSel(which) }
      ev.dataTransfer.setData('application/x-ld-fs', which)
      ev.dataTransfer.effectAllowed = 'copy'
    })
    return row
  }

  function headEl (which, list) {
    const p = panes[which]
    const cb = el('input', { type: 'checkbox', class: 'fs-head-cb', title: '全选（Ctrl+A）' })
    cb.checked = list.length > 0 && list.every(e => p.sel.has(e.name))
    cb.addEventListener('change', () => {
      if (cb.checked) list.forEach(e => p.sel.add(e.name))
      else p.sel.clear()
      paintSel(which)
    })
    const col = (key, text, cls) => el('button', {
      class: 'fs-col ' + cls,
      title: '点击排序',
      onclick: () => { p.sort = p.sort.key === key ? { key, dir: -p.sort.dir } : { key, dir: 1 }; renderList(which) }
    }, text + (p.sort.key === key ? (p.sort.dir > 0 ? ' ▲' : ' ▼') : ''))
    return el('div', { class: 'fs-row fs-row-head' }, cb, el('span', { class: 'fs-ico' }),
      col('name', '名称', 'fs-name'), col('size', '大小', 'fs-size'), col('mtime', '修改时间', 'fs-time'), el('span', { class: 'fs-acts' }))
  }

  function tableEl (which) {
    const p = panes[which]
    const box = el('div', { class: 'fs-table' })
    if (p.loading) { box.append(el('div', { class: 'fs-empty', text: '加载中…' })); return box }
    if (p.err) { box.append(el('div', { class: 'fs-empty err', text: '⚠️ ' + p.err })); return box }
    const list = viewEntries(which)
    box.append(headEl(which, list))
    if (!list.length) {
      box.append(el('div', { class: 'fs-empty', text: p.filter ? '没有匹配的文件' : (isMobile ? '空文件夹' : '空文件夹，可以把文件拖到这里') }))
      return box
    }
    list.forEach((e, i) => box.append(rowEl(which, e, i, list)))
    return box
  }

  function renderList (which) {
    const box = paneBox(which)
    const t = box.querySelector('.fs-table')
    if (t) t.replaceWith(tableEl(which))
    paintSel(which)
  }

  function toolbar (which) {
    const p = panes[which]
    const addr = el('input', { class: 'input fs-addr', title: '可直接输入或粘贴路径，回车跳转' })
    addr.value = pathLabel(p.src, p.path)
    addr.addEventListener('focus', () => addr.select())
    addr.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); gotoAddress(which, addr.value) }
      if (ev.key === 'Escape') { addr.value = pathLabel(p.src, p.path); addr.blur() }
    })
    const filter = el('input', { class: 'input fs-filter', placeholder: '🔍 筛选' })
    filter.value = p.filter
    filter.addEventListener('input', () => { p.filter = filter.value; renderList(which) })
    const items = [iconBtn('↑', '上一级（Backspace）', () => goUp(which), { disabled: !p.path.length }), addr]
    if (which === 'remote') items.push(el('span', { class: 'fs-mode-tag' + (p.src.writable ? ' rw' : ''), text: p.src.writable ? '可读写' : '只读' }))
    items.push(filter, iconBtn('⟳', '刷新', () => loadPane(which)))
    if (p.src.writable) items.push(iconBtn('＋', '新建文件夹', () => makeDir(which)))
    if (which === 'remote' && p.src.writable && !isMobile) {
      items.push(iconBtn('⬆', '选择文件上传到当前目录', () => $('#fsPickFiles').click()))
      items.push(iconBtn('📂', '选择整个文件夹上传到当前目录', () => $('#fsPickDir').click()))
    }
    return el('div', { class: 'fs-toolbar' }, ...items)
  }

  function localHead () {
    const p = panes.local
    const head = el('div', { class: 'fs-pane-head' }, el('b', { text: '💻 本机' }))
    if (!fsOk()) return head
    if (recent.length) {
      const sel = el('select', { class: 'input fs-recent', title: '常用文件夹' })
      sel.append(el('option', { value: '', text: '常用文件夹…' }))
      recent.forEach((r, i) => {
        const o = el('option', { value: String(i), text: (r.isDefault ? '★ ' : '') + r.name })
        if (p.src && p.src.rootName === r.name) o.selected = true
        sel.append(o)
      })
      sel.addEventListener('change', () => { const r = recent[Number(sel.value)]; if (r) useLocal(r.handle) })
      head.append(sel)
    }
    head.append(btn('＋ 选择文件夹', pickLocal))
    if (p.src) head.append(btn(isDefaultLocal() ? '★ 默认下载位置' : '☆ 设为默认', toggleDefault, { title: '下次打开页面自动使用这个文件夹' }))
    return head
  }

  function remoteHead () {
    const head = el('div', { class: 'fs-pane-head' }, el('b', { text: '🌐 对方' }))
    const list = remoteShares()
    const cur = panes.remote.src?.key
    const chips = el('div', { class: 'fs-chips' })
    for (const r of list) {
      const k = r.uid + '|' + r.share.id
      chips.append(el('button', { class: 'fs-chip' + (k === cur ? ' active' : ''), title: r.share.writable ? '可读写' : '只读', onclick: () => selectRemote(k) },
        `${nameOf(r.uid)} / ${r.share.name}`))
    }
    head.append(chips)
    return head
  }

  function localEmpty () {
    if (!fsOk()) {
      return el('div', { class: 'fs-empty' }, el('p', { text: unsupportedText() }),
        el('p', { text: '不影响使用：下载会走浏览器下载（多个文件打包为 ZIP），上传请在「对方」里点「上传」。' }))
    }
    const def = recent.find(r => r.isDefault) || recent[0]
    return el('div', { class: 'fs-empty' },
      el('p', { text: '选择一个本机文件夹：下载的文件直接存进去，也可以从这里拖文件到对方。浏览器会记住它，下次一点就能恢复。' }),
      el('div', { class: 'fs-actions center' },
        def ? btn(`恢复「${def.name}」`, () => useLocal(def.handle), { primary: true }) : null,
        btn('＋ 选择本机文件夹', pickLocal, { primary: !def })))
  }

  function remoteEmpty () {
    const n = remoteShares().length
    return el('div', { class: 'fs-empty' }, el('p', {
      text: n ? '点上方选择要访问的共享文件夹。' : '还没有设备共享文件夹。请对方打开「📁 文件夹」→「我共享的」添加共享。'
    }))
  }

  function mobileBar (which) {
    const p = panes[which]
    if (!isMobile || !p.src) return null
    const items = which === 'remote'
      ? [btn('⬇ 下载', doDownload, { primary: true, cond: 'dl' }),
          p.src.writable ? btn('⬆ 上传', () => $('#fsPickFiles').click()) : null,
          p.src.writable ? btn('＋ 新建', () => makeDir('remote')) : null]
      : [btn('⬆ 上传到对方', doUpload, { primary: true, cond: 'up' }), btn('＋ 新建', () => makeDir('local'))]
    return el('div', { class: 'fs-mbar' }, ...items)
  }

  function renderPane (which) {
    const p = panes[which]
    const parts = [which === 'local' ? localHead() : remoteHead()]
    if (!p.src) parts.push(which === 'local' ? localEmpty() : remoteEmpty())
    else parts.push(toolbar(which), tableEl(which), el('div', { class: 'fs-status', text: statusText(which) }), mobileBar(which))
    paneBox(which).replaceChildren(...parts.filter(Boolean))
    if (which === 'local') renderMid() // 中间按钮文字取决于是否已选本机文件夹
    for (const b of document.querySelectorAll('#fsView [data-cond]')) b.disabled = !canDo(b.dataset.cond)
  }

  // 电脑端两栏中间的传输按钮
  function renderMid () {
    const box = $('#fsMid')
    if (!box) return
    const l = panes.local.src
    box.replaceChildren(
      btn('上传 →', doUpload, { primary: true, cond: 'up', title: '把左侧选中的项目上传到对方当前目录' }),
      btn(l ? '← 下载' : '⬇ 下载', doDownload, { primary: true, cond: 'dl', title: l ? '下载到左侧本机当前目录' : '浏览器下载（多个文件打包为 ZIP）' }))
  }

  function renderMyShares () {
    const box = $('#fsShares')
    if (!box) return
    const parts = [el('div', { class: 'fs-pane-head' }, el('b', { text: '📤 我共享的文件夹' }),
      isMobile ? null : iconBtn('✕', '收起', () => { sharesOpen = false; renderAll() }))]
    const fileBtn = btn('＋ 共享选中的文件', () => $('#fsShareFiles').click(), { primary: !fsOk(), title: '所有浏览器可用：选中的文件会作为一个只读文件夹共享' })
    if (fsOk()) {
      parts.push(el('div', { class: 'fs-actions' },
        btn('＋ 共享文件夹', () => addShare(false), { primary: true, title: '选择一个文件夹共享，默认只读' }),
        fileBtn))
      parts.push(el('div', { class: 'fs-hint', text: '新共享默认只读；需要让对方上传时，在下方把它切换为「可读写」。' }))
      if (pendingShares.length) {
        parts.push(el('div', { class: 'fs-pending' },
          el('span', { text: `上次共享的 ${pendingShares.length} 个文件夹待恢复（浏览器要求确认授权）` }),
          btn('全部恢复', restoreAll, { primary: true })))
        for (const p of pendingShares) {
          parts.push(el('div', { class: 'fs-share pending' },
            el('span', { class: 'fs-ico', text: '⏸️' }), el('span', { class: 'fs-name', text: p.name }),
            el('span', { class: 'fs-mode-tag' + (p.writable ? ' rw' : ''), text: p.writable ? '可读写' : '只读' }),
            btn('恢复', () => restoreShare(p)), btn('忘记', () => forgetShare(p))))
        }
      }
      if (!shares.size && !pendingShares.length) parts.push(el('div', { class: 'fs-empty', text: '可以添加多个文件夹，每个单独设置只读或可读写。浏览器会记住它们，刷新后一点就能恢复。' }))
    } else {
      parts.push(el('div', { class: 'fs-empty' }, el('p', { text: unsupportedText() }),
        el('p', { text: '当前浏览器仍可以共享选中的文件：别人能浏览和下载，但不能上传到你这里。' })))
      parts.push(el('div', { class: 'fs-actions' }, fileBtn))
    }
    for (const s of shares.values()) {
      // 权限分段开关：当前生效的一项高亮
      const seg = el('div', { class: 'fs-seg', role: 'group', title: s.mem ? '选中文件的共享只能只读' : '切换对方的访问权限' })
      for (const [w, text] of [[false, '只读'], [true, '可读写']]) {
        const b = el('button', { class: 'fs-seg-btn' + (s.writable === w ? ' on' : '') + (w ? ' rw' : ''), text, 'aria-pressed': String(s.writable === w) })
        b.disabled = s.mem && w
        b.addEventListener('click', () => { if (s.writable !== w) setWritable(s.id, w) })
        seg.append(b)
      }
      const stop = btn('停止共享', () => removeShare(s.id))
      stop.classList.add('danger')
      parts.push(el('div', { class: 'fs-share', 'data-id': s.id },
        el('span', { class: 'fs-ico', text: s.mem ? '🗂️' : '📁' }), el('span', { class: 'fs-name', text: s.name, title: s.name }),
        seg, stop))
    }
    if (logs.length) {
      parts.push(el('div', { class: 'fs-log-title', text: '共享日志' }))
      parts.push(el('div', { class: 'fs-log' }, ...logs.map(l => el('div', { text: `${formatTime(l.time)}  ${l.text}` }))))
    }
    box.replaceChildren(...parts.filter(Boolean))
  }

  // ---------- 重名处理对话框：改名 / 覆盖（二次确认）/ 跳过 ----------
  function askConflict (name, kind, task) {
    return new Promise(resolve => {
      const all = el('input', { type: 'checkbox' })
      all.checked = true
      const mask = el('div', { class: 'fs-modal' })
      const done = action => { mask.remove(); task.conflictClose = null; resolve({ action, all: all.checked }) }
      task.conflictClose = () => done('skip')
      const overwrite = btn('覆盖', () => {
        const msg = all.checked
          ? `确定覆盖「${name}」以及本次任务中后续所有重名文件吗？\n被覆盖的原文件无法恢复。`
          : `确定覆盖「${name}」吗？\n原文件将被替换，无法恢复。`
        if (confirm(msg)) done('overwrite')
      }, { disabled: kind !== 'file', title: kind !== 'file' ? '同名的是文件夹，不能覆盖' : '' })
      overwrite.classList.add('danger')
      mask.append(el('div', { class: 'fs-modal-box' },
        el('b', { text: `目标位置已有同名${kind === 'dir' ? '文件夹' : '文件'}` }),
        el('div', { class: 'fs-modal-name', text: name }),
        el('div', { class: 'fs-modal-sub', text: task.label }),
        el('div', { class: 'fs-actions' }, btn('改名保存', () => done('rename'), { primary: true }), overwrite, btn('跳过', () => done('skip'))),
        el('label', { class: 'fs-modal-all' }, all, el('span', { text: '本次任务中后续重名都按此处理' }))))
      $('#fsView').append(mask)
    })
  }

  // ---------- 传输任务栏：平时收起为一行，显示速度与剩余时间 ----------
  let taskRaf = 0
  function paintTask () {
    if (taskRaf) return
    taskRaf = requestAnimationFrame(() => { taskRaf = 0; renderTasks() })
  }

  function speedOf (t) {
    const now = performance.now()
    const last = t.samples[t.samples.length - 1]
    if (!last || now - last[0] > 200) t.samples.push([now, t.done])
    while (t.samples.length > 2 && now - t.samples[0][0] > 3000) t.samples.shift()
    const [t0, d0] = t.samples[0]
    const dt = (now - t0) / 1000
    return dt > 0.5 ? (t.done - d0) / dt : 0
  }

  function fmtLeft (sec) {
    if (!Number.isFinite(sec) || sec < 0) return ''
    if (sec < 60) return `${Math.ceil(sec)} 秒`
    if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${Math.ceil(sec % 60)} 秒`
    return `${Math.floor(sec / 3600)} 小时 ${Math.floor(sec % 3600 / 60)} 分`
  }

  function speedText (t) {
    const s = speedOf(t)
    if (!s) return ''
    return ` · ${formatSize(s)}/s · 剩余 ${fmtLeft((t.total - t.done) / s)}`
  }

  function taskEl (t) {
    const pct = t.total ? Math.min(100, Math.round(t.done / t.total * 100)) : (t.status === 'done' ? 100 : 0)
    const info = t.status === 'active'
      ? (t.msg || `${formatSize(t.done)} / ${formatSize(t.total)} · ${t.doneFiles}/${t.files} 个文件${speedText(t)}`)
      : t.msg
    const bar = el('div')
    bar.style.width = (t.status === 'error' ? 100 : pct) + '%'
    const live = t.status === 'queued' || t.status === 'active'
    return el('div', { class: 'fs-task ' + t.status },
      el('div', { class: 'fs-task-top' },
        el('span', { class: 'fs-task-label', text: t.label, title: t.label }),
        live ? btn('取消', () => {
          t.cancelled = true
          t.conflictClose?.()
          if (t.status === 'queued') { t.status = 'cancelled'; t.msg = '已取消' }
          renderTasks()
        }) : null,
        !live && (t.status === 'error' || t.status === 'cancelled') ? btn('重试', () => retryTask(t)) : null,
        !live ? btn('移除', () => { tasks.splice(tasks.indexOf(t), 1); renderTasks() }) : null),
      el('div', { class: 'prog-bar' }, bar),
      el('div', { class: 'fs-task-info', text: info }))
  }

  function renderTasks () {
    const box = $('#fsTasks')
    if (!box) return
    box.classList.toggle('hidden', !tasks.length)
    box.classList.toggle('open', tasksOpen)
    if (!tasks.length) { box.replaceChildren(); return }
    const live = tasks.filter(t => t.status === 'active' || t.status === 'queued')
    const done = tasks.filter(t => t.status === 'done').length
    const err = tasks.filter(t => t.status === 'error').length
    const cur = tasks.find(t => t.status === 'active')
    const summary = cur
      ? `${cur.label}　${cur.msg || `${formatSize(cur.done)} / ${formatSize(cur.total)}${speedText(cur)}`}`
      : (live.length ? '等待中…' : (err ? '有任务失败，展开查看' : '全部完成'))
    const pct = cur && cur.total ? Math.min(100, cur.done / cur.total * 100) : (live.length ? 0 : 100)
    const bar = el('div')
    bar.style.width = pct + '%'
    const head = el('div', { class: 'fs-tasks-head', onclick: () => { tasksOpen = !tasksOpen; renderTasks() } },
      el('b', { text: `传输 · 进行中 ${live.length} · 完成 ${done}` + (err ? ` · 失败 ${err}` : '') }),
      el('span', { class: 'fs-tasks-sum', text: summary, title: summary }),
      el('span', { class: 'fs-tasks-toggle', text: tasksOpen ? '收起 ▾' : '展开 ▴' }))
    const parts = [head, el('div', { class: 'prog-bar fs-tasks-bar' + (err && !live.length ? ' err' : '') }, bar)]
    if (tasksOpen) {
      parts.push(el('div', { class: 'fs-task-tools' }, btn('清除已完成', () => {
        for (let i = tasks.length - 1; i >= 0; i--) if (tasks[i].status !== 'active' && tasks[i].status !== 'queued') tasks.splice(i, 1)
        renderTasks()
      }, { disabled: live.length === tasks.length })))
      parts.push(el('div', { class: 'fs-task-list' }, ...tasks.map(taskEl)))
    }
    box.replaceChildren(...parts)
  }

  // ---------- 整体渲染、打开 / 关闭 ----------
  function switchTab (tab) {
    $('#fsBody').dataset.tab = tab
    for (const x of document.querySelectorAll('#fsTabs button')) x.classList.toggle('active', x.dataset.tab === tab)
  }

  function renderAll () {
    if (!$('#fsView')) return
    renderMyShares()
    renderPane('local')
    renderPane('remote')
    renderMid()
    renderTasks()
    const n = remoteShares().length
    onShareCount?.(n)
    $('#fsBtn .dot')?.classList.toggle('hidden', n === 0)
    const badge = $('#fsBtn .dot')
    if (badge) badge.textContent = n > 99 ? '99+' : String(n)
    $('#fsBtn').setAttribute('aria-label', n ? `文件夹互访，${n} 个共享文件夹` : '文件夹互访')
    const sb = $('#fsSharesBtn')
    if (sb) sb.textContent = `📤 我共享的（${shares.size}${pendingShares.length && fsOk() ? ` · 待恢复 ${pendingShares.length}` : ''}）${sharesOpen ? ' ▴' : ' ▾'}`
    $('#fsView').classList.toggle('shares-open', sharesOpen)
    // 手机上不支持本机文件夹时隐藏「本机」标签
    const lt = $('#fsTabs [data-tab=local]')
    if (lt) lt.classList.toggle('hidden', !fsOk())
    if (!fsOk() && $('#fsBody').dataset.tab === 'local') switchTab('remote')
  }

  function open () {
    $('#fsView').classList.remove('hidden')
    renderAll()
  }
  function close () {
    $('#fsView').classList.add('hidden')
    sharesOpen = false
  }

  $('#fsBtn').addEventListener('click', open)
  $('#fsClose').addEventListener('click', close)
  $('#fsSharesBtn')?.addEventListener('click', () => { sharesOpen = !sharesOpen; renderAll() })
  for (const b of document.querySelectorAll('#fsTabs button')) b.addEventListener('click', () => switchTab(b.dataset.tab))
  for (const w of ['local', 'remote']) paneBox(w).addEventListener('mousedown', () => { focusPane = w })

  const pickHandler = e => {
    const files = [...e.target.files]
    e.target.value = ''
    const picked = files.map(f => ({ rel: (f.webkitRelativePath || f.name).split('/').filter(Boolean), file: f })).filter(p => pathOk(p.rel))
    if (picked.length) uploadTo({ picked, desc: pickedDesc(picked) })
  }
  $('#fsPickFiles').addEventListener('change', pickHandler)
  $('#fsPickDir').addEventListener('change', pickHandler)
  $('#fsShareFiles').addEventListener('change', e => {
    const files = [...e.target.files]
    e.target.value = ''
    addFileShare(files)
  })

  // ---------- 拖放：系统文件拖入、两栏互拖、拖到子文件夹上 ----------
  function setupDrop (which) {
    const box = paneBox(which)
    let depth = 0
    const accepts = ev => { const t = [...(ev.dataTransfer?.types || [])]; return t.includes('Files') || t.includes('application/x-ld-fs') }
    const clearRow = () => box.querySelectorAll('.fs-row.drop-into').forEach(r => r.classList.remove('drop-into'))
    box.addEventListener('dragenter', ev => { if (!accepts(ev)) return; ev.preventDefault(); depth++; box.classList.add('drop') })
    box.addEventListener('dragover', ev => {
      if (!accepts(ev)) return
      ev.preventDefault()
      ev.dataTransfer.dropEffect = 'copy'
      const row = ev.target.closest?.('.fs-row[data-kind="dir"]')
      if (!row?.classList.contains('drop-into')) { clearRow(); row?.classList.add('drop-into') }
    })
    box.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) { box.classList.remove('drop'); clearRow() } })
    box.addEventListener('drop', async ev => {
      if (!accepts(ev)) return
      ev.preventDefault()
      ev.stopPropagation()
      depth = 0
      box.classList.remove('drop')
      const sub = ev.target.closest?.('.fs-row[data-kind="dir"]')?.dataset.name || null
      clearRow()
      const from = ev.dataTransfer.getData('application/x-ld-fs')
      if (from) {
        if (from === which) return // 同一栏内拖动不处理
        if (which === 'local') {
          if (!panes.local.src) { toast('请先选择本机文件夹'); return }
          downloadItems(selected('remote'), sub)
        } else {
          const l = panes.local
          const it = selected('local')
          if (l.src && it.length) uploadTo({ src: l.src, srcPath: [...l.path], items: it, desc: describe(it) }, sub)
        }
        return
      }
      let picked
      try { picked = await collectDrop(ev.dataTransfer) } catch (e) { toast('读取拖入的文件失败：' + fsErr(e)); return }
      if (!picked.length) return
      if (which === 'remote') uploadTo({ picked, desc: pickedDesc(picked) }, sub)
      else if (panes.local.src) copyToLocal(picked, pickedDesc(picked), sub)
      else toast('请先选择本机文件夹')
    })
  }
  setupDrop('local')
  setupDrop('remote')

  // ---------- 快捷键：Ctrl+A 全选、Backspace 上一级、Enter 打开、Esc 取消选择 ----------
  document.addEventListener('keydown', ev => {
    if ($('#fsView').classList.contains('hidden') || !$('#viewer').classList.contains('hidden')) return
    if (document.querySelector('#fsView .fs-modal')) return
    const tag = ev.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    const p = panes[focusPane]
    if (!p.src) { if (ev.key === 'Escape') close(); return }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a') {
      ev.preventDefault()
      viewEntries(focusPane).forEach(e => p.sel.add(e.name))
      paintSel(focusPane)
    } else if (ev.key === 'Backspace') {
      ev.preventDefault()
      goUp(focusPane)
    } else if (ev.key === 'Enter') {
      const s = selected(focusPane)
      if (s.length === 1) { ev.preventDefault(); openEntry(focusPane, s[0]) }
    } else if (ev.key === 'Escape') {
      if (p.sel.size) { p.sel.clear(); paintSel(focusPane) } else close()
    }
  })

  // 有新的共享出现时提示；当前访问的共享消失时清空右栏
  const seenShares = new Set()
  sharesState.onChange(() => {
    const list = remoteShares()
    for (const r of list) {
      const k = r.uid + '|' + r.share.id
      if (!seenShares.has(k)) { seenShares.add(k); toast(`${nameOf(r.uid)} 共享了文件夹「${r.share.name}」`) }
    }
    const cur = panes.remote.src
    if (cur && !list.some(r => r.uid + '|' + r.share.id === cur.key)) {
      panes.remote.src = null
      panes.remote.entries = []
      toast('你正在访问的共享已停止')
    }
    renderAll()
  })
  room.onUserJoin(() => renderAll())
  room.onUserLeave(() => renderAll())

  window.addEventListener('beforeunload', e => {
    if (shares.size || tasks.some(t => t.status === 'active' || t.status === 'queued')) { e.preventDefault(); e.returnValue = '' }
  })

  // ---------- 启动：恢复默认本机文件夹与上次的共享（已有持久授权时无需确认） ----------
  ;(async () => {
    await room.getSelf().catch(() => {})
    const r = await kvGet('recentLocal')
    recent = Array.isArray(r) ? r.filter(x => x && x.handle && x.handle.kind === 'directory') : []
    const saved = await kvGet('savedShares')
    pendingShares = Array.isArray(saved) ? saved.filter(s => s && s.handle && s.handle.kind === 'directory' && typeof s.id === 'string') : []
    if (fsOk()) {
      const def = recent.find(x => x.isDefault)
      if (def && await ensurePerm(def.handle, 'readwrite', false)) {
        panes.local.src = localSource(def.handle)
        navigate('local', [])
      }
      for (const p of [...pendingShares]) await restoreShare(p, false)
    }
    if (!shares.size) sharesState.set([]).catch(() => {})
    renderAll()
  })()

  // 供聊天区使用：默认下载文件夹（需在用户点击中调用，以便必要时请求授权）
  async function defaultDir (ask = true) {
    if (!fsOk()) return null
    const r = recent.find(x => x.isDefault)
    if (!r) return null
    return (await ensurePerm(r.handle, 'readwrite', ask)) ? r.handle : null
  }
  async function openDefaultWriter (handle, name) {
    const w = await openLocalWriter(handle, name)
    return { ...w, dirName: handle.name, refresh: () => { if (panes.local.src?.handle === handle) loadPane('local') } }
  }

  renderAll()
  return { open, close, defaultDir, openDefaultWriter }
}
