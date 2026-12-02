/**
 * 播报增量写入：每次更新成功后只让模型写新增的一条，追加进当天文件。
 *
 * 到点收尾时，如果当天既没有更新也没有播报文件，写一份「当日无更新」占位，不调模型。
 * 逻辑单独放这里，便于用假模型、假网络做端到端测试。
 */
import { formatDate, successesOn } from './broadcast-scheduler.ts'
import { broadcastFileName, broadcastFooter, emptyBroadcast, generateEntry, isLegacySection, sectionOf, upsertEntry } from './broadcast.ts'
import type { LlmClient } from './broadcast.ts'
import type { ChangelogClient } from './changelog.ts'
import { describeChangelog } from './changelog.ts'
import type { HistoryEntry } from './history.ts'
import {
  listAppended, markAppended, removeBroadcast, broadcastExists, readBroadcast, writeBroadcast, clearPending,
} from './broadcast-file.ts'
import { reachedBroadcastTime } from './clock.ts'
import type { UpdaterConfig } from './types.ts'

/** 同一插件两次尝试之间至少间隔多久：模型失败时不要每分钟重试。 */
const RETRY_MS = 10 * 60_000

/** 增量播报的依赖。 */
export interface BroadcastSyncDeps {
  /** 全部更新历史。 */
  history: () => HistoryEntry[]
  /** 今天的日期，形如 `2026年12月2日`。 */
  today: () => string
  /** 当前配置（用其中的 broadcastTime）。 */
  config: () => UpdaterConfig
  /** 播报用的模型；没有可用服务时返回 null。 */
  llm: () => LlmClient | null
  /** 模型名称，写进文件末尾的元信息。 */
  modelLabel: () => string
  /** 抓取版本说明。 */
  changelog: ChangelogClient
  /** 日志出口。 */
  log: (message: string) => void
  /** 取当前时间；测试可注入。 */
  now?: () => Date
}

/** 增量播报。 */
export interface BroadcastSync {
  /** 把"今天已经生效、但播报里还没有"的更新逐条追加进当日播报。 */
  sync(): Promise<void>
  /** 到点收尾：当天没有播报就写一份「当日无更新」。 */
  closeDay(): void
}

/**
 * 造一个增量播报器。
 * @param deps - 依赖。
 * @returns 播报器。
 */
export function createBroadcastSync(deps: BroadcastSyncDeps): BroadcastSync {
  const now = deps.now ?? (() => new Date())
  /** 同一时刻只跑一次，避免巡查与手动操作撞车。 */
  let running = false
  /** 每个插件上次尝试的时间。 */
  const attempts = new Map<string, number>()

  /** 本地时间戳，形如 `2026年12月2日 14:30`。 */
  const stamp = (): string => {
    const at = now()
    const hh = String(at.getHours()).padStart(2, '0')
    const mm = String(at.getMinutes()).padStart(2, '0')
    return formatDate(at) + ' ' + hh + ':' + mm
  }

  return {
    async sync(): Promise<void> {
      if (running) return
      const date = deps.today()
      // needsRestart 仍为 true 表示还没真正生效：等重启完成、提示改成"已生效"再写。
      const updates = successesOn(deps.history(), date).filter(update => update.needsRestart !== true)
      if (updates.length === 0) return
      // 有更新时文件名不带「当日无更新内容」标注。
      const filename = broadcastFileName(date, true)
      const done = listAppended(date)
      const existing = readBroadcast(date, filename) ?? ''
      // 已追加过的若还是旧版"没拿到说明"的写法，也要重写：旧内容不能一直占着位。
      const missing = updates.filter(update => {
        if (!done.some(item => item.name === update.name && item.to === update.to)) return true
        const section = sectionOf(existing, update.name)
        return section !== null && isLegacySection(section)
      })
      if (missing.length === 0) return
      const llm = deps.llm()
      if (llm === null) return
      running = true
      try {
        for (const update of missing) {
          const last = attempts.get(update.name) ?? 0
          if (now().getTime() - last < RETRY_MS) continue
          attempts.set(update.name, now().getTime())
          try {
            const current = readBroadcast(date, filename) ?? ''
            const old = sectionOf(current, update.name)
            const rewriting = old !== null && isLegacySection(old)
            const found = await deps.changelog.fetch(update.name, update.to, update.from)
            const notes = describeChangelog(found)
            // 没拿到新说明就别重写：否则只是把旧说法换个措辞，白白调用模型。
            if (rewriting && notes.length === 0) continue
            const section = await generateEntry(llm, { update, notes, source: found.kind })
            // 到点写过的「当日无更新」占位要让位给真正的播报。
            removeBroadcast(date, broadcastFileName(date, false))
            const footer = broadcastFooter(stamp(), deps.modelLabel())
            writeBroadcast(date, filename, upsertEntry(readBroadcast(date, filename), date, section, footer))
            markAppended(date, update.name, update.to)
            deps.log((rewriting ? '播报已重写：' : '播报已追加：') + update.name + ' ' + update.from + ' → ' + update.to)
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            deps.log('播报追加失败（' + update.name + '）：' + reason + '，稍后重试')
          }
        }
      } finally {
        running = false
      }
    },

    closeDay(): void {
      const date = deps.today()
      if (broadcastExists(date)) return
      if (!reachedBroadcastTime(deps.config().broadcastTime, now())) return
      const filename = broadcastFileName(date, false)
      writeBroadcast(date, filename, emptyBroadcast(date))
      clearPending(date)
      deps.log('今天没有插件更新，已写入当日播报：' + filename)
    },
  }
}
