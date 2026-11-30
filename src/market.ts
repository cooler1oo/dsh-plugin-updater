/**
 * 访问 DSH 插件市场的真实 HTTP 客户端。
 *
 * 只依赖本机回环地址上的市场接口。端口从环境变量 `DSH_WEB_URL` 读，
 * 因为 DSH 每次重启都可能换端口。
 */
import type { MarketClient } from './detector.ts'

/** 默认回退地址，仅在环境变量缺失时使用。 */
const FALLBACK_BASE = 'http://127.0.0.1:28871'

/** 读取市场根地址。 */
function baseUrl(): string {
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

/** 真实市场客户端。 */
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
