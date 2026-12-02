/**
 * 共享纯配置规格与纯逻辑（零外部依赖，前后端共用）。
 *
 * 字段定义、默认值、归一化校验与活动时段判定统一收口在此；
 * 磁盘读写与有状态 ConfigStore 留给基础设施/应用层。
 */

/** 活动时段格式正则（校验与判定共用同一份定义）。 */
export const ACTIVE_WINDOW_RE = /^([01]?\d|2[0-3]):([0-5]\d)\s*-\s*([01]?\d|2[0-3]):([0-5]\d)$/

/** 单个配置项的规则。 */
export type FieldSpec =
  | { kind: 'boolean'; default: boolean }
  | { kind: 'number'; default: number; min: number; max: number }
  | { kind: 'integer'; default: number; min: number; max: number }
  | { kind: 'string'; default: string; pattern?: RegExp }
  | { kind: 'enum'; default: string; values: readonly string[] }

/** 配置字段表：默认值与取值规则。 */
export const CONFIG_FIELDS = {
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
export function normalizeConfigWith(base: UpdaterConfig, input: unknown): UpdaterConfig {
  const raw = (input !== null && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(CONFIG_FIELDS) as Array<keyof UpdaterConfig>) {
    out[key] = coerce(CONFIG_FIELDS[key] as AnyFieldSpec, raw[key], base[key])
  }
  return out as UpdaterConfig
}

/** 把外部输入归一化成完整配置；缺失或非法的项落回默认值。 */
export function normalizeConfig(input: unknown): UpdaterConfig {
  return normalizeConfigWith(DEFAULT_CONFIG, input)
}
