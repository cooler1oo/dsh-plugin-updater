/** 播报"未读才推送"与已读落盘的单元测试（调用生产代码）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  shouldPushBroadcast,
  markBroadcastRead,
  listReadBroadcastDates,
} from '../lib/test/broadcast-file.js'

function freshDir() {
  const dir = mkdtempSync(join(tmpdir(), 'upd-read-'))
  process.env.DSH_PLUGIN_DATA_DIR = dir
  return dir
}

test('有未读播报时推送', () => {
  assert.equal(shouldPushBroadcast('2026年11月30日', []), true)
})

test('已读后不再推送', () => {
  assert.equal(shouldPushBroadcast('2026年11月30日', ['2026年11月30日']), false)
})

test('没有播报时不推送', () => {
  assert.equal(shouldPushBroadcast(null, []), false)
})

test('只对当天去重，历史日期不影响', () => {
  assert.equal(shouldPushBroadcast('2026年11月30日', ['2026年11月29日']), true)
})

test('markBroadcastRead 持久化已读日期且去重', () => {
  freshDir()
  assert.deepEqual(listReadBroadcastDates(), [])
  markBroadcastRead('2026年12月1日')
  markBroadcastRead('2026年12月1日')
  assert.deepEqual(listReadBroadcastDates(), ['2026年12月1日'])
  assert.equal(shouldPushBroadcast('2026年12月1日', listReadBroadcastDates()), false)
})
