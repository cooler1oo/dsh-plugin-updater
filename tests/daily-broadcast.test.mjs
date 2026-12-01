/** 每日播报规则测试：跨天、同一天去重、失败后补写。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDailyBroadcast } from '../lib/test/daily-broadcast.js'
import { generateWithRetry, backfillPending } from '../lib/test/broadcast-scheduler.js'

/** 内存存储：已写日期 + 待补写日期，同时满足播报存储与规则存储两个接口。 */
function makeStore() {
  const written = new Set()
  let pendingDates = []
  return {
    written,
    get pendingDates() { return pendingDates },
    exists: (date) => written.has(date),
    pending: () => [...pendingDates],
    markDone: (date) => { pendingDates = pendingDates.filter(d => d !== date) },
    write: (date, filename) => { written.add(date); return filename },
    markPending: (date) => { if (!pendingDates.includes(date)) pendingDates.push(date) },
    listPending: () => [...pendingDates],
    clearPending: (date) => { pendingDates = pendingDates.filter(d => d !== date) },
  }
}

/** 固定时刻的时钟；日期字符串按本地时区解析，与规则里的 getHours 一致。 */
const clockAt = (iso) => () => new Date(iso)

/** 组装规则，日期与时刻都显式给，避免测试依赖运行时刻。 */
const rule = (store, iso) => createDailyBroadcast({
  exists: store.exists,
  pending: store.pending,
  markDone: store.markDone,
  time: () => '23:10',
  now: clockAt(iso),
})

const input = {
  date: '2026年11月30日', updates: [], total: 1, generatedAt: '23:10', modelLabel: 'm',
}

test('到点且当天没写过：该写', () => {
  const store = makeStore()
  assert.equal(rule(store, '2026-11-30T23:10:00').shouldRun(), true)
})

test('同一天重复触发：不再写', () => {
  const store = makeStore()
  store.write('2026年11月30日', '2026年11月30日-插件更新播报.md')
  assert.equal(rule(store, '2026-11-30T23:20:00').shouldRun(), false)
})

test('跨天：昨天写过，今天到点照写', () => {
  const store = makeStore()
  store.write('2026年11月29日', '2026年11月29日-插件更新播报.md')
  assert.equal(rule(store, '2026-11-30T23:20:00').shouldRun(), true)
})

test('没到点不写', () => {
  const store = makeStore()
  assert.equal(rule(store, '2026-11-30T09:00:00').shouldRun(), false)
})

test('失败后当天不重复生成，下次启动补写并清掉待补写', async () => {
  const store = makeStore()
  const failing = { complete: async () => { throw new Error('模型超时') } }
  const failed = await generateWithRetry(failing, store, input, 0)
  assert.equal(failed.ok, false)
  assert.deepEqual(store.pendingDates, ['2026年11月30日'])

  // 重启后的规则：当天不重复生成，交给补写。
  const daily = rule(store, '2026-11-30T23:30:00')
  assert.equal(daily.shouldRun(), false)
  assert.deepEqual(daily.pendingBackfill(), ['2026年11月30日'])

  // 补写成功：文件落地、待补写清空，当天不再重复。
  const ok = { complete: async () => '补写正文' }
  const results = await backfillPending(ok, { ...store, clearPending: daily.markDone }, () => input)
  assert.equal(results[0].ok, true)
  assert.deepEqual(store.pendingDates, [])
  assert.equal(daily.shouldRun(), false)
})
