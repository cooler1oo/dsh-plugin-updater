/**
 * 功能验证：对真实 DSH 跑检测，在临时副本上演练豁免合并，验证播报命名。
 * 不触发任何真实更新，也不改真实配置。
 */
import { readFileSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const src = await import(new URL('../lib/test/detector.js', import.meta.url).href)
const mk = await import(new URL('../lib/test/market.js', import.meta.url).href)
const ex = await import(new URL('../lib/test/exemption.js', import.meta.url).href)
const pf = await import(new URL('../lib/test/profile-file.js', import.meta.url).href)
const bc = await import(new URL('../lib/test/broadcast.js', import.meta.url).href)

console.log('=== 1. 真实检测 ===')
const snapshot = await src.detect(mk.createMarketClient())
console.log('扫描插件数:', snapshot.total)
console.log('可更新:', snapshot.items.length)
for (const i of snapshot.items) {
  console.log('  -', i.name, i.installed, '->', i.target, i.held ? '(暂缓)' : '')
}

console.log('\n=== 2. 豁免合并演练（在临时副本上） ===')
const dir = pf.profileDir()
const real = dir === null ? null : join(dir, 'pnpm-workspace.yaml')
if (real === null || !existsSync(real)) {
  console.log('本机未检测到 pnpm-workspace.yaml，跳过副本演练')
} else {
  const work = mkdtempSync(join(tmpdir(), 'dsh-verify-'))
  try {
    const copy = join(work, 'pnpm-workspace.yaml')
    copyFileSync(real, copy)
    const before = readFileSync(copy, 'utf8')
    const target = snapshot.items.find(i => i.held)
    if (target === undefined) {
      console.log('当前没有暂缓项，跳过一次实际合并')
    } else {
      const merged = ex.mergeExemption(before, target.name, target.target)
      console.log('目标:', target.name, '->', target.target, 'changed:', merged.changed)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

console.log('\n=== 3. 播报文件名 ===')
console.log('文件名:', bc.broadcastFileName('2026年11月30日', true))
console.log('无更新文件名:', bc.broadcastFileName('2026年11月30日', false))
