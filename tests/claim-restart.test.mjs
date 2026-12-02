/**
 * 认领「已装好但没重启生效」的旧记录。
 *
 * 用户实机里 11:56 / 12:02 两条成功记录一直显示「重启 DSH 后生效」，
 * 但旧代码根本没登记重启待办。这里验证认领条件，避免再出现「永远等不到重启」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RESTART_NOTE, claimRestartPending } from '../lib/test/domain/history.js'

/** 造一条直装成功的记录。 */
function entry(overrides = {}) {
  return {
    name: 'pkg', from: '1.0.0', to: '2.0.0', result: 'succeeded',
    status: 'restart-required', needsRestart: true, trigger: 'auto',
    note: '已覆盖安装，' + RESTART_NOTE,
    finishedAt: '2026-12-02T04:00:00.000Z',
    ...overrides,
  }
}

const BOOT = '2026-12-02T03:00:00.000Z'

test('本进程启动后才写的记录会被认领', () => {
  assert.deepEqual(claimRestartPending([entry()], BOOT), { name: 'pkg', target: '2.0.0' })
})

test('早于本次启动、已生效、回退过的记录都不认领', () => {
  assert.equal(claimRestartPending([entry({ finishedAt: '2026-12-02T02:00:00.000Z' })], BOOT), null)
  assert.equal(claimRestartPending([entry({ note: '已覆盖安装，已生效', needsRestart: false })], BOOT), null)
  assert.equal(claimRestartPending([entry({ rolledBackAt: '2026-12-02T05:00:00.000Z' })], BOOT), null)
  assert.equal(claimRestartPending([entry({ result: 'failed' })], BOOT), null)
})

test('多条待认领时取最新的一条', () => {
  const older = entry({ name: 'old', to: '1.2.0' })
  const newer = entry({ name: 'new', to: '3.0.0', finishedAt: '2026-12-02T04:10:00.000Z' })
  assert.deepEqual(claimRestartPending([older, newer], BOOT), { name: 'new', target: '3.0.0' })
})

test('启动时间不可解析时保守地不认领', () => {
  assert.equal(claimRestartPending([entry()], 'not-a-date'), null)
})
