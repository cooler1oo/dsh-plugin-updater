/**
 * 端到端验证播报生成：真实 changelog + 真实模型，看输出是否具体、是否克制。
 * 输出的文件写到临时目录，不动真实播报目录。
 */
import { writeFileSync } from 'node:fs'

const changelogMod = await import('file:///D:/deepseek/project/更新插件/lib/test/changelog.js')
const bc = await import('file:///D:/deepseek/project/更新插件/lib/test/broadcast.js')
const scheduler = await import('file:///D:/deepseek/project/更新插件/lib/test/broadcast-scheduler.js')

const BASE = process.env.DSH_WEB_URL || 'http://127.0.0.1:25120'
const client = changelogMod.createChangelogClient(() => BASE)

// 用当前真实存在的两个暂缓插件作为样例事实。
const updates = [
  { name: 'dsh-context', from: '0.88.0', to: '0.89.0', result: 'succeeded', finishedAt: new Date().toISOString() },
  { name: 'dsh-connect-workbuddy', from: '5.34.3', to: '5.35.0', result: 'succeeded', finishedAt: new Date().toISOString() },
]

console.log('=== 抓取真实变更说明 ===')
const notes = await scheduler.collectNotes(client, updates)
for (const [name, list] of Object.entries(notes)) {
  console.log(name, '->', list.length, '条')
  for (const line of list.slice(0, 4)) console.log('   ·', line.slice(0, 110))
}

const prompt = bc.buildPrompt({
  date: '2026年11月30日',
  updates,
  notes,
  total: 25,
  generatedAt: '23:10',
  modelLabel: 'workbuddy / deepseek-v4.1-flash',
})

writeFileSync('D:/deepseek/project/更新插件/.verify-prompt.txt', prompt, 'utf8')
console.log('')
console.log('=== 提示词已写入 .verify-prompt.txt（' + prompt.length + ' 字符）===')
