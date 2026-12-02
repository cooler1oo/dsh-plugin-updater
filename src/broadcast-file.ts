/**
 * 播报文件的读写、历史日期扫描、待补写与已读状态。
 *
 * 播报是运行期产物，写插件数据目录，不进 Git 仓库。
 * 每天一个文件；生成失败时保留"待补写"标记，下次启动补。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './state-file.ts'

/** 合法中文播报日期格式，如 `2026年11月30日`。 */
const BROADCAST_DATE_RE = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/

/** 播报文件名正则，提取日期部分。 */
const BROADCAST_FILE_RE = /^(\d{4}年\d{1,2}月\d{1,2}日)-插件更新播报(?:（当日无更新内容）)?\.md$/

/** 校验日期格式，防止路径穿越。 */
export function isValidBroadcastDate(date: string): boolean {
  const match = BROADCAST_DATE_RE.exec(date)
  if (match === null) return false
  const m = Number(match[2])
  const d = Number(match[3])
  return m >= 1 && m <= 12 && d >= 1 && d <= 31
}

/** 播报目录。 */
export function broadcastDir(): string {
  return join(dataDir(), 'broadcasts')
}

/** 确保播报目录存在。 */
function ensureDir(): string {
  const dir = broadcastDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 把日期转成 `2026年11月` 形式的子目录名。 */
export function monthOf(date: string): string {
  const match = /^(\d{4})年(\d{1,2})月/.exec(date)
  if (match === null) return 'unknown'
  return `${match[1]}年${match[2]}月`
}

/**
 * 写入一份播报。
 * @param date - 形如 `2026年11月30日`。
 * @param filename - 文件名。
 * @param content - Markdown 正文。
 * @returns 写入的绝对路径。
 */
export function writeBroadcast(date: string, filename: string, content: string): string {
  const dir = join(ensureDir(), monthOf(date))
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const path = join(dir, filename)
  writeFileSync(path, content, 'utf8')
  return path
}

/**
 * 读取某天的播报。
 * @param date - 日期。
 * @param filename - 文件名。
 * @returns 正文；不存在或日期非法时为 null。
 */
export function readBroadcast(date: string, filename: string): string | null {
  if (!isValidBroadcastDate(date)) return null
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return null
  try {
    return readFileSync(join(broadcastDir(), monthOf(date), filename), 'utf8')
  } catch {
    return null
  }
}

/**
 * 某天的播报是否已经存在。
 * @param date - 形如 `2026年11月30日`。
 * @returns 有更新版或"当日无更新"版任一存在即为 true。
 */
export function broadcastExists(date: string): boolean {
  if (!isValidBroadcastDate(date)) return false
  if (readBroadcast(date, `${date}-插件更新播报.md`) !== null) return true
  return readBroadcast(date, `${date}-插件更新播报（当日无更新内容）.md`) !== null
}

/** 将中文日期转为可排序的数字键 YYYYMMDD。 */
function dateSortKey(date: string): number {
  const match = BROADCAST_DATE_RE.exec(date)
  if (match === null) return 0
  return Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3])
}

/**
 * 扫描播报目录下全部已落盘的历史播报日期，按时间倒序去重返回。
 * @returns 日期数组（最新在前）。
 */
export function listBroadcastDates(): string[] {
  const root = broadcastDir()
  if (!existsSync(root)) return []
  const dates = new Set<string>()
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const sub = join(root, entry.name)
      try {
        for (const file of readdirSync(sub)) {
          const match = BROADCAST_FILE_RE.exec(file)
          if (match?.[1] !== undefined) dates.add(match[1])
        }
      } catch {
        // 单个子目录读取失败不影响其它月份。
      }
    }
  } catch {
    return []
  }
  return [...dates].sort((a, b) => dateSortKey(b) - dateSortKey(a))
}

/** 待补写记录。 */
interface PendingBroadcast {
  date: string
  reason: string
}

/** 待补写文件路径。 */
function pendingPath(): string {
  return join(ensureDir(), '_pending.json')
}

/**
 * 登记一份待补写的播报。
 * @param date - 日期。
 * @param reason - 失败原因。
 */
