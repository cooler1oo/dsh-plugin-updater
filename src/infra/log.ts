/**
 * 插件运行日志（infra 层）。
 *
 * 宿主不落盘任何插件日志，出了问题只能靠猜。这里自己写一份：
 * 启动、注册、失败都记下来，排查和"失败日志系统"都用它。
 *
 * 日志写插件数据目录下的 logs/host.log，按大小截断，不会无限增长。
 */
import { appendFileSync, mkdirSync, existsSync, statSync, renameSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './storage.ts'

/** 单个日志文件的上限，超过就滚动一次。 */
const MAX_BYTES = 256 * 1024

/** 日志目录。 */
function logDir(): string {
  const dir = join(dataDir(), 'logs')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 当前日志文件路径。 */
function logPath(): string {
  return join(logDir(), 'host.log')
}

/** 超过上限时把当前日志改名，留一份上一次的。 */
function rotateIfNeeded(): void {
  try {
    if (statSync(logPath()).size < MAX_BYTES) return
    // Windows 下 rename 到已存在的目标会失败，旧文件不删就再也不会滚动。
    rmSync(join(logDir(), 'host.log.1'), { force: true })
    renameSync(logPath(), join(logDir(), 'host.log.1'))
  } catch {
    // 文件不存在时无需滚动。
  }
}

/**
 * 写一行日志。
 * @param level - 级别（info / warn / error）。
 * @param message - 内容。
 */
export function logLine(level: string, message: string): void {
  try {
    rotateIfNeeded()
    const line = `${new Date().toISOString()} [${level}] ${message}\n`
    appendFileSync(logPath(), line, 'utf8')
  } catch {
    // 日志失败绝不能影响插件本体。
  }
}

/** 记录一条普通信息。 */
export function logInfo(message: string): void {
  logLine('info', message)
}

/**
 * 读取最近的日志行，供面板里的"诊断"页显示。
 *
 * 宿主不提供插件日志，出了问题时用户没有地方看，这一页就是那个地方。
 * @param maxLines - 最多返回多少行。
 * @returns 由旧到新的日志行；读不到时返回空数组。
 */
export function readLogTail(maxLines = 200): string[] {
  const trim = (text: string): string[] => text.split('\n').filter(line => line.trim() !== '').slice(-maxLines)
  try {
    const current = trim(readFileSync(logPath(), 'utf8'))
    if (current.length > 0) return current
  } catch {
    // 当前日志不存在时退回到上一份。
  }
  try {
    return trim(readFileSync(join(logDir(), 'host.log.1'), 'utf8'))
  } catch {
    return []
  }
}

/**
 * 记录一个异常，带上 stack。
 * @param where - 出错位置。
 * @param error - 异常对象。
 */
export function logError(where: string, error: unknown): void {
  const detail = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)
  logLine('error', `${where}: ${detail}`)
}
