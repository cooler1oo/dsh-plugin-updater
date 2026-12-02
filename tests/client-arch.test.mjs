/** 前端分层架构合规与共享回退策略（src/shared/rollback-policy.ts）测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkArchitecture } from '../scripts/check-arch.mjs'
import {
  ROLLBACK_WINDOW_MS,
  canRollbackEntry,
  rollbackOptions,
} from '../lib/test/shared/rollback-policy.js'

const DAY_MS = 24 * 60 * 60 * 1000

/** 构造一条测试用历史记录。 */
function makeEntry(overrides = {}) {
  return {
    name: 'alpha',
    from: '1.0.0',
    to: '1.1.0',
    result: 'succeeded',
    status: 'succeeded',
    trigger: 'auto',
    finishedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

test('src/client/ 与 src/shared/rollback-policy.ts 零架构违规（零跨层、零循环、≤450行）', () => {
  const result = checkArchitecture(process.cwd())
  const relevant = result.violations.filter(
    v => v.file.startsWith('src/client/') || v.file === 'src/shared/rollback-policy.ts',
  )
  assert.deepEqual(relevant, [], JSON.stringify(relevant, null, 2))
})

test('ROLLBACK_WINDOW_MS 等于 7 天毫秒数', () => {
  assert.equal(ROLLBACK_WINDOW_MS, 7 * DAY_MS)
})

test('7 天窗口内多条成功记录按完成时间倒序返回并按 from 去重', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  const olderInWindow = makeEntry({
    from: '1.0.0',
    to: '1.1.0',
    finishedAt: '2026-11-26T00:00:00.000Z',
    operationId: 'op-1',
  })
  const newerInWindow = makeEntry({
    from: '1.1.0',
    to: '1.2.0',
    finishedAt: '2026-12-01T12:00:00.000Z',
    operationId: 'op-2',
  })
  const outsideWindow = makeEntry({
    from: '0.9.0',
    to: '1.0.0',
    finishedAt: '2026-11-20T00:00:00.000Z',
    operationId: 'op-0',
  })
  const duplicateFrom = makeEntry({
    from: '1.1.0',
    to: '1.2.1',
    finishedAt: '2026-11-28T00:00:00.000Z',
  })
  const otherPlugin = makeEntry({
    name: 'beta',
    from: '2.0.0',
    to: '2.1.0',
    finishedAt: '2026-12-02T00:00:00.000Z',
  })
  const entries = [outsideWindow, olderInWindow, duplicateFrom, newerInWindow, otherPlugin]

  const options = rollbackOptions(entries, 'alpha', now)
  assert.deepEqual(options, [
    { version: '1.1.0', at: '2026-12-01T12:00:00.000Z', operationId: 'op-2' },
    { version: '1.0.0', at: '2026-11-26T00:00:00.000Z', operationId: 'op-1' },
  ])
  assert.equal(canRollbackEntry(entries, newerInWindow, now), true)
  assert.equal(canRollbackEntry(entries, olderInWindow, now), true)
  assert.equal(canRollbackEntry(entries, outsideWindow, now), false)
})

test('7 天内无成功记录时兜底保留最近一次成功记录', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  const oldest = makeEntry({
    from: '0.8.0',
    to: '0.9.0',
    finishedAt: '2026-11-01T00:00:00.000Z',
  })
  const latestOld = makeEntry({
    from: '0.9.0',
    to: '1.0.0',
    finishedAt: '2026-11-15T00:00:00.000Z',
  })
  const entries = [oldest, latestOld]

  const options = rollbackOptions(entries, 'alpha', now)
  assert.deepEqual(options, [
    { version: '0.9.0', at: '2026-11-15T00:00:00.000Z' },
  ])
  assert.equal(canRollbackEntry(entries, latestOld, now), true)
  assert.equal(canRollbackEntry(entries, oldest, now), false)
})

test('排除回退操作自身记录、已回退记录与非成功记录', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  const rollbackSelf = makeEntry({
    from: '1.2.0',
    to: '1.1.0',
    note: '回退到 1.1.0',
    finishedAt: '2026-12-02T01:00:00.000Z',
  })
  const alreadyRolledBack = makeEntry({
    from: '1.1.0',
    to: '1.2.0',
    rolledBackAt: '2026-12-02T01:00:00.000Z',
    rolledBackTo: '1.1.0',
    finishedAt: '2026-12-01T12:00:00.000Z',
  })
  const failedEntry = makeEntry({
    from: '1.1.0',
    to: '1.3.0',
    result: 'failed',
    status: 'permanent',
    finishedAt: '2026-12-02T02:00:00.000Z',
  })
  const validEarlier = makeEntry({
    from: '1.0.0',
    to: '1.1.0',
    finishedAt: '2026-11-30T00:00:00.000Z',
  })
  const entries = [rollbackSelf, alreadyRolledBack, failedEntry, validEarlier]

  const options = rollbackOptions(entries, 'alpha', now)
  assert.deepEqual(options, [
    { version: '1.0.0', at: '2026-11-30T00:00:00.000Z' },
  ])
  assert.equal(canRollbackEntry(entries, rollbackSelf, now), false)
  assert.equal(canRollbackEntry(entries, alreadyRolledBack, now), false)
  assert.equal(canRollbackEntry(entries, failedEntry, now), false)
  assert.equal(canRollbackEntry(entries, validEarlier, now), true)
})
