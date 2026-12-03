/**
 * 插件稳定性画像与脱敏综合诊断包测试（src/shared/stability.ts）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LOW_STABILITY_FAIL_THRESHOLD,
  LOW_STABILITY_ROLLBACK_THRESHOLD,
  STABILITY_WINDOW_DAYS,
  computePluginStability,
} from '../lib/test/shared/stability.js'
import { buildDiagnosticsMarkdown } from '../lib/test/shared/diagnostics-export.js'

const NOW = new Date('2026-12-03T12:00:00.000Z')

function entry(overrides = {}) {
  return {
    name: 'pkg-a',
    from: '1.0.0',
    to: '1.1.0',
    result: 'succeeded',
    trigger: 'auto',
    status: 'succeeded',
    finishedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  }
}

test('computePluginStability：导出常量、30 天窗口过滤、排除 skipped/deferred、restart-resume 正常计入', () => {
  assert.equal(STABILITY_WINDOW_DAYS, 30)
  assert.equal(LOW_STABILITY_FAIL_THRESHOLD, 3)
  assert.equal(LOW_STABILITY_ROLLBACK_THRESHOLD, 1)

  const entries = [
    // 超出 30 天（31 天前）不应计入
    entry({ name: 'pkg-old', result: 'failed', status: 'permanent', finishedAt: '2026-11-02T11:59:59.000Z' }),
    // 未来时间不应计入
    entry({ name: 'pkg-future', result: 'failed', status: 'permanent', finishedAt: '2026-12-03T12:00:01.000Z' }),
    // 边界：恰好 30 天前应计入
    entry({ name: 'pkg-a', result: 'succeeded', finishedAt: '2026-11-03T12:00:00.000Z' }),
    // restart-resume 成功与失败均正常计入
    entry({ name: 'pkg-a', result: 'succeeded', trigger: 'restart-resume', finishedAt: '2026-11-20T10:00:00.000Z' }),
    entry({ name: 'pkg-a', result: 'failed', trigger: 'restart-resume', status: 'retryable', finishedAt: '2026-11-25T10:00:00.000Z' }),
    // skipped 与 deferred 不计入有效更新次数与成功率分母
    entry({ name: 'pkg-a', result: 'skipped', status: 'skipped', finishedAt: '2026-11-26T10:00:00.000Z' }),
    entry({ name: 'pkg-a', result: 'deferred', status: 'deferred', finishedAt: '2026-11-27T10:00:00.000Z' }),
    // 仅有 skipped/deferred 的插件不进入有效统计行
    entry({ name: 'pkg-only-skip', result: 'skipped', status: 'skipped', finishedAt: '2026-12-01T10:00:00.000Z' }),
  ]

  const result = computePluginStability(entries, {}, NOW)
  assert.equal(result.length, 1)
  assert.deepEqual(result[0], {
    name: 'pkg-a',
    effectiveUpdates: 3,
    succeededCount: 2,
    failedCount: 1,
    rollbackCount: 0,
    successRate: 67,
    lastIncidentAt: '2026-11-25T10:00:00.000Z',
    isLowStability: false,
    suggestionVisible: false,
  })
})

test('computePluginStability：回退记录计入 rollbackCount 不计作正常成功，且参与 lastIncidentAt 与阈值判定', () => {
  const entries = [
    entry({ name: 'pkg-rb', result: 'succeeded', finishedAt: '2026-11-28T08:00:00.000Z' }),
    entry({
      name: 'pkg-rb',
      from: '1.1.0',
      to: '1.0.0',
      result: 'succeeded',
      trigger: 'manual',
      note: '回退到 1.0.0',
      finishedAt: '2026-12-02T09:00:00.000Z',
    }),
    // 仅有回退记录时 effectiveUpdates=0，successRate=null，但仍触发低稳定性
    entry({
      name: 'pkg-rb-only',
      from: '2.0.0',
      to: '1.9.0',
      result: 'succeeded',
      trigger: 'manual',
      note: '回退到 1.9.0',
      finishedAt: '2026-12-02T10:00:00.000Z',
    }),
  ]

  const result = computePluginStability(entries, {}, NOW)
  const rb = result.find(item => item.name === 'pkg-rb')
  const rbOnly = result.find(item => item.name === 'pkg-rb-only')

  assert.deepEqual(rb, {
    name: 'pkg-rb',
    effectiveUpdates: 1,
    succeededCount: 1,
    failedCount: 0,
    rollbackCount: 1,
    successRate: 100,
    lastIncidentAt: '2026-12-02T09:00:00.000Z',
    isLowStability: true,
    suggestionVisible: true,
  })
  assert.deepEqual(rbOnly, {
    name: 'pkg-rb-only',
    effectiveUpdates: 0,
    succeededCount: 0,
    failedCount: 0,
    rollbackCount: 1,
    successRate: null,
    lastIncidentAt: '2026-12-02T10:00:00.000Z',
    isLowStability: true,
    suggestionVisible: true,
  })
})

test('computePluginStability：失败阈值、忽略复现、manualOnly 抑制与排序规则', () => {
  const entries = [
    // pkg-fail-3: 3 次失败 -> 触发低稳定性且建议可见
    entry({ name: 'pkg-fail-3', result: 'failed', status: 'permanent', finishedAt: '2026-11-20T01:00:00.000Z' }),
    entry({ name: 'pkg-fail-3', result: 'failed', status: 'permanent', finishedAt: '2026-11-21T01:00:00.000Z' }),
    entry({ name: 'pkg-fail-3', result: 'failed', status: 'permanent', finishedAt: '2026-11-22T01:00:00.000Z' }),
    // pkg-dismissed: 3 次失败但已被忽略到最新异常时间 -> 建议隐藏
    entry({ name: 'pkg-dismissed', result: 'failed', status: 'permanent', finishedAt: '2026-11-20T01:00:00.000Z' }),
    entry({ name: 'pkg-dismissed', result: 'failed', status: 'permanent', finishedAt: '2026-11-21T01:00:00.000Z' }),
    entry({ name: 'pkg-dismissed', result: 'failed', status: 'permanent', finishedAt: '2026-11-22T01:00:00.000Z' }),
    // pkg-reemerged: 曾忽略到 11-22，但 12-01 又出现新失败 -> 建议重新浮现
    entry({ name: 'pkg-reemerged', result: 'failed', status: 'permanent', finishedAt: '2026-11-20T01:00:00.000Z' }),
    entry({ name: 'pkg-reemerged', result: 'failed', status: 'permanent', finishedAt: '2026-11-21T01:00:00.000Z' }),
    entry({ name: 'pkg-reemerged', result: 'failed', status: 'permanent', finishedAt: '2026-11-22T01:00:00.000Z' }),
    entry({ name: 'pkg-reemerged', result: 'failed', status: 'permanent', finishedAt: '2026-12-01T01:00:00.000Z' }),
    // pkg-manual: 4 次失败但已设 manualOnly -> 低稳定性仍为 true，但 suggestionVisible 为 false
    entry({ name: 'pkg-manual', result: 'failed', status: 'permanent', finishedAt: '2026-11-20T01:00:00.000Z' }),
    entry({ name: 'pkg-manual', result: 'failed', status: 'permanent', finishedAt: '2026-11-21T01:00:00.000Z' }),
    entry({ name: 'pkg-manual', result: 'failed', status: 'permanent', finishedAt: '2026-11-22T01:00:00.000Z' }),
    entry({ name: 'pkg-manual', result: 'failed', status: 'permanent', finishedAt: '2026-11-23T01:00:00.000Z' }),
    // pkg-healthy: 1 次成功
    entry({ name: 'pkg-healthy', result: 'succeeded', finishedAt: '2026-12-01T01:00:00.000Z' }),
  ]

  const policies = {
    'pkg-dismissed': { stabilityDismissedAt: '2026-11-22T01:00:00.000Z' },
    'pkg-reemerged': { stabilityDismissedAt: '2026-11-22T01:00:00.000Z' },
    'pkg-manual': { manualOnly: true },
  }

  const result = computePluginStability(entries, policies, NOW)
  assert.deepEqual(
    result.map(item => [item.name, item.isLowStability, item.suggestionVisible]),
    [
      // suggestionVisible=true 优先，按异常总数降序：pkg-reemerged(4) > pkg-fail-3(3)
      ['pkg-reemerged', true, true],
      ['pkg-fail-3', true, true],
      // 其次 isLowStability=true：pkg-manual(4) > pkg-dismissed(3)
      ['pkg-manual', true, false],
      ['pkg-dismissed', true, false],
      // 最后健康插件
      ['pkg-healthy', false, false],
    ],
  )
})

test('buildDiagnosticsMarkdown：包含完整六大区块并对配置、策略、历史与运行日志全文脱敏', () => {
  const exportedAt = new Date('2026-12-03T12:34:00.000Z')
  const history = [
    entry({
      name: 'pkg-flaky',
      from: '1.0.0',
      to: '1.1.0',
      result: 'failed',
      status: 'permanent',
      failure: { code: 'EPERM', message: 'EPERM: open C:\\Users\\Alice\\AppData\\Local\\dsh\\pkg-flaky' },
      finishedAt: '2026-12-02T09:00:00.000Z',
    }),
    entry({
      name: 'pkg-flaky',
      from: '1.1.0',
      to: '1.0.0',
      result: 'succeeded',
      trigger: 'manual',
      note: '回退到 1.0.0（路径 D:/Users/Bob/plugins）',
      finishedAt: '2026-12-02T10:00:00.000Z',
    }),
  ]
  const policies = {
    'pkg-flaky': { manualOnly: true, stabilityDismissedAt: '2026-12-02T10:00:00.000Z' },
    'pkg-skip': { skipVersion: '2.0.0', approvedMajorVersion: 3 },
  }
  const stability = computePluginStability(history, policies, exportedAt)
  const md = buildDiagnosticsMarkdown({
    config: {
      autoUpdate: true,
      preferDirect: false,
      checkIntervalSeconds: 60,
      activeWindow: '08:00-23:10',
      allowRestart: true,
      restartWhenIdleOnly: true,
      hideWindowOnRestart: true,
      autoRollback: true,
      notifyMode: 'banner',
      historyRetentionDays: 30,
    },
    policies,
    history,
    stability,
    logs: [
      '2026-12-02T09:00:00.000Z [ERROR] failed at C:\\Users\\Alice\\.dsh\\profiles\\desktop',
      '2026-12-02T10:00:00.000Z [INFO] home=/home/charlie/dsh',
    ],
    exportedAt,
  })

  // 六大核心结构区块完整存在
  assert.match(md, /导出时间/)
  assert.match(md, /全局配置摘要/)
  assert.match(md, /插件更新策略清单/)
  assert.match(md, /插件稳定性画像（近 30 天）/)
  assert.match(md, /最近更新记录摘要/)
  assert.match(md, /最近运行日志/)

  // 关键内容完整
  assert.match(md, /08:00-23:10/)
  assert.match(md, /pkg-flaky/)
  assert.match(md, /pkg-skip/)
  assert.match(md, /仅手动/)
  assert.match(md, /跳过版本 2\.0\.0/)
  assert.match(md, /稳定性偏低/)

  // 敏感用户名全部脱敏为 <USER>
  assert.doesNotMatch(md, /Alice/)
  assert.doesNotMatch(md, /Bob/)
  assert.doesNotMatch(md, /charlie/)
  assert.match(md, /C:\\Users\\<USER>\\AppData\\Local\\dsh\\pkg-flaky/)
  assert.match(md, /D:\/Users\/<USER>\/plugins/)
  assert.match(md, /\/home\/<USER>\/dsh/)
})

test('buildDiagnosticsMarkdown：空配置、空策略、空历史与空日志安全兜底', () => {
  const md = buildDiagnosticsMarkdown({
    config: null,
    policies: {},
    history: [],
    stability: [],
    logs: [],
    exportedAt: new Date('2026-12-03T12:00:00.000Z'),
  })

  assert.match(md, /未加载配置/)
  assert.match(md, /暂无自定义插件更新策略/)
  assert.match(md, /近 30 天内暂无有效更新统计/)
  assert.match(md, /暂无更新记录/)
  assert.match(md, /暂无运行日志/)
})

test('computePluginStability：异常自动回退（result=failed 且 note 含已自动回退）同时计入 failedCount 与 rollbackCount 并触发低稳定性', () => {
  const entries = [
    entry({
      name: 'pkg-auto-rb',
      from: '1.0.0',
      to: '1.1.0',
      result: 'failed',
      trigger: 'auto',
      status: 'permanent',
      note: '更新失败且插件损坏，已自动回退到 1.0.0',
      finishedAt: '2026-12-02T11:00:00.000Z',
    }),
  ]

  const result = computePluginStability(entries, {}, NOW)
  assert.deepEqual(result, [
    {
      name: 'pkg-auto-rb',
      effectiveUpdates: 1,
      succeededCount: 0,
      failedCount: 1,
      rollbackCount: 1,
      successRate: 0,
      lastIncidentAt: '2026-12-02T11:00:00.000Z',
      isLowStability: true,
      suggestionVisible: true,
    },
  ])
})
