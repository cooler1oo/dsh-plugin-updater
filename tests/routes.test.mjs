import test from 'node:test'
import assert from 'node:assert/strict'
import { mountRoutes } from '../lib/test/routes.js'

/** 挂载后让 ctx.webServer 抛错，模拟宿主在注入回调结束后关掉上下文。 */
function mountWithSealedContext() {
  const routes = new Map()
  let sealed = false
  const ctx = {
    get webServer() {
      if (sealed) throw new Error('context is no longer usable after inject returned')
      return {
        port: 12345,
        register: (route) => { routes.set(route.path, route); return () => {} },
      }
    },
  }
  const state = { snapshot: { items: [], total: 0 }, config: {}, history: [] }
  const deps = {
    stores: { pending: { load: async () => null }, restart: { load: async () => null } },
  }
  const dispose = mountRoutes(ctx, state, deps)
  sealed = true
  return { routes, dispose }
}

function fakeReq(method, path) {
  return { method, url: path, headers: { host: '127.0.0.1:12345' } }
}

function fakeRes() {
  return {
    status: 0,
    headersSent: false,
    headers: {},
    chunks: [],
    writeHead(code) { this.status = code; this.headersSent = true; return this },
    setHeader(k, v) { this.headers[k] = v },
    end(chunk) { if (chunk !== undefined) this.chunks.push(String(chunk)) },
  }
}

test('注入回调结束后再访问 ctx.webServer 不得让请求 400', async () => {
  const { routes } = mountWithSealedContext()
  const route = routes.get('/plugins/dsh-plugin-updater/status')
  assert.ok(route !== undefined, '状态路由应已注册')
  const res = fakeRes()
  route.handler(fakeReq('GET', '/plugins/dsh-plugin-updater/status'), res)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(res.status, 200)
  assert.match(res.chunks.join(''), /"snapshot"/)
})

test('来源校验同样用挂载时记下的端口', async () => {
  const { routes } = mountWithSealedContext()
  const route = routes.get('/plugins/dsh-plugin-updater/history')
  assert.ok(route !== undefined, '历史路由应已注册')
  const res = fakeRes()
  route.handler(fakeReq('GET', '/plugins/dsh-plugin-updater/history'), res)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.notEqual(res.status, 0)
})
