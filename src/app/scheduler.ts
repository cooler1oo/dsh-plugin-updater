/**
 * 更新调度深模块（UpdateScheduler，app 层）。
 *
 * 收拢全部更新执行与后台巡查：单条手动 update、手动 updateAll、后台 tick、
 * 立即检测 refresh、一键重启 restartNow、忽略重启待办 dismissRestart、
 * 历史清理、重启改口与 30 分钟失败冷静期。
 *
 * 对外只暴露窄接口，内部保证：
 * 1. 串行互斥：同一时刻只允许一个更新执行器运行；
 * 2. 手动与自动解耦：手动更新不自动触发重启；
 * 3. 分阶段推进：已跨重启的收尾阶段无条件推进，不受活动时段与开关阻挡。
 */
import { inActiveWindow } from '../shared/config.ts'
import type { Snapshot } from '../shared/types.ts'
import { formatRestartItems, isPostRestartPhase, restartModeOf } from '../domain/deferred.ts'
import type { HistoryRepository } from '../domain/history.ts'
import type { UpdaterState } from '../domain/state.ts'
import { logError, logInfo } from '../infra/log.ts'
import type { DeferredCoordinator } from './deferred-coordinator.ts'
import type { RunUpdate } from './update-flow.ts'

/** 自动更新对同一版本的冷静期：失败后 30 分钟内不再自动重试。 */
export const AUTO_RETRY_COOLDOWN_MS = 30 * 60_000

/** 撞锁时返回给手动请求的友好提示。 */
export const BUSY_UPDATE_MESSAGE = '当前正在执行更新，请稍候'

/** 调度器依赖的市场检测窄端口。 */
export interface SchedulerMarketPort {
  detect(): Promise<Snapshot>
}

/** 调度器依赖的外部协作方。 */
export interface UpdateSchedulerDeps {
  state: Pick<UpdaterState, 'config' | 'snapshot' | 'setSnapshot'>
  market: SchedulerMarketPort
  history: Pick<HistoryRepository, 'entries' | 'pruneIfDue' | 'markEffective' | 'lastAttemptAt'>
  coordinator: Pick<
    DeferredCoordinator,
    'settleDrain' | 'advanceRestart' | 'forceRestart' | 'dismissRestart' | 'restartPending'
  >
  runUpdate: RunUpdate
  bootStartedAt: () => string
  now?: () => number
  cooldownMs?: number
  log?: (message: string) => void
  onError?: (where: string, error: unknown) => void
}

/** 调度器对外窄接口。 */
export interface UpdateScheduler {
  /** 单条手动更新；撞锁时立即返回友好提示，不触发自动重启。 */
  update(name: string): Promise<{ ok: boolean; message?: string; halted?: boolean }>
  /** 手动批量更新全部可更新插件；撞锁时立即返回友好提示，不触发自动重启。 */
  updateAll(): Promise<{ ok: boolean; done: number; message?: string }>
  /** 后台定时巡查：先收尾跨重启阶段，再按活动时段检测与自动更新；撞锁时静默跳过。 */
  tick(): Promise<void>
  /** 主动触发一次检测并更新快照。 */
  refresh(): Promise<Snapshot>
  /** 一键立即重启（或重试失败的重启待办）。 */
  restartNow(): Promise<{ ok: boolean; message?: string }>
  /** 忽略当前重启待办。 */
  dismissRestart(): Promise<{ ok: boolean; message?: string }>
  /** 按保留期每日清理一次超期历史。 */
  pruneIfDue(): Promise<void>
  /** 把早于本次进程启动的「重启后生效」记录改口为「已生效」。 */
  markEffectiveNow(): Promise<void>
}

/**
 * 构造更新调度深模块。
 */
