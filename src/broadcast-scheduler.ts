/**
 * 播报调度。
 *
 * 每天到点生成一份播报；生成失败先重试，仍失败就登记为待补写，
 * 下次插件启动时补。这样内容不会因为一次模型故障而永久丢失。
 */
import type { BroadcastInput, LlmClient } from './broadcast.ts'
import { generateBroadcast, broadcastFileName } from './broadcast.ts'
import type { UpdateOutcome } from './updater.ts'
import type { ChangelogClient } from './changelog.ts'
import { describeChangelog } from './changelog.ts'

/** 注入点：播报文件存储。 */
export interface BroadcastStore {
  /** 写入正文，返回落盘路径。 */
  write(date: string, filename: string, content: string): string
  /** 登记待补写。 */
  markPending(date: string, reason: string): void
  /** 列出待补写日期。 */
  listPending(): string[]
  /** 清除待补写标记。 */
  clearPending(date: string): void
}

/** 生成结果。 */
export interface GenerateResult {
  ok: boolean
  /** 写入的文件名；失败时为 null。 */
  filename: string | null
  /** 失败原因。 */
  reason?: string
  /** 已经尝试的次数。 */
  attempts: number
}

/** 把日期格式化成 `2026年11月30日`。 */
export function formatDate(now: Date = new Date()): string {
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`
}

/**
 * 生成并写入当天播报，失败时重试。
 * @param llm - 模型客户端。
 * @param store - 播报存储。
 * @param input - 播报输入。
 * @param retries - 重试次数。
 * @returns 生成结果。
 */
export async function generateWithRetry(
  llm: LlmClient,
  store: BroadcastStore,
  input: BroadcastInput,
  retries = 2,
): Promise<GenerateResult> {
  // 调用方可能没带变更说明；这里不补，补由上层负责，避免测试时产生隐藏的网络调用。
  const filename = broadcastFileName(input.date, input.updates.length > 0)
  let lastReason = ''
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    try {
      const body = await generateBroadcast(llm, input)
      if (body.trim() === '') throw new Error('模型返回空内容')
      store.write(input.date, filename, body)
      store.clearPending(input.date)
      return { ok: true, filename, attempts: attempt }
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error)
    }
  }
  store.markPending(input.date, lastReason)
  return { ok: false, filename: null, reason: lastReason, attempts: retries + 1 }
}

/**
 * 补写之前失败的播报。
 * @param llm - 模型客户端。
 * @param store - 播报存储。
 * @param makeInput - 由日期构造播报输入。
 * @returns 各日期的补写结果。
 */
export async function backfillPending(
  llm: LlmClient,
  store: BroadcastStore,
  makeInput: (date: string) => BroadcastInput,
): Promise<GenerateResult[]> {
  const results: GenerateResult[] = []
  for (const date of store.listPending()) {
    results.push(await generateWithRetry(llm, store, makeInput(date), 1))
  }
  return results
}

/**
 * 挑出今天已成功更新的记录。
 * @param outcomes - 全部更新结果。
 * @param date - 形如 `2026年11月30日` 的日期。
 * @returns 成功且属于当天的记录。
 */
/**
 * 为当天成功更新的插件抓取真实变更说明。
 * @param client - changelog 客户端。
 * @param updates - 当天成功的更新记录。
 * @returns 按包名索引的说明；抓不到的条目为空数组。
 */
export async function collectNotes(
  client: ChangelogClient,
  updates: UpdateOutcome[],
): Promise<Record<string, string[]>> {
  const notes: Record<string, string[]> = {}
  for (const update of updates) {
    const result = await client.fetch(update.name, update.to)
    notes[update.name] = describeChangelog(result)
  }
  return notes
}

export function successesOn(outcomes: UpdateOutcome[], date: string): UpdateOutcome[] {
  const match = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(date)
  if (match === null) return []
  const targetYear = Number(match[1])
  const targetMonth = Number(match[2])
  const targetDay = Number(match[3])
  return outcomes.filter(o => {
    if (o.result !== 'succeeded') return false
    // 回退记录不属于新版本更新，不混入每日更新播报。
    if (o.note === '回退') return false
    const at = new Date(o.finishedAt)
    if (Number.isNaN(at.getTime())) return false
    return at.getFullYear() === targetYear
      && at.getMonth() + 1 === targetMonth
      && at.getDate() === targetDay
  })
}
