/**
 * 插件更新台 —— host 侧入口。
 *
 * 负责把各深模块接在一起：配置 → 检测 → 更新编排 → 排队/重启协调 → 回退 → 路由。
 * 所有副作用都挂在 `ctx.effect` 上，插件卸载时一并清理。
 */
import type { Context } from '@deepseek-ai/cordis'
import { ConfigStore, inActiveWindow } from './config.ts'
import { UpdaterState } from './state.ts'
import { createHistoryRepository } from './history.ts'
import { createRollbackController } from './rollback.ts'
import type { UpdaterConfig } from './types.ts'
import { mountRoutes } from './routes.ts'
import { setMarketPort } from './market.ts'
import { createDeferredStore, createHistoryStore, PENDING_FILE, RESTART_FILE } from './state-file.ts'
import { createChangelogClient } from './changelog.ts'
import { readRegistry } from './pnpm-update.ts'
import { createDeferredCoordinator } from './deferred-coordinator.ts'
import { createAdapters } from './adapters.ts'
import { createRunUpdate } from './update-flow.ts'
import { logError, logInfo, readLogTail } from './log.ts'

/** Cordis 插件名。 */
export const name = 'dsh-plugin-updater'

/** 依赖的宿主服务。 */
export const inject = ['webServer']

export { DEFAULT_CONFIG, normalizeConfig, inActiveWindow } from './config.ts'

/** 自动更新对同一版本的冷静期：失败后 30 分钟内不再自动重试。 */
const AUTO_RETRY_COOLDOWN_MS = 30 * 60_000

