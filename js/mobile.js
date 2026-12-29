// 手机端：添加到主屏幕（PWA）引导、系统分享菜单接收文件、断线 / 回到前台时的连接提示

const SHARE_CACHE = 'ld-share' // 与 sw.js 一致
const RECONNECT_HINT_MS = 20000 // 断线提示最长显示时间（无暂停任务时）

// ---------- 添加到主屏幕 ----------
const INSTALL_TAIL = '\n\n以后从桌面图标打开，会自动回到上次的房间。'

// 按浏览器给出手动添加到桌面的步骤（多数手机浏览器不提供 beforeinstallprompt）
export function installGuide (ua) {
  const ios = /iPhone|iPad|iPod/i.test(ua)
  if (/MicroMessenger/i.test(ua)) {
    return `微信里不能添加到桌面：点右上角「…」→ 选「在${ios ? ' Safari ' : '浏览器'}中打开」，再在浏览器里添加。`
  }
  if (/\sQQ\//i.test(ua) && !/MQQBrowser/i.test(ua)) {
    return `QQ 里不能添加到桌面：点右上角「…」→ 选「在${ios ? ' Safari ' : '浏览器'}中打开」，再在浏览器里添加。`
  }
  if (ios) {
    if (/CriOS|FxiOS|EdgiOS/i.test(ua)) return '点地址栏旁的「分享」按钮 → 选「添加到主屏幕」。\n找不到这一项时，请用 Safari 打开本页再添加。'
    return '点 Safari 底部的「分享」按钮 → 选「添加到主屏幕」。'
  }
  const rules = [
    [/HuaweiBrowser|HONORBrowser/i, '华为浏览器', '点底部「≡」菜单 →「添加到」→「桌面」'],
    [/MiuiBrowser|XiaoMi/i, '小米浏览器', '点底部「≡」菜单 →「添加到桌面」（找不到时在「工具箱」里）'],
    [/VivoBrowser/i, 'vivo 浏览器', '点底部「≡」菜单 →「添加到桌面」'],
    [/HeyTapBrowser|OppoBrowser/i, 'OPPO 浏览器', '点底部「≡」菜单 →「添加到桌面」'],
    [/Quark/i, '夸克', '点底部「≡」菜单 →「添加到桌面」'],
    [/UCBrowser/i, 'UC 浏览器', '点底部「≡」菜单 →「添加到桌面」'],
    [/MQQBrowser/i, 'QQ 浏览器', '点底部「≡」菜单 →「添加到桌面」'],
    [/baiduboxapp|BaiduBrowser/i, '百度', '点右上角「…」→「添加到桌面」'],
    [/SamsungBrowser/i, '三星浏览器', '点底部「≡」菜单 →「添加到」→「主屏幕」'],
    [/Firefox/i, 'Firefox', '点「⋮」菜单 →「安装」或「添加到主屏幕」'],
    [/EdgA/i, 'Edge', '点底部「…」菜单 →「添加到手机」'],
    [/Chrome/i, 'Chrome', '点右上角「⋮」菜单 →「安装应用」或「添加到主屏幕」']
  ]
  const hit = rules.find(([re]) => re.test(ua))
  if (hit) return `${hit[1]}：${hit[2]}。\n如果提示需要「桌面快捷方式」权限，请到系统设置里允许。`
  return '在浏览器菜单里找「添加到桌面」「添加到主屏幕」或「安装应用」。\n如果提示需要「桌面快捷方式」权限，请到系统设置里允许。'
}

export function setupInstall ({ $, toast }) {
  const btn = $('#installBtn')
  if (!btn) return
  const ua = navigator.userAgent
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
  const mobile = /Android|iPhone|iPad|iPod|HarmonyOS|Mobile/i.test(ua)
  let deferred = null
  if (standalone) return // 已经是从桌面图标打开

  // 手机上一直显示，点了给出当前浏览器的添加步骤；电脑只在浏览器支持安装时显示
  if (mobile) {
    btn.textContent = '📲 添加到桌面'
    btn.classList.remove('hidden')
  }

  // Chrome / Edge（电脑和安卓）：浏览器提供安装提示，点按钮直接弹出安装框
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

  btn.addEventListener('click', async () => {
    if (deferred) {
      deferred.prompt()
      const r = await deferred.userChoice.catch(() => null)
      if (r?.outcome === 'accepted') btn.classList.add('hidden')
      deferred = null
      return
    }
    alert(installGuide(ua) + INSTALL_TAIL)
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
