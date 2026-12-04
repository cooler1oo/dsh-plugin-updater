/**
 * 三位一体内置推送提醒共享契约、告警汇总与启动周期频控纯模块（shared 层，零外部依赖）。
 *
 * 严守 ADR-0005：全插件零 Windows 系统通知，仅汇总三类高优先级内置告警：
 * 1. 本机健康体检异常（health）
 * 2. 未解决的插件更新失败（update-failed）— 仅被该插件时间戳更新（或同毫秒且更晚写入）的终态 succeeded 消除，
 *    排除 restart-required 消除双告警，绝不被后续 skipped 或 deferred 记录提前消除
 * 3. 等待手动重启 DSH（manual-restart）
 */
import type { HealthReport } from './health.ts'
import { isSnoozeActive } from './snooze.ts'
import type { HistoryEntry, RestartView } from './types.ts'

/** 浏览器 localStorage 中记录「已推送启动周期」的唯一单键。 */
export const ALERT_STORAGE_KEY = 'dsh-plugin-updater:last-alert-boot'

/** 内置告警类别（按展示优先级排序）。 */
export type AlertKind = 'health' | 'update-failed' | 'manual-restart'

/** 快捷动作跳转目标。 */
export type AlertActionTarget = 'diagnostics' | 'overview' | 'restart'

/** 单条汇总告警项。 */
export interface AlertItem {
  kind: AlertKind
  title: string
  detail: string
  count: number
  actionLabel: string
  actionTarget: AlertActionTarget
}

/** 当前未处理高优先级告警总览。 */
export interface AlertSummary {
  hasAlerts: boolean
  totalCount: number
  items: AlertItem[]
  unresolvedFailures: HistoryEntry[]
}

/** 告警汇总输入。 */
export interface AlertSummaryInput {
  health?: HealthReport | null
  history?: readonly HistoryEntry[] | null
  restart?: RestartView | null
  allowRestart?: boolean
}

/** 悬浮卡片弹出频控判定输入。 */
export interface ToastDecisionInput {
  hasAlerts: boolean
  bootStartedAt: string | null | undefined
  lastPushedBoot: string | null | undefined
  shownForBoot: string | null | undefined
  panelOpen: boolean
  suppressedForSession: boolean
  snoozeUntil: string | null | undefined
  notifyMode?: string | null
  nowMs?: number
}

/**
 * 将进程启动时间按整秒归一化（清零毫秒位），消除 `Date.now() - process.uptime() * 1000`
 * 带来的毫秒级抖动，确保同一次 DSH 启动周期拥有稳定唯一的 `bootStartedAt` 标识。
 */
export function normalizeBootStartedAt(raw: string | number | Date | null | undefined): string {
  if (raw === null || raw === undefined) return ''
  const ms = typeof raw === 'number'
    ? raw
    : raw instanceof Date
      ? raw.getTime()
      : Date.parse(raw)
  if (!Number.isFinite(ms)) return ''
  const flooredSecMs = Math.floor(ms / 1000) * 1000
  return new Date(flooredSecMs).toISOString()
}

