/**
 * 插件更新台 —— host 侧入口。
 *
 * 纯 Cordis 装配层：把配置、策略、检测、更新编排、排队/重启协调、调度器、回退与路由接在一起。
 * 所有副作用都挂在 `ctx.effect` 上，插件卸载时一并清理。
 */
import type { Context } from '@deepseek-ai/cordis'
import { normalizeBootStartedAt } from './shared/alerts.ts'
import type { UpdaterConfig } from './shared/types.ts'
import { createDeferredQueue, restartItemsOf } from './domain/deferred.ts'
import { createHistoryRepository } from './domain/history.ts'
import { createPolicyRepository } from './domain/policy.ts'
import { createSnoozeRepository } from './domain/snooze.ts'
import { schedule } from './domain/restart-machine.ts'
import { UpdaterState } from './domain/state.ts'
import {
  createChangelogClient,
  readLocalPackageChangelog,
  readLocalPackageVersion,
} from './infra/changelog.ts'
import { ConfigStore } from './infra/config-store.ts'
import { createDeferredStore, PENDING_FILE, RESTART_FILE } from './infra/deferred-store.ts'
import { createHistoryStore } from './infra/history-store.ts'
import { logError, logInfo, readLogTail } from './infra/log.ts'
import { setMarketPort } from './infra/market.ts'
import { createPolicyStore } from './infra/policy-store.ts'
import { createSnoozeStore } from './infra/snooze-store.ts'
import { readRegistry } from './infra/pnpm-update.ts'
import { createAdapters } from './app/adapters.ts'
import { createDeferredCoordinator } from './app/deferred-coordinator.ts'
import { createHealthController } from './app/health.ts'
import { createRollbackController } from './app/rollback.ts'
import { mountRoutes } from './app/routes.ts'
import { createUpdateScheduler } from './app/scheduler.ts'
import { createRunUpdate } from './app/update-flow.ts'
import { createWriteLock } from './app/write-lock.ts'

/** Cordis 插件名。 */
export const name = 'dsh-plugin-updater'

/** 依赖的宿主服务。 */
export const inject = ['webServer']

export { DEFAULT_CONFIG, normalizeConfig, inActiveWindow } from './shared/config.ts'

