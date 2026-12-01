/**
 * 插件更新台 —— host 侧入口。
 *
 * 负责把各个模块接在一起：检测 → 豁免 → 更新 → 记录 → 播报。
 * 所有副作用都挂在 `ctx.effect` 上，插件卸载时一并清理。
 */
import type { Context } from '@deepseek-ai/cordis'
import { normalizeConfig } from './config.ts'
import { UpdaterState } from './state.ts'
import type { UpdateOutcome } from './updater.ts'
import type { UpdaterConfig } from './types.ts'
import { directUpdate } from './pnpm-update.ts'
import { mountRoutes } from './routes.ts'
import { detect } from './detector.ts'
import { baseUrl, createMarketClient, createUpdateApi, fetchInstalledVersions, fetchOperationState, setMarketPort, waitForMarketReady } from './market.ts'
import { updateOne, needsRestart, isRetryable } from './updater.ts'
import { appendEntry, createMemoryStore } from './history.ts'
import type { Trigger } from './history.ts'
import { createHistoryStore, createStateStore, readPending, writePending, clearPendingUpdate } from './state-file.ts'
import { judgePending } from './pending.ts'
import { readConfigFile, writeConfigFile } from './config-file.ts'
import { workspaceFile, profileDirs, readBundles, restoreBundles } from './profile-file.ts'
import { applyExemption } from './exemption.ts'
import { collectNotes, generateWithRetry, backfillPending, formatDate, successesOn } from './broadcast-scheduler.ts'
import { createChangelogClient, describeChangelog } from './changelog.ts'
import { writeBroadcast, readBroadcast, broadcastExists, listPendingDates, markPending, clearPending } from './broadcast-file.ts'
import { reachedBroadcastTime } from './clock.ts'
import { createLlmClient, createCustomLlmClient, findLlmService, listModelProviders } from './llm.ts'
import type { LlmClient } from './broadcast.ts'
import { resume, schedule } from './restart-machine.ts'
import type { MachineActions } from './restart-machine.ts'
import { createHostActions } from './host-actions.ts'
import { logError, logInfo, readLogTail } from './log.ts'
import { inActiveWindow } from './window.ts'

/** Cordis 插件名。 */
export const name = 'dsh-plugin-updater'

/** 依赖的宿主服务。 */
export const inject = ['webServer']

/**
 * 排队登记的存活上限。
 *
 * 市场把更新挂进队列后，等会话让出就会执行；但如果中途 DSH 重启过，
 * 那条操作记录随旧进程一起消失，登记会永远卡住后续更新。
 */
const STALE_PENDING_MS = 6 * 60 * 60 * 1000

export { DEFAULT_CONFIG, normalizeConfig } from './config.ts'

/** 对外再导出活动时段判定，便于测试与排查。 */
export { inActiveWindow }

