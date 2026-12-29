// 语法检查：逐个用 node --check 检查页面脚本和测试脚本
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const files = ['app.js', 'sw.js',
  ...readdirSync(join(root, 'js')).filter(f => f.endsWith('.js')).map(f => 'js/' + f),
  ...readdirSync(join(root, 'tests')).filter(f => f.endsWith('.mjs')).map(f => 'tests/' + f)]
let bad = 0
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', join(root, f)], { encoding: 'utf8' })
  if (r.status !== 0) { bad++; console.error(`✘ ${f}\n${r.stderr}`) } else console.log(`✔ ${f}`)
}
process.exit(bad ? 1 : 0)
