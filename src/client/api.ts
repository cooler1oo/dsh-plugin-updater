/** 前端访问 host 的 HTTP 封装。 */
import type { Snapshot, UpdaterConfig } from '../types.ts'

/** 状态响应体。 */
export interface StatusResponse {
  snapshot: Snapshot
  config: UpdaterConfig
}

/** 读取当前状态；失败时抛出可读错误。 */
export async function fetchStatus(): Promise<StatusResponse> {
  const res = await fetch('/dsh-plugin-updater/status', { cache: 'no-store' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json() as StatusResponse
}
