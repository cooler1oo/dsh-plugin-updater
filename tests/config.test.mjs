/** 配置默认值与活动时段判定的测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inActiveWindow } from '../lib/test/window.js'

test('活动时段内返回 true', () => {
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 12, 0)), true)
})

test('时段外返回 false', () => {
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 3, 0)), false)
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 23, 30)), false)
})

test('边界：开始时刻算在内，结束时刻不算', () => {
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 8, 0)), true)
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 23, 10)), false)
})

test('跨午夜时段正确处理', () => {
  assert.equal(inActiveWindow('22:00-06:00', new Date(2026, 10, 30, 23, 0)), true)
  assert.equal(inActiveWindow('22:00-06:00', new Date(2026, 10, 30, 3, 0)), true)
  assert.equal(inActiveWindow('22:00-06:00', new Date(2026, 10, 30, 12, 0)), false)
})

test('格式非法时按全天放行，避免误停', () => {
  assert.equal(inActiveWindow('乱写', new Date(2026, 10, 30, 3, 0)), true)
})
