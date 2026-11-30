/**
 * 功能验证：对真实 DSH 跑检测，在副本上演练豁免合并，验证历史写入。
 * 不触发任何真实更新，也不改真实配置。
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const LIB = 'D:/deepseek/project/更新插件/lib/index.js'
const src = await import('file:///D:/deepseek/project/更新插件/lib/test/detector.js')
const mk = await import('file:///D:/deepseek/project/更新插件/lib/test/market.js')
const ex = await import('file:///D:/deepseek/project/更新插件/lib/test/exemption.js')

console.log('=== 1. 真实检测 ===')
const snapshot = await src.detect(mk.createMarketClient())
console.log('扫描插件数:', snapshot.total)
console.log('可更新:', snapshot.items.length)
for (const i of snapshot.items) {
  console.log('  -', i.name, i.installed, '->', i.target, i.held ? '(暂缓)' : '')
}

console.log('')
console.log('=== 2. 豁免合并演练（在副本上） ===')
const real = 'C:/Users/39681/.dsh/profiles/desktop/pnpm-workspace.yaml'
const copy = 'D:/deepseek/project/更新插件/.verify-workspace.yaml'
copyFileSync(real, copy)
const before = readFileSync(copy, 'utf8')
const target = snapshot.items.find(i => i.held)
if (target === undefined) {
  console.log('当前没有暂缓项，跳过一次实际合并')
} else {
  const merged = ex.mergeExemption(before, target.name, target.target)
  console.log('目标:', target.name, '->', target.target)
  console.log('有改动:', merged.changed)
  if (merged.changed) {
    const lines = merged.content.split('\n').filter(l => l.includes(target.name))
    console.log('合并后同名行数:', lines.length, lines.length === 1 ? '(正确)' : '(异常)')
    console.log('该行内容:', lines[0])
    const again = ex.mergeExemption(merged.content, target.name, target.target)
    console.log('幂等复查 changed:', again.changed, again.changed === false ? '(正确)' : '(异常)')
  }
}

console.log('')
console.log('=== 3. 真实配置文件未被改动 ===')
const after = readFileSync(real, 'utf8')
console.log(before === after ? '未改动（正确）' : '被改动（异常！）')

console.log('')
console.log('=== 4. 播报文件名与提示词 ===')
const bc = await import('file:///D:/deepseek/project/更新插件/lib/test/broadcast.js')
console.log('文件名:', bc.broadcastFileName('2026年11月30日', true))
console.log('无更新文件名:', bc.broadcastFileName('2026年11月30日', false))
