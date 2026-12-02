/** 运行期状态 UpdaterState 的单元测试（调用生产代码）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UpdaterState } from '../lib/test/domain/state.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'

test('初始快照为空列表且计数为零', () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  assert.equal(state.snapshot.items.length, 0)
  assert.equal(state.snapshot.total, 0)
})

test('写入快照后保留版本与暂缓标记', () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({
    checkedAt: '2026-11-30T10:00:00.000Z',
    total: 25,
    items: [
      { name: 'billion-context', source: 'npm', installed: '0.1.217', target: '0.1.218', held: true, heldUntil: '2026-11-30T13:52:42Z' },
    ],
  })
  assert.equal(state.snapshot.items.length, 1)
  assert.equal(state.snapshot.items[0].name, 'billion-context')
  assert.equal(state.snapshot.items[0].held, true)
})

test('检测失败时快照带错误信息', () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({ checkedAt: '2026-11-30T10:00:00.000Z', items: [], total: 0, error: 'DSH 未运行' })
  assert.equal(state.snapshot.error, 'DSH 未运行')
})
