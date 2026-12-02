/**
 * 访问 DSH 插件市场的真实 HTTP 客户端、检测调用与端口发现（infra 层）。
 *
 * 端口从 `DSH_WEB_URL` 读，因为 DSH 每次重启都可能换端口。
 */
import dns from 'node:dns'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Failure, Snapshot } from '../shared/types.ts'
import { parseNotifications } from '../domain/detector.ts'
import { FAILURE_CODE, httpFailureCode } from '../domain/failure.ts'
import { dataDir } from './storage.ts'
import { logInfo } from './log.ts'

/** 注入点：把网络访问换掉，测试就不必真的连 DSH。 */
export interface MarketClient {
  /** 读取更新通知快照。 */
  fetchNotifications(): Promise<unknown>
  /** 触发一次主动检查（让数据尽量新鲜）。 */
  requestCheck(): Promise<void>
}

/** 市场给出的"还在等谁"的信息。 */
export interface OperationWait {
  /** 等待原因；`agents` 表示有会话正在运行。 */
  reason: string
  /** 正在运行的会话数量。 */
  activeCount: number
}

/** 注入点：把市场更新接口换掉，测试不必真的装插件。 */
export interface UpdateApi {
  /** 触发一个包更新，返回操作 id。 */
  start(name: string): Promise<{ operationId: string | null; state: string; wait?: OperationWait | null; failure?: Failure }>
  /** 查询操作状态。 */
  poll(operationId: string): Promise<{ state: string; installedVersion?: string; wait?: OperationWait | null; failure?: Failure }>
}

/**
 * 跑一次检测：触发市场主动检查并解析更新通知快照。
 * @param client - 市场客户端。
 * @returns 本次快照。
 */
export async function detect(client: MarketClient): Promise<Snapshot> {
  try {
    await client.requestCheck()
  } catch {
    // 主动检查失败不致命：已有快照仍然可用。
  }
  try {
    return parseNotifications(await client.fetchNotifications())
  } catch (error) {
    // 把底层原因一并带出来：undici 的 "fetch failed" 只是壳，
    // 真正的失败原因在 cause 里（DNS、代理、连接被拒等）。
    const cause = (error as { cause?: { message?: string; code?: string } } | null)?.cause
    const detail = cause === undefined ? '' : ` (${cause.code ?? ''} ${cause.message ?? ''})`.trim()
    const message = (error instanceof Error ? error.message : String(error)) + (detail === '' ? '' : ` ${detail}`)
    return { checkedAt: new Date().toISOString(), items: [], total: 0, error: message }
  }
}

/**
 * 让 Node 的 fetch 优先走 IPv4。
 *
 * Node 内置 fetch（undici）在部分环境会优先解析 IPv6；本机 IPv6 不通时会
 * 直接报 "fetch failed"，而 curl 因为会自动回退 IPv4 所以看起来正常。
 * 这是实测踩到的问题（插件第一次跑 refresh 就是这个报错）。
 */
try {
  dns.setDefaultResultOrder('ipv4first')
} catch {
  // 老版本 Node 没有这个方法，忽略即可。
}

/** 默认回退地址，仅在拿不到任何端口信息时使用。 */
const FALLBACK_BASE = 'http://127.0.0.1:28871'

/**
 * 宿主注入的 Web 端口。
 *
 * host 侧进程里 `DSH_WEB_URL` 通常没有设置，而 DSH 每次重启都换端口，
 * 所以必须用注入到的 `webServer.port`，否则会打到旧端口上（表现为
 * "fetch failed"）。这里存一份，由插件入口在拿到 webServer 后写入。
 */
let injectedPort: number | null = null

/** 端口落盘文件名。 */
const PORT_FILE = 'web-port.txt'

/**
 * 记录宿主实际的 Web 端口，并落盘。
 *
 * 落盘是为了跨重启：插件可能因为加载顺序被早于 webServer 的装配调用，
 * 这时拿不到端口，只能靠上一次记录的值。
 * @param port - 端口号；传入非正数时忽略。
 */
export function setMarketPort(port: number | undefined): void {
  if (typeof port !== 'number' || !Number.isFinite(port) || port <= 0) return
  injectedPort = port
  try {
    writeFileSync(join(dataDir(), PORT_FILE), String(port), 'utf8')
  } catch {
    // 落盘失败不影响本次运行。
  }
}

