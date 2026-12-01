/** 播报"未读才推送"的判定。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

/**
 * 判定是否应推送播报。
 * 规则：当天有播报、且该日期不在已读集合里。
 */
function shouldPush(broadcastDate, readDates) {
  if (broadcastDate === null) return false
  return !readDates.includes(broadcastDate)
}

test('有未读播报时推送', () => {
  assert.equal(shouldPush('2026年11月30日', []), true)
})

test('已读后不再推送', () => {
  assert.equal(shouldPush('2026年11月30日', ['2026年11月30日']), false)
})

test('没有播报时不推送', () => {
  assert.equal(shouldPush(null, []), false)
})

test('只对当天去重，历史日期不影响', () => {
  assert.equal(shouldPush('2026年11月30日', ['2026年11月29日']), true)
})
