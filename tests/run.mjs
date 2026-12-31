// 端到端测试入口：启动静态服务器和无头浏览器，依次运行 tests/*.test.mjs
// 用法：node tests/run.mjs [测试名关键字...]
// 每个测试最后输出「结果: {JSON}」，任一字段为 false 即判定失败
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, extname, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OUT, CDP } from './env.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const port = Number(new URL(process.env.LD_BASE || 'http://localhost:8765').port || 8765)
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' }

// 静态服务器：只提供仓库内文件
const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    if (p.endsWith('/')) p += 'index.html'
    const file = resolve(root, '.' + p)
    if (!file.startsWith(root) || !(await stat(file)).isFile()) throw new Error('404')
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(await readFile(file))
  } catch {
    res.writeHead(404)
    res.end()
  }
}).listen(port, '127.0.0.1')

function findBrowser () {
  const list = [process.env.LD_BROWSER,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  return list.find(p => p && existsSync(p))
}

const profile = join(OUT, 'profile')
rmSync(profile, { recursive: true, force: true })
const browserPath = findBrowser()
if (!browserPath) { console.error('找不到 Chrome / Edge，可用 LD_BROWSER 指定'); process.exit(2) }
const browser = spawn(browserPath, [
  '--headless=new', `--remote-debugging-port=${new URL(CDP).port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--no-sandbox',
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', 'about:blank'
], { stdio: 'ignore' })

const sleep = ms => new Promise(r => setTimeout(r, ms))
for (let i = 0; i < 40; i++) {
  try { await fetch(CDP + '/json/version'); break } catch { await sleep(250) }
}

const filter = process.argv.slice(2)
// *.bench.mjs（测速）只在按名字指定时运行
const tests = readdirSync(here).filter(f => (f.endsWith('.test.mjs') || (filter.length && f.endsWith('.bench.mjs'))) && (!filter.length || filter.some(k => f.includes(k)))).sort()
const summary = []
for (const t of tests) {
  const t0 = Date.now()
  const out = await new Promise(resolveRun => {
    const p = spawn(process.execPath, [join(here, t)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    p.stdout.on('data', d => { buf += d; process.stdout.write(d) })
    p.stderr.on('data', d => { buf += d; process.stderr.write(d) })
    const kill = setTimeout(() => p.kill(), 360000)
    p.on('close', code => { clearTimeout(kill); resolveRun({ buf, code }) })
  })
  // 取最后一行「结果: {…}」
  const all = [...out.buf.matchAll(/结果: (\{.*\})/g)]
  let result = null
  try { result = all.length ? JSON.parse(all[all.length - 1][1]) : null } catch { result = null }
  // 安全测试的结果是 REJECT/OK 映射，按约定字段判断
  const failed = !result
    ? ['（没有结果输出）']
    : Object.entries(result).filter(([, v]) => v === false || (typeof v === 'string' && v.startsWith('EXC')))
      .map(([k]) => k)
  summary.push({ t, ok: !failed.length && out.code === 0, failed, sec: ((Date.now() - t0) / 1000).toFixed(0) })
  await sleep(4000) // 公共中继按 IP 限流（约 120 条/分钟），测试之间稍作间隔
}

browser.kill()
server.close()
const lines = summary.map(s => `${s.ok ? '✔' : '✘'} ${s.t}（${s.sec}s）${s.ok ? '' : ' 失败项: ' + s.failed.join(', ')}`)
console.log('\n===== 测试汇总 =====')
for (const l of lines) console.log(l)
// 同时写入文件，终端输出不完整时也能查看
writeFileSync(join(root, '.test-summary.txt'), `${new Date().toISOString()}\n${lines.join('\n')}\n`)
process.exit(summary.every(s => s.ok) ? 0 : 1)
