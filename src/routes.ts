/**
 * 插件更新台的 HTTP 路由。
 *
 * 宿主通过 `webServer.register` 挂载 exact 路径。前端用同源 fetch 读取状态，
 * 因此这里只接受同源回环请求，避免被外部页面利用。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UpdaterState } from './state.ts'

/** 路由前缀；与 package.json 的包名保持一致，便于识别。 */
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

/** 判断请求是否来自同源回环，不是则拒绝。 */
function isTrustedRequest(req: IncomingMessage, port: number): boolean {
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== '') {
    const allowed = [`http://127.0.0.1:${port}`, `http://localhost:${port}`]
    if (!allowed.includes(origin)) return false
  }
  const host = req.headers.host
  if (typeof host === 'string' && host !== '') {
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`]
    if (!allowedHosts.includes(host)) return false
  }
  return true
}

/** 写出 JSON 响应。 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

/**
 * 挂载全部路由。
 * @param ctx - 宿主上下文（需含 webServer）。
 * @param state - 插件状态。
 * @returns 卸载函数。
 */
export function mountRoutes(ctx: HostCtx, state: UpdaterState): () => void {
  const dispose = ctx.webServer.register({
    kind: 'exact',
    path: `${HTTP_BASE}/status`,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return }
      if (!isTrustedRequest(req, ctx.webServer.port)) { sendJson(res, 403, { error: 'untrusted origin' }); return }
      sendJson(res, 200, { snapshot: state.snapshot, config: state.config })
    },
  })
  return dispose
}
