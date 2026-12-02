/**
 * 插件更新台 —— host 侧入口。
 *
 * 负责把各个模块接在一起：检测 → 豁免 → 更新 → 记录 → 播报。
 * 所有副作用都挂在 `ctx.effect` 上，插件卸载时一并清理。
 */
import type { Context } from '@deepseek-ai/cordis'
import { ConfigStore } from './config.ts'
import { UpdaterState } from './state.ts'
import { lastAttemptAt, markEffective } from './history.ts'
import type { HistoryEntry } from './history.ts'
import { pruneHistory } from './history-prune.ts'
import { rollbackOptions } from './rollback-plan.ts'
import type { UpdaterConfig } from './types.ts'
import { mountRoutes } from './routes.ts'
import { baseUrl, setMarketPort } from './market.ts'
import { createDeferredStore, PENDING_FILE, RESTART_FILE } from './state-file.ts'
import { createDeferredQueue } from './deferred.ts'
import { generateWithRetry, backfillPending, successesOn } from './broadcast-scheduler.ts'
import type { GenerateResult } from './broadcast-scheduler.ts'
import { createChangelogClient, describeChangelog } from './changelog.ts'
import {
  writeBroadcast, readBroadcast, broadcastExists, listBroadcastDates,
  listPendingDates, markPending, clearPending,
  listReadBroadcastDates, markBroadcastRead, shouldPushBroadcast,
  markAppended,
} from './broadcast-file.ts'

import { createDailyBroadcast } from './daily-broadcast.ts'
import { createLlmClient, createCustomLlmClient, findLlmService, listModelProviders, probeLlm } from './llm.ts'
import type { LlmClient } from './broadcast.ts'
import { createBroadcastSync } from './broadcast-sync.ts'
import { schedule } from './restart-machine.ts'
import { createRestartResume } from './resume-restart.ts'
import { createAdapters } from './adapters.ts'
import { createRunUpdate, drainDecision, settleDeferred, repairRemoved } from './update-flow.ts'
import { logError, logInfo, readLogTail } from './log.ts'
import { inActiveWindow } from './window.ts'

/** Cordis 插件名。 */
export const name = 'dsh-plugin-updater'

/** 依赖的宿主服务。 */
export const inject = ['webServer']

export { DEFAULT_CONFIG, normalizeConfig } from './config.ts'

/** 自动更新对同一版本的冷静期：失败后 30 分钟内不再自动重试。 */
const AUTO_RETRY_COOLDOWN_MS = 30 * 60_000

/** 对外再导出活动时段判定，便于测试与排查。 */
export { inActiveWindow }