export function markPending(date: string, reason: string): void {
  const list = listPending()
  if (list.some(p => p.date === date)) return
  list.push({ date, reason })
  writeFileSync(pendingPath(), JSON.stringify(list, null, 2) + '\n', 'utf8')
}

/** 列出全部待补写记录的日期。 */
export function listPendingDates(): string[] {
  return listPending().map(p => p.date)
}

/** 列出全部待补写记录。 */
export function listPending(): PendingBroadcast[] {
  try {
    const parsed = JSON.parse(readFileSync(pendingPath(), 'utf8')) as unknown
    return Array.isArray(parsed) ? parsed as PendingBroadcast[] : []
  } catch {
    return []
  }
}

/**
 * 清除某天的待补写标记。
 * @param date - 日期。
 */
export function clearPending(date: string): void {
  const next = listPending().filter(p => p.date !== date)
  writeFileSync(pendingPath(), JSON.stringify(next, null, 2) + '\n', 'utf8')
}

/** 已读播报日期记录路径。 */
function readStatePath(): string {
  return join(ensureDir(), '_read.json')
}

/** 读取已读播报日期列表。 */
export function listReadBroadcastDates(): string[] {
  try {
    const parsed = JSON.parse(readFileSync(readStatePath(), 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && isValidBroadcastDate(item))
  } catch {
    return []
  }
}

/** 将某天播报标记为已读（保留最近 90 条防止无限增长）。 */
export function markBroadcastRead(date: string): string[] {
  if (!isValidBroadcastDate(date)) return listReadBroadcastDates()
  const current = listReadBroadcastDates()
  if (current.includes(date)) return current
  const next = [date, ...current].slice(0, 90)
  writeFileSync(readStatePath(), JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

/**
 * 判断是否应向用户推送当日未读播报。
 * @param broadcastDate - 当天存在播报时的日期；没有播报时为 null。
 * @param readDates - 已读日期集合。
 */
export function shouldPushBroadcast(broadcastDate: string | null, readDates: readonly string[]): boolean {
  if (broadcastDate === null || !isValidBroadcastDate(broadcastDate)) return false
  return !readDates.includes(broadcastDate)
}

/** 已经接进某天播报的一条更新。 */
export interface AppendedEntry {
  name: string
  to: string
  at: string
}

/** 记录"哪些更新已经写进播报"的索引文件路径。 */
function entriesPath(): string {
  return join(ensureDir(), '_entries.json')
}

/** 读出全部索引；文件损坏时当作空的，不阻塞播报。 */
function readAppendedIndex(): Record<string, AppendedEntry[]> {
  try {
    const parsed = JSON.parse(readFileSync(entriesPath(), 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, AppendedEntry[]>
  } catch {
    return {}
  }
}

/**
 * 列出某天已经写进播报的条目。
 * @param date - 日期。
 * @returns 条目列表；没有时为空数组。
 */
export function listAppended(date: string): AppendedEntry[] {
  const list = readAppendedIndex()[date]
  return Array.isArray(list) ? list : []
}

/**
 * 记下某条更新已写进当天播报，避免同一条被模型写两次。
 * @param date - 日期。
 * @param name - 包名。
 * @param to - 目标版本。
 */
export function markAppended(date: string, name: string, to: string): void {
  const index = readAppendedIndex()
  const list = Array.isArray(index[date]) ? index[date] : []
  if (list.some(item => item.name === name && item.to === to)) return
  index[date] = [...list, { name, to, at: new Date().toISOString() }]
  writeFileSync(entriesPath(), JSON.stringify(index, null, 2) + '\n', 'utf8')
}

/**
 * 删除某天的一个播报文件；用于"当日无更新"占位让位给真正的播报。
 * @param date - 日期。
 * @param filename - 文件名。
 */
export function removeBroadcast(date: string, filename: string): void {
  if (!isValidBroadcastDate(date)) return
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return
  try {
    unlinkSync(join(broadcastDir(), monthOf(date), filename))
  } catch {
    // 文件本来就不存在：什么都不用做。
  }
}