/** 挂载插件。 */
export function apply(ctx: Context, config?: Partial<UpdaterConfig>): void {
  logInfo('apply() entered')
  const configStore = new ConfigStore()
  const state = new UpdaterState(configStore.load(config))
  const historyRepo = createHistoryRepository(createHistoryStore())
  const policyRepo = createPolicyRepository(createPolicyStore())
  const snoozeRepo = createSnoozeRepository(createSnoozeStore())
  const snoozeLoaded = snoozeRepo.load().catch((error: unknown) => { logError('load-snooze', error); return null })
  const adapters = createAdapters({ history: historyRepo })
  const bootStartedAt = normalizeBootStartedAt(Date.now() - process.uptime() * 1000)
  const changelog = createChangelogClient({
    registryOf: readRegistry,
    readLocalChangelog: readLocalPackageChangelog,
    installedVersionOf: readLocalPackageVersion,
  })

  const pendingStore = createDeferredStore(PENDING_FILE)
  const restartStore = createDeferredStore(RESTART_FILE)
  const deferredQueue = createDeferredQueue({
    drain: pendingStore,
    restart: { register: (pkgName, target, mode) => schedule(restartStore, pkgName, target, mode) },
  })

  const writeLock = createWriteLock()

  const healthController = createHealthController({
    profile: adapters.profile,
    pnpm: adapters.pnpm,
    writeLock,
    pendingRestartNames: async () => {
      const saved = await restartStore.load()
      return saved === null ? [] : restartItemsOf(saved).map((item) => item.packageName)
    },
    log: logInfo,
  })

  const rollback = createRollbackController({
    market: adapters.market,
    pnpm: adapters.pnpm,
    history: historyRepo,
    deferred: deferredQueue,
    writeLock,
    invalidateHealth: () => healthController.invalidate(),
  })

  const onDeferredUpdateSucceeded = async (pkgName: string, installedVersion?: string | null): Promise<void> => {
    await policyRepo.onUpdateSucceeded(pkgName, installedVersion)
    healthController.invalidate()
  }

  const runUpdate = createRunUpdate({
    state,
    ...adapters,
    deferred: deferredQueue,
    rollback,
    onUpdateSucceeded: onDeferredUpdateSucceeded,
  })

  const coordinator = createDeferredCoordinator({
    adapters,
    history: historyRepo,
    state,
    stores: { pending: pendingStore, restart: restartStore },
    queue: deferredQueue,
    runUpdate,
    onUpdateSucceeded: onDeferredUpdateSucceeded,
    isSnoozed: () => snoozeRepo.isActive(),
    bootStartedAt: () => bootStartedAt,
    log: logInfo,
    onError: logError,
  })

  const scheduler = createUpdateScheduler({
    state,
    market: adapters.market,
    history: historyRepo,
    policies: policyRepo,
    snooze: snoozeRepo,
    coordinator,
    runUpdate,
    writeLock,
    invalidateHealth: () => healthController.invalidate(),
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
        health: (opts) => healthController.scan(opts),
        repairHealth: () => healthController.repair(),
        snoozeUntil: () => snoozeRepo.until(),
        setSnooze: async (action) => {
          if (action === 'enable') return await snoozeRepo.activate()
          await snoozeRepo.clear()
          return null
        },
        rollback: (pkgName, version) => rollback.rollbackManual(pkgName, version),
        rollbackVersions: (pkgName) => rollback.options(pkgName),
        changelog: async (pkgName, target, from) => await changelog.fetch(pkgName, target, from),
        history: async () => historyRepo.entries,
        policies: () => policyRepo.all(),
        updatePolicy: (pkgName, patch) => policyRepo.update(pkgName, patch),
        stores: { pending: pendingStore, restart: restartStore },
        bootStartedAt,
        logs: async () => readLogTail(200),
        setConfig: (patch) => {
          const prevInterval = state.config.checkIntervalSeconds
          const prevRetention = state.config.historyRetentionDays
          const next = configStore.patch(patch)
          state.setConfig(next)
          if (next.checkIntervalSeconds !== prevInterval && rescheduleTick !== null) {
            rescheduleTick()
          }
          if (next.historyRetentionDays !== prevRetention) {
            void scheduler.pruneIfDue()
          }
        },
      })
      logInfo('routes mounted')
      return () => { dispose() }
    }, 'dsh-plugin-updater: routes')
  })

  ctx.effect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let pendingTimer: ReturnType<typeof setInterval> | null = null
    let disposed = false
    const scheduleNext = (): void => {
      if (disposed) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => { void scheduler.tick().finally(scheduleNext) }, Math.max(10, state.config.checkIntervalSeconds) * 1000)
    }
    const startPendingTimer = (): void => {
      if (disposed || pendingTimer !== null) return
      pendingTimer = setInterval(() => { if (!disposed) void scheduler.settleDrain() }, 60_000)
    }

    void (async () => {
      await snoozeLoaded
      if (disposed) return
      try {
        await policyRepo.load()
      } catch (error) {
        logError('load-policy', error)
      }
      if (disposed) return
      try {
        await historyRepo.load()
        if (disposed) return
        await scheduler.markEffectiveNow()
      } catch (error) {
        logError('load-history', error)
      }
      if (disposed) return
      await scheduler.pruneIfDue()
      if (disposed) return
      await adapters.market.waitReady()
      if (disposed) return
      try {
        await scheduler.resumeRestartOnBoot()
      } catch (error) {
        logError('restart-resume', error)
      }
      if (disposed) return
      await scheduler.tick()
      if (disposed) return
      rescheduleTick = scheduleNext
      scheduleNext()
      startPendingTimer()
    })().catch((error: unknown) => {
      logError('boot-tick', error)
      if (!disposed) {
        rescheduleTick = scheduleNext
        scheduleNext()
        startPendingTimer()
      }
    })

    return () => {
      disposed = true
      rescheduleTick = null
      if (timer !== null) clearTimeout(timer)
      if (pendingTimer !== null) clearInterval(pendingTimer)
    }
  }, 'dsh-plugin-updater: scheduler')
}