/** 读取上次记录的端口。 */
function storedPort(): number | null {
  try {
    const raw = readFileSync(join(dataDir(), PORT_FILE), 'utf8').trim()
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

/** 读取市场根地址。 */
export function baseUrl(): string {
  const fromEnv = process.env.DSH_WEB_URL
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv.replace(/\/+$/, '')
  if (injectedPort !== null) return `http://127.0.0.1:${injectedPort}`
  const stored = storedPort()
  if (stored !== null) return `http://127.0.0.1:${stored}`
  return FALLBACK_BASE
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
  const code = typeof f.code === 'string' ? f.code : FAILURE_CODE.updateFailed
  const message = typeof f.message === 'string' ? f.message : code
  const retryable = typeof f.retryable === 'boolean' ? f.retryable : undefined
  return retryable === undefined ? { code, message } : { code, message, retryable }
}

/**
 * 从操作对象里取出"还在等谁"的信息。
 *
 * 市场把请求排进 drain 队列后会挂一个 wait 字段，说明它在等哪个会话让出。
 * 这是"已排队"而不是"失败"，必须让调用方看得到。
 */
function pickWait(operation: unknown): { reason: string; activeCount: number } | null {
  const wait = (operation as { wait?: unknown } | null)?.wait
  if (wait === null || wait === undefined || typeof wait !== 'object') return null
  const w = wait as { reason?: unknown; activeCount?: unknown }
  const reason = typeof w.reason === 'string' ? w.reason : 'unknown'
  const activeCount = typeof w.activeCount === 'number' ? w.activeCount : 0
  return { reason, activeCount }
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
      const url = `${baseUrl()}/dsh-market/update-notifications`
      try {
        const res = await fetchWithTimeout(url, {}, 10000)
        if (!res.ok) throw new Error(`HTTP ${res.status} @ ${url}`)
        logInfo(`fetch ok @ ${url}`)
        return await res.json()
      } catch (error) {
        const cause = (error as { cause?: { message?: string; code?: string } } | null)?.cause
        logInfo(`fetch fail @ ${url} :: ${error instanceof Error ? error.message : String(error)} :: cause=${cause === undefined ? 'none' : JSON.stringify(cause)}`)
        throw error
      }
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
      // 失败信息既可能挂在顶层（错误响应），也可能挂在 operation 里（终态响应）。
      const failure = pickFailure(body) ?? pickFailure(body?.operation)
      const wait = pickWait(body?.operation)
      if (!res.ok && failure === undefined) {
        return { operationId: null, state, failure: { code: httpFailureCode(res.status), message: `市场返回 HTTP ${res.status}` } }
      }
      const started: { operationId: string | null; state: string; wait?: { reason: string; activeCount: number } | null; failure?: { code: string; message: string; retryable?: boolean } } = { operationId, state }
      if (wait !== null) started.wait = wait
      if (failure !== undefined) started.failure = failure
      return started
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
      const result: { state: string; installedVersion?: string; wait?: { reason: string; activeCount: number } | null; failure?: typeof failure } = { state: op.state ?? 'unknown' }
      if (op.installedVersion !== undefined) result.installedVersion = op.installedVersion
      const wait = pickWait(op)
      if (wait !== null) result.wait = wait
      if (failure !== undefined) result.failure = failure
      return result
    },
  }
}

/**
 * 等宿主 Web 服务真正开始监听。
 *
 * 插件装配早于 HTTP 服务 listen，启动瞬间的 fetch 必然失败；没有这一步，
 * 开机后的第一次检测、排队收尾、重启续跑全部白跑一轮。
 * @param timeoutMs - 最长等待时间。
 * @returns 是否在超时前就绪。
 */
export async function waitForMarketReady(timeoutMs = 60000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetchWithTimeout(`${baseUrl()}/dsh-market/api/v1/capabilities`, {}, 3000)
      if (res.ok) return true
    } catch {
      // 还没开始监听，等下一轮。
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  return false
}

/**
 * 查询一个市场操作的状态。
 *
 * 两种"查不到"必须分开：404 表示这条操作确实不存在（宿主重启过），返回 null，
 * 收尾判定按丢失处理；其它非 2xx、网络异常与 10s 超时只说明市场暂时答不上来，
 * 返回 { state: 'unknown' }，让判定走等待分支（超时兜底仍在）。
 * @param operationId - 市场操作 id。
 * @returns 操作状态；操作确实不存在（404）时 null。
 */
export async function fetchOperationState(operationId: string): Promise<{ state: string; installedVersion?: string } | null> {
  try {
    const url = `${baseUrl()}/dsh-market/api/v1/operations?operationId=${encodeURIComponent(operationId)}`
    const res = await fetchWithTimeout(url, {}, 10000)
    if (res.status === 404) return null
    if (!res.ok) return { state: 'unknown' }
    const body = await res.json() as { operation?: { state?: unknown; installedVersion?: unknown } }
    const op = body.operation ?? {}
    return {
      state: typeof op.state === 'string' ? op.state : 'unknown',
      ...(typeof op.installedVersion === 'string' ? { installedVersion: op.installedVersion } : {}),
    }
  } catch {
    return { state: 'unknown' }
  }
}

/**
 * 回退到某次更新前的恢复点。
 *
 * 市场只对做过兼容性校验、留下恢复点的那次操作开放回退。
 * @param operationId - 市场操作 id。
 * @returns 是否成功。
 */
export async function rollbackOperation(operationId: string): Promise<{ ok: boolean; message?: string }> {
  const res = await fetchWithTimeout(`${baseUrl()}/dsh-market/api/v1/rollback`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operationId }),
  }, 30000)
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string } | null
    return { ok: false, message: body?.error ?? `HTTP ${res.status}` }
  }
  return { ok: true }
}

/** 读取市场记录的已装版本表；拿不到时返回 null。 */
export async function fetchInstalledVersions(): Promise<Record<string, string> | null> {
  try {
    const res = await fetchWithTimeout(`${baseUrl()}/dsh-market/installed`, {}, 10000)
    if (!res.ok) return null
    const body = await res.json() as { installed?: unknown }
    const installed = body.installed
    if (installed === null || typeof installed !== 'object' || Array.isArray(installed)) return null
    return installed as Record<string, string>
  } catch {
    return null
  }
}
