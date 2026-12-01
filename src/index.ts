/**
 * 插件更新台 —— host 侧入口。
 *
 * 负责把各个模块接在一起：检测 → 豁免 → 更新 → 记录 → 播报。
 * 所有副作用都挂在 `ctx.effect` 上，插件卸载时一并清理。
 */
import type { Context } from '@deepseek-ai/cordis'
import { ConfigStore } from './config.ts'
import { UpdaterState } from './state.ts'
import type { UpdateOutcome } from './updater.ts'
import { lastAttemptAt } from './history.ts'
import type { HistoryEntry } from './history.ts'
import { pruneHistory } from './history-prune.ts'
import { rollbackOptions } from './rollback-plan.ts'
import type { UpdaterConfig } from './types.ts'
import { mountRoutes } from './routes.ts'
import { baseUrl, setMarketPort } from './market.ts'
import { createDeferredStore, PENDING_FILE, RESTART_FILE } from './state-file.ts'
import { createDeferredQueue, verdict } from './deferred.ts'
import { collectNotes, generateWithRetry, backfillPending, successesOn } from './broadcast-scheduler.ts'
import { createChangelogClient, describeChangelog } from './changelog.ts'
import { writeBroadcast, readBroadcast, broadcastExists, listPendingDates, markPending, clearPending } from './broadcast-file.ts'
import { createDailyBroadcast } from './daily-broadcast.ts'
import { createLlmClient, createCustomLlmClient, findLlmService, listModelProviders } from './llm.ts'
import type { LlmClient } from './broadcast.ts'
import { resume, schedule } from './restart-machine.ts'
import type { MachineActions } from './restart-machine.ts'
import { createAdapters } from './adapters.ts'
import { createRunUpdate, settleDeferred, repairRemoved, STALE_PENDING_MS } from './update-flow.ts'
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
  const changelog = createChangelogClient(baseUrl)
  // 一份待办一个存储实例：排队文件与重启文件共用同一套读写。
  const pendingStore = createDeferredStore(PENDING_FILE)
  const restartStore = createDeferredStore(RESTART_FILE)
  // drain 与 restart 是同一个延迟更新接口的两个适配：登记按来源分派到各自存储。
  const deferred = createDeferredQueue({
    drain: pendingStore,
    restart: { register: (name, target) => schedule(restartStore, name, target) },
  })

  // 更新编排：走市场还是 pnpm、何时快照/恢复 bundles、何时排队重启、写什么历史
  // 都收在 update-flow 里；这里只把生产环境的适配器与磁盘队列接进去。
  const runUpdate = createRunUpdate({ state, ...adapters, deferred })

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
      if (result.halted === true) {
        return { ok: done > 0, done, message: result.message }
      }
      if (result.ok) done += 1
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
  const modelLabel = (): string => (state.config.broadcastProvider === 'custom'
    ? `自定义 / ${state.config.broadcastModel}`
    : `${state.config.broadcastProvider} / ${state.config.broadcastModel}`).trim()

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

  /** 生成当天播报。 */
  const generateToday = async (): Promise<{ ok: boolean; filename: string | null }> => {
    const llm = llmFor()
    if (llm === null) return { ok: false, filename: null }
    const date = daily.today()
    const updates = successesOn(state.history, date)
    // 先抓真实的提交说明：没有它，模型只能编造"改了什么"。
    const notes = await collectNotes(changelog, updates)
    const result = await generateWithRetry(llm, broadcastStore, {
      date, updates, notes,
      total: state.snapshot.total,
      generatedAt: state.config.broadcastTime,
      modelLabel: modelLabel(),
    })
    return { ok: result.ok, filename: result.filename }
  }

  /**
   * 回退一个插件。
   *
   * 不给版本时沿用原有行为：用市场的恢复点回退最近一次操作。给了版本且不是
   * 最近一版时，先试那条成功记录的市场操作 id；市场拒绝或没有 id 就 pnpm
   * 直装该旧版本，两种通道都失败才报错。成功后写一条回退记录，并给被回退的
   * 那条成功记录打标记（界面据此把它从回退下拉里移除）。
   */
  const rollbackPlugin = async (name: string, version?: string): Promise<{ ok: boolean; message?: string }> => {
    const succeeded = state.history.filter(h => h.name === name && h.result === 'succeeded' && h.to !== '')
    const latest = succeeded[0]
    const isLatest = version === undefined || version === '' || version === latest?.from
    const record = isLatest ? undefined : succeeded.find(h => h.from === version && h.rolledBackAt === undefined)
    if (!isLatest && record === undefined) return { ok: false, message: `没有可回退到 ${String(version)} 的成功记录` }

    let done: { ok: boolean; message?: string }
    if (record === undefined) {
      // 市场只对做过兼容性校验、留下恢复点的那次操作开放回退。
      const last = state.history.find(h => h.name === name && h.operationId !== undefined)
      const previous = latest?.from ?? ''
      if (last?.operationId !== undefined) {
        done = await adapters.market.rollback(last.operationId)
      } else if (previous !== '') {
        // 直装更新不经过市场，没有恢复点；直接装回上一版。
        const direct = await adapters.pnpm.install(name, previous)
        done = direct.ok ? { ok: true } : { ok: false, message: direct.detail }
      } else {
        return { ok: false, message: '没有可供回退的恢复点' }
      }
    } else {
      const viaMarket = record.operationId === undefined
        ? { ok: false, message: '该记录没有市场操作 id' }
        : await adapters.market.rollback(record.operationId)
      if (viaMarket.ok) {
        done = viaMarket
      } else {
        const direct = await adapters.pnpm.install(name, record.from)
        done = direct.ok
          ? { ok: true }
          : { ok: false, message: `${viaMarket.message ?? '市场回退失败'}；直装也失败：${direct.detail}` }
      }
    }
    if (!done.ok) return done

    const to = record === undefined ? latest?.from ?? '' : record.from
    const marked = record ?? latest
    const finishedAt = new Date().toISOString()
    if (marked !== undefined) {
      const next = state.history.map(entry => entry === marked ? { ...entry, rolledBackAt: finishedAt, rolledBackTo: to } : entry)
      await adapters.history.replace(next)
      state.setHistory(next)
    }
    const entry: HistoryEntry = {
      name, from: latest?.to ?? '', to, result: 'succeeded', note: '回退',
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
        update: runUpdate,
        updateAll: runUpdateAll,
        rollback: rollbackPlugin,
        rollbackVersions: (name) => rollbackOptions(state.history, name, new Date()),
        changelog: async (name, target) => await changelog.fetch(name, target),
        history: async () => await adapters.history.load(),
        stores: { pending: pendingStore, restart: restartStore },
        broadcast: async (date) => {
          const target = date ?? daily.today()
          const content = readBroadcast(target, `${target}-插件更新播报.md`)
            ?? readBroadcast(target, `${target}-插件更新播报（当日无更新内容）.md`)
          return content === null ? null : { date: target, content }
        },
        broadcastDates: async () => [daily.today(), ...daily.pendingBackfill()],
        logs: async () => readLogTail(200),
        models: async () => await listModelProviders(findLlmService(ctx)),
        setConfig: (patch) => { state.setConfig(configStore.patch(patch)) },
      })
      logInfo('routes mounted')
      return () => { dispose() }
    }, 'dsh-plugin-updater: routes')
  })

  ctx.effect(() => {
    /**
     * 续做上一次没能在当场完成的更新。
     *
     * 被"文件正被占用"挡下时，市场只能先停用插件、等重启后文件解锁。重启后
     * 没有别的东西会接着做这件事，所以这里在每次启动时读一下待办并走完剩下的
     * 步骤：停宿主 → 拉起 → 更新 → 重新启用。
     */
    const resumeLastRestart = async (): Promise<void> => {
      // 启动瞬间宿主 HTTP 还没监听，先等它可用再续跑，否则整条链路第一轮必失败。
      await adapters.market.waitReady()
      const saved = await restartStore.load()
      if (saved === null) return
      if (!state.config.allowRestart) {
        logInfo(`重启后更新待办（${saved.packageName}@${saved.target}）：配置禁止自动重启，等你手动重启`)
        return
      }
      const host = adapters.profile.hostActions()
      const actions: MachineActions = {
        ...host,
        // 续跑时的更新走同一条路径：市场失败仍有 pnpm 直装兜底。
        runUpdate: async (name: string) => {
          // 启动瞬间快照还是空的，先拉一次再更新，否则会被当成「不在可更新列表」。
          if (!state.snapshot.items.some((item) => item.name === name)) {
            state.setSnapshot(await adapters.market.detect())
          }
          // 市场可能已经趁启动把事情做完：版本对上就算完成，别再去点一次。
          if (!state.snapshot.items.some((item) => item.name === name)) {
            const installed = (await adapters.market.installedVersions())?.[name] ?? null
            if (installed !== null && installed === saved.target) return { ok: true, message: '重启后已由市场装好' }
          }
          const result = await runUpdate(name, 'restart-resume')
          return result.message === undefined ? { ok: result.ok } : { ok: result.ok, message: result.message }
        },
      }
      const settled = await resume(restartStore, actions)
      if (settled === null) {
        logInfo(`重启后更新完成并已重新启用：${saved.packageName}@${saved.target}（下次启动 DSH 时加载）`)
        return
      }
      logInfo(`重启后更新 ${saved.packageName}@${saved.target}：${settled.phase}${settled.failure === undefined ? '' : ` ${settled.failure.message}`}`)
    }
    void resumeLastRestart().catch((error: unknown) => { logError('restart-resume', error) })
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

    /**
     * 收尾上一次排队中的更新。
     *
     * 市场在排队项完成后不会通知我们，唯一可靠的时机是插件下次启动：
     * 这时读一次操作状态，把结果补进历史，然后清掉登记。
     */
    // 定时器与巡查都会调收尾：单轮最坏要等两分钟，不串行就会并发重入、互相覆盖历史。
    let settling = false
    const settlePendingNow = async (): Promise<void> => {
      const pending = await pendingStore.load()
      if (pending === null) return
      try {
        const op = await adapters.market.operationState(pending.operationId ?? '')
        const installed = (await adapters.market.installedVersions())?.[pending.packageName] ?? null
        const decision = verdict(pending, {
          opState: op?.state ?? 'unknown',
          opFound: op !== null,
          installed: typeof installed === 'string' ? installed : null,
          boot: '',
          hasActiveSessions: false,
          ageMs: Date.now() - Date.parse(pending.since),
          staleMs: STALE_PENDING_MS,
        })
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
     * 一轮巡查。
     *
     * 整体包一层 try/catch：插件跑在宿主进程里，一个未捕获的 Promise 拒绝
     * 会污染宿主日志甚至打断调度，而巡查失败本身是可以下一轮重来的。
     */
    let ticking = false
    const tickOnce = async (): Promise<void> => {
      try {
        await pruneIfDue()
        if (!inActiveWindow(state.config.activeWindow)) return
        // 排队项可能早就完成了：每轮先看它一眼，完成就落历史并放行后续更新。
        await settlePending()
        const snapshot = await adapters.market.detect()
        // 检测失败时保留上一次的列表：把界面清成 0 个插件会让人以为插件都没了。
        if (snapshot.error === undefined || snapshot.error === '') {
          state.setSnapshot(snapshot)
        } else {
          logInfo(`检测失败：${snapshot.error}（保留上一次结果）`)
          state.setSnapshot({ ...state.snapshot, checkedAt: snapshot.checkedAt, error: snapshot.error })
        }
        if (!state.config.autoUpdate) return
        // 同一目标版本失败后先冷静 30 分钟再自动重试。以前是永久拉黑，结果市场
        // 一次临时拒绝（比如「有会话在运行」）就把这个版本挡到用户手动点为止。
        // 冷静期仍然挡着高频重试：文件被占用的失败每 30 秒重来一次没有意义。
        for (const item of snapshot.items) {
          if (item.target === null) continue
          const last = lastAttemptAt(state.history, item.name, item.target)
          if (last !== null && Date.now() - last < AUTO_RETRY_COOLDOWN_MS) continue
          try {
            const result = await runUpdate(item.name, 'auto')
            // 排队或被市场拒绝：本轮到此为止，继续点只会白记失败。
            if (result.halted === true) break
          } catch (error) {
            // 单个插件失败不影响后续插件。
            logError(`自动更新 ${item.name}`, error)
          }
        }
      } catch (error) {
        // 检测整体失败（市场未启动等），下一轮再试。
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
    // 补写上次失败的播报：用真模型，输入是当天已成功的历史记录。
    const backfillClient = llmFor()
    if (backfillClient !== null) {
      void (async () => {
        if (daily.pendingBackfill().length === 0) return
        const notes: Record<string, string[]> = {}
        for (const update of state.history) {
          if (notes[update.name] === undefined) {
            notes[update.name] = describeChangelog(await changelog.fetch(update.name, update.to))
          }
        }
        await backfillPending(
          backfillClient,
          broadcastStore,
          (date) => ({
            date,
            updates: successesOn(state.history, date),
            notes,
            total: state.snapshot.total,
            generatedAt: state.config.broadcastTime,
            modelLabel: modelLabel(),
          }),
        )
      })().catch((error: unknown) => { logError('broadcast-backfill', error) })
    }
    // 启动要做三件事：读回历史、等宿主 HTTP 就绪、再跑第一轮巡查。
    void (async () => {
      try {
        state.setHistory(await adapters.history.load())
      } catch (error) {
        logError('load-history', error)
      }
      // 启动先清一次超期记录，之后交给每天第一次巡查。
      await pruneIfDue()
      await adapters.market.waitReady()
      await tick()
    })().catch((error: unknown) => { logError('boot-tick', error) })
    // 每轮结束后按当前配置重排下一次：改检查间隔后最多再等一轮旧间隔，不用重启。
    let timer: ReturnType<typeof setTimeout>
    const scheduleNext = (): void => {
      timer = setTimeout(() => { void tick().finally(scheduleNext) }, Math.max(10, state.config.checkIntervalSeconds) * 1000)
    }
    scheduleNext()
    // 排队项不会主动通知我们：有登记时每分钟看一眼，装完立刻落历史、放行后续更新。
    const pendingTimer = setInterval(() => { void settlePending() }, 60_000)
    return () => { clearTimeout(timer); clearInterval(pendingTimer) }
  }, 'dsh-plugin-updater: scheduler')

  ctx.effect(() => {
    /** 「今天该不该写」由 daily-broadcast 判定；这里只按时触发，启动时已过点且没写同样会写。 */
    const maybeGenerateToday = async (): Promise<void> => {
      try {
        if (!daily.shouldRun()) return
        await generateToday()
      } catch {
        // 生成失败交给 generateWithRetry 的待补写机制，不向外抛。
      }
    }

    void maybeGenerateToday()
    const timer = setInterval(() => { void maybeGenerateToday() }, 60_000)
    return () => { clearInterval(timer) }
  }, 'dsh-plugin-updater: broadcast')
}
