// 测试环境：输出目录、页面地址、浏览器调试地址，均可用环境变量覆盖
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const OUT = process.env.LD_OUT || join(tmpdir(), 'ld-tests')
export const BASE = process.env.LD_BASE || 'http://localhost:8765'
export const CDP = process.env.LD_CDP || 'http://127.0.0.1:9333'
mkdirSync(OUT, { recursive: true })
