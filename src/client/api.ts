/** 前端访问 host 的 HTTP 封装。 */
import type { HistoryEntry } from '../history.ts'
import type { Snapshot, UpdaterConfig } from '../types.ts'
import type { ProviderCatalog } from '../llm.ts'
import type { RollbackOption } from '../rollback-plan.ts'
import type { ChangelogResult } from '../changelog.ts'

/** 状态响应体。 */
export interface StatusResponse {
  snapshot: Snapshot
  config: UpdaterConfig
  history: HistoryEntry[]
  /** 已排进市场队列、还没落地的更新；没有时为 null。 */
  pending?: { name: string; operationId: string; note: string; since: string } | null
  /** 必须重启 DSH 才能继续的更新；没有时为 null。 */
  restart?: { name: string; target: string; attempts: number } | null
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

/** 更新一个插件。 */
export async function updatePlugin(name: string): Promise<{ ok: boolean; message?: string }> {
  return await request('update', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
  })
}

/** 依次更新全部可更新插件。 */
export async function updateAll(): Promise<{ ok: boolean; done: number; message?: string }> {
  return await request('update-all', { method: 'POST' })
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

/** 取某插件某版本的更新说明。 */
export async function fetchChangelog(name: string, target: string): Promise<ChangelogResult> {
  return await request<ChangelogResult>('changelog?name=' + encodeURIComponent(name) + '&target=' + encodeURIComponent(target))
}

/** 读取某天的播报。 */
export async function fetchBroadcast(date?: string): Promise<{ date: string; content: string } | null> {
  const query = date === undefined ? '' : `?date=${encodeURIComponent(date)}`
  return await request(`broadcast${query}`)
}

/** 列出所有可查看的历史播报日期（最新在前）。 */
export async function fetchBroadcastDates(): Promise<{ dates: string[] }> {
  return await request<{ dates: string[] }>('broadcasts')
}

/** 查询当天是否有未读播报。 */
export async function fetchBroadcastUnread(): Promise<{ date: string | null; unread: boolean }> {
  return await request<{ date: string | null; unread: boolean }>('broadcast-unread')
}

/** 将某天播报标记为已读。 */
export async function markBroadcastRead(date: string): Promise<{ ok: boolean }> {
  return await request<{ ok: boolean }>('broadcast-read', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ date }),
  })
}

/** 读取宿主当前可用的模型提供商与模型。 */
export async function fetchModels(): Promise<{ providers: ProviderCatalog[] }> {
  return await request<{ providers: ProviderCatalog[] }>('models')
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

/** 试调一次模型：返回正文或失败原因，附带收到的流块类型（诊断用）。 */
export interface LlmProbeResponse {
  ok: boolean
  text?: string
  error?: string
  chunks?: Array<{ type: string; length: number }>
}

export async function probeLlm(): Promise<LlmProbeResponse> {
  return await request<LlmProbeResponse>('llm-probe')
}

/** 立即生成某天（缺省今天）的播报。 */
export async function generateBroadcast(date?: string): Promise<{ ok: boolean; filename: string | null; reason?: string }> {
  return await request('broadcast-generate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(date === undefined ? {} : { date }),
  })
}
