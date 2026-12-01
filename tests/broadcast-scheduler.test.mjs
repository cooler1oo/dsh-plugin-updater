/** 播报调度测试：重试、待补写、补写、当天筛选。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  generateWithRetry, backfillPending, successesOn, formatDate,
} from '../lib/test/broadcast-scheduler.js'

/** 内存存储。 */
function makeStore() {
  const written = new Map()
  let pending = []
  return {
    written,
    get pending() { return pending },
    write: (date, filename, content) => { written.set(filename, content); return filename },
    markPending: (date, reason) => { pending.push({ date, reason }) },
    listPending: () => pending.map(p => p.date),
    clearPending: (date) => { pending = pending.filter(p => p.date !== date) },
  }
}

const input = {
  date: '2026年11月30日',
  updates: [{ name: 'pkg', from: '1.0.0', to: '1.1.0', result: 'succeeded', finishedAt: '2026-11-30T10:00:00Z' }],
  total: 25,
  generatedAt: '23:10',
  modelLabel: 'm',
}

test('首次成功即写入，不重试', async () => {
  const store = makeStore()
  let calls = 0
  const llm = { complete: async () => { calls += 1; return '# 播报\n正文' } }
  const out = await generateWithRetry(llm, store, input)
  assert.equal(out.ok, true)
  assert.equal(out.attempts, 1)
  assert.equal(calls, 1)
  assert.equal(store.written.has('2026年11月30日-插件更新播报.md'), true)
})

test('首次失败后重试成功', async () => {
  const store = makeStore()
  let calls = 0
  const llm = { complete: async () => {
    calls += 1
    if (calls === 1) throw new Error('模型超时')
    return '正文'
  } }
  const out = await generateWithRetry(llm, store, input)
  assert.equal(out.ok, true)
  assert.equal(out.attempts, 2)
})

test('全部失败时登记待补写', async () => {
  const store = makeStore()
  const llm = { complete: async () => { throw new Error('配额用尽') } }
  const out = await generateWithRetry(llm, store, input, 1)
  assert.equal(out.ok, false)
  assert.match(out.reason, /配额/)
  assert.deepEqual(store.listPending(), ['2026年11月30日'])
})

test('模型返回空内容视为失败', async () => {
  const store = makeStore()
  const llm = { complete: async () => '   ' }
  const out = await generateWithRetry(llm, store, input, 0)
  assert.equal(out.ok, false)
  assert.match(out.reason, /空内容/)
})

test('补写待处理的播报并清除标记', async () => {
  const store = makeStore()
  store.markPending('2026年11月29日', '上次失败')
  const llm = { complete: async () => '补写正文' }
  const results = await backfillPending(llm, store, (date) => ({ ...input, date, updates: [] }))
  assert.equal(results[0].ok, true)
  assert.deepEqual(store.listPending(), [])
})

test('只挑当天成功更新的记录', () => {
  const outcomes = [
    { name: 'a', from: '1', to: '2', result: 'succeeded', finishedAt: '2026-11-30T10:00:00Z' },
    { name: 'b', from: '1', to: '2', result: 'failed', finishedAt: '2026-11-30T11:00:00Z' },
    { name: 'c', from: '1', to: '2', result: 'succeeded', finishedAt: '2026-11-29T10:00:00Z' },
  ]
  const list = successesOn(outcomes, '2026年11月30日')
  assert.deepEqual(list.map(o => o.name), ['a'])
})

test('日期格式化不带前导零', () => {
  assert.equal(formatDate(new Date(2026, 10, 30)), '2026年11月30日')
  assert.equal(formatDate(new Date(2026, 0, 5)), '2026年1月5日')
})
