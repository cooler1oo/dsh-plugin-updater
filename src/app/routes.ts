/**
 * 插件更新台的 HTTP 路由（app 层）。
 *
 * 只接受同源回环请求：前端页面同源 fetch，外部页面拿不到数据。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { normalizeBootStartedAt } from '../shared/alerts.ts'
import type { HealthRepairResult, HealthReport } from '../shared/health.ts'
import { isValidIsoTimestamp, type PluginPolicies, type PolicyPatch } from '../shared/policy.ts'
import type {
  ChangelogResult,
  HistoryEntry,
  RollbackOption,
  Snapshot,
  StatusResponse,
  UpdateOptions,
  UpdateResult,
} from '../shared/types.ts'
import { pendingView, restartView } from '../shared/views.ts'
import type { DeferredStore } from '../domain/deferred.ts'
import { markEffective } from '../domain/history.ts'
import type { UpdaterState } from '../domain/state.ts'

/**
 * 路由前缀。
 *
 * 必须是 `/plugins/<包名>`：DSH 的 Web 服务按这个约定给每个插件分配路径段，
 * 用别的前缀注册的处理器不会出现在路由表里（实测返回 404）。
 */
const HTTP_BASE = '/plugins/dsh-plugin-updater'

/**
 * 构建标记。
 *
 * 每次构建都不同，用来判断"响应到底来自哪一版代码"——热重载可能复用旧
 * fiber，只有靠它才能确认新代码有没有真的生效。
 */
const BUILD_STAMP = process.env.UPDATER_BUILD_STAMP ?? 'dev'

/** 宿主 webServer 服务的最小子集。 */
interface WebServer {
  register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }): () => void
  port: number
}

/** 宿主上下文里我们用到的部分。 */
interface HostCtx {
  webServer: WebServer
}

/** 带 HTTP 状态码的路由错误（如 400 参数校验失败）。 */
class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** 路由依赖的行为。 */
export interface RouteDeps {
  /** 触发一次检测。 */
  refresh: () => Promise<Snapshot>
  /** 更新一个插件（支持 confirmMajor 确认跨大版本升级）。 */
  update: (name: string, opts?: UpdateOptions) => Promise<UpdateResult>
  /** 依次更新全部可更新插件。 */
  updateAll: () => Promise<{ ok: boolean; done: number; message?: string }>
  /** 回退一个插件；给了版本时退到该版本。 */
  rollback: (name: string, version?: string) => Promise<{ ok: boolean; message?: string }>
  /** 列出某插件的可回退版本。 */
  rollbackVersions: (name: string) => RollbackOption[]
  /** 取某插件 (from, to] 升级区间的更新说明。 */
  changelog: (name: string, target?: string, from?: string) => Promise<ChangelogResult>
  /** 读取历史。 */
  history: () => Promise<HistoryEntry[]>
  /** 读取当前插件更新策略映射；可选以兼容旧调用方。 */
  policies?: () => PluginPolicies
  /** 更新或重置单个插件策略并返回最新映射；可选以兼容旧调用方。 */
  updatePolicy?: (name: string, patch: PolicyPatch) => Promise<PluginPolicies> | PluginPolicies
  /** 本次宿主进程启动时间（ISO）；用来判断「重启后生效」的提示该不该改口。 */
  bootStartedAt?: string
  /** 两个待办存储：与协调器、收尾逻辑共用同一实例。 */
  stores: { pending: DeferredStore; restart: DeferredStore }
  /** 读取最近的运行日志。 */
  logs: () => Promise<string[]>
  /** 更新配置；取值规则由配置 store 统一校验。 */
  setConfig: (patch: unknown) => void
  /** 一键立即重启（或重试失败的重启待办）；可选以兼容旧调用方。 */
  restartNow?: () => Promise<{ ok: boolean; message?: string }>
  /** 忽略当前待重启或失败的重启待办；可选以兼容旧调用方。 */
  dismissRestart?: () => Promise<{ ok: boolean; message?: string }>
  /** 读取本机健康体检报告（force=false 走短 TTL 缓存，force=true 强制重扫）。 */
  health?: (options?: { force?: boolean }) => Promise<HealthReport> | HealthReport
  /** 执行本机健康一键修复（内置并发互斥锁）。 */
  repairHealth?: () => Promise<HealthRepairResult>
  /** 读取当前有效临时勿扰截止时间（未开启或已过期返回 null）。 */
  snoozeUntil?: () => string | null
  /** 开启 2 小时临时勿扰或手动解除勿扰，返回最新截止时间（null 表示已解除）。 */
  setSnooze?: (action: 'enable' | 'clear') => Promise<string | null> | string | null
}

