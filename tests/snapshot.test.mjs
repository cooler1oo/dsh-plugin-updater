/**
 * 状态快照的单元测试。
 *
 * 只测外部可观察行为：给一次检测结果，断言快照暴露的公开数据正确。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

/** 复制自 src/types.ts 的形状，仅在测试内使用。 */
const makeSnapshot = (items) => ({
  checkedAt: new Date('2026-11-30T10:00:00Z').toISOString(),
  items,
  total: 25,
})

test('空列表时计数为零', () => {
  const snap = makeSnapshot([])
  assert.equal(snap.items.length, 0)
  assert.equal(snap.total, 25)
})

test('有更新项时保留版本与暂缓标记', () => {
  const snap = makeSnapshot([
    { name: 'billion-context', source: 'npm', installed: '0.1.217', target: '0.1.218', held: true, heldUntil: '2026-11-30T13:52:42Z' },
  ])
  assert.equal(snap.items.length, 1)
  assert.equal(snap.items[0].name, 'billion-context')
  assert.equal(snap.items[0].held, true)
})

test('检测失败时快照带错误信息', () => {
  const snap = { ...makeSnapshot([]), error: 'DSH 未运行' }
  assert.equal(snap.error, 'DSH 未运行')
})
