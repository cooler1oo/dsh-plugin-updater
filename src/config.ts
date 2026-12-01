/**
 * 配置默认值与归一化。
 *
 * 不依赖宿主框架的 schema 库：本插件的配置项很少，直接用普通对象 +
 * 逐项归一化即可，装到任何版本 DSH 上都不会因缺少 peer 依赖而加载失败。
 */
import type { UpdaterConfig } from './types.ts'

/** 全部配置项的默认值。 */
export const DEFAULT_CONFIG: UpdaterConfig = {
  autoUpdate: true,
  checkIntervalMinutes: 10,
  activeWindow: '08:00-23:10',
  allowRestart: true,
  restartWhenIdleOnly: true,
  hideWindowOnRestart: true,
  broadcastTime: '23:10',
  broadcastProvider: '',
  broadcastModel: '',
  broadcastCustomBaseUrl: '',
  broadcastCustomApiKey: '',
  broadcastReasoningEffort: 'low',
  autoRollback: true,
  notifyMode: 'banner',
}

/** 取布尔值，非布尔则用回退值。 */
function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** 取受限数字。 */
function asNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 取字符串。 */
function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * 把外部输入归一化成完整配置；缺失或非法的项落回默认值。
 * @param input - 用户传入的配置片段。
 * @returns 完整配置。
 */
export function normalizeConfig(input: unknown): UpdaterConfig {
  const raw = (input !== null && typeof input === 'object' ? input : {}) as Record<string, unknown>
  return {
    autoUpdate: asBool(raw.autoUpdate, DEFAULT_CONFIG.autoUpdate),
    checkIntervalMinutes: asNumber(raw.checkIntervalMinutes, DEFAULT_CONFIG.checkIntervalMinutes, 1, 1440),
    activeWindow: asString(raw.activeWindow, DEFAULT_CONFIG.activeWindow),
    allowRestart: asBool(raw.allowRestart, DEFAULT_CONFIG.allowRestart),
    restartWhenIdleOnly: asBool(raw.restartWhenIdleOnly, DEFAULT_CONFIG.restartWhenIdleOnly),
    hideWindowOnRestart: asBool(raw.hideWindowOnRestart, DEFAULT_CONFIG.hideWindowOnRestart),
    broadcastTime: asString(raw.broadcastTime, DEFAULT_CONFIG.broadcastTime),
    broadcastProvider: asString(raw.broadcastProvider, DEFAULT_CONFIG.broadcastProvider),
    broadcastModel: asString(raw.broadcastModel, DEFAULT_CONFIG.broadcastModel),
    broadcastCustomBaseUrl: asString(raw.broadcastCustomBaseUrl, DEFAULT_CONFIG.broadcastCustomBaseUrl),
    broadcastCustomApiKey: asString(raw.broadcastCustomApiKey, DEFAULT_CONFIG.broadcastCustomApiKey),
    broadcastReasoningEffort: asString(raw.broadcastReasoningEffort, DEFAULT_CONFIG.broadcastReasoningEffort),
    autoRollback: asBool(raw.autoRollback, DEFAULT_CONFIG.autoRollback),
    notifyMode: raw.notifyMode === 'silent' ? 'silent' : 'banner',
  }
}
