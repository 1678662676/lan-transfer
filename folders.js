// 文件夹互访：共享方可共享多个文件夹（只读/可读写），其他设备可浏览、下载、上传、新建文件夹
// 依赖 File System Access API（Chrome/Edge 桌面、Chrome Android 132+）；不支持时只能作为访问方
// 所有读写都按 1 MB 分段流式进行，不受内存大小限制

const CHUNK = 1024 * 1024 // 分段大小
const READ_AHEAD = 4 // 同时在途的读取分段数
const WRITE_AHEAD = 3 // 同时在途的写入分段数
const MAX_LIST = 5000 // 单个目录最多列出条目数
const MAX_WALK = 20000 // 递归展开最多条目数
const MAX_DEPTH = 32 // 递归最大深度
const MAX_SHARES = 20 // 最多共享文件夹数
const MAX_UPLOADS_PER_PEER = 4 // 每台设备同时上传数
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
async function openLocalWriter (dir, name) {
  const finalName = await uniqueName(dir, cleanName(name))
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
      await dir.removeEntry(finalName).catch(() => {})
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
  const { room, $, el, toast, formatSize, formatTime, nameOf, peerOf, newId, saveBlob, errText, isMobile } = ctx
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
    renderMyShares()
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

  async function addShare (writable) {
    if (shares.size >= MAX_SHARES) { toast(`最多共享 ${MAX_SHARES} 个文件夹`); return }
    const handle = await pickDir({ id: 'ld-share', mode: writable ? 'readwrite' : 'read' })
    if (!handle) return
    for (const s of shares.values()) {
      if (await s.handle.isSameEntry(handle)) { toast(`「${handle.name}」已经在共享中`); return }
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
    u.w.abort().catch(() => {}).then(() => u.dir.removeEntry(u.name).catch(() => {}))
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
        if (!(await hasPerm(s.handle, 'readwrite'))) throw new Error('共享方需要重新授权写入')
        let mine = 0
        for (const u of uploads.values()) if (u.peerId === peerId) mine++
        if (mine >= MAX_UPLOADS_PER_PEER) throw new Error('同时上传的文件过多')
        const dir = await resolveDir(s.handle, path)
        const name = await uniqueName(dir, cleanName(data.name))
        const fh = await dir.getFileHandle(name, { create: true })
        const w = await fh.createWritable()
        const id = newId()
        uploads.set(id, { w, dir, name, chain: Promise.resolve(), peerId, uid: userId, shareId: s.id, label: labelOf(s, path, name), written: 0 })
        touchUpload(id)
        return { uploadId: id, name }
      }
      case 'wclose': {
        const u = getUpload(data.uploadId, peerId)
        await u.chain
        await u.w.close()
        uploads.delete(data.uploadId)
        clearTimeout(u.timer)
        log(`${who} 上传了「${u.label}」（${formatSize(u.written)}）`, true)
        return { ok: true }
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
      openWrite: async (path, name, size) => {
        const r = await call({ op: 'wopen', share: sid, path, name, size })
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
      key: 'local',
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
      openWrite: async (path, name) => openLocalWriter(await resolveDir(handle, path), name)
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

  async function runTask (task) {
    task.status = 'active'
    task.msg = '正在统计文件…'
    paintTask(task)
    const plan = await buildPlan(task)
    const files = plan.filter(p => p.kind === 'file')
    task.total = files.reduce((a, p) => a + p.size, 0)
    task.files = files.length
    task.msg = ''
    paintTask(task)
    if (task.dst === 'browser') return runToBrowser(task, plan, files)

    const dst = task.dst
    const keyOf = rel => rel.join('\u0000')
    const map = new Map([['', task.dstPath]]) // 源相对路径 -> 目标实际路径（目录名可能被清洗）
    for (const p of plan) {
      if (task.cancelled) throw cancelError()
      const parent = map.get(keyOf(p.rel.slice(0, -1))) ?? task.dstPath
      const name = p.rel[p.rel.length - 1]
      if (p.kind === 'dir') {
        map.set(keyOf(p.rel), [...parent, await dst.mkdir(parent, name)])
        continue
      }
      const reader = await openReader(task, p)
      const writer = await dst.openWrite(parent, name, p.size)
      try {
        await pipe(reader, p.size, writer, task)
        await writer.close()
      } catch (e) {
        await writer.abort()
        throw e
      }
      task.doneFiles++
      paintTask(task)
    }
  }

  function enqueue (spec) {
    const task = { id: newId(), done: 0, total: 0, files: 0, doneFiles: 0, status: 'queued', msg: '等待中', cancelled: false, ...spec }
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
          t.msg = '完成'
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

  // ---------- 界面：左右两栏 ----------
  const panes = {
    local: { src: null, path: [], entries: [], sel: new Set(), loading: false, err: '' },
    remote: { src: null, path: [], entries: [], sel: new Set(), loading: false, err: '' }
  }

  function cleanEntries (list) {
    if (!Array.isArray(list)) return []
    return list.filter(e => e && segOk(e.name) && (e.kind === 'dir' || e.kind === 'file'))
      .map(e => ({ name: e.name, kind: e.kind, size: sizeOf(e.size), mtime: sizeOf(e.mtime) }))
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
    loadPane(which)
  }

  async function pickLocal () {
    const h = await pickDir({ id: 'ld-local', mode: 'readwrite' })
    if (!h) return
    panes.local.src = localSource(h)
    navigate('local', [])
  }

  function selectRemote (key) {
    const hit = remoteShares().find(r => r.uid + '|' + r.share.id === key)
    panes.remote.src = hit ? remoteSource(hit.uid, hit.share) : null
    panes.remote.entries = []
    navigate('remote', [])
  }

  function crumbs (which) {
    const p = panes[which]
    const box = el('div', { class: 'fs-crumbs' })
    box.append(el('button', { class: 'crumb', text: p.src.rootName, onclick: () => navigate(which, []) }))
    p.path.forEach((seg, i) => {
      box.append(el('span', { class: 'sep', text: '›' }))
      box.append(el('button', { class: 'crumb', text: seg, onclick: () => navigate(which, p.path.slice(0, i + 1)) }))
    })
    return box
  }

  function fileIcon (e) {
    if (e.kind === 'dir') return '📁'
    const n = e.name.toLowerCase()
    if (/\.(jpe?g|png|gif|webp|bmp|heic|svg)$/.test(n)) return '🖼️'
    if (/\.(mp4|mov|mkv|avi|webm)$/.test(n)) return '🎬'
    if (/\.(mp3|wav|flac|m4a|aac)$/.test(n)) return '🎵'
    if (/\.(zip|rar|7z|tar|gz)$/.test(n)) return '📦'
    if (/\.pdf$/.test(n)) return '📕'
    if (/\.(docx?|xlsx?|pptx?|wps)$/.test(n)) return '📘'
    return '📄'
  }

  function listView (which) {
    const p = panes[which]
    const box = el('div', { class: 'fs-list' })
    if (p.loading) { box.append(el('div', { class: 'fs-empty', text: '加载中…' })); return box }
    if (p.err) { box.append(el('div', { class: 'fs-empty err', text: '⚠️ ' + p.err })); return box }
    if (!p.entries.length) { box.append(el('div', { class: 'fs-empty', text: '空文件夹' })); return box }
    const all = p.entries.length > 0 && p.entries.every(e => p.sel.has(e.name))
    const head = el('label', { class: 'fs-row fs-row-head' })
    const allBox = el('input', { type: 'checkbox' })
    allBox.checked = all
    allBox.addEventListener('change', () => {
      if (allBox.checked) p.entries.forEach(e => p.sel.add(e.name))
      else p.sel.clear()
      renderPane(which)
    })
    head.append(allBox, el('span', { class: 'fs-name', text: `全选（${p.entries.length} 项，已选 ${p.sel.size}）` }))
    box.append(head)
    for (const e of p.entries) {
      const cb = el('input', { type: 'checkbox' })
      cb.checked = p.sel.has(e.name)
      cb.addEventListener('click', ev => ev.stopPropagation())
      cb.addEventListener('change', () => { cb.checked ? p.sel.add(e.name) : p.sel.delete(e.name); renderPane(which) })
      const row = el('div', { class: 'fs-row' + (p.sel.has(e.name) ? ' sel' : ''), title: e.name },
        cb,
        el('span', { class: 'fs-ico', text: fileIcon(e) }),
        el('span', { class: 'fs-name', text: e.name }),
        el('span', { class: 'fs-meta', text: e.kind === 'dir' ? '' : formatSize(e.size) }),
        el('span', { class: 'fs-meta fs-time', text: e.mtime ? formatTime(e.mtime) : '' }))
      // 点文件夹进入，点文件切换选中
      row.addEventListener('click', () => {
        if (e.kind === 'dir') navigate(which, [...p.path, e.name])
        else { p.sel.has(e.name) ? p.sel.delete(e.name) : p.sel.add(e.name); renderPane(which) }
      })
      box.append(row)
    }
    return box
  }

  const btn = (text, onclick, { disabled = false, primary = false, title } = {}) => {
    const b = el('button', { class: 'btn small' + (primary ? ' primary' : ''), text, onclick, title })
    b.disabled = disabled
    return b
  }

  const selected = which => panes[which].entries.filter(e => panes[which].sel.has(e.name))
  const pathLabel = (src, path) => [src.rootName, ...path].join('/')

  function renderPane (which) {
    const box = $(which === 'local' ? '#fsLocal' : '#fsRemote')
    const p = panes[which]
    const head = el('div', { class: 'fs-pane-head' })
    const parts = [head]

    if (which === 'local') {
      head.append(el('b', { text: '💻 本机文件夹' }))
      if (!fsOk()) {
        parts.push(el('div', { class: 'fs-empty' },
          el('p', { text: unsupportedText() }),
          el('p', { text: '不影响使用：下载会走浏览器下载（多个文件打包为 ZIP），上传请在「对方的文件夹」里点「上传文件」。' })))
      } else if (!p.src) {
        parts.push(el('div', { class: 'fs-empty' },
          el('p', { text: '选择一个本机文件夹，下载的文件会直接存进去，也可以从这里选文件上传给对方。' }),
          btn('选择本机文件夹', pickLocal, { primary: true })))
      } else {
        head.append(btn('更换', pickLocal))
        parts.push(crumbs(which), listView(which))
        const r = panes.remote.src
        const canUp = !!r && r.writable && p.sel.size > 0
        parts.push(el('div', { class: 'fs-actions' },
          btn(`上传选中 → ${r ? '对方当前目录' : '（先选对方文件夹）'}`, () => uploadSelected(), { primary: true, disabled: !canUp, title: r && !r.writable ? '对方是只读共享' : '' }),
          btn('新建文件夹', () => makeDir('local')),
          btn('刷新', () => loadPane('local'))))
      }
    } else {
      head.append(el('b', { text: '🌐 对方的文件夹' }))
      const list = remoteShares()
      if (!list.length) {
        parts.push(el('div', { class: 'fs-empty', text: '还没有设备共享文件夹。让对方打开「📁 文件夹」→「我共享的」添加共享。' }))
      } else {
        const sel = el('select', { class: 'input fs-select' })
        sel.append(el('option', { value: '', text: '选择要访问的共享文件夹…' }))
        for (const r of list) {
          const o = el('option', { value: r.uid + '|' + r.share.id, text: `${nameOf(r.uid)} / ${r.share.name}${r.share.writable ? '（可读写）' : '（只读）'}` })
          if (p.src && p.src.key === o.value) o.selected = true
          sel.append(o)
        }
        sel.addEventListener('change', () => selectRemote(sel.value))
        parts.push(sel)
        if (p.src) parts.push(...remoteBody())
      }
    }
    box.replaceChildren(...parts)
  }

  function remoteBody () {
    const p = panes.remote
    const w = p.src.writable
    const l = panes.local.src
    const dlTo = l ? `下载到本机「${pathLabel(l, panes.local.path)}」` : '下载（浏览器下载）'
    return [
      el('div', { class: 'fs-mode' + (w ? ' rw' : ''), text: w ? '可读写：可以下载、上传、新建文件夹' : '只读：只能浏览和下载' }),
      crumbs('remote'),
      listView('remote'),
      el('div', { class: 'fs-actions' },
        btn('⬇ ' + dlTo, downloadSelected, { primary: true, disabled: p.sel.size === 0 }),
        btn('⬆ 上传文件', () => $('#fsPickFiles').click(), { disabled: !w }),
        btn('⬆ 上传文件夹', () => $('#fsPickDir').click(), { disabled: !w }),
        btn('新建文件夹', () => makeDir('remote'), { disabled: !w }),
        btn('刷新', () => loadPane('remote')))
    ]
  }

  function describe (items) {
    return items.length === 1 ? `「${items[0].name}」` : `${items.length} 项`
  }

  function downloadSelected () {
    const r = panes.remote
    const items = selected('remote')
    if (!r.src || !items.length) return
    const l = panes.local
    const dst = l.src || 'browser'
    const dstPath = [...l.path]
    const dstKey = l.src ? pathLabel(l.src, dstPath) : ''
    enqueue({
      label: `⬇ ${describe(items)} ← ${r.src.title}` + (l.src ? ` → 本机/${dstKey}` : ''),
      src: r.src, srcPath: [...r.path], items, dst, dstPath,
      zipName: items.length === 1 ? items[0].name : (r.path[r.path.length - 1] || r.src.rootName),
      onDone: () => { if (l.src && pathLabel(l.src, l.path) === dstKey) loadPane('local') }
    })
    r.sel.clear()
    renderPane('remote')
  }

  function uploadTo (spec) {
    const r = panes.remote
    if (!r.src?.writable) { toast('对方是只读共享'); return }
    const dstPath = [...r.path]
    const key = r.src.key + '|' + dstPath.join('/')
    enqueue({
      ...spec, dst: r.src, dstPath,
      label: `⬆ ${spec.desc} → ${r.src.title}/${dstPath.join('/')}`,
      onDone: () => { if (r.src && r.src.key + '|' + r.path.join('/') === key) loadPane('remote') }
    })
  }

  function uploadSelected () {
    const l = panes.local
    const items = selected('local')
    if (!l.src || !items.length) return
    uploadTo({ src: l.src, srcPath: [...l.path], items, desc: describe(items) })
    l.sel.clear()
    renderPane('local')
  }

  async function makeDir (which) {
    const p = panes[which]
    if (!p.src) return
    const name = prompt('新文件夹名称')
    if (name == null || !name.trim()) return
    try {
      const real = await p.src.mkdir([...p.path], name.trim())
      toast(`已创建「${real}」`)
      loadPane(which)
    } catch (e) {
      toast('创建失败：' + fsErr(e))
    }
  }

  function renderMyShares () {
    const box = $('#fsShares')
    if (!box) return
    const parts = [el('div', { class: 'fs-pane-head' }, el('b', { text: '📤 我共享的文件夹' }))]
    const fileBtn = btn('＋ 共享选中的文件（只读）', () => $('#fsShareFiles').click(), { primary: !fsOk(), title: '所有浏览器可用：选中的文件会作为一个只读文件夹共享' })
    if (fsOk()) {
      parts.push(el('div', { class: 'fs-actions' },
        btn('＋ 共享文件夹（只读）', () => addShare(false), { primary: true }),
        btn('＋ 共享文件夹（可读写）', () => addShare(true)),
        fileBtn))
      if (!shares.size) parts.push(el('div', { class: 'fs-empty', text: '可以添加多个文件夹，每个单独设置只读或可读写。关闭或刷新页面后共享自动停止。' }))
    } else {
      parts.push(el('div', { class: 'fs-empty' },
        el('p', { text: unsupportedText() }),
        el('p', { text: '当前浏览器仍可以共享选中的文件：别人能浏览和下载，但不能上传到你这里。' })))
      parts.push(el('div', { class: 'fs-actions' }, fileBtn))
    }
    for (const s of shares.values()) {
      parts.push(el('div', { class: 'fs-share' },
        el('span', { class: 'fs-ico', text: s.mem ? '🗂️' : '📁' }),
        el('span', { class: 'fs-name', text: s.name }),
        el('span', { class: 'fs-mode-tag' + (s.writable ? ' rw' : ''), text: s.writable ? '可读写' : '只读' }),
        s.mem ? null : btn(s.writable ? '改为只读' : '改为可读写', () => setWritable(s.id, !s.writable)),
        btn('停止共享', () => removeShare(s.id))))
    }
    if (logs.length) {
      parts.push(el('div', { class: 'fs-log-title', text: '共享日志' }))
      parts.push(el('div', { class: 'fs-log' }, ...logs.map(l => el('div', { text: `${formatTime(l.time)}  ${l.text}` }))))
    }
    box.replaceChildren(...parts)
  }

  // ---------- 传输任务列表 ----------
  let taskRaf = 0
  function paintTask () {
    if (taskRaf) return
    taskRaf = requestAnimationFrame(() => { taskRaf = 0; renderTasks() })
  }

  function renderTasks () {
    const box = $('#fsTasks')
    if (!box) return
    box.classList.toggle('hidden', !tasks.length)
    const activeN = tasks.filter(t => t.status === 'active' || t.status === 'queued').length
    const head = el('div', { class: 'fs-tasks-head' },
      el('b', { text: `传输任务（进行中 ${activeN} / 共 ${tasks.length}）` }),
      btn('清除已完成', () => {
        for (let i = tasks.length - 1; i >= 0; i--) if (tasks[i].status !== 'active' && tasks[i].status !== 'queued') tasks.splice(i, 1)
        renderTasks()
      }, { disabled: activeN === tasks.length }))
    box.replaceChildren(head, ...tasks.map(t => {
      const pct = t.total ? Math.min(100, Math.round(t.done / t.total * 100)) : (t.status === 'done' ? 100 : 0)
      const info = t.msg && t.status !== 'active' ? t.msg : t.msg || `${formatSize(t.done)} / ${formatSize(t.total)} · ${t.doneFiles}/${t.files} 个文件`
      const bar = el('div')
      bar.style.width = (t.status === 'error' ? 100 : pct) + '%'
      return el('div', { class: 'fs-task ' + t.status },
        el('div', { class: 'fs-task-top' },
          el('span', { class: 'fs-task-label', text: t.label, title: t.label }),
          (t.status === 'queued' || t.status === 'active')
            ? btn('取消', () => { t.cancelled = true; if (t.status === 'queued') { t.status = 'cancelled'; t.msg = '已取消' } renderTasks() })
            : btn('移除', () => { tasks.splice(tasks.indexOf(t), 1); renderTasks() })),
        el('div', { class: 'prog-bar' }, bar),
        el('div', { class: 'fs-task-info', text: info }))
    }))
  }

  // ---------- 打开 / 关闭、事件 ----------
  function renderAll () {
    renderMyShares()
    renderPane('local')
    renderPane('remote')
    renderTasks()
    const n = remoteShares().length
    const dot = $('#fsBtn .dot')
    if (dot) dot.classList.toggle('hidden', n === 0)
  }

  function open () {
    $('#fsView').classList.remove('hidden')
    renderAll()
  }
  function close () { $('#fsView').classList.add('hidden') }

  $('#fsBtn').addEventListener('click', open)
  $('#fsClose').addEventListener('click', close)
  for (const b of document.querySelectorAll('#fsTabs button')) {
    b.addEventListener('click', () => {
      $('#fsBody').dataset.tab = b.dataset.tab
      for (const x of document.querySelectorAll('#fsTabs button')) x.classList.toggle('active', x === b)
    })
  }

  const pickHandler = e => {
    const files = [...e.target.files]
    e.target.value = ''
    const picked = files.map(f => ({ rel: (f.webkitRelativePath || f.name).split('/').filter(Boolean), file: f })).filter(p => pathOk(p.rel))
    if (!picked.length) return
    const top = new Set(picked.map(p => p.rel[0]))
    uploadTo({ picked, desc: top.size === 1 ? `「${[...top][0]}」` : `${picked.length} 个文件` })
  }
  $('#fsPickFiles').addEventListener('change', pickHandler)
  $('#fsShareFiles').addEventListener('change', e => {
    const files = [...e.target.files]
    e.target.value = ''
    addFileShare(files)
  })
  $('#fsPickDir').addEventListener('change', pickHandler)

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

  room.getSelf().then(() => { if (!shares.size) sharesState.set([]).catch(() => {}) }).catch(() => {})
  renderAll()
  return { open, close }
}
