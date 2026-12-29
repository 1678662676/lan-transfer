// Service Worker：负责「边下边播」和「系统分享菜单接收文件」
// 视频/音频元素请求 __stream__/<id> 时，按 Range 头向页面要对应分段，页面再通过 WebRTC 向文件所有者获取
// 系统分享（manifest share_target）POST 到 share-target：文件暂存到 Cache，再跳回页面导入
// 不缓存任何站点文件，避免页面更新后仍使用旧版本

const STREAM_PREFIX = new URL('./__stream__/', self.registration.scope).pathname
const MAX_RANGE = 1024 * 1024 // 单次响应最多 1 MB，播放器会继续请求后续分段
const RANGE_TIMEOUT_MS = 30000
const streams = new Map() // id -> { clientId, size, mime }

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))

self.addEventListener('message', e => {
  const d = e.data
  if (!d || typeof d !== 'object') return
  if (d.type === 'register' && typeof d.id === 'string' && e.source) {
    streams.set(d.id, { clientId: e.source.id, size: d.size, mime: d.mime })
  } else if (d.type === 'unregister') {
    streams.delete(d.id)
  }
})

const SHARE_PATH = new URL('./share-target', self.registration.scope).pathname
const SHARE_CACHE = 'ld-share'

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url)
  if (url.origin !== self.location.origin) return
  if (e.request.method === 'POST' && url.pathname === SHARE_PATH) {
    e.respondWith(handleShare(e.request))
    return
  }
  if (!url.pathname.startsWith(STREAM_PREFIX)) return
  e.respondWith(handleStream(url.pathname.slice(STREAM_PREFIX.length), e.request))
})

// 系统分享：把分享进来的文件和文字放进 Cache，页面打开后读取并发送到房间
async function handleShare (request) {
  const back = new URL('./?share=1', self.registration.scope).href
  try {
    const form = await request.formData()
    await caches.delete(SHARE_CACHE)
    const cache = await caches.open(SHARE_CACHE)
    let i = 0
    for (const f of form.getAll('files')) {
      if (!(f instanceof File) || !f.size) continue
      await cache.put(new Request(`./__share__/${i++}`), new Response(f, {
        headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'file') }
      }))
    }
    const text = ['title', 'text', 'url'].map(k => form.get(k)).filter(v => typeof v === 'string' && v.trim()).join('\n')
    if (text) await cache.put(new Request('./__share__/text'), new Response(text))
  } catch (err) {
    // 读取失败时仍然回到页面，避免停在空白页
  }
  return Response.redirect(back, 303)
}

function parseRange (header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '')
  let start = 0
  let end = size - 1
  if (m) {
    if (m[1] === '' && m[2] !== '') {
      start = Math.max(0, size - Number(m[2])) // bytes=-N 表示最后 N 字节
    } else {
      start = Number(m[1] || 0)
      if (m[2] !== '') end = Math.min(end, Number(m[2]))
    }
  }
  end = Math.min(end, start + MAX_RANGE - 1)
  return { start, end }
}

function askPage (client, msg) {
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel()
    const timer = setTimeout(() => reject(new Error('timeout')), RANGE_TIMEOUT_MS)
    ch.port1.onmessage = ev => {
      clearTimeout(timer)
      ev.data && ev.data.ok ? resolve(ev.data.buf) : reject(new Error((ev.data && ev.data.error) || 'failed'))
    }
    client.postMessage(msg, [ch.port2])
  })
}

async function handleStream (id, request) {
  // 页面注册流信息的消息和播放器的请求走不同队列，请求可能先到，最多等待 2 秒
  let s = streams.get(id)
  for (let i = 0; !s && i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    s = streams.get(id)
  }
  if (!s) return new Response('stream not found', { status: 404 })
  const client = await self.clients.get(s.clientId)
  if (!client) return new Response('client gone', { status: 410 })

  const { start, end } = parseRange(request.headers.get('Range'), s.size)
  if (!(start >= 0 && start < s.size && end >= start)) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${s.size}` } })
  }
  try {
    const buf = await askPage(client, { type: 'range', id, start, end })
    const last = start + buf.byteLength - 1 // 页面可能返回比请求更短的分段
    return new Response(buf, {
      status: 206,
      headers: {
        'Content-Type': s.mime,
        'Content-Length': String(buf.byteLength),
        'Content-Range': `bytes ${start}-${last}/${s.size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      }
    })
  } catch (err) {
    return new Response(String(err && err.message), { status: 504 })
  }
}