function parseFinishedMs(iso: string | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

interface IndexedRecord {
  entry: HistoryEntry
  ms: number | null
  index: number
}

/**
 * 比较两条记录的新旧顺序（返回值 < 0 表示 a 严格新于 b，> 0 表示 b 严格新于 a，0 表示相同）：
 * - 优先按合法 finishedAt 毫秒戳比较（更大者更新）；
 * - 同毫秒时按 HistoryRepository 倒序约定（数组下标更小 = 更新）决胜；
 * - 合法时间戳视为新于非法/缺失时间戳，避免非法时间戳的成功记录误消有效失败。
 */
function compareRecordOrder(
  a: { ms: number | null; index: number },
  b: { ms: number | null; index: number },
): number {
  if (a.ms !== null && b.ms !== null) {
    return a.ms !== b.ms ? b.ms - a.ms : a.index - b.index
  }
  if (a.ms !== null) return -1
  if (b.ms !== null) return 1
  return a.index - b.index
}

/** 判断记录 a 是否严格新于记录 b。 */
function isNewerRecord(
  a: { ms: number | null; index: number },
  b: { ms: number | null; index: number },
): boolean {
  return compareRecordOrder(a, b) < 0
}

/**
 * 筛选当前仍未解决的插件更新失败记录：
 * - 按插件名分组，取每插件最新一条 `result === 'failed'`（且排除 `status === 'restart-required'`）记录；
 * - 仅当同一插件存在更新（或同毫秒且更晚追加）的终态 `succeeded` 记录时，才视为已消除；
 * - 后续的 `skipped` 或 `deferred` 记录绝不提前消除失败告警；
 * - 非法/缺失 `finishedAt` 的失败记录不会被静默丢弃。
 */
export function findUnresolvedFailures(history: readonly HistoryEntry[] | null | undefined): HistoryEntry[] {
  if (!Array.isArray(history) || history.length === 0) return []

  const latestFailed = new Map<string, IndexedRecord>()
  const latestSucceeded = new Map<string, { ms: number | null; index: number }>()

  for (let index = 0; index < history.length; index += 1) {
    const entry = history[index]
    if (entry === null || entry === undefined || typeof entry !== 'object') continue
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (name === '') continue
    const ms = parseFinishedMs(entry.finishedAt)

    if (entry.result === 'failed') {
      if (entry.status === 'restart-required') continue
      const candidate: IndexedRecord = { entry, ms, index }
      const prev = latestFailed.get(name)
      if (prev === undefined || isNewerRecord(candidate, prev)) {
        latestFailed.set(name, candidate)
      }
    } else if (entry.result === 'succeeded' || entry.status === 'succeeded') {
      const candidate = { ms, index }
      const prev = latestSucceeded.get(name)
      if (prev === undefined || isNewerRecord(candidate, prev)) {
        latestSucceeded.set(name, candidate)
      }
    }
    // skipped / deferred 故意忽略，不参与消除失败告警。
  }

  const unresolved: IndexedRecord[] = []
  for (const [name, failed] of latestFailed.entries()) {
    const succeeded = latestSucceeded.get(name)
    if (succeeded === undefined || !isNewerRecord(succeeded, failed)) {
      unresolved.push(failed)
    }
  }

  unresolved.sort(compareRecordOrder)
  return unresolved.map((item) => item.entry)
}

/**
 * 按优先级汇总三类高优先级未处理告警：
 * 1. 本机健康体检异常；
 * 2. 未解决的插件更新失败；
 * 3. 等待手动重启（或重启/收尾失败）。
 */
export function summarizeAlerts(input: AlertSummaryInput): AlertSummary {
  const items: AlertItem[] = []

  const health = input.health
  if (health !== null && health !== undefined && !health.ok) {
    const issueCount = Array.isArray(health.issues) ? health.issues.length : 0
    if (issueCount > 0) {
      const preview = health.issues.slice(0, 2).map((i) => i.name).join('、')
      items.push({
        kind: 'health',
        title: `本机健康异常（${issueCount} 项）`,
        detail: `${preview}${issueCount > 2 ? ' 等' : ''} 存在安装或清单异常`,
        count: issueCount,
        actionLabel: '前往修复',
        actionTarget: 'diagnostics',
      })
    } else if (typeof health.error === 'string' && health.error.trim() !== '') {
      items.push({
        kind: 'health',
        title: '本机健康体检异常',
        detail: health.error,
        count: 1,
        actionLabel: '前往诊断',
        actionTarget: 'diagnostics',
      })
    }
  }

  const unresolvedFailures = findUnresolvedFailures(input.history)
  if (unresolvedFailures.length > 0) {
    const names = unresolvedFailures.slice(0, 2).map((e) => e.name).join('、')
    const reason = unresolvedFailures[0]?.failure?.message ?? '请查看实时日志定位原因'
    items.push({
      kind: 'update-failed',
      title: `插件更新失败（${unresolvedFailures.length} 个）`,
      detail: `${names}${unresolvedFailures.length > 2 ? ' 等' : ''}：${reason}`,
      count: unresolvedFailures.length,
      actionLabel: '查看失败',
      actionTarget: 'overview',
    })
  }

  const restart = input.restart
  if (restart !== null && restart !== undefined) {
    const waitingManual = restart.phase === 'failed'
      || (restart.phase === 'pending' && (restart.mode === 'manual' || input.allowRestart === false))
    if (waitingManual) {
      const pkgCount = Math.max(1, restart.items?.length ?? 1)
      const names = (restart.items?.length ? restart.items.map((i) => i.packageName) : [restart.name])
        .slice(0, 2)
        .join('、')
      items.push({
        kind: 'manual-restart',
        title: restart.phase === 'failed' ? '重启或收尾失败' : '等待手动重启 DSH',
        detail: restart.phase === 'failed'
          ? (restart.failureMessage ?? `${names} 重启收尾未完成`)
          : `${names}${pkgCount > 2 ? ' 等' : ''} 已就绪，需重启 DSH 生效`,
        count: pkgCount,
        actionLabel: '立即重启',
        actionTarget: 'restart',
      })
    }
  }

  const totalCount = items.reduce((sum, item) => sum + item.count, 0)
  return {
    hasAlerts: items.length > 0,
    totalCount,
    items,
    unresolvedFailures,
  }
}

/**
 * 判定当前是否允许弹出左上角内置悬浮推送卡片。
 *
 * 规则：
 * - 无告警、静默模式、已在面板内、本次会话已抑制锁定、或处于临时勿扰期 → 不弹；
 * - 同一整秒 `bootStartedAt` 已在内存（`shownForBoot`）或 `localStorage`（`lastPushedBoot`）记录过 → 不弹。
 */
export function shouldShowAlertToast(input: ToastDecisionInput): boolean {
  if (!input.hasAlerts) return false
  if (input.notifyMode === 'silent') return false
  if (input.panelOpen) return false
  if (input.suppressedForSession) return false
  if (isSnoozeActive(input.snoozeUntil, input.nowMs)) return false

  const bootKey = normalizeBootStartedAt(input.bootStartedAt)
  if (bootKey === '') return false
  if (input.shownForBoot === bootKey) return false
  if (input.lastPushedBoot === bootKey) return false
  return true
}
