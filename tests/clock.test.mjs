/** 播报到点判定测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reachedBroadcastTime } from '../lib/test/clock.js'

test('到点后返回 true', () => {
  assert.equal(reachedBroadcastTime('23:10', new Date(2026, 10, 30, 23, 10)), true)
  assert.equal(reachedBroadcastTime('23:10', new Date(2026, 10, 30, 23, 45)), true)
})

test('未到点返回 false', () => {
  assert.equal(reachedBroadcastTime('23:10', new Date(2026, 10, 30, 22, 0)), false)
})

test('格式非法时返回 false，避免启动即生成', () => {
  assert.equal(reachedBroadcastTime('乱写', new Date(2026, 10, 30, 23, 59)), false)
  assert.equal(reachedBroadcastTime('', new Date(2026, 10, 30, 23, 59)), false)
})

test('支持不补零的时刻', () => {
  assert.equal(reachedBroadcastTime('8:00', new Date(2026, 10, 30, 9, 0)), true)
})
