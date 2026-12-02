/**
 * 配置的唯一入口：字段定义、默认值、归一化/校验、磁盘读写与活动时段判定都在这里。
 *
 * 加一个配置项只改下面的 CONFIG_FIELDS 与设置页：类型从字段表推导，
 * 路由与启动入口不再各自归一化，也不会出现第二份校验规则。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './state-file.ts'

/** 活动时段格式正则（校验与判定共用同一份定义）。 */
const ACTIVE_WINDOW_RE = /^([01]?\d|2[0-3]):([0-5]\d)\s*-\s*([01]?\d|2[0-3]):([0-5]\d)$/

/** 单个配置项的规则。 */
type FieldSpec =
  | { kind: 'boolean'; default: boolean }
  | { kind: 'number'; default: number; min: number; max: number }
  | { kind: 'integer'; default: number; min: number; max: number }
  | { kind: 'string'; default: string; pattern?: RegExp }
  | { kind: 'enum'; default: string; values: readonly string[] }

/** 配置字段表：默认值与取值规则。 */
const CONFIG_FIELDS = {
  autoUpdate: { kind: 'boolean', default: true },
  preferDirect: { kind: 'boolean', default: false },
  checkIntervalSeconds: { kind: 'number', default: 30, min: 10, max: 86400 },
  activeWindow: { kind: 'string', default: '08:00-23:10', pattern: ACTIVE_WINDOW_RE },
  allowRestart: { kind: 'boolean', default: true },
  restartWhenIdleOnly: { kind: 'boolean', default: true },
  hideWindowOnRestart: { kind: 'boolean', default: true },
  autoRollback: { kind: 'boolean', default: true },
  notifyMode: { kind: 'enum', default: 'banner', values: ['banner', 'silent'] },
  historyRetentionDays: { kind: 'integer', default: 14, min: 7, max: 365 },
} as const satisfies Record<string, FieldSpec>

/** 字段规则的联合类型。 */
type AnyFieldSpec = (typeof CONFIG_FIELDS)[keyof typeof CONFIG_FIELDS]

/** 由一条字段规则推出它的值类型。 */
type ValueOf<S> = S extends { kind: 'boolean' }
  ? boolean
  : S extends { kind: 'number' }
    ? number
    : S extends { kind: 'integer' }
    ? number
    : S extends { kind: 'enum'; values: readonly (infer V)[] }
      ? V
      : string

/** 配置项类型，由字段表推导。 */
export type UpdaterConfig = { [K in keyof typeof CONFIG_FIELDS]: ValueOf<(typeof CONFIG_FIELDS)[K]> }

/** 全部配置项的默认值。 */
export const DEFAULT_CONFIG: UpdaterConfig = Object.fromEntries(
  Object.entries(CONFIG_FIELDS).map(([key, spec]) => [key, spec.default]),
) as UpdaterConfig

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

/**
 * 判断当前是否落在活动时段内（支持跨午夜时段；格式非法时按全天放行）。
 * @param window - 形如 `08:00-23:10` 的时段。
 * @param now - 当前时间。
 * @returns 是否应工作。
 */
export function inActiveWindow(window: string, now: Date = new Date()): boolean {
  const match = ACTIVE_WINDOW_RE.exec(window.trim())
  if (match === null) return true
  const start = Number(match[1]) * 60 + Number(match[2])
  const end = Number(match[3]) * 60 + Number(match[4])
  const current = now.getHours() * 60 + now.getMinutes()
  return start <= end ? current >= start && current < end : current >= start || current < end
}

/** 取一个字段的合法值；不合法时用回退值。 */
function coerce(spec: FieldSpec, value: unknown, fallback: unknown): unknown {
  switch (spec.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? value : fallback
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(spec.max, Math.max(spec.min, Math.round(value)))
        : fallback
    case 'integer':
      // 保留期只接受 7..365 的整数；不在范围内就回落当前值/默认值，不夹取。
      return typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max
        ? value
        : fallback
    case 'enum':
      return spec.values.includes(value as string) ? value : fallback
    case 'string':
      return typeof value === 'string' && (spec.pattern === undefined || spec.pattern.test(value)) ? value : fallback
  }
}

/**
 * 按字段表归一化：缺失或非法的项用回退值（默认值或当前值）。
 */
function normalizeWith(base: UpdaterConfig, input: unknown): UpdaterConfig {
  const raw = (input !== null && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(CONFIG_FIELDS) as Array<keyof UpdaterConfig>) {
    out[key] = coerce(CONFIG_FIELDS[key] as AnyFieldSpec, raw[key], base[key])
  }
  return out as UpdaterConfig
}

/** 把外部输入归一化成完整配置；缺失或非法的项落回默认值。 */
export function normalizeConfig(input: unknown): UpdaterConfig {
  return normalizeWith(DEFAULT_CONFIG, input)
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
    this.#current = normalizeWith(this.#current, provided)
    writeConfigFile(this.#current)
    return this.#current
  }

  /** 当前是否处于配置允许的活动时段内。 */
  isInActiveWindow(now: Date = new Date()): boolean {
    return inActiveWindow(this.#current.activeWindow, now)
  }
}
