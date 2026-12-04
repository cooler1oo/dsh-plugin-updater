/**
 * M3-3（#71）三位一体内置推送提醒行为测试：
 * - 整秒归一化 bootStartedAt
 * - 告警汇总（健康异常 / 更新失败 / 等待手动重启）与失败消除边界（不被 skipped/deferred 提前消除，仅被更新的 succeeded 消除）
 * - 单键 localStorage 每启动最多弹 1 次
 * - 共享状态桥防竞态（shell.overlay vs createPortal 降级）、打开面板/勿扰隐去后本次会话锁定不回弹
 * - 全插件零 Windows 系统通知红线守卫
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALERT_STORAGE_KEY,
  findUnresolvedFailures,
  normalizeBootStartedAt,
  shouldShowAlertToast,
  summarizeAlerts,
} from '../lib/test/shared/alerts.js'
import { createAlertBridge } from '../lib/test/client/alert-bridge.js'

function makeMemoryStorage() {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
  }
}

test('normalizeBootStartedAt: 整秒归一化清零毫秒抖动', () => {
  assert.equal(normalizeBootStartedAt('2026-12-04T10:20:30.789Z'), '2026-12-04T10:20:30.000Z')
  assert.equal(normalizeBootStartedAt('2026-12-04T10:20:30.001Z'), '2026-12-04T10:20:30.000Z')
  assert.equal(normalizeBootStartedAt(Date.parse('2026-12-04T10:20:30.999Z')), '2026-12-04T10:20:30.000Z')
  assert.equal(normalizeBootStartedAt(null), '')
  assert.equal(normalizeBootStartedAt('invalid'), '')
})

test('findUnresolvedFailures: 失败告警仅被更新的终态 succeeded 消除，不被 skipped 或 deferred 提前消除', () => {
  const history = [
    // pkg-a: 失败后遇到 skipped 和 deferred -> 仍未解决！
    { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'failed', status: 'permanent', trigger: 'auto', finishedAt: '2026-12-04T08:00:00.000Z', failure: { code: 'E', message: '下载失败' } },
    { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'skipped', status: 'skipped', trigger: 'auto', finishedAt: '2026-12-04T08:05:00.000Z' },
    { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'deferred', status: 'deferred', trigger: 'auto', finishedAt: '2026-12-04T08:10:00.000Z' },

    // pkg-b: 失败后出现更新的终态 succeeded -> 已消除！
    { name: 'pkg-b', from: '1.0.0', to: '1.1.0', result: 'failed', status: 'retryable', trigger: 'auto', finishedAt: '2026-12-04T07:00:00.000Z', failure: { code: 'E', message: '超时' } },
    { name: 'pkg-b', from: '1.0.0', to: '1.1.0', result: 'succeeded', status: 'succeeded', trigger: 'auto', finishedAt: '2026-12-04T07:30:00.000Z' },

    // pkg-c: 先成功，后来又失败 -> 未解决！
    { name: 'pkg-c', from: '1.0.0', to: '1.1.0', result: 'succeeded', status: 'succeeded', trigger: 'auto', finishedAt: '2026-12-04T06:00:00.000Z' },
    { name: 'pkg-c', from: '1.1.0', to: '1.2.0', result: 'failed', status: 'permanent', trigger: 'manual', finishedAt: '2026-12-04T09:00:00.000Z', failure: { code: 'E', message: '校验失败' } },
  ]

  const unresolved = findUnresolvedFailures(history)
  assert.deepEqual(unresolved.map((e) => e.name), ['pkg-c', 'pkg-a'])
})

test('summarizeAlerts: 按优先级汇总健康异常、更新失败与等待手动重启', () => {
  const summary = summarizeAlerts({
    health: {
      checkedAt: '2026-12-04T10:00:00.000Z',
      ok: false,
      scannedCount: 3,
      issues: [{ kind: 'broken-package', name: 'pkg-x', message: '目录残缺', fixable: true, fixHint: '重装' }],
    },
    history: [
      { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'failed', status: 'permanent', trigger: 'auto', finishedAt: '2026-12-04T09:00:00.000Z', failure: { code: 'E', message: '网络超时' } },
    ],
    restart: {
      name: 'pkg-b',
      target: '2.0.0',
      attempts: 0,
      phase: 'pending',
      mode: 'manual',
      items: [{ packageName: 'pkg-b', target: '2.0.0' }],
    },
    allowRestart: true,
  })

  assert.equal(summary.hasAlerts, true)
  assert.deepEqual(summary.items.map((i) => i.kind), ['health', 'update-failed', 'manual-restart'])
  assert.equal(summary.totalCount, 3)

  // 自动重启待办且允许自动重启时，不记为「等待手动重启」告警
  const autoOnly = summarizeAlerts({
    health: { checkedAt: '2026-12-04T10:00:00.000Z', ok: true, scannedCount: 2, issues: [] },
    history: [],
    restart: {
      name: 'pkg-b',
      target: '2.0.0',
      attempts: 0,
      phase: 'pending',
      mode: 'auto',
      items: [{ packageName: 'pkg-b', target: '2.0.0' }],
    },
    allowRestart: true,
  })
  assert.equal(autoOnly.hasAlerts, false)
})

test('createAlertBridge: 单键 localStorage 每启动最多弹 1 次、防毫秒抖动与重启后再次弹出', () => {
  const storage = makeMemoryStorage()
  const baseStatus = {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    history: [
      { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'failed', status: 'permanent', trigger: 'auto', finishedAt: '2026-12-04T09:00:00.000Z', failure: { code: 'E', message: '失败' } },
    ],
    bootStartedAt: '2026-12-04T10:00:00.123Z',
    snoozeUntil: null,
  }

  const b1 = createAlertBridge({ storage })
  b1.onStatus(baseStatus)
  assert.equal(b1.getSnapshot().toastVisible, true)
  assert.equal(b1.getSnapshot().shownForBoot, '2026-12-04T10:00:00.000Z')
  assert.equal(storage.map.size, 1)
  assert.equal(storage.getItem(ALERT_STORAGE_KEY), '2026-12-04T10:00:00.000Z')

  // 关闭悬浮卡后：悬浮卡隐藏，但 hasAlerts 保持 true（侧栏红点与面板顶部告警卡继续显示）
  b1.dismissToast()
  assert.equal(b1.getSnapshot().toastVisible, false)
  assert.equal(b1.getSnapshot().summary.hasAlerts, true)

  // 同一次启动周期（即使毫秒抖动不同）即使新建 bridge 也不会再次弹窗
  const b2 = createAlertBridge({ storage })
  b2.onStatus({ ...baseStatus, bootStartedAt: '2026-12-04T10:00:00.987Z' })
  assert.equal(b2.getSnapshot().toastVisible, false)
  assert.equal(b2.getSnapshot().summary.hasAlerts, true)

  // 新一次 DSH 启动（bootStartedAt 跨秒变化）：允许再次弹出 1 次
  const b3 = createAlertBridge({ storage })
  b3.onStatus({ ...baseStatus, bootStartedAt: '2026-12-04T11:00:00.456Z' })
  assert.equal(b3.getSnapshot().toastVisible, true)
  assert.equal(storage.map.size, 1, 'localStorage 必须只保留单个去重键')
  assert.equal(storage.getItem(ALERT_STORAGE_KEY), '2026-12-04T11:00:00.000Z')
})

test('createAlertBridge: 打开面板或开启临时勿扰使悬浮卡隐去后，本次会话锁定不再回弹', () => {
  const alertStatus = {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    history: [
      { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'failed', status: 'permanent', trigger: 'auto', finishedAt: '2026-12-04T09:00:00.000Z', failure: { code: 'E', message: '失败' } },
    ],
    bootStartedAt: '2026-12-04T10:00:00.000Z',
    snoozeUntil: null,
  }

  // 场景 A：打开面板使悬浮卡隐去，关闭面板后绝不回弹
  const bPanel = createAlertBridge({ storage: makeMemoryStorage() })
  bPanel.onStatus(alertStatus)
  assert.equal(bPanel.getSnapshot().toastVisible, true)
  bPanel.setPanelOpen(true)
  assert.equal(bPanel.getSnapshot().toastVisible, false)
  assert.equal(bPanel.getSnapshot().suppressedForSession, true)
  bPanel.setPanelOpen(false)
  bPanel.onStatus({ ...alertStatus, bootStartedAt: '2026-12-04T10:05:00.000Z' })
  assert.equal(bPanel.getSnapshot().toastVisible, false, '打开面板隐去后本次会话锁定不回弹')

  // 场景 B：开启临时勿扰使悬浮卡隐去，解除勿扰后绝不回弹
  const nowMs = Date.parse('2026-12-04T10:00:00.000Z')
  const bSnooze = createAlertBridge({ storage: makeMemoryStorage(), now: () => nowMs })
  bSnooze.onStatus(alertStatus, nowMs)
  assert.equal(bSnooze.getSnapshot().toastVisible, true)
  bSnooze.onStatus({ ...alertStatus, snoozeUntil: '2026-12-04T12:00:00.000Z' }, nowMs)
  assert.equal(bSnooze.getSnapshot().toastVisible, false)
  assert.equal(bSnooze.getSnapshot().suppressedForSession, true)
  // 解除勿扰后仍保持本次会话锁定不回弹
  bSnooze.onStatus({ ...alertStatus, snoozeUntil: null, bootStartedAt: '2026-12-04T10:10:00.000Z' }, nowMs)
  assert.equal(bSnooze.getSnapshot().toastVisible, false)

  // 场景 C：shell.overlay 挂载状态由共享桥统一托管
  bSnooze.setOverlayMounted(true)
  assert.equal(bSnooze.getSnapshot().overlayMounted, true)
  bSnooze.setOverlayMounted(false)
  assert.equal(bSnooze.getSnapshot().overlayMounted, false)
})

test('shouldShowAlertToast: 静默模式不弹窗', () => {
  assert.equal(shouldShowAlertToast({
    hasAlerts: true,
    bootStartedAt: '2026-12-04T10:00:00.000Z',
    lastPushedBoot: null,
    shownForBoot: null,
    panelOpen: false,
    suppressedForSession: false,
    snoozeUntil: null,
    notifyMode: 'silent',
  }), false)
})

test('ADR-0005 红线守卫: 全插件源码零 Windows 系统级通知调用', () => {
  const srcRoot = fileURLToPath(new URL('../src', import.meta.url))
  const forbidden = [
    /\bnew\s+Notification\s*\(/,
    /\bNotification\.requestPermission\b/,
    /ToastNotificationManager/i,
    /ShowBalloonTip/i,
    /node-notifier/i,
  ]

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
        const content = readFileSync(full, 'utf8')
        for (const re of forbidden) {
          assert.equal(re.test(content), false, `禁止在 ${full} 中调用系统级通知 (${re})`)
        }
      }
    }
  }
  walk(srcRoot)
})

test('findUnresolvedFailures: 排除 restart-required 消除双告警，并稳健处理同毫秒与非法 finishedAt 时间戳', () => {
  const sameMs = '2026-12-04T10:00:00.500Z'
  const history = [
    // 1. restart-required 失败应由重启告警承载，不进入未解决更新失败列表
    {
      name: 'pkg-restart',
      from: '1.0.0',
      to: '1.1.0',
      result: 'failed',
      status: 'restart-required',
      trigger: 'manual',
      finishedAt: '2026-12-04T10:05:00.000Z',
      failure: { code: 'BUNDLE_IN_USE', message: '文件被占用，需重启 DSH' },
    },
    // 2. 同毫秒且按 HistoryRepository 倒序（新记录在前）：succeeded 在前应消除同毫秒 failed
    {
      name: 'pkg-same-resolved',
      from: '1.0.0',
      to: '1.1.0',
      result: 'succeeded',
      status: 'succeeded',
      trigger: 'restart-resume',
      finishedAt: sameMs,
    },
    {
      name: 'pkg-same-resolved',
      from: '1.0.0',
      to: '1.1.0',
      result: 'failed',
      status: 'permanent',
      trigger: 'auto',
      finishedAt: sameMs,
      failure: { code: 'E', message: '旧失败' },
    },
    // 3. 同毫秒且按倒序：failed 在前、succeeded 在后 -> 仍未解决
    {
      name: 'pkg-same-failed',
      from: '1.0.0',
      to: '1.1.0',
      result: 'failed',
      status: 'permanent',
      trigger: 'auto',
      finishedAt: sameMs,
      failure: { code: 'E', message: '后发生的失败' },
    },
    {
      name: 'pkg-same-failed',
      from: '1.0.0',
      to: '1.1.0',
      result: 'succeeded',
      status: 'succeeded',
      trigger: 'auto',
      finishedAt: sameMs,
    },
    // 4. 非法 finishedAt 的失败记录不得被静默丢弃
    {
      name: 'pkg-bad-ts-fail',
      from: '1.0.0',
      to: '1.1.0',
      result: 'failed',
      status: 'permanent',
      trigger: 'auto',
      finishedAt: 'not-a-timestamp',
      failure: { code: 'E', message: '时间戳损坏的失败' },
    },
    // 5. 非法 finishedAt 的成功记录不得误消合法时间戳的失败记录
    {
      name: 'pkg-bad-ts-succ',
      from: '1.0.0',
      to: '1.1.0',
      result: 'succeeded',
      status: 'succeeded',
      trigger: 'auto',
      finishedAt: 'invalid-date',
    },
    {
      name: 'pkg-bad-ts-succ',
      from: '1.0.0',
      to: '1.1.0',
      result: 'failed',
      status: 'retryable',
      trigger: 'auto',
      finishedAt: '2026-12-04T09:30:00.000Z',
      failure: { code: 'E', message: '有效时间戳失败' },
    },
  ]

  const unresolved = findUnresolvedFailures(history)
  assert.deepEqual(
    unresolved.map((e) => e.name),
    ['pkg-same-failed', 'pkg-bad-ts-succ', 'pkg-bad-ts-fail'],
  )

  // 配合 manual restart 汇总时，restart-required 不再产生双告警
  const summary = summarizeAlerts({
    history: [history[0]],
    restart: {
      name: 'pkg-restart',
      target: '1.1.0',
      attempts: 0,
      phase: 'pending',
      mode: 'manual',
      items: [{ packageName: 'pkg-restart', target: '1.1.0' }],
    },
    allowRestart: true,
  })
  assert.deepEqual(summary.items.map((i) => i.kind), ['manual-restart'])
})

test('createAlertBridge: 边界 1 — 先开面板无告警，面板打开期间拉回告警，关面板后不回弹悬浮卡', () => {
  const storage = makeMemoryStorage()
  const emptyStatus = {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    health: { checkedAt: '2026-12-04T10:00:00.000Z', ok: true, scannedCount: 2, issues: [] },
    history: [],
    restart: null,
    bootStartedAt: '2026-12-04T10:00:00.000Z',
    snoozeUntil: null,
  }
  const alertStatus = {
    ...emptyStatus,
    history: [
      {
        name: 'pkg-a',
        from: '1.0.0',
        to: '1.1.0',
        result: 'failed',
        status: 'permanent',
        trigger: 'auto',
        finishedAt: '2026-12-04T10:01:00.000Z',
        failure: { code: 'E', message: '网络超时' },
      },
    ],
  }

  const bridge = createAlertBridge({ storage })
  // 1. 先打开面板（此时无告警）
  bridge.onStatus(emptyStatus)
  bridge.setPanelOpen(true)
  assert.equal(bridge.getSnapshot().panelOpen, true)
  assert.equal(bridge.getSnapshot().suppressedForSession, false)

  // 2. 面板打开期间拉回告警：面板顶部告警卡已展示，须置会话抑制锁且不弹悬浮卡
  bridge.onStatus(alertStatus)
  assert.equal(bridge.getSnapshot().summary.hasAlerts, true)
  assert.equal(bridge.getSnapshot().toastVisible, false)
  assert.equal(bridge.getSnapshot().suppressedForSession, true)

  // 3. 关闭面板后再收到轮询状态：悬浮卡绝不回弹，但侧栏红点（hasAlerts）保持
  bridge.setPanelOpen(false)
  bridge.onStatus(alertStatus)
  assert.equal(bridge.getSnapshot().toastVisible, false, '面板内已看过告警，关面板后不得回弹悬浮卡')
  assert.equal(bridge.getSnapshot().summary.hasAlerts, true)
})

test('createAlertBridge: 边界 2 — 开机已在持久化勿扰期不提前置会话锁，到期或手动解除后恢复弹出 1 次并写单键 localStorage', () => {
  const alertBase = {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    health: { checkedAt: '2026-12-04T10:00:00.000Z', ok: true, scannedCount: 2, issues: [] },
    history: [
      {
        name: 'pkg-a',
        from: '1.0.0',
        to: '1.1.0',
        result: 'failed',
        status: 'permanent',
        trigger: 'auto',
        finishedAt: '2026-12-04T09:00:00.000Z',
        failure: { code: 'E', message: '下载失败' },
      },
    ],
    restart: null,
    bootStartedAt: '2026-12-04T10:00:00.321Z',
    snoozeUntil: '2026-12-04T12:00:00.000Z',
  }

  // 子场景 A：开机本就处于持久化勿扰期 → 勿扰自然到期后恢复弹出 1 次并写单键 localStorage
  const storageExpire = makeMemoryStorage()
  const tBoot = Date.parse('2026-12-04T10:00:00.000Z')
  const tExpired = Date.parse('2026-12-04T12:00:01.000Z')
  const bExpire = createAlertBridge({ storage: storageExpire, now: () => tBoot })

  bExpire.onStatus(alertBase, tBoot)
  assert.equal(bExpire.getSnapshot().toastVisible, false)
  assert.equal(bExpire.getSnapshot().suppressedForSession, false, '未实际展示过悬浮卡，不得提前置会话锁')
  assert.equal(storageExpire.map.size, 0)

  bExpire.onStatus(alertBase, tExpired)
  assert.equal(bExpire.getSnapshot().toastVisible, true, '持久化勿扰到期后应按规格恢复弹出 1 次')
  assert.equal(storageExpire.map.size, 1)
  assert.equal(storageExpire.getItem(ALERT_STORAGE_KEY), '2026-12-04T10:00:00.000Z')

  // 关闭后同启动周期不再重复弹出
  bExpire.dismissToast()
  bExpire.onStatus(alertBase, tExpired + 10_000)
  assert.equal(bExpire.getSnapshot().toastVisible, false)

  // 子场景 B：开机本就处于持久化勿扰期 → 手动解除勿扰后恢复弹出 1 次并写单键 localStorage
  const storageClear = makeMemoryStorage()
  const bClear = createAlertBridge({ storage: storageClear, now: () => tBoot })

  bClear.onStatus(alertBase, tBoot)
  assert.equal(bClear.getSnapshot().toastVisible, false)
  assert.equal(bClear.getSnapshot().suppressedForSession, false)
  assert.equal(storageClear.map.size, 0)

  bClear.onStatus({ ...alertBase, snoozeUntil: null }, tBoot + 5_000)
  assert.equal(bClear.getSnapshot().toastVisible, true, '手动解除开机持久化勿扰后应恢复弹出 1 次')
  assert.equal(storageClear.map.size, 1)
  assert.equal(storageClear.getItem(ALERT_STORAGE_KEY), '2026-12-04T10:00:00.000Z')
})

test('createAlertBridge: patchStatus 即时同步体检与勿扰状态，且多方 ensurePolling 共享单一轮询', async () => {
  const storage = makeMemoryStorage()
  const nowMs = Date.parse('2026-12-04T10:00:00.000Z')
  const bridge = createAlertBridge({ storage, now: () => nowMs })
  const baseStatus = {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 1, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    health: {
      checkedAt: '2026-12-04T10:00:00.000Z',
      ok: false,
      scannedCount: 1,
      issues: [{ kind: 'broken-package', name: 'pkg-x', message: '目录残缺', fixable: true, fixHint: '重装' }],
    },
    history: [],
    restart: null,
    bootStartedAt: '2026-12-04T10:00:00.000Z',
    snoozeUntil: null,
  }

  // 无基础 status 时 patchStatus 安全空操作，不抛错
  bridge.patchStatus({ snoozeUntil: '2026-12-04T12:00:00.000Z' }, nowMs)
  assert.equal(bridge.getSnapshot().status, null)

  let notifications = 0
  const unsub = bridge.subscribe(() => { notifications += 1 })
  bridge.onStatus(baseStatus, nowMs)
  assert.equal(bridge.getSnapshot().summary.hasAlerts, true)

  // 面板内「重新体检」发现恢复健康 → patchStatus 即时消除侧栏红点（hasAlerts=false）
  const healthyReport = { checkedAt: '2026-12-04T10:05:00.000Z', ok: true, scannedCount: 1, issues: [] }
  bridge.patchStatus({ health: healthyReport }, nowMs)
  assert.equal(bridge.getSnapshot().summary.hasAlerts, false)
  assert.equal(bridge.getSnapshot().status?.health?.ok, true)

  // 面板内「切换勿扰」→ patchStatus 即时同步勿扰态
  bridge.patchStatus({ snoozeUntil: '2026-12-04T12:00:00.000Z' }, nowMs)
  assert.equal(bridge.getSnapshot().status?.snoozeUntil, '2026-12-04T12:00:00.000Z')
  bridge.patchStatus({ snoozeUntil: null }, nowMs)
  assert.equal(bridge.getSnapshot().status?.snoozeUntil, null)
  assert.ok(notifications >= 4)
  unsub()

  // 多个调用方（Overlay / Icon / Panel）调用 ensurePolling 只启动一路轮询
  let fetchCount = 0
  const fetcher = async () => {
    fetchCount += 1
    return baseStatus
  }
  const stop1 = bridge.ensurePolling(fetcher, 60_000)
  const stop2 = bridge.ensurePolling(fetcher, 60_000)
  const stop3 = bridge.ensurePolling(fetcher, 60_000)
  await Promise.resolve()
  assert.equal(fetchCount, 1, '多方挂载 ensurePolling 只能共享单一轮询，不得重复触发')
  stop1()
  stop2()
  stop3()
})
