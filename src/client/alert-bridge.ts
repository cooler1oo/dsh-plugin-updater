/**
 * 内置推送提醒共享状态桥（client 层）。
 *
 * 统一托管 `shownForBoot`、面板可见状态、本次会话抑制锁、宿主 `shell.overlay` 挂载态
 * 与 `localStorage` 单键去重，彻底消除 `shell.overlay` 与 `UpdaterIcon` 门户降级路径
 * 之间的双弹/竞态问题；打开面板或开启临时勿扰使悬浮卡隐去后，本次会话锁定不再回弹。
 */
import type { AlertSummary } from '../shared/alerts.ts'
import {
  ALERT_STORAGE_KEY,
  normalizeBootStartedAt,
  shouldShowAlertToast,
  summarizeAlerts,
} from '../shared/alerts.ts'
import { isSnoozeActive } from '../shared/snooze.ts'
import type { StatusResponse } from './api.ts'

/** 面板标签页标识（用于悬浮卡片快捷跳转）。 */
export type PanelTabTarget = 'overview' | 'list' | 'config' | 'logs'

/** 最小可注入本地存储接口（单测可替换，生产默认用 window.localStorage）。 */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 共享状态桥对外只读快照。 */
export interface AlertBridgeSnapshot {
  status: StatusResponse | null
  summary: AlertSummary
  bootStartedAt: string
  shownForBoot: string | null
  panelOpen: boolean
  overlayMounted: boolean
  toastVisible: boolean
  suppressedForSession: boolean
  pendingTab: PanelTabTarget | null
}

/** 共享状态桥接口。 */
export interface AlertBridge {
  getSnapshot(): AlertBridgeSnapshot
  subscribe(listener: () => void): () => void
  onStatus(status: StatusResponse, nowMs?: number): void
  patchStatus(patch: Partial<StatusResponse>, nowMs?: number): void
  setPanelOpen(open: boolean): void
  setOverlayMounted(mounted: boolean): void
  dismissToast(): void
  requestTab(tab: PanelTabTarget): void
  consumePendingTab(): PanelTabTarget | null
  refreshStatus(fetcher: () => Promise<StatusResponse>, options?: { force?: boolean }): Promise<StatusResponse>
  ensurePolling(fetcher: () => Promise<StatusResponse>, intervalMs?: number): () => void
}

const EMPTY_SUMMARY: AlertSummary = {
  hasAlerts: false,
  totalCount: 0,
  items: [],
  unresolvedFailures: [],
}

function defaultStorage(): StorageLike | null {
  try {
    const storage = (globalThis as { localStorage?: StorageLike }).localStorage
    if (storage !== undefined && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage
    }
  } catch {
    // 禁用存储环境静默回退到内存态
  }
  return null
}

