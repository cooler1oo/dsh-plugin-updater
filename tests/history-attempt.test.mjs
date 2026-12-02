import assert from 'node:assert/strict'
import test from 'node:test'
import { lastAttemptAt } from '../lib/test/domain/history.js'

/** 造一条最小历史记录。 */
function entry(name, to, finishedAt) {
  return { name, from: '1.0.0', to, result: 'failed', finishedAt, trigger: 'auto', status: 'permanent' }
}

test('同一版本试过就返回最近一次时间', () => {
  const entries = [
    entry('a', '2.0.0', '2026-12-01T12:00:00.000Z'),
    entry('a', '2.0.0', '2026-12-01T11:00:00.000Z'),
    entry('b', '2.0.0', '2026-12-01T13:00:00.000Z'),
  ]
  assert.equal(lastAttemptAt(entries, 'a', '2.0.0'), Date.parse('2026-12-01T12:00:00.000Z'))
})

test('没试过或换目标版本返回 null', () => {
  const entries = [entry('a', '2.0.0', '2026-12-01T12:00:00.000Z')]
  assert.equal(lastAttemptAt(entries, 'a', '2.0.1'), null)
  assert.equal(lastAttemptAt(entries, 'c', '2.0.0'), null)
})
