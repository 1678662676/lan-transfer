// 手机端：添加到主屏幕（PWA）引导、系统分享菜单接收文件、断线 / 回到前台时的连接提示

const SHARE_CACHE = 'ld-share' // 与 sw.js 一致
const RECONNECT_HINT_MS = 20000 // 断线提示最长显示时间（无暂停任务时）

// ---------- 添加到主屏幕 ----------
export function setupInstall ({ $, toast }) {
  const btn = $('#installBtn')
  if (!btn) return
  const ua = navigator.userAgent
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
  const ios = /iPhone|iPad|iPod/i.test(ua)
  let deferred = null
  if (standalone) return // 已经是安装后的方式打开

  // Chrome / Edge / 安卓：浏览器提供安装提示
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault()
    deferred = e
    btn.classList.remove('hidden')
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    btn.classList.add('hidden')
    toast('已添加到主屏幕，以后可以像 App 一样打开')
  })
  // iPhone Safari 不提供安装接口，只能引导手动添加
  if (ios && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|MicroMessenger/i.test(ua)) btn.classList.remove('hidden')

  btn.addEventListener('click', async () => {
    if (deferred) {
      deferred.prompt()
      const r = await deferred.userChoice.catch(() => null)
      if (r?.outcome === 'accepted') btn.classList.add('hidden')
      deferred = null
      return
    }
    if (ios) alert('添加到主屏幕：点 Safari 底部的「分享」按钮 → 选「添加到主屏幕」。\n以后从桌面图标打开，会自动回到上次的房间。')
    else toast('请在浏览器菜单中选择「安装应用」或「添加到主屏幕」')
  })
}

// ---------- 系统分享菜单：读取 Service Worker 暂存的文件和文字 ----------
export async function takeSharedItems () {
  const params = new URLSearchParams(location.search)
  if (params.get('share') !== '1' || !('caches' in window)) return null
  // 去掉地址里的 ?share=1，刷新时不再重复导入
  history.replaceState(history.state, '', location.pathname + location.hash)
  const cache = await caches.open(SHARE_CACHE)
  const files = []
  let text = ''
  for (const req of await cache.keys()) {
    const res = await cache.match(req)
    if (!res) continue
    if (new URL(req.url).pathname.endsWith('/__share__/text')) {
      text = await res.text()
    } else {
      const name = decodeURIComponent(res.headers.get('X-Name') || 'file')
      const blob = await res.blob()
      files.push(new File([blob], name, { type: res.headers.get('Content-Type') || blob.type, lastModified: Date.now() }))
    }
  }
  await caches.delete(SHARE_CACHE)
  return { files, text: text.trim() }
}

// ---------- 断线与恢复提示 ----------
export function setupNetBanner ({ room, $, nameOf, pausedCount }) {
  const box = $('#netBanner')
  let hideTimer = 0
  let hiddenAt = 0
  let peersBeforeHide = 0

  function show (text, ok = false, ms = 0) {
    clearTimeout(hideTimer)
    box.textContent = text
    box.classList.toggle('ok', ok)
    box.classList.remove('hidden')
    if (ms) hideTimer = setTimeout(hide, ms)
  }
  function hide () { clearTimeout(hideTimer); box.classList.add('hidden') }
  const peerCount = () => Object.keys(room.getUsers()).length

  window.addEventListener('offline', () => show('📴 网络已断开，恢复后会自动重新连接'))
  window.addEventListener('online', () => show('🔄 网络已恢复，正在重新连接…', false, 10000))

  room.onUserLeave(({ userId }) => {
    const n = pausedCount()
    if (n) show(`🔌 与「${nameOf(userId)}」的连接已断开，${n} 个下载已暂停，重新连上后自动继续`)
    else show(`🔌 「${nameOf(userId)}」已离开或断开连接`, false, RECONNECT_HINT_MS)
  })
  room.onUserJoin(({ userId }) => {
    if (box.classList.contains('hidden')) return
    show(`✅ 已与「${nameOf(userId)}」重新连接`, true, 2500)
  })

  // 手机切到后台再回来：之前有设备但现在没有，提示正在恢复
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now()
      peersBeforeHide = peerCount()
      return
    }
    if (hiddenAt && Date.now() - hiddenAt > 10000 && peersBeforeHide && !peerCount()) {
      show('🔄 正在恢复连接…', false, 15000)
    }
  })

  return { show, hide }
}