export function createUpdateScheduler(deps: UpdateSchedulerDeps): UpdateScheduler {
  const { state, market, history, coordinator, runUpdate, bootStartedAt } = deps
  const now = deps.now ?? Date.now
  const cooldownMs = deps.cooldownMs ?? AUTO_RETRY_COOLDOWN_MS
  const log = deps.log ?? logInfo
  const onError = deps.onError ?? logError

  /** 串行互斥锁：同一时刻只允许一个更新执行器运行。 */
  let running = false
  /** 避免每次巡查重复刷同一条「配置禁止自动重启」日志。 */
  let restartWaitNotice: string | null = null

  const pruneIfDue = async (): Promise<void> => {
    try {
      const removed = await history.pruneIfDue(state.config.historyRetentionDays, new Date(now()))
      if (removed > 0) {
        log(`历史清理：删除 ${removed} 条超过 ${state.config.historyRetentionDays} 天的记录`)
      }
    } catch (error) {
      onError('prune-history', error)
    }
  }

  const markEffectiveNow = async (): Promise<void> => {
    await history.markEffective(bootStartedAt())
  }

  const maybeAutoRestartAfterBatch = async (): Promise<void> => {
    const pending = await coordinator.restartPending()
    if (pending === null) {
      restartWaitNotice = null
      return
    }
    if (pending.phase !== 'pending') return
    if (restartModeOf(pending) !== 'auto') return

    const pendingKey = formatRestartItems(pending)
    if (!state.config.allowRestart) {
      if (restartWaitNotice !== pendingKey) {
        restartWaitNotice = pendingKey
        log(`已装好 ${pendingKey}，配置禁止自动重启，等你手动完全退出并重开 DSH`)
      }
      return
    }
    if (!inActiveWindow(state.config.activeWindow, new Date(now()))) return

    // 还有未冷却的可更新插件时暂不重启，等下一批装完再统一收口。
    const blocking = state.snapshot.items.some((item) => {
      if (item.target === null) return false
      const last = history.lastAttemptAt(item.name, item.target)
      return last === null || now() - last >= cooldownMs
    })
    if (blocking) return

    restartWaitNotice = null
    log(`本批更新已装完且没有可更新项，开始重启 DSH 让 ${pendingKey} 生效`)
    await coordinator.advanceRestart(false)
  }

  const refresh = async (): Promise<Snapshot> => {
    const snapshot = await market.detect()
    state.setSnapshot(snapshot)
    return snapshot
  }

  const update = async (name: string): Promise<{ ok: boolean; message?: string; halted?: boolean }> => {
    if (running) return { ok: false, message: BUSY_UPDATE_MESSAGE }
    running = true
    try {
      return await runUpdate(name, 'manual')
    } finally {
      running = false
    }
  }

  const updateAll = async (): Promise<{ ok: boolean; done: number; message?: string }> => {
    if (running) return { ok: false, done: 0, message: BUSY_UPDATE_MESSAGE }
    const items = [...state.snapshot.items]
    let done = 0
    let halted: string | undefined
    running = true
    try {
      for (const item of items) {
        const result = await runUpdate(item.name, 'manual')
        if (result.ok) done += 1
        if (result.halted === true) {
          halted = result.message
          break
        }
      }
    } finally {
      running = false
    }
    return halted === undefined ? { ok: true, done } : { ok: done > 0, done, message: halted }
  }

  const tick = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      await pruneIfDue()
      await markEffectiveNow()

      // 已跨重启的收尾阶段无条件推进，不受活动时段、autoUpdate 或 allowRestart 阻挡。
      const pendingRestart = await coordinator.restartPending()
      if (pendingRestart !== null && isPostRestartPhase(pendingRestart.phase)) {
        await coordinator.advanceRestart(false)
      }

      if (!inActiveWindow(state.config.activeWindow, new Date(now()))) return

      await coordinator.settleDrain()
      const snapshot = await market.detect()
      if (snapshot.error === undefined || snapshot.error === '') {
        state.setSnapshot(snapshot)
      } else {
        log(`检测失败：${snapshot.error}（保留上一次结果）`)
        state.setSnapshot({ ...state.snapshot, checkedAt: snapshot.checkedAt, error: snapshot.error })
      }

      if (!state.config.autoUpdate) return

      for (const item of snapshot.items) {
        if (item.target === null) continue
        const last = history.lastAttemptAt(item.name, item.target)
        if (last !== null && now() - last < cooldownMs) continue
        try {
          const result = await runUpdate(item.name, 'auto')
          if (result.halted === true) break
        } catch (error) {
          onError(`自动更新 ${item.name}`, error)
        }
      }

      await maybeAutoRestartAfterBatch().catch((error: unknown) => {
        onError('restart-after-batch', error)
      })
    } catch (error) {
      onError('tick', error)
    } finally {
      running = false
    }
  }

  const restartNow = async (): Promise<{ ok: boolean; message?: string }> => {
    if (running) return { ok: false, message: BUSY_UPDATE_MESSAGE }
    const pending = await coordinator.restartPending()
    if (pending === null) return { ok: false, message: '当前没有待重启的更新' }
    const settled = await coordinator.forceRestart()
    if (settled === null) return { ok: false, message: '当前没有待重启的更新' }
    if (settled.phase === 'failed') {
      return { ok: false, message: settled.failure?.message ?? '重启失败' }
    }
    return { ok: true, message: '正在重启 DSH 加载新版本…' }
  }

  const dismissRestart = async (): Promise<{ ok: boolean; message?: string }> => {
    if (running) return { ok: false, message: BUSY_UPDATE_MESSAGE }
    running = true
    try {
      const removed = await coordinator.dismissRestart()
      return removed
        ? { ok: true, message: '已忽略重启待办' }
        : { ok: false, message: '当前没有待重启的更新' }
    } finally {
      running = false
    }
  }

  return {
    update,
    updateAll,
    tick,
    refresh,
    restartNow,
    dismissRestart,
    pruneIfDue,
    markEffectiveNow,
  }
}
