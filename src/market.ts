/**
 * 访问 DSH 插件市场的真实 HTTP 客户端。
 *
 * 端口从 `DSH_WEB_URL` 读，因为 DSH 每次重启都可能换端口。
 */
import type { MarketClient } from './detector.ts'
import type { UpdateApi } from './updater.ts'

/** 默认回退地址，仅在环境变量缺失时使用。 */
const FALLBACK_BASE = 'http://127.0.0.1:28871'

/** 读取市场根地址。 */
export function baseUrl(): string {
  const fromEnv = process.env.DSH_WEB_URL
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv.replace(/\/+$/, '') : FALLBACK_BASE
}

/** 带超时的 fetch，避免市场无响应时把插件卡住。 */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** 从响应体里取失败信息。 */
function pickFailure(body: unknown): { code: string; message: string; retryable?: boolean } | undefined {
  const failure = (body as { failure?: unknown } | null)?.failure
  if (failure === null || failure === undefined || typeof failure !== 'object') return undefined
  const f = failure as { code?: unknown; message?: unknown; retryable?: unknown }
  const code = typeof f.code === 'string' ? f.code : 'UPDATE_FAILED'
  const message = typeof f.message === 'string' ? f.message : code
  const retryable = typeof f.retryable === 'boolean' ? f.retryable : undefined
  return retryable === undefined ? { code, message } : { code, message, retryable }
}

/** 真实市场客户端（检测用）。 */
export function createMarketClient(): MarketClient {
  return {
    async requestCheck(): Promise<void> {
      await fetchWithTimeout(`${baseUrl()}/dsh-market/update-notifications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ check: true }),
      }, 15000)
    },
    async fetchNotifications(): Promise<unknown> {
      const res = await fetchWithTimeout(`${baseUrl()}/dsh-market/update-notifications`, {}, 10000)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json()
    },
  }
}

/** 真实更新接口（执行用）。 */
export function createUpdateApi(): UpdateApi {
  return {
    async start(name: string) {
      const res = await fetchWithTimeout(`${baseUrl()}/dsh-market/api/v1/updates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ packageName: name, busyPolicy: 'drain' }),
      }, 30000)
      const body = await res.json().catch(() => null) as { operation?: { operationId?: string; state?: string } } | null
      const operationId = body?.operation?.operationId ?? null
      const state = body?.operation?.state ?? (res.ok ? 'queued' : 'rejected')
      const failure = pickFailure(body)
      if (!res.ok && failure === undefined) {
        return { operationId: null, state, failure: { code: `HTTP_${res.status}`, message: `市场返回 HTTP ${res.status}` } }
      }
      return failure === undefined ? { operationId, state } : { operationId, state, failure }
    },
    async poll(operationId: string) {
      const res = await fetchWithTimeout(
        `${baseUrl()}/dsh-market/api/v1/operations?operationId=${encodeURIComponent(operationId)}`, {}, 10000)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = await res.json() as {
        operation?: { state?: string; installedVersion?: string; failure?: unknown }
      }
      const op = body.operation ?? {}
      const failure = pickFailure({ failure: op.failure })
      const result: { state: string; installedVersion?: string; failure?: typeof failure } = { state: op.state ?? 'unknown' }
      if (op.installedVersion !== undefined) result.installedVersion = op.installedVersion
      if (failure !== undefined) result.failure = failure
      return result
    },
  }
}
