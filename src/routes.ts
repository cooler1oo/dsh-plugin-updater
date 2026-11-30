/**
 * 插件更新台的 HTTP 路由。
 *
 * 只接受同源回环请求：前端页面同源 fetch，外部页面拿不到数据。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Snapshot } from './types.ts'
import type { UpdaterState } from './state.ts'

/** 路由前缀。 */
const HTTP_BASE = '/dsh-plugin-updater'

/** 宿主 webServer 服务的最小子集。 */
interface WebServer {
  register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }): () => void
  port: number
}

/** 宿主上下文里我们用到的部分。 */
interface HostCtx {
  webServer: WebServer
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

/**
 * 挂载全部路由。
 * @param rawCtx - 宿主上下文。
 * @param state - 插件状态。
 * @param refresh - 触发一次新的检测。
 * @returns 卸载函数。
 */
export function mountRoutes(rawCtx: unknown, state: UpdaterState, refresh: () => Promise<Snapshot>): () => void {
  const ctx = rawCtx as HostCtx
  const disposers: Array<() => void> = []

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${HTTP_BASE}/status`,
    handler: (req, res) => {
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return }
      if (!isTrustedRequest(req, ctx.webServer.port)) { sendJson(res, 403, { error: 'untrusted origin' }); return }
      sendJson(res, 200, { snapshot: state.snapshot, config: state.config })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${HTTP_BASE}/refresh`,
    handler: (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
      if (!isTrustedRequest(req, ctx.webServer.port)) { sendJson(res, 403, { error: 'untrusted origin' }); return }
      void refresh().then(
        snapshot => { sendJson(res, 200, { snapshot }) },
        (error: unknown) => { sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) }) },
      )
    },
  }))

  return () => { for (const dispose of disposers) dispose() }
}
