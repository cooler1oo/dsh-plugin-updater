/** 共享契约层（src/shared/*）行为测试与架构合规校验。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CONFIG_FIELDS, DEFAULT_CONFIG, inActiveWindow, normalizeConfig } from '../lib/test/shared/config.js'
import { describeFailure, UNKNOWN_FAILURE_MESSAGE } from '../lib/test/shared/failure-messages.js'
import { pendingView, restartView } from '../lib/test/shared/views.js'
import { checkArchitecture } from '../scripts/check-arch.mjs'

test('src/shared/config 导出纯配置规格、默认值、归一化与活动时段判定', () => {
  assert.equal(Object.keys(CONFIG_FIELDS).length, 10)
  assert.equal(DEFAULT_CONFIG.historyRetentionDays, 14)
  assert.equal(normalizeConfig({ checkIntervalSeconds: 5 }).checkIntervalSeconds, 10)
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 11, 2, 12, 0)), true)
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 11, 2, 2, 0)), false)
})

test('src/shared/failure-messages 零外部依赖准确映射中文失败短语', () => {
  assert.equal(describeFailure(undefined), UNKNOWN_FAILURE_MESSAGE)
  assert.match(describeFailure({ code: 'bundle-in-use' }), /重启 DSH/)
  assert.match(describeFailure({ code: 'HTTP_503' }), /HTTP 503/)
  assert.match(describeFailure({ code: 'PENDING_TIMEOUT' }), /排队超时/)
})

test('src/shared/views 纯展示投影：pendingView 与 restartView', () => {
  assert.equal(pendingView(null), null)
  assert.deepEqual(
    pendingView({
      phase: 'pending',
      packageName: 'alpha',
      target: '2.0.0',
      source: 'drain',
      since: '2026-12-02T00:00:00.000Z',
      operationId: 'op-1',
      note: '排队中',
      attempts: 0,
      updatedAt: '2026-12-02T00:00:00.000Z',
    }),
    {
      name: 'alpha',
      operationId: 'op-1',
      note: '排队中',
      since: '2026-12-02T00:00:00.000Z',
    },
  )

  assert.equal(restartView(null), null)
  assert.equal(
    restartView({
      phase: 'converged',
      packageName: 'alpha',
      target: '2.0.0',
      source: 'restart',
      since: '2026-12-02T00:00:00.000Z',
      attempts: 1,
      updatedAt: '2026-12-02T00:00:00.000Z',
    }),
    null,
  )

  assert.deepEqual(
    restartView({
      phase: 'failed',
      packageName: 'alpha',
      target: '2.0.0',
      source: 'restart',
      since: '2026-12-02T00:00:00.000Z',
      mode: 'manual',
      attempts: 2,
      updatedAt: '2026-12-02T00:01:00.000Z',
      failure: { code: 'E_FAIL', message: '拉起失败' },
    }),
    {
      name: 'alpha',
      target: '2.0.0',
      attempts: 2,
      phase: 'failed',
      mode: 'manual',
      items: [{ packageName: 'alpha', target: '2.0.0' }],
      failureMessage: '拉起失败',
    },
  )
})

test('src/shared/ 下全部文件零违规通过架构守卫', () => {
  const result = checkArchitecture(process.cwd())
  const sharedViolations = result.violations.filter(v => v.file.startsWith('src/shared/'))
  assert.deepEqual(sharedViolations, [])
})
