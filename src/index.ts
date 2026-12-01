/**
 * 插件更新台 —— host 侧入口。
 *
 * 负责把各个模块接在一起：检测 → 豁免 → 更新 → 记录 → 播报。
 * 所有副作用都挂在 `ctx.effect` 上，插件卸载时一并清理。
 */
import type { Context } from '@deepseek-ai/cordis'
import { normalizeConfig } from './config.ts'
import { UpdaterState } from './state.ts'
import type { UpdaterConfig } from './types.ts'
import { mountRoutes } from './routes.ts'
import { detect } from './detector.ts'
import { baseUrl, createMarketClient, createUpdateApi, setMarketPort } from './market.ts'
import { updateOne, needsRestart } from './updater.ts'
import { appendEntry, createMemoryStore } from './history.ts'
import { createHistoryStore, createStateStore } from './state-file.ts'
import { workspaceFile, profileDirs } from './profile-file.ts'
import { applyExemption } from './exemption.ts'
import { collectNotes, generateWithRetry, backfillPending, formatDate, successesOn } from './broadcast-scheduler.ts'
import { createChangelogClient, describeChangelog } from './changelog.ts'
import { writeBroadcast, readBroadcast, broadcastExists, listPendingDates, markPending, clearPending } from './broadcast-file.ts'
import { reachedBroadcastTime } from './clock.ts'
import { createLlmClient, findLlmService } from './llm.ts'
import { logInfo } from './log.ts'
import { inActiveWindow } from './window.ts'

/** Cordis 插件名。 */
export const name = 'dsh-plugin-updater'

/** 依赖的宿主服务。 */
export const inject = ['webServer']

export { DEFAULT_CONFIG, normalizeConfig } from './config.ts'

/** 对外再导出活动时段判定，便于测试与排查。 */
export { inActiveWindow }

/** 挂载插件。 */
export function apply(ctx: Context, config?: Partial<UpdaterConfig>): void {
  logInfo('apply() entered')
  const resolved = normalizeConfig(config)
  const state = new UpdaterState(resolved)
  const market = createMarketClient()
  const changelog = createChangelogClient(baseUrl)
  const updateApi = createUpdateApi()
  const historyStore = createHistoryStore()
  const restartStore = createStateStore()
  const memoryHistory = createMemoryStore()

  /** 更新一个插件并落历史。 */
  const runUpdate = async (name: string): Promise<{ ok: boolean; message?: string }> => {
    const item = state.snapshot.items.find(i => i.name === name)
    if (item === undefined) return { ok: false, message: '该插件不在可更新列表中' }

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

    const outcome = await updateOne(updateApi, item)
    const entries = await appendEntry(historyStore, { ...outcome, trigger: 'manual' })
    state.setHistory(entries)
    await memoryHistory.save(entries)

    if (outcome.result === 'failed' && needsRestart(outcome.failure)) {
      await restartStore.save({
        phase: 'pending', packageName: name, target: item.target ?? '',
        attempts: 0, updatedAt: new Date().toISOString(),
      })
      return { ok: false, message: '插件被占用，已排入重启后更新队列' }
    }
    return outcome.result === 'succeeded'
      ? { ok: true }
      : { ok: false, message: outcome.failure?.message ?? '更新失败' }
  }

  /** 生成当天播报。 */
  const generateToday = async (): Promise<{ ok: boolean; filename: string | null }> => {
    const llmService = findLlmService(ctx)
    if (llmService === null) return { ok: false, filename: null }
    const llm = createLlmClient(llmService, {
      provider: state.config.broadcastProvider,
      model: state.config.broadcastModel,
      reasoningEffort: state.config.broadcastReasoningEffort,
    })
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
      modelLabel: `${state.config.broadcastProvider} / ${state.config.broadcastModel}`.trim(),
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
      setConfig: (patch) => { state.patchConfig(patch) },
    })
    logInfo('routes mounted')
    return () => { dispose() }
    }, 'dsh-plugin-updater: routes')
  })

  ctx.effect(() => {
    /**
     * 一轮巡查。
     *
     * 整体包一层 try/catch：插件跑在宿主进程里，一个未捕获的 Promise 拒绝
     * 会污染宿主日志甚至打断调度，而巡查失败本身是可以下一轮重来的。
     */
    const tick = async (): Promise<void> => {
      try {
        if (!inActiveWindow(state.config.activeWindow)) return
        const snapshot = await detect(market)
        state.setSnapshot(snapshot)
        if (!state.config.autoUpdate) return
        for (const item of snapshot.items) {
          try {
            await runUpdate(item.name)
          } catch {
            // 单个插件失败不影响后续插件。
          }
        }
      } catch {
        // 检测整体失败（市场未启动等），下一轮再试。
      }
    }
    // 补写上次失败的播报：用真模型，输入是当天已成功的历史记录。
    const llmForBackfill = findLlmService(ctx)
    if (llmForBackfill !== null) {
      const client = createLlmClient(llmForBackfill, {
        provider: state.config.broadcastProvider,
        model: state.config.broadcastModel,
        reasoningEffort: state.config.broadcastReasoningEffort,
      })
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
          client,
          { write: writeBroadcast, markPending, listPending: listPendingDates, clearPending },
          (date) => ({
            date,
            updates: successesOn(state.history as never, date),
            notes,
            total: state.snapshot.total,
            generatedAt: state.config.broadcastTime,
            modelLabel: `${state.config.broadcastProvider} / ${state.config.broadcastModel}`.trim(),
          }),
        )
      })().catch(() => undefined)
    }
    void tick()
    const timer = setInterval(() => { void tick() }, Math.max(1, state.config.checkIntervalMinutes) * 60_000)
    return () => { clearInterval(timer) }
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
