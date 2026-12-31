// Optional companion. The browser talks only to loopback; helpers pin each other's TLS certificate.
const BASE = 'http://127.0.0.1:18765'
const BLOCK = 8 * 1024 * 1024

export function setupFast ({ onProgress, onEnd, onStageError, onStaged, onState }) {
  let key = ''
  let generation = 0
  let queue = Promise.resolve()
  let preparingFile = null
  const staged = new Map()
  const jobs = new Map()
  const grants = new Map()
  function state () { onState?.({ enabled: !!key, staged: staged.size, preparing: jobs.size, current: preparingFile }) }
  const button = document.querySelector('#fastBtn')
  const label = () => {
    button.textContent = key ? '⚡ 高速已启用' : '⚡ 局域网高速'
    button.title = key ? '点击关闭高速模式' : '运行传输助手后启用'
  }
  async function call (path, body, method = 'POST', signal) {
    const headers = { 'X-Transfer-Key': key }
    if (!(body instanceof Blob) && body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetch(BASE + path, {
      method, headers, body: body instanceof Blob ? body : body === undefined ? undefined : JSON.stringify(body),
      signal, cache: 'no-store'
    })
    if (!res.ok) throw new Error('助手连接失败')
    return res
  }
  function uploadStage (file, signal) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      const abort = () => xhr.abort()
      const finish = () => signal.removeEventListener('abort', abort)
      xhr.open('POST', BASE + '/stage')
      xhr.setRequestHeader('X-Transfer-Key', key)
      xhr.upload.onprogress = e => {
        if (!e.lengthComputable) return
        const pct = Math.floor(e.loaded * 100 / e.total)
        if (preparingFile && preparingFile.pct !== pct) { preparingFile.pct = pct; state() }
      }
      xhr.onload = () => {
        finish()
        if (xhr.status !== 200) { reject(new Error('暂存失败')); return }
        try { resolve(JSON.parse(xhr.responseText)) } catch (err) { reject(err) }
      }
      xhr.onerror = xhr.onabort = () => { finish(); reject(new Error('暂存中断')) }
      if (signal.aborted) { reject(new Error('暂存已取消')); return }
      signal.addEventListener('abort', abort, { once: true })
      xhr.send(file)
    })
  }
  async function enable () {
    const res = await fetch(BASE + '/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw new Error('助手未启动')
    const s = await res.json()
    if (s.version !== 1 || !s.key) throw new Error('助手版本不匹配')
    key = s.key
    generation++
    label()
    state()
  }
  async function probe () {
    const res = await fetch(BASE + '/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    return res.ok && (await res.json()).version === 1
  }
  async function alive () {
    if (!key) return false
    const res = await fetch(BASE + '/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    return res.ok && (await res.json()).key === key
  }
  function stage (id, file) {
    if (!key || staged.has(id) || jobs.has(id)) return
    const gen = generation
    const controller = new AbortController()
    jobs.set(id, controller)
    state()
    queue = queue.catch(() => {}).then(async () => {
      if (!key || gen !== generation || controller.signal.aborted) return
      preparingFile = { name: file.name, pct: 0 }
      state()
      const { id: localId } = await uploadStage(file, controller.signal)
      if (gen !== generation || controller.signal.aborted) {
        await call('/remove', { id: localId }).catch(() => {})
      } else { staged.set(id, localId); onStaged?.() }
    }).catch(err => { if (!controller.signal.aborted) onStageError?.(file.name, err) })
      .finally(() => { if (jobs.get(id) === controller) jobs.delete(id); preparingFile = null; state() })
  }
  function remove (id) {
    jobs.get(id)?.abort()
    jobs.delete(id)
    const localId = staged.get(id)
    staged.delete(id)
    if (localId && key) call('/remove', { id: localId }).catch(() => {})
    for (const [k, g] of grants) if (g.id === id) { revoke(id, g.peer); grants.delete(k) }
    state()
  }
  async function disable () {
    generation++
    for (const job of jobs.values()) job.abort()
    jobs.clear()
    for (const id of [...staged.keys()]) remove(id)
    for (const g of grants.values()) call('/revoke', { token: g.token }).catch(() => {})
    grants.clear()
    key = ''
    label()
    state()
  }
  async function grant (id, peer, transfer) {
    const localId = staged.get(id)
    if (!key || !localId) return null
    const k = id + '|' + peer
    const old = grants.get(k)
    if (old) await call('/revoke', { token: old.token }).catch(() => {})
    const g = await (await call('/grant', { id: localId })).json()
    if (!key || staged.get(id) !== localId) {
      await call('/revoke', { token: g.token }).catch(() => {})
      return null
    }
    grants.set(k, { ...g, id, peer, transfer })
    return g
  }
  function revoke (id, peer, transfer) {
    const k = id + '|' + peer
    const g = grants.get(k)
    if (!g || (transfer && g.transfer !== transfer)) return
    grants.delete(k)
    if (key) call('/revoke', { token: g.token }).catch(() => {})
    onEnd?.(id, peer)
  }
  function stop (id, peer) {
    const stopped = []
    for (const g of [...grants.values()]) {
      if (g.id !== id || (peer && g.peer !== peer)) continue
      stopped.push({ peer: g.peer, transfer: g.transfer })
      revoke(id, g.peer, g.transfer)
    }
    return stopped
  }
  let polling = false
  setInterval(async () => {
    if (!key || !grants.size || polling) return
    polling = true
    try {
      const stats = await (await call('/stats', {})).json()
      const byToken = new Map(stats.map(s => [s.token, s]))
      for (const g of [...grants.values()]) {
        const s = byToken.get(g.token)
        if (!s || s.idle > 45) { revoke(g.id, g.peer, g.transfer); continue }
        if (s.bytes) onProgress?.(g.id, g.peer, s.bytes)
      }
    } catch { /* Helper may have stopped. */ }
    finally { polling = false }
  }, 1000)
  function reader (g, size, signal) {
    const blocks = new Map()
    return async (idx, chunk) => {
      const start = Math.floor(idx * chunk / BLOCK) * BLOCK
      let p = blocks.get(start)
      if (!p) {
        const length = Math.min(BLOCK, size - start)
        p = call('/pull', { ...g, start, length }, 'POST', signal).then(r => r.arrayBuffer()).then(buf => {
          if (buf.byteLength !== length) throw new Error('高速分段长度错误')
          return new Uint8Array(buf)
        }).catch(err => { blocks.delete(start); throw err })
        blocks.set(start, p)
        // Keep a bounded set of recent blocks. In-flight callers retain their promise.
        if (blocks.size > 3) blocks.delete(blocks.keys().next().value)
      }
      const data = await p
      const offset = idx * chunk - start
      return data.subarray(offset, Math.min(offset + chunk, data.length))
    }
  }
  return { get enabled () { return !!key }, enable, probe, alive, disable, stage, remove, grant, revoke, stop, reader,
    sizeOf: id => staged.has(id) }
}
