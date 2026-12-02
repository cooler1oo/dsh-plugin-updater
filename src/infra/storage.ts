/**
 * 基础设施存储原语：插件数据目录解析与原子 JSON 读写。
 *
 * 零业务依赖：不导入任何 domain / shared 类型或状态机，只负责路径解析与安全落盘。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 解析插件数据目录；优先使用 DSH 注入的插件目录与 DSH_HOME。 */
export function dataDir(): string {
  const base = process.env.DSH_PLUGIN_DATA_DIR
  if (typeof base === 'string' && base !== '') return base
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home !== '') return join(home, 'plugin-data', 'dsh-plugin-updater')
  return join(homedir(), '.dsh', 'plugin-data', 'dsh-plugin-updater')
}

/** 确保插件数据目录存在并返回路径。 */
export function ensureDataDir(): string {
  const dir = dataDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 读取并解析 JSON 文件；不存在或解析失败时返回 null。
 * @param filePath - 目标文件绝对路径。
 */
export function readJson<T = unknown>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

/**
 * 原子写入 JSON 文件：先写同目录 `.tmp` 临时文件再改名覆盖，避免进程被杀时留下半截 JSON。
 * @param filePath - 目标文件绝对路径。
 * @param data - 可 JSON 序列化的数据。
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const parent = dirname(filePath)
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
  const tmp = `${filePath}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

/** 静默删除文件；文件不存在时当作已清空。 */
export function removeFile(filePath: string): void {
  try {
    rmSync(filePath)
  } catch {
    // 不存在就当作已清空。
  }
}
