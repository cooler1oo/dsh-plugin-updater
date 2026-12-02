/**
 * 插件更新台 —— host 侧入口。
 *
 * 纯 Cordis 装配层：把配置、检测、更新编排、排队/重启协调、调度器、回退与路由接在一起。
 * 所有副作用都挂在 `ctx.effect` 上，插件卸载时一并清理。
 */
import type { Context } from '@deepseek-ai/cordis'
import { ConfigStore } from './config.ts'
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
import { createUpdateScheduler } from './scheduler.ts'
import { logError, logInfo, readLogTail } from './log.ts'

/** Cordis 插件名。 */
export const name = 'dsh-plugin-updater'

/** 依赖的宿主服务。 */
export const inject = ['webServer']

export { DEFAULT_CONFIG, normalizeConfig, inActiveWindow } from './config.ts'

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

  const rollback = createRollbackController({
    market: adapters.market,
    pnpm: adapters.pnpm,
    history: historyRepo,
    deferred: coordinator.queue,
  })

  const runUpdate = createRunUpdate({ state, ...adapters, deferred: coordinator.queue, rollback })
  coordinator.bindRunUpdate(runUpdate)

  const scheduler = createUpdateScheduler({
    state,
    market: adapters.market,
    history: historyRepo,
    coordinator,
    runUpdate,
    bootStartedAt: () => bootStartedAt,
    log: logInfo,
    onError: logError,
  })

  /** 重排巡查定时器的回调，由 scheduler effect 挂载，改小检查间隔时立即生效。 */
  let rescheduleTick: (() => void) | null = null

  ctx.inject(['webServer'], (webCtx: unknown) => {
    const ws = (webCtx as { webServer?: { port?: number } }).webServer
    setMarketPort(ws?.port)
    logInfo(`webServer injected, port=${String(ws?.port)}`)
    ;(webCtx as { effect(fn: () => () => void, label?: string): void }).effect(() => {
      logInfo('registering routes')
      const dispose = mountRoutes(webCtx, state, {
        refresh: scheduler.refresh,
        update: scheduler.update,
        updateAll: scheduler.updateAll,
        restartNow: scheduler.restartNow,
        dismissRestart: scheduler.dismissRestart,
        rollback: (pkgName, version) => rollback.rollbackManual(pkgName, version),
        rollbackVersions: (pkgName) => rollback.options(pkgName),
        changelog: async (pkgName, target, from) => await changelog.fetch(pkgName, target, from),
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
    let timer: ReturnType<typeof setTimeout> | null = null
    let disposed = false
    const scheduleNext = (): void => {
      if (disposed) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => { void scheduler.tick().finally(scheduleNext) }, Math.max(10, state.config.checkIntervalSeconds) * 1000)
    }
    rescheduleTick = scheduleNext

    void (async () => {
      try {
        await historyRepo.load()
        await scheduler.markEffectiveNow()
      } catch (error) {
        logError('load-history', error)
      }
      await scheduler.pruneIfDue()
      await adapters.market.waitReady()
      await scheduler.tick()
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