function safeGetStorage(storage: StorageLike | null, key: string): string | null {
  if (storage === null) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeSetStorage(storage: StorageLike | null, key: string, value: string): void {
  if (storage === null) return
  try {
    storage.setItem(key, value)
  } catch {
    // 存储配额满或隐私模式忽略写入异常
  }
}

/** 构造内置推送共享状态桥（可注入 storage 与时钟供单测使用）。 */
export function createAlertBridge(options?: {
  storage?: StorageLike | null
  now?: () => number
}): AlertBridge {
  const storage = options?.storage !== undefined ? options.storage : defaultStorage()
  const now = options?.now ?? Date.now
  const listeners = new Set<() => void>()

  let snapshot: AlertBridgeSnapshot = {
    status: null,
    summary: EMPTY_SUMMARY,
    bootStartedAt: '',
    shownForBoot: null,
    panelOpen: false,
    overlayMounted: false,
    toastVisible: false,
    suppressedForSession: false,
    pendingTab: null,
  }

  let pollRefs = 0
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let inflight: Promise<StatusResponse> | null = null
  let generation = 0

  const emit = (): void => {
    for (const listener of listeners) listener()
  }

  const update = (next: Partial<AlertBridgeSnapshot>): void => {
    snapshot = { ...snapshot, ...next }
    emit()
  }

  const onStatus = (status: StatusResponse, nowMs: number = now()): void => {
    generation += 1
    inflight = null
    const summary = summarizeAlerts({
      health: status.health ?? null,
      history: status.history ?? [],
      restart: status.restart ?? null,
      allowRestart: status.config?.allowRestart,
    })
    const bootKey = normalizeBootStartedAt(status.bootStartedAt)
    const snoozed = isSnoozeActive(status.snoozeUntil, nowMs)

    let toastVisible = snapshot.toastVisible
    let suppressedForSession = snapshot.suppressedForSession
    let shownForBoot = snapshot.shownForBoot

    if (!summary.hasAlerts) {
      toastVisible = false
    } else if (snapshot.panelOpen) {
      // 面板已打开期间拉回告警：用户已在面板顶部告警卡看到问题，锁定本次会话关面板后不回弹。
      toastVisible = false
      suppressedForSession = true
    } else if (status.config?.notifyMode === 'silent') {
      // 静默模式显式隐藏已弹出的悬浮推送卡片。
      toastVisible = false
    } else if (snoozed) {
      // 仅在悬浮卡片实际展示中并因开启临时勿扰而隐去时，才锁定本次会话不回弹；
      // 开机本就处于持久化勿扰期时不提前锁死，到期或手动解除后按规格恢复弹出 1 次。
      if (toastVisible) {
        suppressedForSession = true
      }
      toastVisible = false
    } else if (!toastVisible) {
      const lastPushedBoot = safeGetStorage(storage, ALERT_STORAGE_KEY)
      const allow = shouldShowAlertToast({
        hasAlerts: summary.hasAlerts,
        bootStartedAt: bootKey,
        lastPushedBoot,
        shownForBoot,
        panelOpen: snapshot.panelOpen,
        suppressedForSession,
        snoozeUntil: status.snoozeUntil,
        notifyMode: status.config?.notifyMode,
        nowMs,
      })
      if (allow) {
        toastVisible = true
        shownForBoot = bootKey
        safeSetStorage(storage, ALERT_STORAGE_KEY, bootKey)
      }
    }

    update({
      status,
      summary,
      bootStartedAt: bootKey,
      shownForBoot,
      toastVisible,
      suppressedForSession,
    })
  }

  const patchStatus = (patch: Partial<StatusResponse>, nowMs: number = now()): void => {
    if (snapshot.status === null) return
    onStatus({ ...snapshot.status, ...patch }, nowMs)
  }

  const setPanelOpen = (open: boolean): void => {
    if (snapshot.panelOpen === open) return
    if (open) {
      // 打开面板后隐去悬浮卡并锁定本次会话不再回弹。
      const shouldLock = snapshot.toastVisible || snapshot.summary.hasAlerts
      update({
        panelOpen: true,
        toastVisible: false,
        suppressedForSession: snapshot.suppressedForSession || shouldLock,
      })
      return
    }
    update({ panelOpen: false })
  }

  const setOverlayMounted = (mounted: boolean): void => {
    if (snapshot.overlayMounted === mounted) return
    update({ overlayMounted: mounted })
  }

  const dismissToast = (): void => {
    const bootKey = snapshot.bootStartedAt
    if (bootKey !== '') {
      safeSetStorage(storage, ALERT_STORAGE_KEY, bootKey)
    }
    update({
      toastVisible: false,
      suppressedForSession: true,
      shownForBoot: bootKey !== '' ? bootKey : snapshot.shownForBoot,
    })
  }

  const requestTab = (tab: PanelTabTarget): void => {
    update({ pendingTab: tab })
  }

  const consumePendingTab = (): PanelTabTarget | null => {
    const tab = snapshot.pendingTab
    if (tab !== null) update({ pendingTab: null })
    return tab
  }

  const refreshStatus = (
    fetcher: () => Promise<StatusResponse>,
    options?: { force?: boolean },
  ): Promise<StatusResponse> => {
    const force = options?.force === true
    if (!force && inflight !== null) return inflight
    if (force) generation += 1
    const startGen = generation
    const req = fetcher().then((data) => {
      if (generation === startGen) {
        onStatus(data)
      }
      return snapshot.status ?? data
    })
    inflight = req
    void req.finally(() => {
      if (inflight === req) inflight = null
    }).catch(() => { /* 错误由调用方自行处理 */ })
    return req
  }

  const ensurePolling = (fetcher: () => Promise<StatusResponse>, intervalMs = 20_000): (() => void) => {
    pollRefs += 1
    const poll = (): void => {
      void refreshStatus(fetcher).catch(() => { /* 静默等待下次轮询 */ })
    }
    if (pollRefs === 1) {
      poll()
      pollTimer = setInterval(poll, intervalMs)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      pollRefs = Math.max(0, pollRefs - 1)
      if (pollRefs === 0 && pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    onStatus,
    patchStatus,
    setPanelOpen,
    setOverlayMounted,
    dismissToast,
    requestTab,
    consumePendingTab,
    refreshStatus,
    ensurePolling,
  }
}

/** 全客户端单例状态桥。 */
export const alertBridge = createAlertBridge()
