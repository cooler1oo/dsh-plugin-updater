/**
 * 播报链路的端到端测试（不碰真实模型与真实数据目录）。
 *
 * 复现 2026-12-01 的故障现场：到点生成了，但模型输出为空 → 记待补写 → 之后再没人补。
 * 这里用真实模块走一遍：规则判定 → 生成 → 落盘 → 失败记待补写 → 重启后补写。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'updater-broadcast-e2e-'))

const { generateWithRetry, backfillPending, successesOn } = await import('../lib/test/broadcast-scheduler.js')
const { createDailyBroadcast } = await import('../lib/test/daily-broadcast.js')
const files = await import('../lib/test/broadcast-file.js')

/** 假模型：记录提示词，可配置返回空内容。 */
function makeLlm(body) {
  const calls = []
  return {
    calls,
    async complete(prompt) { calls.push(prompt); return body },
  }
}

const store = {
  write: files.writeBroadcast,
  markPending: files.markPending,
  listPending: files.listPendingDates,
  clearPending: files.clearPending,
}

/** 造一份「当天该写」的规则；时刻由 fakeNow 控制。 */
function makeDaily(clock, time = '23:10') {
  return createDailyBroadcast({
    exists: files.broadcastExists,
    pending: files.listPendingDates,
    markDone: files.clearPending,
    time: () => time,
    now: () => clock.now,
  })
}

const clock = { now: new Date(2026, 11, 1, 23, 9) } // 2026-12-01 23:09 本地时间
const daily = makeDaily(clock)
assert.equal(daily.today(), '2026年12月1日')
assert.equal(daily.shouldRun(), false, '23:09 还没到 23:10，不该写')

clock.now = new Date(2026, 11, 1, 23, 10)
assert.equal(daily.shouldRun(), true, '23:10 该写了（播报不看更新工作时段）')

const makeInput = (date) => ({
  date,
  updates: successesOn(history, date),
  notes: {},
  total: 1,
  generatedAt: '23:10',
  modelLabel: 'e2e / fake',
})

const history = [
  { name: 'dsh-demo', from: '1.0.0', to: '1.1.0', result: 'succeeded', note: '', finishedAt: new Date(2026, 11, 1, 20, 0).toISOString() },
]

// ① 正常生成：写文件、清待补写、文件名带更新说明。
const good = makeLlm('# 2026年12月1日 · 插件更新播报\n\n今天更新了 dsh-demo。')
const first = await generateWithRetry(good, store, makeInput('2026年12月1日'))
assert.equal(first.ok, true)
assert.ok(first.filename.includes('插件更新播报'), '有更新时文件名带「插件更新播报」')
assert.ok(!first.filename.includes('当日无更新'))
assert.equal(files.broadcastExists('2026年12月1日'), true)
assert.ok(files.readBroadcast('2026年12月1日', first.filename).includes('今天更新了 dsh-demo'))
assert.ok(files.readBroadcast('2026年12月1日', first.filename).includes('数据来源'), '末尾带数据来源脚注')
assert.deepEqual(files.listPendingDates(), [])
console.log('① 到点生成并落盘：' + first.filename)

// ② 模型返回空：三次尝试后记为待补写，不写文件。
clock.now = new Date(2026, 11, 2, 23, 10)
const empty = await generateWithRetry(makeLlm(''), store, makeInput('2026年12月2日'))
assert.equal(empty.ok, false)
assert.match(empty.reason, /模型返回空内容/)
assert.equal(files.broadcastExists('2026年12月2日'), false)
assert.deepEqual(files.listPendingDates(), ['2026年12月2日'])
assert.equal(empty.attempts, 3)
console.log('② 空输出记为待补写：' + empty.reason)

// ③ 下次启动补写：同一天用好的模型重跑，文件出现、待补写清空。
const filled = await backfillPending(makeLlm('# 2026年12月2日 · 插件更新播报\n\n补写成功。'), store, makeInput)
assert.equal(filled.length, 1)
assert.equal(filled[0].ok, true)
assert.equal(files.broadcastExists('2026年12月2日'), true)
assert.deepEqual(files.listPendingDates(), [])
assert.ok(files.listBroadcastDates().includes('2026年12月2日'))
console.log('③ 重启补写成功：' + filled[0].filename)

// ④ 当天没有更新时用另一个文件名，避免和「有更新」混淆。
clock.now = new Date(2026, 11, 3, 23, 10)
const quiet = await generateWithRetry(makeLlm('# 2026年12月3日 · 插件更新播报\n\n当日无插件更新。'), store, makeInput('2026年12月3日'))
assert.equal(quiet.ok, true)
assert.ok(quiet.filename.includes('当日无更新内容'))
console.log('④ 无更新日：' + quiet.filename)

// ⑤ 已写过的一天不再重复生成。
clock.now = new Date(2026, 11, 3, 23, 30)
assert.equal(makeDaily(clock).shouldRun(), false)
console.log('⑤ 当天已写过就不再生成')

console.log('E2E-BROADCAST OK')
