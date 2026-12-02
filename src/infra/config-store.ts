/**
 * 配置持久化存储（infra 层）：基于 storage 读写 config.json，复用 shared/config.ts 规格。
 */
import { join } from 'node:path'
import type { UpdaterConfig } from '../shared/config.ts'
import { DEFAULT_CONFIG, inActiveWindow, normalizeConfig, normalizeConfigWith } from '../shared/config.ts'
import { dataDir, readJson, writeJsonAtomic } from './storage.ts'

/** 配置文件名。 */
export const CONFIG_FILE = 'config.json'

/** 读上次保存的配置；没有或损坏时返回空对象。 */
export function readConfigFile(): Partial<UpdaterConfig> {
  const parsed = readJson(join(dataDir(), CONFIG_FILE))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return parsed as Partial<UpdaterConfig>
}

/** 保存配置；失败不影响本次运行。 */
export function writeConfigFile(config: UpdaterConfig): void {
  try {
    writeJsonAtomic(join(dataDir(), CONFIG_FILE), config)
  } catch {
    // 落盘失败时配置只在本次运行里生效。
  }
}

/** 配置存储：持有本次运行生效的配置，负责读盘、落盘与活动时段判定。 */
export class ConfigStore {
  #current: UpdaterConfig = DEFAULT_CONFIG

  /** 当前生效配置。 */
  get current(): UpdaterConfig {
    return this.#current
  }

  /** 读盘并叠加本次启动传入的参数，得到生效配置。 */
  load(overrides?: Partial<UpdaterConfig>): UpdaterConfig {
    this.#current = normalizeConfig({ ...readConfigFile(), ...(overrides ?? {}) })
    return this.#current
  }

  /** 合并一段变更：非法值保留当前生效值，未提供的项也保留当前值，成功后整份写回磁盘。 */
  patch(input: unknown): UpdaterConfig {
    const provided = (input !== null && typeof input === 'object' ? input : {}) as Record<string, unknown>
    this.#current = normalizeConfigWith(this.#current, provided)
    writeConfigFile(this.#current)
    return this.#current
  }

  /** 当前是否处于配置允许的活动时段内。 */
  isInActiveWindow(now: Date = new Date()): boolean {
    return inActiveWindow(this.#current.activeWindow, now)
  }
}