/** 判断请求是否来自同源回环。 */
function isTrustedRequest(req: IncomingMessage, port: number): boolean {
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== '') {
    if (![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin)) return false
  }
  const host = req.headers.host
  if (typeof host === 'string' && host !== '') {
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return false
  }
  return true
}

/** 写出 JSON 响应。 */
function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders })
  res.end(JSON.stringify(body))
}

/** 请求体最大字节数（64KB），防止异常超大载荷消耗宿主内存。 */
const MAX_BODY_BYTES = 64 * 1024

/** 读取请求体为普通 JSON 对象：超 64KB 抛 413，畸形 JSON 或非对象载荷抛 400，空载荷兼容返回 `{}`。 */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const rawLen = req.headers['content-length']
  const declaredLen = typeof rawLen === 'string' ? Number(rawLen) : Array.isArray(rawLen) ? Number(rawLen[0]) : Number.NaN
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    throw new HttpError(413, '请求体超过 64KB 上限')
  }
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buf.length
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, '请求体超过 64KB 上限')
    }
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, '请求体不是合法的 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须为 JSON 对象')
  }
  return parsed as Record<string, unknown>
}

/** 校验并解析 POST /policy 请求体，非法参数抛 400。 */
function parsePolicyRequest(body: Record<string, unknown>): { name: string; patch: PolicyPatch } {
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (name === '') throw new HttpError(400, '缺少有效的插件名')

  const patch: PolicyPatch = {}
  let hasAction = false

  if (body.reset !== undefined) {
    if (typeof body.reset !== 'boolean') throw new HttpError(400, 'reset 必须为布尔值')
    patch.reset = body.reset
    if (body.reset) hasAction = true
  }
  if (body.manualOnly !== undefined) {
    if (typeof body.manualOnly !== 'boolean') throw new HttpError(400, 'manualOnly 必须为布尔值')
    patch.manualOnly = body.manualOnly
    hasAction = true
  }
  if (body.skipVersion !== undefined) {
    if (body.skipVersion !== null && typeof body.skipVersion !== 'string') {
      throw new HttpError(400, 'skipVersion 必须为字符串或 null')
    }
    patch.skipVersion = body.skipVersion
    hasAction = true
  }
  if (body.stabilityDismissedAt !== undefined) {
    if (body.stabilityDismissedAt === null) {
      patch.stabilityDismissedAt = null
      hasAction = true
    } else if (typeof body.stabilityDismissedAt === 'string') {
      const trimmed = body.stabilityDismissedAt.trim()
      if (trimmed === '') {
        patch.stabilityDismissedAt = null
      } else if (isValidIsoTimestamp(trimmed)) {
        patch.stabilityDismissedAt = trimmed
      } else {
        throw new HttpError(400, 'stabilityDismissedAt 必须为合法 ISO 时间戳或 null')
      }
      hasAction = true
    } else {
      throw new HttpError(400, 'stabilityDismissedAt 必须为合法 ISO 时间戳或 null')
    }
  }

  if (!hasAction) throw new HttpError(400, '请至少提供一项策略变更')
  return { name, patch }
}

/**
 * 挂载全部路由。
 * @param rawCtx - 宿主上下文。
 * @param state - 插件状态。
 * @param deps - 路由依赖。
 * @returns 卸载函数。
 */