/** 挂载插件。 */
export function apply(ctx: Context, config?: Partial<UpdaterConfig>): void {
  logInfo('apply() entered')
  const resolved = normalizeConfig({ ...readConfigFile(), ...(config ?? {}) })
  const state = new UpdaterState(resolved)
  const market = createMarketClient()
  const changelog = createChangelogClient(baseUrl)
  const updateApi = createUpdateApi()
  const historyStore = createHistoryStore()
  const restartStore = createStateStore()
  const memoryHistory = createMemoryStore()

  /**
   * 更新一个插件并落历史。
   *
   * `halted` 表示本轮不该再继续尝试别的插件：市场同一时刻只允许一个更新
   * 操作，硬着头皮往下点只会收到 OPERATION_BUSY，白记一堆失败。
   */
  const runUpdate = async (name: string, trigger: Trigger = 'manual'): Promise<{ ok: boolean; message?: string; halted?: boolean }> => {
    const item = state.snapshot.items.find(i => i.name === name)
    if (item === undefined) return { ok: false, message: '该插件不在可更新列表中' }

    // 上一轮触发后市场还在排队：再点也是被拒，直接告诉用户等它。
    // 但如果这条登记已经很旧（市场进程重启过、操作早就没了），就不再拦着。
    const queued = readPending()
    if (queued !== null) {
      const ageMs = Date.now() - Date.parse(queued.since)
      if (Number.isFinite(ageMs) && ageMs < STALE_PENDING_MS) {
        return { ok: false, message: `${queued.name} 仍在排队（${queued.note}），等它完成后再更新其它插件`, halted: true }
      }
      logInfo(`排队登记已过期或时间戳损坏，丢弃：${queued.name}（${queued.since}）`)
      clearPendingUpdate()
    }

    // 暂缓版本必须先写进 profile 的 minimumReleaseAgeExclude，否则市场一定会
    // 以 UPDATE_REJECTED 拒绝；失败原因要落日志，不能再静默吞掉。
    if (item.held && item.target !== null) {
      const file = workspaceFile()
      if (file === null) {
        logInfo(`豁免跳过 ${name}@${item.target}：找不到 pnpm-workspace.yaml（候选 ${profileDirs().join(' | ')}）`)
      } else {
        const merged = applyExemption(file, name, item.target)
        logInfo(`豁免 ${name}@${item.target}：changed=${String(merged.changed)}${merged.reason === undefined ? '' : ` reason=${merged.reason}`}`)
      }
    }

    // 市场更新失败后会还原 package.json，却不还原它自己摘掉的 bundles：插件会
    // 因此从"启用"变成"停用"。先留一份快照，失败后补回去。
    const bundlesBefore = readBundles()
    const outcome = await updateOne(updateApi, item)

    // 市场把这次更新挂进 drain 队列等会话让出：这不是失败，也不能算完成。
    // 记下操作 id，等下一个插件启动时再去看它到底有没有装成。
    if (outcome.result === 'deferred') {
      if (outcome.operationId !== undefined) {
        writePending({
          name, operationId: outcome.operationId,
          from: outcome.from, to: outcome.to,
          note: outcome.note ?? '', since: new Date().toISOString(),
        })
      }
      logInfo(`排队 ${name}：${outcome.note ?? ''}`)
      return { ok: true, message: outcome.note ?? '已排队，稍后自动执行', halted: true }
    }

    // 市场通道失败时改用 pnpm 直装：市场会把几乎整个 node_modules 重装一遍，
    // 撞上被运行中进程占用的原生模块就改名失败；直装只动有变化的包。
    let final: UpdateOutcome = outcome
    // 市场说「没装」说明插件目录已被清空：此时 pnpm 直装只会撞上「目录不是空的」
    // 再失败一次（os error 145），修复要交给市场重装或重启时的启动修复。
    const missing = outcome.failure?.code?.includes('NOT_INSTALLED') === true
    if (outcome.result === 'failed' && item.target !== null && !missing) {
      const direct = await directUpdate(name, item.target)
      logInfo(`pnpm 直装兜底 ${name}@${item.target}：${direct.ok ? '成功' : '失败'} ${direct.detail}`)
      if (direct.ok) {
        final = {
          name, from: outcome.from, to: item.target, result: 'succeeded',
          note: '市场通道失败，已用 pnpm 直装，重启 DSH 后生效',
          finishedAt: new Date().toISOString(),
          ...(outcome.operationId === undefined ? {} : { operationId: outcome.operationId }),
        }
      }
    }

    const entries = await appendEntry(historyStore, { ...final, trigger })
    state.setHistory(entries)
    await memoryHistory.save(entries)

    // 需要重启才能继续的插件必须保持"停用"：占着文件的正是它自己，重新启用
    // 等于把文件又锁上，重启后照样改不了名。
    const pendingRestart = final.result === 'failed' && needsRestart(final.failure)
    // 市场失败后会留下"插件被摘掉 bundles"的现场（表现为"停用"）：有用快照就补回去。
    if (bundlesBefore !== null && restoreBundles(bundlesBefore, pendingRestart ? name : undefined)) {
      logInfo(`补回被市场摘掉的 bundles：${name}`)
    }

    if (final.result === 'succeeded') {
      // 快照里的这一项已经过时：不删掉，界面会一直显示「可更新」。
      state.setSnapshot({ ...state.snapshot, items: state.snapshot.items.filter(entry => entry.name !== name) })
      return final.note === undefined ? { ok: true } : { ok: true, message: final.note }
    }
    if (pendingRestart) {
      await schedule(restartStore, name, item.target ?? '')
      // halted：市场同一时刻只允许一个更新，后面的插件这轮不该再点。
      return { ok: false, message: '插件被占用，已排入重启后更新队列', halted: true }
    }
    // 市场忙属于"稍后再来"，不是这次插件的问题，别把整轮都记成失败。
    return { ok: false, message: final.failure?.message ?? '更新失败', halted: isRetryable(final.failure) }
  }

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

  /** 生成当天播报。 */
  const generateToday = async (): Promise<{ ok: boolean; filename: string | null }> => {
    const llm = llmFor()
    if (llm === null) return { ok: false, filename: null }
    const date = formatDate()
    const store = {
      write: writeBroadcast, markPending, listPending: listPendingDates, clearPending,
    }
    const updates = successesOn(state.history as never, date)
    // 先抓真实的提交说明：没有它，模型只能编造"改了什么"。
    const notes = await collectNotes(changelog, updates)
    const result = await generateWithRetry(llm, store, {
      date, updates, notes,
      total: state.snapshot.total,
      generatedAt: state.config.broadcastTime,
      modelLabel: modelLabel(),
    })
    return { ok: result.ok, filename: result.filename }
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
        const snapshot = await detect(market)
        state.setSnapshot(snapshot)
        return snapshot
      },
      update: runUpdate,
      updateAll: runUpdateAll,
      rollback: async (name) => {
        // 回退按 operationId 定位：市场只对做过兼容性校验、留下恢复点的那次
        // 操作开放回退。找不到记录就说明没有可回退的恢复点。
        const last = state.history.find(h => h.name === name && h.operationId !== undefined)
        if (last?.operationId === undefined) {
          return { ok: false, message: '没有可供回退的恢复点' }
        }
        const res = await fetch(`${baseUrl()}/dsh-market/api/v1/rollback`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operationId: last.operationId }),
        })
        if (!res.ok) {
          const body = await res.json().catch(() => null) as { error?: string } | null
          return { ok: false, message: body?.error ?? `HTTP ${res.status}` }
        }
        return { ok: true }
      },
      history: async () => await historyStore.load(),
      broadcast: async (date) => {
        const target = date ?? formatDate()
        const content = readBroadcast(target, `${target}-插件更新播报.md`)
          ?? readBroadcast(target, `${target}-插件更新播报（当日无更新内容）.md`)
        return content === null ? null : { date: target, content }
      },
      broadcastDates: async () => [formatDate(), ...listPendingDates()],
      logs: async () => readLogTail(200),
      models: async () => await listModelProviders(findLlmService(ctx)),
      setConfig: (patch) => { state.patchConfig(normalizeConfig({ ...state.config, ...patch })); writeConfigFile(state.config) },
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
      await waitForMarketReady()
      const saved = await restartStore.load()
      if (saved === null) return
      if (!state.config.allowRestart) {
        logInfo(`重启后更新待办（${saved.packageName}@${saved.target}）：配置禁止自动重启，等你手动重启`)
        return
      }
      const host = createHostActions()
      const actions: MachineActions = {
        ...host,
        // 续跑时的更新走同一条路径：市场失败仍有 pnpm 直装兜底。
        runUpdate: async (name: string) => {
          // 启动瞬间快照还是空的，先拉一次再更新，否则会被当成「不在可更新列表」。
          if (!state.snapshot.items.some((item) => item.name === name)) {
            state.setSnapshot(await detect(market))
          }
          // 市场可能已经趁启动把事情做完：版本对上就算完成，别再去点一次。
          if (!state.snapshot.items.some((item) => item.name === name)) {
            const installed = (await fetchInstalledVersions())?.[name] ?? null
            if (installed !== null && installed === saved.target) return { ok: true, message: '重启后已由市场装好' }
          }
          const result = await runUpdate(name, 'auto')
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
    /**
     * 收尾上一次排队中的更新。
     *
     * 市场在排队项完成后不会通知我们，唯一可靠的时机是插件下次启动：
     * 这时读一次操作状态，把结果补进历史，然后清掉登记。
     */
    // 定时器与巡查都会调收尾：单轮最坏要等两分钟，不串行就会并发重入、互相覆盖历史。
    let settling = false
    const settlePendingNow = async (): Promise<void> => {
      const pending = readPending()
      if (pending === null) return
      try {
        const op = await fetchOperationState(pending.operationId)
        const installed = (await fetchInstalledVersions())?.[pending.name] ?? null
        const verdict = judgePending({
          opState: op?.state ?? 'unknown',
          opFound: op !== null,
          installed: typeof installed === 'string' ? installed : null,
          target: pending.to,
          ageMs: Date.now() - Date.parse(pending.since),
          staleMs: STALE_PENDING_MS,
        })
        if (verdict.kind === 'wait') return
        const entries = await appendEntry(historyStore, verdict.kind === 'succeeded'
          ? {
              name: pending.name, from: pending.from, to: verdict.to, result: 'succeeded' as const,
              finishedAt: new Date().toISOString(), trigger: 'auto' as const,
            }
          : {
              name: pending.name, from: pending.from, to: pending.to, result: 'failed' as const,
              failure: { code: verdict.code, message: verdict.message },
              finishedAt: new Date().toISOString(), trigger: 'auto' as const,
            })
        state.setHistory(entries)
        await memoryHistory.save(entries)
        clearPendingUpdate()
        logInfo(`排队更新收尾 ${pending.name}：${verdict.kind}`)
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
        if (!inActiveWindow(state.config.activeWindow)) return
        // 排队项可能早就完成了：每轮先看它一眼，完成就落历史并放行后续更新。
        await settlePending()
        const snapshot = await detect(market)
        // 检测失败时保留上一次的列表：把界面清成 0 个插件会让人以为插件都没了。
        if (snapshot.error === undefined || snapshot.error === '') {
          state.setSnapshot(snapshot)
        } else {
          logInfo(`检测失败：${snapshot.error}（保留上一次结果）`)
          state.setSnapshot({ ...state.snapshot, checkedAt: snapshot.checkedAt, error: snapshot.error })
        }
        if (!state.config.autoUpdate) return
        // 同一目标版本上永久失败过的，不再每轮重试：Windows 下 pnpm 替换被占用的
        // 插件目录前会先清空目标目录，重试一次就多一次把插件弄坏的机会。
        const dead = new Set(
          state.history
            .filter(entry => entry.result === 'failed' && !isRetryable(entry.failure))
            .map(entry => `${entry.name}@${entry.to}`),
        )
        for (const item of snapshot.items) {
          if (item.target !== null && dead.has(`${item.name}@${item.target}`)) continue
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
        const pendingDates = listPendingDates()
        if (pendingDates.length === 0) return
        const notes: Record<string, string[]> = {}
        for (const update of state.history) {
          if (notes[update.name] === undefined) {
            notes[update.name] = describeChangelog(await changelog.fetch(update.name, update.to))
          }
        }
        await backfillPending(
          backfillClient,
          { write: writeBroadcast, markPending, listPending: listPendingDates, clearPending },
          (date) => ({
            date,
            updates: successesOn(state.history as never, date),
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
        state.setHistory(await historyStore.load())
      } catch (error) {
        logError('load-history', error)
      }
      await waitForMarketReady()
      await tick()
    })().catch((error: unknown) => { logError('boot-tick', error) })
    const timer = setInterval(() => { void tick() }, Math.max(1, state.config.checkIntervalMinutes) * 60_000)
    // 排队项不会主动通知我们：有登记时每分钟看一眼，装完立刻落历史、放行后续更新。
    const pendingTimer = setInterval(() => { void settlePending() }, 60_000)
    return () => { clearInterval(timer); clearInterval(pendingTimer) }
  }, 'dsh-plugin-updater: scheduler')

  ctx.effect(() => {
    /**
     * 播报每天只生成一次：到了配置的时刻、且当天还没有文件、也不在待补写里，
     * 才生成。启动时若已过点而当天没写，同样补一次。
     */
    const maybeGenerateToday = async (): Promise<void> => {
      try {
        const date = formatDate()
        if (broadcastExists(date)) return
        if (listPendingDates().includes(date)) return
        if (!reachedBroadcastTime(state.config.broadcastTime)) return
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