/** 挂载插件。 */
export function apply(ctx: Context, config?: Partial<UpdaterConfig>): void {
  logInfo('apply() entered')
  const configStore = new ConfigStore()
  const state = new UpdaterState(configStore.load(config))
  const adapters = createAdapters()
  // 宿主进程的启动时刻：早于它写下的"重启后生效"提示，说明那次重启已经发生过。
  const bootStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString()
  const changelog = createChangelogClient()
  // 一份待办一个存储实例：排队文件与重启文件共用同一套读写。
  const pendingStore = createDeferredStore(PENDING_FILE)
  const restartStore = createDeferredStore(RESTART_FILE)
  // drain 与 restart 是同一个延迟更新接口的两个适配：登记按来源分派到各自存储。
  const deferred = createDeferredQueue({
    drain: pendingStore,
    restart: { register: (pkgName, target) => schedule(restartStore, pkgName, target) },
  })

  // 更新编排：走市场还是 pnpm、何时快照/恢复 bundles、何时排队重启、写什么历史
  // 都收在 update-flow 里；这里只把生产环境的适配器与磁盘队列接进去。
  const runUpdate = createRunUpdate({ state, ...adapters, deferred })

  /** 重排巡查定时器的回调，由 scheduler effect 挂载，改小检查间隔时立即生效。 */
  let rescheduleTick: (() => void) | null = null

  /** 推进跨进程重启链路的入口（工厂内部防重入），启动时与排入待办后均可触发。 */
  const resumeLastRestart = createRestartResume({
    store: restartStore,
    config: () => state.config,
    hostActions: (options) => adapters.profile.hostActions(options),
    snapshotHas: (pkgName) => state.snapshot.items.some((item) => item.name === pkgName),
    detect: () => adapters.market.detect(),
    setSnapshot: (snapshot) => { state.setSnapshot(snapshot) },
    installedVersions: () => adapters.market.installedVersions(),
    runUpdate,
    history: () => state.history,
    bootStartedAt: () => bootStartedAt,
    waitReady: () => adapters.market.waitReady(),
    log: logInfo,
  })

  /**
   * 依次更新全部可更新插件。
   *
   * 必须串行：市场同一时刻只允许一个更新操作，并发提交只会互相打断。
   * 一旦某个插件被排进队列或被市场拒绝，后面的再点也没有意义，直接停。
   */
  const runUpdateAll = async (): Promise<{ ok: boolean; done: number; message?: string }> => {
    const items = [...state.snapshot.items]
    let done = 0
    for (const item of items) {
      const result = await runUpdate(item.name)
      if (result.needsRestart === true && state.config.allowRestart) {
        void resumeLastRestart(false).catch((error: unknown) => { logError('restart-trigger', error) })
      }
      if (result.halted === true) {
        return { ok: done > 0, done, message: result.message }
      }
      if (result.ok) {
        done += 1
        void syncTodayBroadcast()
      }
    }
    return { ok: true, done }
  }

  /**
   * 按配置选模型通道：选了「自定义」就走 OpenAI 兼容接口，否则用宿主模型服务。
   * 配置不全或宿主没暴露模型服务时返回 null，由调用方当不可用处理。
   */
  const llmFor = (): LlmClient | null => {
    const cfg = state.config
    if (cfg.broadcastProvider === 'custom') {
      if (cfg.broadcastModel === '' || cfg.broadcastCustomBaseUrl === '') return null
      return createCustomLlmClient({ baseUrl: cfg.broadcastCustomBaseUrl, apiKey: cfg.broadcastCustomApiKey, model: cfg.broadcastModel })
    }
    const service = findLlmService(ctx)
    if (service === null) return null
    return createLlmClient(service, {
      provider: cfg.broadcastProvider, model: cfg.broadcastModel, reasoningEffort: cfg.broadcastReasoningEffort,
    })
  }

  /** 播报末尾署的模型名。 */
  const modelLabel = (): string => {
    const provider = state.config.broadcastProvider.trim()
    const model = state.config.broadcastModel.trim()
    if (provider === 'custom') return `自定义 / ${model || '未命名模型'}`
    if (provider === '' && model === '') return '宿主默认模型'
    if (provider === '') return model
    if (model === '') return `${provider} / 默认模型`
    return `${provider} / ${model}`
  }

  /**
   * 每日播报规则：今天该不该写、哪天要补写、何时算写完，都收在 daily-broadcast 里；
   * 这里只把磁盘读写与配置接进去。
   */
  const daily = createDailyBroadcast({
    exists: broadcastExists,
    pending: listPendingDates,
    markDone: clearPending,
    time: () => state.config.broadcastTime,
  })
  const broadcastStore = {
    write: writeBroadcast, markPending, listPending: listPendingDates, clearPending: daily.markDone,
  }

  /** 生成某一天的播报（缺省今天），失败会记为待补写。 */
  const generateForDate = async (date: string): Promise<{ ok: boolean; filename: string | null; reason?: string }> => {
    const llm = llmFor()
    if (llm === null) return { ok: false, filename: null, reason: '没有可用的模型服务' }
    const updates = successesOn(state.history, date)
    // 先抓真实的说明：没有它，模型只能编造"改了什么"。
    const notes: Record<string, string[]> = {}
    const sources: Record<string, string> = {}
    for (const update of updates) {
      const found = await changelog.fetch(update.name, update.to, update.from)
      notes[update.name] = describeChangelog(found)
      sources[update.name] = found.kind
    }
    const result = await generateWithRetry(llm, broadcastStore, {
      date, updates, notes, sources,
      total: state.snapshot.total,
      generatedAt: state.config.broadcastTime,
      modelLabel: modelLabel(),
    })
    if (result.ok) {
      logInfo(`播报已写入：${result.filename ?? date}`)
      for (const update of updates) {
        if (update.needsRestart !== true) markAppended(date, update.name, update.to)
      }
    } else logInfo(`播报生成失败（${date}）：${result.reason ?? '原因未知'}，已记为待补写`)
    return result
  }

  /** 增量播报：每次更新成功后追加一条；到点收尾写「当日无更新」。实现见 broadcast-sync.ts。 */
  const broadcastSync = createBroadcastSync({
    history: () => state.history,
    today: () => daily.today(),
    config: () => state.config,
    llm: llmFor,
    modelLabel,
    changelog,
    log: logInfo,
  })
  const syncTodayBroadcast = async (): Promise<void> => broadcastSync.sync()
  const closeDayIfDue = (): void => broadcastSync.closeDay()


  /** 补写待办写之前先抓一次提交说明：所有待补日期共用，别一天抓一遍。 */
  const notesForHistory = async (): Promise<Record<string, string[]>> => {
    const notes: Record<string, string[]> = {}
    for (const update of state.history) {
      if (update.result === 'succeeded' && update.note !== '回退' && notes[update.name] === undefined) {
        notes[update.name] = describeChangelog(await changelog.fetch(update.name, update.to, update.from))
      }
    }
    return notes
  }

  /** 补写全部待补日期；待补写只记录了日期，输入按当天历史现拼。 */
  const backfillAll = async (llm: LlmClient): Promise<GenerateResult[]> => {
    const notes = await notesForHistory()
    return await backfillPending(llm, broadcastStore, (date) => ({
      date,
      updates: successesOn(state.history, date),
      notes,
      total: state.snapshot.total,
      generatedAt: state.config.broadcastTime,
      modelLabel: modelLabel(),
    }))
  }

  /** 把补写结果写进日志；成功几天、失败几天、为什么失败。 */
  const logBackfill = (filled: GenerateResult[]): void => {
    const failed = filled.filter(item => !item.ok)
    logInfo(`播报补写：成功 ${filled.length - failed.length} 天，仍失败 ${failed.length} 天${
      failed.length > 0 ? `（${failed.map(item => item.reason ?? '原因未知').join('；')}）` : ''
    }`)
  }

  /**
   * 回退一个插件。
   *
   * 严格按未回退的成功更新记录匹配：优先走该记录的市场操作 id，没有操作 id
   * （例如直装记录）或市场拒绝时改用直装退回该记录的旧版本，绝不跨记录误借旧操作 id。
   */
  const rollbackPlugin = async (pkgName: string, version?: string): Promise<{ ok: boolean; message?: string }> => {
    const succeeded = state.history.filter(
      h => h.name === pkgName && h.result === 'succeeded' && h.to !== '' && h.note !== '回退' && h.rolledBackAt === undefined,
    )
    const latest = succeeded[0]
    const isLatest = version === undefined || version === '' || version === latest?.from
    const targetRecord = isLatest ? latest : succeeded.find(h => h.from === version)
    if (targetRecord === undefined) {
      return { ok: false, message: version === undefined || version === '' ? '没有可供回退的恢复点' : `没有可回退到 ${String(version)} 的成功记录` }
    }

    let done: { ok: boolean; message?: string }
    if (targetRecord.operationId !== undefined) {
      const viaMarket = await adapters.market.rollback(targetRecord.operationId)
      if (viaMarket.ok) {
        done = viaMarket
      } else if (targetRecord.from !== '') {
        const direct = await adapters.pnpm.install(pkgName, targetRecord.from)
        done = direct.ok
          ? { ok: true }
          : { ok: false, message: `${viaMarket.message ?? '市场回退失败'}；直装也失败：${direct.detail}` }
      } else {
        done = viaMarket
      }
    } else if (targetRecord.from !== '') {
      // 直装更新不经过市场，没有恢复点；直接装回上一版。
      const direct = await adapters.pnpm.install(pkgName, targetRecord.from)
      done = direct.ok ? { ok: true } : { ok: false, message: direct.detail }
    } else {
      return { ok: false, message: '没有可供回退的恢复点' }
    }
    if (!done.ok) return done

    const to = targetRecord.from
    const finishedAt = new Date().toISOString()
    const next = state.history.map(entry => entry === targetRecord ? { ...entry, rolledBackAt: finishedAt, rolledBackTo: to } : entry)
    await adapters.history.replace(next)
    state.setHistory(next)
    const entry: HistoryEntry = {
      name: pkgName, from: latest?.to ?? targetRecord.to, to, result: 'succeeded', note: '回退',
      trigger: 'manual', finishedAt, status: 'succeeded', installedVersion: to,
    }
    state.setHistory(await adapters.history.append(entry))
    return { ok: true, message: to === '' ? '已回退' : `已回退到 ${to}` }
  }

  // 宿主的 Web 服务必须经 ctx.inject 回调取得；直接读 ctx.webServer 是 undefined。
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
          if (result.needsRestart === true && state.config.allowRestart) {
            void resumeLastRestart(false).catch((error: unknown) => { logError('restart-trigger', error) })
          }
          void syncTodayBroadcast()
          return result
        },
        updateAll: runUpdateAll,
        rollback: rollbackPlugin,
        rollbackVersions: (pkgName) => rollbackOptions(state.history, pkgName, new Date()),
        changelog: async (pkgName, target) => await changelog.fetch(pkgName, target),
        history: async () => await adapters.history.load(),
        stores: { pending: pendingStore, restart: restartStore },
        bootStartedAt,
        broadcast: async (date) => {
          const target = date ?? listBroadcastDates()[0] ?? daily.today()
          const content = readBroadcast(target, `${target}-插件更新播报.md`)
            ?? readBroadcast(target, `${target}-插件更新播报（当日无更新内容）.md`)
          return content === null ? null : { date: target, content }
        },
        broadcastDates: async () => listBroadcastDates(),
        broadcastUnread: async () => {
          const today = daily.today()
          const available = broadcastExists(today) ? today : null
          return { date: available, unread: shouldPushBroadcast(available, listReadBroadcastDates()) }
        },
        markBroadcastRead: async (date) => {
          markBroadcastRead(date)
          return { ok: true }
        },
        logs: async () => readLogTail(200),
        models: async () => await listModelProviders(findLlmService(ctx)),
        probeLlm: async (override) => {
          const configured = override?.provider === undefined && state.config.broadcastProvider === 'custom'
          if (configured) {
            return { ok: false, error: '自定义接口不走宿主的试调通道，请直接生成一次播报验证', chunks: [] }
          }
          const service = findLlmService(ctx)
          if (service === null) return { ok: false, error: '没有找到 DSH 的模型服务', chunks: [] }
          return await probeLlm(service, {
            provider: override?.provider ?? state.config.broadcastProvider,
            model: override?.model ?? state.config.broadcastModel,
            reasoningEffort: override?.omitReasoning === true
              ? undefined
              : override?.reasoningEffort ?? state.config.broadcastReasoningEffort,
          })
        },
        generateBroadcast: async (date) => await generateForDate(date ?? daily.today()),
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
    void resumeLastRestart(true).catch((error: unknown) => { logError('restart-resume', error) })
    return () => undefined
  }, 'dsh-plugin-updater: restart-resume')

  ctx.effect(() => {
    /** 当天的清理是否已经做过（按本机日期判断）。 */
    let prunedDay = ''
    /**
     * 按保留期清理历史并写回。
     *
     * 启动时跑一次，之后每天第一次巡查再跑一次；失败不影响更新，下次巡查重试。
     */
    const pruneIfDue = async (): Promise<void> => {
      const day = new Date().toDateString()
      if (prunedDay === day) return
      try {
        const entries = await adapters.history.load()
        const kept = pruneHistory(entries, new Date(), state.config.historyRetentionDays)
        if (kept.length !== entries.length) {
          await adapters.history.replace(kept)
          state.setHistory(kept)
          logInfo(`历史清理：删除 ${entries.length - kept.length} 条超过 ${state.config.historyRetentionDays} 天的记录`)
        }
        prunedDay = day
      } catch (error) {
        logError('prune-history', error)
      }
    }

    // 定时器与巡查都会调收尾：单轮最坏要等两分钟，不串行就会并发重入、互相覆盖历史。
    let settling = false
    const settlePendingNow = async (): Promise<void> => {
      const pending = await pendingStore.load()
      if (pending === null) return
      try {
        const decision = await drainDecision(adapters.market, pending)
        if (decision.kind === 'wait' || decision.kind === 'continue') return
        // 排队项是市场自己在关机时执行的：它失败后删掉了插件也不会告诉我们，只能这里补。
        if (decision.kind === 'failed') await repairRemoved(adapters, pending.packageName, pending.from ?? '', logInfo)
        state.setHistory(await settleDeferred(adapters.history, pending, decision))
        await pendingStore.clear()
        logInfo(`排队更新收尾 ${pending.packageName}：${decision.kind}`)
      } catch (error) {
        logError('settlePending', error)
      }
    }
    const settlePending = async (): Promise<void> => {
      if (settling) return
      settling = true
      try {
        await settlePendingNow()
      } finally {
        settling = false
      }
    }

    /**
     * 重启之后，把重启前写下的「重启 DSH 后生效」落实成「已生效」并写回磁盘。
     * 只改显示不够：播报要靠它判断这条更新是不是真的生效了。
     */
    const markEffectiveNow = async (): Promise<void> => {
      const next = markEffective(state.history, bootStartedAt)
      if (!next.some((entry, index) => entry !== state.history[index])) return
      state.setHistory(next)
      await adapters.history.replace(next)
    }

    let ticking = false
    const tickOnce = async (): Promise<void> => {
      try {
        await pruneIfDue()
        // 放在时段判断之前：半夜重启完成的更新，早上开 DSH 时也要立刻改口。
        await markEffectiveNow()
        if (!inActiveWindow(state.config.activeWindow)) return
        // 排队项可能早就完成了：每轮先看它一眼，完成就落历史并放行后续更新。
        await settlePending()
        // 重启待办常常卡在"等会话结束"：每轮都再看一眼，不必等下次启动才继续。
        await resumeLastRestart(false).catch((error: unknown) => { logError('restart-tick', error) })
        // 重启完成、提示改成"已生效"之后，把这次更新写进当天播报。
        void syncTodayBroadcast()
        const snapshot = await adapters.market.detect()
        // 检测失败时保留上一次的列表：把界面清成 0 个插件会让人以为插件都没了。
        if (snapshot.error === undefined || snapshot.error === '') {
          state.setSnapshot(snapshot)
        } else {
          logInfo(`检测失败：${snapshot.error}（保留上一次结果）`)
          state.setSnapshot({ ...state.snapshot, checkedAt: snapshot.checkedAt, error: snapshot.error })
        }
        if (!state.config.autoUpdate) return
        for (const item of snapshot.items) {
          if (item.target === null) continue
          const last = lastAttemptAt(state.history, item.name, item.target)
          if (last !== null && Date.now() - last < AUTO_RETRY_COOLDOWN_MS) continue
          try {
            const result = await runUpdate(item.name, 'auto')
            if (result.needsRestart === true && state.config.allowRestart) {
              void resumeLastRestart(false).catch((error: unknown) => { logError('restart-trigger', error) })
            }
            void syncTodayBroadcast()
            if (result.halted === true) break
          } catch (error) {
            // 单个插件失败不影响后续插件。
            logError(`自动更新 ${item.name}`, error)
          }
        }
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

    // 启动按顺序执行：先读回历史 → 清理超期 → 补写未完成播报 → 等宿主就绪 → 跑第一轮巡查 → 启动周期定时器。
    void (async () => {
      try {
        state.setHistory(await adapters.history.load())
      } catch (error) {
        logError('load-history', error)
      }
      await pruneIfDue()

      const backfillClient = llmFor()
      if (backfillClient !== null && daily.pendingBackfill().length > 0) {
        try {
          logBackfill(await backfillAll(backfillClient))
        } catch (error) {
          logError('broadcast-backfill', error)
        }
      }

      await adapters.market.waitReady()
      await tick()
      scheduleNext()
    })().catch((error: unknown) => {
      logError('boot-tick', error)
      scheduleNext()
    })

    // 待补写不能只在启动时试一次：启动瞬间模型服务常常还没就绪，失败后隔一段时间再试。
    let backfillTries = 0
    let lastBackfillAt = Date.now()
    const retryBackfill = async (): Promise<void> => {
      if (backfillTries >= 3) return
      if (daily.pendingBackfill().length === 0) return
      const client = llmFor()
      if (client === null) return
      backfillTries += 1
      try {
        logBackfill(await backfillAll(client))
      } catch (error) {
        logError('broadcast-backfill-retry', error)
      }
    }

    // 排队项不会主动通知我们：有登记时每分钟看一眼，装完立刻落历史、放行后续更新。
    const pendingTimer = setInterval(() => {
      void settlePending()
      if (Date.now() - lastBackfillAt >= 10 * 60_000) {
        lastBackfillAt = Date.now()
        void retryBackfill()
      }
    }, 60_000)
    return () => {
      disposed = true
      rescheduleTick = null
      if (timer !== null) clearTimeout(timer)
      clearInterval(pendingTimer)
    }
  }, 'dsh-plugin-updater: scheduler')

  ctx.effect(() => {
    /**
     * 播报不再固定在某个时刻生成：每次更新成功后立即追加一条。
     * 这里每分钟做两件事：把还没写进播报的更新补上；到点还没有播报文件时写"当日无更新"。
     */
    const run = (): void => {
      void syncTodayBroadcast()
      closeDayIfDue()
    }
    run()
    const timer = setInterval(run, 60_000)
    return () => { clearInterval(timer) }
  }, 'dsh-plugin-updater: broadcast')
}