export function mountRoutes(rawCtx: unknown, state: UpdaterState, deps: RouteDeps): () => void {
  const ctx = rawCtx as HostCtx
  const disposers: Array<() => void> = []
  // 端口在这里读一次就记住：注入回调返回之后，宿主可能让 ctx.webServer 抛错，
  // 请求阶段再访问会让整个请求以 400 收场（宿主只回一个空 400）。
  const port = ctx.webServer.port

  /** 请求阶段出错时回对应状态码（默认 500），绝不让异常逃到宿主（宿主会把空响应写成 400）。 */
  const fail = (res: ServerResponse, error: unknown): void => {
    if (res.headersSent) { res.destroy(); return }
    const status = error instanceof HttpError ? error.status : 500
    sendJson(
      res,
      status,
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      status === 413 ? { connection: 'close' } : undefined,
    )
  }

  /** 注册一个 GET 端点。 */
  const get = (suffix: string, action: (query: URLSearchParams) => Promise<unknown> | unknown): void => {
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: `${HTTP_BASE}/${suffix}`,
      handler: (req, res) => {
        try {
          if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isTrustedRequest(req, port)) { sendJson(res, 403, { error: 'untrusted origin' }); return }
          const query = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).searchParams
          void Promise.resolve(action(query)).then(
            body => { try { sendJson(res, 200, body) } catch (error) { fail(res, error) } },
            (error: unknown) => { fail(res, error) },
          )
        } catch (error) { fail(res, error) }
      },
    }))
  }

  /** 注册一个 POST 端点。 */
  const post = (suffix: string, action: (body: Record<string, unknown>) => Promise<unknown> | unknown): void => {
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: `${HTTP_BASE}/${suffix}`,
      handler: async (req, res) => {
        try {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isTrustedRequest(req, port)) { sendJson(res, 403, { error: 'untrusted origin' }); return }
          sendJson(res, 200, await action(await readBody(req)))
        } catch (error) {
          fail(res, error)
        }
      },
    }))
  }

  get('status', async (): Promise<StatusResponse> => ({
    snapshot: state.snapshot,
    config: state.config,
    history: markEffective(await deps.history(), deps.bootStartedAt),
    policies: deps.policies !== undefined ? deps.policies() : {},
    pending: pendingView(await deps.stores.pending.load()),
    restart: restartView(await deps.stores.restart.load()),
    ...(deps.health !== undefined ? { health: await deps.health({ force: false }) } : {}),
    snoozeUntil: deps.snoozeUntil !== undefined ? deps.snoozeUntil() : null,
    ...(deps.bootStartedAt !== undefined ? { bootStartedAt: normalizeBootStartedAt(deps.bootStartedAt) } : {}),
    build: BUILD_STAMP,
  }))
  post('refresh', async () => ({ snapshot: await deps.refresh() }))
  post('update', async body => {
    const name = typeof body.name === 'string' ? body.name : ''
    if (name === '') return { ok: false, message: '缺少插件名' }
    return body.confirmMajor === true
      ? await deps.update(name, { confirmMajor: true })
      : await deps.update(name)
  })
  post('update-all', async () => await deps.updateAll())
  post('rollback', async body => {
    const name = typeof body.name === 'string' ? body.name : ''
    if (name === '') return { ok: false, message: '缺少插件名' }
    const version = typeof body.version === 'string' && body.version !== '' ? body.version : undefined
    return await deps.rollback(name, version)
  })
  get('rollback-versions', query => ({ options: deps.rollbackVersions(query.get('name') ?? '') }))
  get('changelog', async query => {
    const name = query.get('name') ?? ''
    if (name === '') return { kind: 'none', commits: [], releases: [] }
    const rawTarget = query.get('target')
    const rawFrom = query.get('from')
    const target = rawTarget !== null && rawTarget !== '' ? rawTarget : undefined
    const from = rawFrom !== null && rawFrom !== '' ? rawFrom : undefined
    try {
      // 原样返回客户端结果，这里不再截断；拿不到时给空列表。
      return await deps.changelog(name, target, from)
    } catch {
      return { kind: 'none', commits: [], releases: [] }
    }
  })
  get('history', async () => ({ entries: markEffective(await deps.history(), deps.bootStartedAt) }))
  get('logs', async () => ({ lines: await deps.logs() }))
  post('config', async body => {
    deps.setConfig(body)
    return { ok: true, config: state.config }
  })
  post('policy', async body => {
    const { name, patch } = parsePolicyRequest(body)
    if (deps.updatePolicy === undefined) return { ok: false, message: '当前环境不支持策略配置' }
    const policies = await deps.updatePolicy(name, patch)
    return { ok: true, policies }
  })
  post('restart', async () => {
    if (deps.restartNow === undefined) return { ok: false, message: '当前环境不支持一键重启' }
    return await deps.restartNow()
  })
  post('restart-dismiss', async () => {
    if (deps.dismissRestart === undefined) return { ok: false, message: '当前环境不支持忽略重启待办' }
    return await deps.dismissRestart()
  })
  get('health', async query => {
    if (deps.health === undefined) {
      return { checkedAt: new Date().toISOString(), ok: false, scannedCount: 0, issues: [], error: '当前环境不支持本机健康体检' }
    }
    const force = query.get('force') !== '0'
    return await deps.health({ force })
  })
  post('health-repair', async body => {
    if (body.confirm !== true) {
      throw new HttpError(400, '执行一键修复前需要二次确认（confirm: true）')
    }
    if (deps.repairHealth === undefined) {
      return {
        ok: false,
        repaired: 0,
        failed: 0,
        message: '当前环境不支持一键修复',
        items: [],
        report: { checkedAt: new Date().toISOString(), ok: false, scannedCount: 0, issues: [] },
      }
    }
    return await deps.repairHealth()
  })
  post('snooze', async body => {
    const action = body.action
    if (action !== 'enable' && action !== 'clear') {
      throw new HttpError(400, "action 必须为 'enable' 或 'clear'")
    }
    if (deps.setSnooze === undefined) {
      return { ok: false, snoozeUntil: null, message: '当前环境不支持临时勿扰' }
    }
    const snoozeUntil = await deps.setSnooze(action)
    return {
      ok: true,
      snoozeUntil,
      message: action === 'enable' ? '已开启临时勿扰 2 小时' : '已解除临时勿扰',
    }
  })

  return () => { for (const dispose of disposers) dispose() }
}
