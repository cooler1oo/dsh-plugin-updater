/** 可回退版本计算的测试：7 天窗口、去重与"至少一个入口"。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rollbackOptions, canRollbackEntry } from '../lib/test/domain/rollback.js'

const now = new Date('2026-12-01T12:00:00.000Z')

/** 一条成功记录，字段按需覆盖。 */
const entry = over => ({
  name: 'pkg', from: '1.0.0', to: '2.0.0', result: 'succeeded',
  finishedAt: '2026-11-30T12:00:00.000Z', trigger: 'auto', status: 'succeeded', ...over,
})

test('7 天内的成功记录按时间倒序，版本去重', () => {
  const entries = [
    entry({ from: '1.0.0', to: '2.0.0', finishedAt: '2026-11-28T00:00:00.000Z', operationId: 'op-1' }),
    entry({ from: '2.0.0', to: '3.0.0', finishedAt: '2026-11-30T00:00:00.000Z', operationId: 'op-2' }),
    entry({ from: '1.0.0', to: '4.0.0', finishedAt: '2026-11-29T00:00:00.000Z' }),
  ]
  const options = rollbackOptions(entries, 'pkg', now)
  assert.deepEqual(options.map(o => o.version), ['2.0.0', '1.0.0'])
  assert.equal(options[0].operationId, 'op-2')
  assert.equal(options[1].at, '2026-11-29T00:00:00.000Z')
  assert.equal(options[1].operationId, undefined)
})

test('7 天内没有记录时仍保留最近一次成功记录作为入口', () => {
  const entries = [
    entry({ from: '0.8.0', to: '0.9.0', finishedAt: '2026-10-01T00:00:00.000Z' }),
    entry({ from: '0.9.0', to: '1.0.0', finishedAt: '2026-10-20T00:00:00.000Z' }),
  ]
  const options = rollbackOptions(entries, 'pkg', now)
  assert.equal(options.length, 1)
  assert.equal(options[0].version, '0.9.0')
})

test('7 天内有记录时不返回更早的版本', () => {
  const entries = [
    entry({ from: '0.9.0', to: '1.0.0', finishedAt: '2026-10-20T00:00:00.000Z' }),
    entry({ from: '1.0.0', to: '1.1.0', finishedAt: '2026-11-29T00:00:00.000Z' }),
  ]
  assert.deepEqual(rollbackOptions(entries, 'pkg', now).map(o => o.version), ['1.0.0'])
})

test('忽略失败、跳过、空目标、已回退和其它插件的记录', () => {
  const entries = [
    entry({ result: 'failed', from: '1.5.0' }),
    entry({ result: 'skipped', from: '1.6.0' }),
    entry({ to: '', from: '1.7.0' }),
    entry({ from: '1.8.0', rolledBackAt: '2026-11-30T00:00:00.000Z' }),
    entry({ name: 'other', from: '1.9.0' }),
  ]
  assert.deepEqual(rollbackOptions(entries, 'pkg', now), [])
})

test('自定义窗口：20 天前的记录在 30 天窗口内、默认窗口外', () => {
  const entries = [entry({ from: '1.0.0', finishedAt: '2026-11-11T00:00:00.000Z' })]
  assert.deepEqual(rollbackOptions(entries, 'pkg', now, 30).map(o => o.version), ['1.0.0'])
  // 默认 7 天窗口外，但仍保留最近一次作为唯一入口。
  assert.deepEqual(rollbackOptions(entries, 'pkg', now).map(o => o.version), ['1.0.0'])
})

test('排除所有以「回退」开头的记录（含直装回退与改口后的回退记录）', () => {
  const entries = [
    entry({ from: '2.0.0', to: '1.0.0', note: '回退', finishedAt: '2026-12-01T10:00:00.000Z' }),
    entry({ from: '2.0.0', to: '1.0.0', note: '回退，重启 DSH 后生效', finishedAt: '2026-12-01T09:00:00.000Z' }),
    entry({ from: '2.0.0', to: '1.0.0', note: '回退，已生效', finishedAt: '2026-12-01T08:00:00.000Z' }),
  ]
  assert.deepEqual(rollbackOptions(entries, 'pkg', now), [])
})

test('canRollbackEntry 与 7 天窗口规则一致：仅对可回退成功记录返回 true', () => {
  const recent = entry({ from: '1.0.0', to: '1.1.0', finishedAt: '2026-11-30T12:00:00.000Z' })
  const expired = entry({ from: '0.9.0', to: '1.0.0', finishedAt: '2026-10-20T12:00:00.000Z' })
  const rollbackRec = entry({ from: '1.1.0', to: '1.0.0', note: '回退，重启 DSH 后生效', finishedAt: '2026-12-01T00:00:00.000Z' })
  const rolledBack = entry({ from: '1.1.0', to: '1.2.0', rolledBackAt: '2026-12-01T01:00:00.000Z', finishedAt: '2026-11-30T15:00:00.000Z' })
  const entries = [rollbackRec, rolledBack, recent, expired]

  assert.equal(canRollbackEntry(entries, recent, now), true)
  assert.equal(canRollbackEntry(entries, expired, now), false)
  assert.equal(canRollbackEntry(entries, rollbackRec, now), false)
  assert.equal(canRollbackEntry(entries, rolledBack, now), false)

  // 7 天内无记录时，只对最近一次成功记录返回 true
  const oldLatest = entry({ from: '0.9.0', to: '1.0.0', finishedAt: '2026-10-20T12:00:00.000Z' })
  const older = entry({ from: '0.8.0', to: '0.9.0', finishedAt: '2026-10-01T12:00:00.000Z' })
  const onlyOld = [older, oldLatest]
  assert.equal(canRollbackEntry(onlyOld, oldLatest, now), true)
  assert.equal(canRollbackEntry(onlyOld, older, now), false)
})