/** 挂载插件。 */
export function apply(ctx: Context, config?: Partial<UpdaterConfig>): void {
  logInfo('apply() entered')
  const configStore = new ConfigStore()
  const state = new UpdaterState(configStore.load(config))
  const historyRepo = createHistoryRepository(createHistoryStore())
  const adapters = { ...createAdapters(), history: historyRepo }
  const bootStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString()
  const changelog = createChangelogClient({ registryOf: readRegistry })

  const pendingStore = createDeferredStore(PENDING_FILE)
  const restartStore = createDeferredStore(RESTART_FILE)
  const coordinator = createDeferredCoordinator({
    adapters,
    history: historyRepo,
    state,
    stores: { pending: pendingStore, restart: restartStore },
    bootStartedAt: () => bootStartedAt,
    log: logInfo,
    onError: logError,
  })

  const runUpdate = createRunUpdate({ state, ...adapters, deferred: coordinator.queue })
  coordinator.bindRunUpdate(runUpdate)

  const rollback = createRollbackController({
    market: adapters.market,
    pnpm: adapters.pnpm,
    history: historyRepo,
    onHistoryChange: (entries) => { state.setHistory(entries) },
  })

  /** 重排巡查定时器的回调，由 scheduler effect 挂载，改小检查间隔时立即生效。 */
  let rescheduleTick: (() => void) | null = null

  /** 一批更新是否正在进行；进行中时任何检查都不催重启。 */
  let batchRunning = false
  /** 避免每 30 秒重复刷同一条「等手动重启」日志。 */
  let restartWaitNotice: string | null = null

  /**
   * 一批更新装完后统一判断要不要重启：必须同时满足
   * 没有正在跑的更新、没有还需要更新的插件、确实有重启待办，才推一次重启链路。
   */
  const maybeRestartAfterBatch = async (): Promise<void> => {
    if (batchRunning) return
    const pending = await coordinator.restartPending()
    if (pending === null) {
      restartWaitNotice = null
      return
    }
    const pendingKey = `${pending.packageName}@${pending.target}`
    if (!state.config.allowRestart) {
      if (restartWaitNotice !== pendingKey) {
        restartWaitNotice = pendingKey
        logInfo(`已装好 ${pendingKey}，配置禁止自动重启，等你手动完全退出并重开 DSH`)
      }
      return
    }
    // 还有真正待更新的插件（不在失败冷却期内）时先不重启，等下一批装完再说。
    const blocking = state.snapshot.items.some((item) => {
      if (item.target === null) return false
      const last = historyRepo.lastAttemptAt(item.name, item.target)
      return last === null || Date.now() - last >= AUTO_RETRY_COOLDOWN_MS
    })
    if (blocking) return
    restartWaitNotice = null
    // 只有「还没开始停宿主」时才说“开始重启”；已经在 relaunching 的下一轮只是续做。
    if (pending.phase === 'pending') {
      logInfo(`本批更新已装完且没有可更新项，开始重启 DSH 让 ${pendingKey} 生效`)
    }
    await coordinator.advanceRestart(false)
  }

  /** 依次串行更新全部可更新插件，全部装完再统一重启一次。 */
  const runUpdateAll = async (): Promise<{ ok: boolean; done: number; message?: string }> => {
    const items = [...state.snapshot.items]
    let done = 0
    let halted: string | undefined
    batchRunning = true
    try {
      for (const item of items) {
        const result = await runUpdate(item.name)
        if (result.ok) done += 1
        if (result.halted === true) {
          halted = result.message
          break
        }
      }
    } finally {
      batchRunning = false
    }
    await maybeRestartAfterBatch().catch((error: unknown) => { logError('restart-after-batch', error) })
    return halted === undefined ? { ok: true, done } : { ok: done > 0, done, message: halted }
  }

  ctx.inject(['webServer'], (webCtx: unknown) => {
    const ws = (webCtx as { webServer?: { port?: number } }).webServer
    setMarketPort(ws?.port)
    logInfo(`webServer injected, port=${String(ws?.port)}`)
    ;(webCtx as { effect(fn: () => () => void, label?: string): void }).effect(() => {
      logInfo('registering routes')
      const dispose = mountRoutes(webCtx, state, {
        refresh: async () => {
          const snapshot = await adapters.market.detect()
          state.setSnapshot(snapshot)
          return snapshot
        },
        update: async (pkgName) => {
          const result = await runUpdate(pkgName)
          void maybeRestartAfterBatch().catch((error: unknown) => { logError('restart-after-update', error) })
          return result
        },
        updateAll: runUpdateAll,
        rollback: (pkgName, version) => rollback.rollbackManual(pkgName, version),
        rollbackVersions: (pkgName) => rollback.options(pkgName),
        changelog: async (pkgName, target) => await changelog.fetch(pkgName, target),
        history: async () => historyRepo.entries,
        stores: { pending: pendingStore, restart: restartStore },
        bootStartedAt,
        logs: async () => readLogTail(200),
        setConfig: (patch) => {
          const prevInterval = state.config.checkIntervalSeconds
          const next = configStore.patch(patch)
          state.setConfig(next)
          if (next.checkIntervalSeconds !== prevInterval && rescheduleTick !== null) {
            rescheduleTick()
          }
        },
      })
      logInfo('routes mounted')
      return () => { dispose() }
    }, 'dsh-plugin-updater: routes')
  })

  ctx.effect(() => {
    void coordinator.advanceRestart(true).catch((error: unknown) => { logError('restart-resume', error) })
    return () => undefined
  }, 'dsh-plugin-updater: restart-resume')

  ctx.effect(() => {
    const pruneIfDue = async (): Promise<void> => {
      try {
        const removed = await historyRepo.pruneIfDue(state.config.historyRetentionDays)
        state.setHistory(historyRepo.entries)
        if (removed > 0) {
          logInfo(`历史清理：删除 ${removed} 条超过 ${state.config.historyRetentionDays} 天的记录`)
        }
      } catch (error) {
        logError('prune-history', error)
      }
    }

    const markEffectiveNow = async (): Promise<void> => {
      if (await historyRepo.markEffective(bootStartedAt)) {
        state.setHistory(historyRepo.entries)
      }
    }

    let ticking = false
    const tickOnce = async (): Promise<void> => {
      try {
        await pruneIfDue()
        await markEffectiveNow()
        if (!inActiveWindow(state.config.activeWindow)) return
        await coordinator.settleDrain()
        const snapshot = await adapters.market.detect()
        if (snapshot.error === undefined || snapshot.error === '') {
          state.setSnapshot(snapshot)
        } else {
          logInfo(`检测失败：${snapshot.error}（保留上一次结果）`)
          state.setSnapshot({ ...state.snapshot, checkedAt: snapshot.checkedAt, error: snapshot.error })
        }
        if (!state.config.autoUpdate) return
        // 这一轮就是把当前所有可更新插件当成一批：逐个装完，中途不重启，
        // 全部结束后再由 maybeRestartAfterBatch 决定要不要统一重启一次。
        batchRunning = true
        try {
          for (const item of snapshot.items) {
            if (item.target === null) continue
            const last = historyRepo.lastAttemptAt(item.name, item.target)
            if (last !== null && Date.now() - last < AUTO_RETRY_COOLDOWN_MS) continue
            try {
              const result = await runUpdate(item.name, 'auto')
              if (result.halted === true) break
            } catch (error) {
              logError(`自动更新 ${item.name}`, error)
            }
          }
        } finally {
          batchRunning = false
        }
        await maybeRestartAfterBatch().catch((error: unknown) => { logError('restart-after-batch', error) })
      } catch (error) {
        logError('tick', error)
      }
    }
    const tick = async (): Promise<void> => {
      if (ticking) return
      ticking = true
      try {
        await tickOnce()
      } finally {
        ticking = false
      }
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    let disposed = false
    const scheduleNext = (): void => {
      if (disposed) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => { void tick().finally(scheduleNext) }, Math.max(10, state.config.checkIntervalSeconds) * 1000)
    }
    rescheduleTick = scheduleNext

    void (async () => {
      try {
        state.setHistory(await historyRepo.load())
        await markEffectiveNow()
      } catch (error) {
        logError('load-history', error)
      }
      await pruneIfDue()
      await adapters.market.waitReady()
      await tick()
      scheduleNext()
    })().catch((error: unknown) => {
      logError('boot-tick', error)
      scheduleNext()
    })

    const pendingTimer = setInterval(() => { void coordinator.settleDrain() }, 60_000)
    return () => {
      disposed = true
      rescheduleTick = null
      if (timer !== null) clearTimeout(timer)
      clearInterval(pendingTimer)
    }
  }, 'dsh-plugin-updater: scheduler')
}
