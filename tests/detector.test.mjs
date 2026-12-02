/**
 * 检测器的单元测试。
 *
 * 只测外部可观察行为：喂一份假的市场响应，断言解析出的可更新项对不对。
 * 被测代码由 `npm run build:test` 用 esbuild 预编译到 `lib/test/`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseNotifications } from '../lib/test/domain/detector.js'
import { detect } from '../lib/test/infra/market.js'

test('全部为最新时返回空列表', () => {
  const snap = parseNotifications({ updates: {
    a: { kind: 'npm', current: '1.0.0', latest: '1.0.0', updateAvailable: false },
  } })
  assert.equal(snap.items.length, 0)
  assert.equal(snap.total, 1)
})

test('有新版本时记为可更新', () => {
  const snap = parseNotifications({ updates: {
    a: { kind: 'npm', current: '1.0.0', latest: '1.1.0', updateAvailable: true },
  } })
  assert.equal(snap.items.length, 1)
  assert.equal(snap.items[0].target, '1.1.0')
  assert.equal(snap.items[0].held, false)
})

test('发布年龄暂缓的版本也计为可更新', () => {
  const snap = parseNotifications({ updates: {
    bc: { kind: 'npm', current: '0.1.217', latest: '0.1.218', updateAvailable: false,
          heldUpdate: { latest: '0.1.218', until: '2026-11-30T13:52:42Z' } },
  } })
  assert.equal(snap.items.length, 1)
  assert.equal(snap.items[0].held, true)
  assert.equal(snap.items[0].target, '0.1.218')
  assert.equal(snap.items[0].heldUntil, '2026-11-30T13:52:42Z')
})

test('compatibleVersion 优先级高于 latest', () => {
  const snap = parseNotifications({ updates: {
    a: { kind: 'npm', current: '1.0.0', latest: '2.0.0', compatibleVersion: '1.5.0' },
  } })
  assert.equal(snap.items[0].target, '1.5.0')
})

test('缺少 updates 字段时报错而不是崩溃', () => {
  const snap = parseNotifications({})
  assert.equal(snap.items.length, 0)
  assert.match(snap.error, /updates/)
})

test('字段缺失的条目被跳过', () => {
  const snap = parseNotifications({ updates: { broken: null, ok: { current: '1.0.0', latest: '1.0.1' } } })
  assert.equal(snap.items.length, 1)
  assert.equal(snap.total, 2)
})

test('结果按名称排序，便于稳定展示', () => {
  const snap = parseNotifications({ updates: {
    zeta: { current: '1.0.0', latest: '1.0.1' },
    alpha: { current: '2.0.0', latest: '2.0.1' },
  } })
  assert.deepEqual(snap.items.map(i => i.name), ['alpha', 'zeta'])
})

test('网络失败时 detect 返回带 error 的快照', async () => {
  const snap = await detect({
    fetchNotifications: async () => { throw new Error('连接被拒绝') },
    requestCheck: async () => {},
  })
  assert.equal(snap.items.length, 0)
  assert.match(snap.error, /连接被拒绝/)
})

test('主动检查失败不影响后续读取', async () => {
  const snap = await detect({
    fetchNotifications: async () => ({ updates: { a: { current: '1.0.0', latest: '1.0.1' } } }),
    requestCheck: async () => { throw new Error('超时') },
  })
  assert.equal(snap.items.length, 1)
  assert.equal(snap.error, undefined)
})
