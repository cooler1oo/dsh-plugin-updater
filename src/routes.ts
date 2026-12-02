/**
 * 插件更新台的 HTTP 路由。
 *
 * 只接受同源回环请求：前端页面同源 fetch，外部页面拿不到数据。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Snapshot, UpdaterConfig } from './types.ts'
import type { ProviderCatalog } from './llm.ts'
import type { UpdaterState } from './state.ts'
import type { HistoryEntry } from './history.ts'
import { markEffective } from './history.ts'
import type { RollbackOption } from './rollback-plan.ts'
import type { ChangelogResult } from './changelog.ts'
import type { DeferredStore } from './deferred.ts'
import { pendingView, restartView } from './state-file.ts'
import { isValidBroadcastDate } from './broadcast-file.ts'

/**
 * 路由前缀。
 *
 * 必须是 `/plugins/<包名>`：DSH 的 Web 服务按这个约定给每个插件分配路径段，
 * 用别的前缀注册的处理器不会出现在路由表里（实测返回 404）。
 */
const HTTP_BASE = '/plugins/dsh-plugin-updater'

/** 对外脱敏后的 API 密钥占位符：前端回传该值时表示用户未修改原密钥。 */
export const MASKED_API_KEY = '••••••••'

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

/** 路由依赖的行为。 */
export interface RouteDeps {
  /** 触发一次检测。 */
  refresh: () => Promise<Snapshot>
  /** 更新一个插件。 */
  update: (name: string) => Promise<{ ok: boolean; message?: string; halted?: boolean }>
  /** 依次更新全部可更新插件。 */
  updateAll: () => Promise<{ ok: boolean; done: number; message?: string }>
  /** 回退一个插件；给了版本时退到该版本。 */
  rollback: (name: string, version?: string) => Promise<{ ok: boolean; message?: string }>
  /** 列出某插件的可回退版本。 */
  rollbackVersions: (name: string) => RollbackOption[]
  /** 取某插件某版本的更新说明。 */
  changelog: (name: string, target?: string) => Promise<ChangelogResult>
  /** 读取历史。 */
  history: () => Promise<HistoryEntry[]>
  /** 本次宿主进程启动时间（ISO）；用来判断「重启后生效」的提示该不该改口。 */
  bootStartedAt?: string
  /** 两个待办存储：与协调器、收尾逻辑共用同一实例。 */
  stores: { pending: DeferredStore; restart: DeferredStore }
  /** 读取某天的播报。 */
  broadcast: (date?: string) => Promise<{ date: string; content: string } | null>
  /** 列出可读的播报日期。 */
  broadcastDates: () => Promise<string[]>
  /** 检查今天是否有未读播报（可选）。 */
  broadcastUnread?: () => Promise<{ date: string | null; unread: boolean }>
  /** 将指定日期播报标为已读（可选）。 */
  markBroadcastRead?: (date: string) => Promise<{ ok: boolean }>
  /** 读取最近的运行日志。 */
  logs: () => Promise<string[]>
  /** 列出宿主当前可用的模型提供商与模型。 */
  models: () => Promise<ProviderCatalog[]>
  /** 用当前配置试调一次模型，返回流块摘要（诊断用）。 */
  probeLlm?: (options?: { provider?: string; model?: string; reasoningEffort?: string; omitReasoning?: boolean }) => Promise<unknown>
  /** 立即生成某天（缺省今天）的播报。 */
  generateBroadcast?: (date?: string) => Promise<{ ok: boolean; filename: string | null; reason?: string }>
  /** 更新配置；取值规则由配置 store 统一校验。 */
  setConfig: (patch: unknown) => void
}

/** 对外暴露配置前脱敏自定义 API 密钥。 */
export function sanitizeConfig(config: UpdaterConfig): UpdaterConfig {
  if (typeof config.broadcastCustomApiKey !== 'string' || config.broadcastCustomApiKey === '') return config
  return { ...config, broadcastCustomApiKey: MASKED_API_KEY }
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
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 读取请求体为 JSON。 */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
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

  /** 请求阶段出错时回 500，绝不让异常逃到宿主（宿主会把空响应写成 400）。 */
  const fail = (res: ServerResponse, error: unknown): void => {
    if (res.headersSent) { res.destroy(); return }
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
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

  get('status', async () => ({
    snapshot: state.snapshot,
    config: sanitizeConfig(state.config),
    history: markEffective(state.history, deps.bootStartedAt),
    pending: pendingView(await deps.stores.pending.load()),
    restart: restartView(await deps.stores.restart.load()),
    build: BUILD_STAMP,
  }))
  post('refresh', async () => ({ snapshot: await deps.refresh() }))
  post('update', async body => {
    const name = typeof body.name === 'string' ? body.name : ''
    if (name === '') return { ok: false, message: '缺少插件名' }
    return await deps.update(name)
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
    if (name === '') return { kind: 'none', commits: [] }
    try {
      // 原样返回客户端结果，这里不再截断；拿不到时给空列表。
      return await deps.changelog(name, query.get('target') ?? undefined)
    } catch {
      return { kind: 'none', commits: [] }
    }
  })
  get('history', async () => ({ entries: markEffective(await deps.history(), deps.bootStartedAt) }))
  get('broadcast', async query => {
    const raw = query.get('date')
    if (raw !== null && raw !== '' && !isValidBroadcastDate(raw)) return null
    const date = raw === null || raw === '' ? undefined : raw
    return await deps.broadcast(date)
  })
  get('broadcasts', async () => ({ dates: await deps.broadcastDates() }))
  get('broadcast-unread', async () => {
    if (deps.broadcastUnread === undefined) return { date: null, unread: false }
    return await deps.broadcastUnread()
  })
  post('broadcast-read', async body => {
    const date = typeof body.date === 'string' ? body.date : ''
    if (date === '' || !isValidBroadcastDate(date)) return { ok: false }
    if (deps.markBroadcastRead === undefined) return { ok: false }
    return await deps.markBroadcastRead(date)
  })
  get('logs', async () => ({ lines: await deps.logs() }))
  get('models', async () => ({ providers: await deps.models() }))
  get('llm-probe', async query => {
    if (deps.probeLlm === undefined) return { ok: false, error: '没有接入模型服务', chunks: [] }
    /** 查询参数优先，便于排查时换模型/换思考强度试同一通道。 */
    const pick = (key: string): string | undefined => {
      const value = query.get(key)
      return value === null || value === '' ? undefined : value
    }
    return await deps.probeLlm({
      provider: pick('provider'),
      model: pick('model'),
      reasoningEffort: pick('reasoningEffort'),
      omitReasoning: query.get('noreasoning') === '1',
    })
  })
  post('broadcast-generate', async body => {
    const raw = typeof body.date === 'string' && body.date !== '' ? body.date : undefined
    if (raw !== undefined && !isValidBroadcastDate(raw)) return { ok: false, filename: null, reason: '日期格式不对' }
    if (deps.generateBroadcast === undefined) return { ok: false, filename: null, reason: '没有接入播报生成' }
    return await deps.generateBroadcast(raw)
  })
  post('config', async body => {
    // 如果前端回传了脱敏占位符，保留原密钥而不覆盖。
    const cleaned = { ...body }
    if (cleaned.broadcastCustomApiKey === MASKED_API_KEY) delete cleaned.broadcastCustomApiKey
    deps.setConfig(cleaned)
    return { ok: true, config: sanitizeConfig(state.config) }
  })

  return () => { for (const dispose of disposers) dispose() }
}
