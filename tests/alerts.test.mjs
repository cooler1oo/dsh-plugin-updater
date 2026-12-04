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
