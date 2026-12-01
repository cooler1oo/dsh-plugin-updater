/**
 * 播报文件的读写与补写。
 *
 * 播报是运行期产物，写插件数据目录，不进 Git 仓库。
 * 每天一个文件；生成失败时保留"待补写"标记，下次启动补。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './state-file.ts'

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
 * @returns 正文；不存在时为 null。
 */
export function readBroadcast(date: string, filename: string): string | null {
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
  if (readBroadcast(date, `${date}-插件更新播报.md`) !== null) return true
  return readBroadcast(date, `${date}-插件更新播报（当日无更新内容）.md`) !== null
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
