/** 保留期清理的单元测试：边界、非法日期与顺序。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pruneHistory } from '../lib/test/history-prune.js'

const now = new Date('2026-12-01T12:00:00.000Z')

test('保留期内按原顺序保留，超期删除', () => {
  const entries = [
    { id: 'a', finishedAt: '2026-12-01T10:00:00.000Z' },
    { id: 'b', finishedAt: '2026-11-20T10:00:00.000Z' },
    { id: 'c', finishedAt: '2026-11-17T11:59:59.000Z' },
    { id: 'd', finishedAt: '2026-11-17T12:00:00.000Z' },
  ]
  assert.deepEqual(pruneHistory(entries, now, 14).map(e => e.id), ['a', 'b', 'd'])
})

test('恰好等于截止时间算保留期内', () => {
  const entry = { finishedAt: '2026-11-17T12:00:00.000Z' }
  assert.deepEqual(pruneHistory([entry], now, 14), [entry])
})

test('时间无法解析的记录按删除处理', () => {
  const entries = [
    { id: 'bad1', finishedAt: '' },
    { id: 'bad2', finishedAt: 'not-a-date' },
    { id: 'good', finishedAt: '2026-11-30T00:00:00.000Z' },
  ]
  assert.deepEqual(pruneHistory(entries, now, 14).map(e => e.id), ['good'])
})

test('空列表与更长的保留期', () => {
  assert.deepEqual(pruneHistory([], now, 14), [])
  const entry = { finishedAt: '2026-11-10T00:00:00.000Z' }
  assert.deepEqual(pruneHistory([entry], now, 14), [])
  assert.deepEqual(pruneHistory([entry], now, 30), [entry])
})
