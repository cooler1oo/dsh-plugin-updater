/** 前端访问 host 的 HTTP 封装。 */
import type { HealthRepairResult, HealthReport } from '../shared/health.ts'
import type { PluginPolicies, PolicyPatch } from '../shared/policy.ts'
import type {
  ChangelogResult,
  HistoryEntry,
  PendingView,
  RestartView,
  RollbackOption,
  Snapshot,
  UpdateOptions,
  UpdateResult,
  UpdaterConfig,
} from '../shared/types.ts'

/** 状态响应体。 */
export interface StatusResponse {
  snapshot: Snapshot
  config: UpdaterConfig
  history: HistoryEntry[]
  /** 按插件维度的更新策略映射。 */
  policies?: PluginPolicies
  /** 已排进市场队列、还没落地的更新；没有时为 null。 */
  pending?: PendingView | null
  /** 必须重启 DSH 才能继续或生效的更新；没有时为 null。 */
  restart?: RestartView | null
  /** 本机健康体检摘要（短 TTL 缓存）。 */
  health?: HealthReport
  /** 当前有效临时勿扰截止时间；未开启或已过期为 null。 */
  snoozeUntil?: string | null
  /** 整秒归一化的宿主启动时间（ISO 字符串）。 */
  bootStartedAt?: string
}

/** 请求 JSON。 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/plugins/dsh-plugin-updater/${path}`, { cache: 'no-store', ...init })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json() as T
}

/** 读取当前状态。 */
export async function fetchStatus(): Promise<StatusResponse> {
  return await request<StatusResponse>('status')
}

/** 触发一次检测。 */
export async function refresh(): Promise<{ snapshot: Snapshot }> {
  return await request<{ snapshot: Snapshot }>('refresh', { method: 'POST' })
}

/** 更新一个插件（跨大版本升级确认后传 confirmMajor: true）。 */
export async function updatePlugin(
  name: string,
  opts?: UpdateOptions,
): Promise<UpdateResult> {
  const body = opts?.confirmMajor === true ? { name, confirmMajor: true } : { name }
  return await request('update', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

/** 依次更新全部可更新插件。 */
export async function updateAll(): Promise<{ ok: boolean; done: number; message?: string }> {
  return await request('update-all', { method: 'POST' })
}

/** 立即重启 DSH（或重试失败的重启待办）。 */
export async function restartHost(): Promise<{ ok: boolean; message?: string }> {
  return await request('restart', { method: 'POST' })
}

/** 忽略当前待重启或失败的重启待办。 */
export async function dismissRestart(): Promise<{ ok: boolean; message?: string }> {
  return await request('restart-dismiss', { method: 'POST' })
}

/** 回退一个插件；给了版本时退到该版本。 */
export async function rollbackPlugin(name: string, version?: string): Promise<{ ok: boolean; message?: string }> {
  const body: { name: string; version?: string } = { name }
  if (version !== undefined && version !== '') body.version = version
  return await request('rollback', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

/** 列出某插件可回退的版本（后端已按 7 天规则与是否已回退过滤）。 */
export async function fetchRollbackVersions(name: string): Promise<{ options: RollbackOption[] }> {
  return await request<{ options: RollbackOption[] }>('rollback-versions?name=' + encodeURIComponent(name))
}

/** 取某插件 (from, to] 升级区间的更新说明。 */
export async function fetchChangelog(name: string, target: string, from?: string): Promise<ChangelogResult> {
  let query = 'changelog?name=' + encodeURIComponent(name) + '&target=' + encodeURIComponent(target)
  if (from !== undefined && from !== '') query += '&from=' + encodeURIComponent(from)
  return await request<ChangelogResult>(query)
}

/** 读取最近的运行日志。 */
export async function fetchLogs(): Promise<{ lines: string[] }> {
  return await request<{ lines: string[] }>('logs')
}

/** 更新配置。 */
export async function patchConfig(patch: Partial<UpdaterConfig>): Promise<{ ok: boolean; config: UpdaterConfig }> {
  return await request('config', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
  })
}

/** 更新或重置单个插件的更新策略。 */
export async function updatePolicy(
  name: string,
  patch: PolicyPatch,
): Promise<{ ok: boolean; policies: PluginPolicies; message?: string }> {
  return await request('policy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, ...patch }),
  })
}

/** 触发只读本机健康体检（默认强刷）。 */
export async function fetchHealth(force = true): Promise<HealthReport> {
  return await request<HealthReport>(force ? 'health?force=1' : 'health?force=0')
}

/** 二次确认后执行本机健康一键修复。 */
export async function repairHealth(): Promise<HealthRepairResult> {
  return await request<HealthRepairResult>('health-repair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })
}

/** 开启临时勿扰 2 小时或手动解除勿扰。 */
export async function setSnooze(
  action: 'enable' | 'clear',
): Promise<{ ok: boolean; snoozeUntil: string | null; message?: string }> {
  return await request('snooze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  })
}
