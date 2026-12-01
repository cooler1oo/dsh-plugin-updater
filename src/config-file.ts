/**
 * 配置的磁盘存储。
 *
 * 配置里可能有模型 API 密钥，只写本机插件数据目录，不进仓库。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './state-file.ts'
import type { UpdaterConfig } from './types.ts'

/** 读上次保存的配置；没有或损坏时返回空对象。 */
export function readConfigFile(): Partial<UpdaterConfig> {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir(), 'config.json'), 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Partial<UpdaterConfig>
  } catch {
    return {}
  }
}

/** 保存配置；失败不影响本次运行。 */
export function writeConfigFile(config: UpdaterConfig): void {
  try {
    const dir = dataDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8')
  } catch {
    // 落盘失败时配置只在本次运行里生效。
  }
}
