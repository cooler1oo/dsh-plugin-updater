import test from 'node:test'
import assert from 'node:assert/strict'
import { mountRoutes } from '../lib/test/app/routes.js'
import { UpdaterState } from '../lib/test/domain/state.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'

/** 挂载后让 ctx.webServer 抛错，模拟宿主在注入回调结束后关掉上下文。 */
function mountWithSealedContext(extraDeps = {}) {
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
  const state = new UpdaterState(DEFAULT_CONFIG)
  const deps = {
    history: async () => [],
    stores: { pending: { load: async () => null }, restart: { load: async () => null } },
    ...extraDeps,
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

test('changelog 路由把 name、target、from 透传给 deps.changelog 并原样返回 releases', async () => {
  const calls = []
  const { routes } = mountWithSealedContext({
    changelog: async (name, target, from) => {
      calls.push([name, target, from])
      return {
        kind: 'releases',
        releases: [{ tag: 'v1.5.2', title: 'v1.5.2', body: '修复问题' }],
      }
    },
  })
  const route = routes.get('/plugins/dsh-plugin-updater/changelog')
  assert.ok(route !== undefined, 'changelog 路由应已注册')

  const res = fakeRes()
  route.handler(
    fakeReq('GET', '/plugins/dsh-plugin-updater/changelog?name=%40scope%2Fpkg&target=1.5.2&from=1.5.0'),
    res,
  )
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(res.status, 200)
  assert.deepEqual(calls, [['@scope/pkg', '1.5.2', '1.5.0']])
  const body = JSON.parse(res.chunks.join(''))
  assert.equal(body.kind, 'releases')
  assert.equal(body.releases.length, 1)
  assert.equal(body.releases[0].tag, 'v1.5.2')
})

test('changelog 路由在缺 name、空 from 或下游抛错时安全兜底', async () => {
  const calls = []
  const { routes } = mountWithSealedContext({
    changelog: async (name, target, from) => {
      calls.push([name, target, from])
      if (name === 'boom') throw new Error('network failed')
      return { kind: 'none', releases: [] }
    },
  })
  const route = routes.get('/plugins/dsh-plugin-updater/changelog')

  // 空 from 不传空字符串，透传 undefined
  const resEmptyFrom = fakeRes()
  route.handler(fakeReq('GET', '/plugins/dsh-plugin-updater/changelog?name=demo&target=1.5.2&from='), resEmptyFrom)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(calls[0], ['demo', '1.5.2', undefined])

  // 缺少 name 时不调下游，返回空 releases
  const resNoName = fakeRes()
  route.handler(fakeReq('GET', '/plugins/dsh-plugin-updater/changelog?target=1.5.2'), resNoName)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(resNoName.status, 200)
  const noNameBody = JSON.parse(resNoName.chunks.join(''))
  assert.equal(noNameBody.kind, 'none')
  assert.deepEqual(noNameBody.releases, [])

  // 下游抛错时返回 kind=none 与空 releases
  const resErr = fakeRes()
  route.handler(fakeReq('GET', '/plugins/dsh-plugin-updater/changelog?name=boom&target=1.5.2&from=1.5.0'), resErr)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(resErr.status, 200)
  const errBody = JSON.parse(resErr.chunks.join(''))
  assert.equal(errBody.kind, 'none')
  assert.deepEqual(errBody.releases, [])
})

function fakePostReq(path, payload) {
  const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]
  return {
    method: 'POST',
    url: path,
    headers: { host: '127.0.0.1:12345' },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c
    },
  }
}

test('restart 与 restart-dismiss 路由调用对应依赖并在缺省时兼容降级', async () => {
  let restarted = 0
  let dismissed = 0
  const { routes } = mountWithSealedContext({
    restartNow: async () => { restarted += 1; return { ok: true, message: '正在重启' } },
    dismissRestart: async () => { dismissed += 1; return { ok: true, message: '已忽略' } },
  })

  const restartRoute = routes.get('/plugins/dsh-plugin-updater/restart')
  const dismissRoute = routes.get('/plugins/dsh-plugin-updater/restart-dismiss')
  assert.ok(restartRoute !== undefined, 'restart 路由应已注册')
  assert.ok(dismissRoute !== undefined, 'restart-dismiss 路由应已注册')

  const res1 = fakeRes()
  await restartRoute.handler(fakePostReq('/plugins/dsh-plugin-updater/restart'), res1)
  assert.equal(res1.status, 200)
  assert.equal(restarted, 1)
  assert.deepEqual(JSON.parse(res1.chunks.join('')), { ok: true, message: '正在重启' })

  const res2 = fakeRes()
  await dismissRoute.handler(fakePostReq('/plugins/dsh-plugin-updater/restart-dismiss'), res2)
  assert.equal(res2.status, 200)
  assert.equal(dismissed, 1)
  assert.deepEqual(JSON.parse(res2.chunks.join('')), { ok: true, message: '已忽略' })

  // 未提供可选回调时安全降级返回 ok: false
  const fallback = mountWithSealedContext()
  const res3 = fakeRes()
  await fallback.routes.get('/plugins/dsh-plugin-updater/restart').handler(fakePostReq('/plugins/dsh-plugin-updater/restart'), res3)
  assert.equal(res3.status, 200)
  assert.equal(JSON.parse(res3.chunks.join('')).ok, false)

  const res4 = fakeRes()
  await fallback.routes.get('/plugins/dsh-plugin-updater/restart-dismiss').handler(fakePostReq('/plugins/dsh-plugin-updater/restart-dismiss'), res4)
  assert.equal(res4.status, 200)
  assert.equal(JSON.parse(res4.chunks.join('')).ok, false)
})

test('client/api restartHost 与 dismissRestart 请求正确的 POST 端点', async () => {
  const { restartHost, dismissRestart } = await import('../lib/test/client-api.js')
  const calls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push([url, init?.method])
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  try {
    const r1 = await restartHost()
    const r2 = await dismissRestart()
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.deepEqual(calls, [
      ['/plugins/dsh-plugin-updater/restart', 'POST'],
      ['/plugins/dsh-plugin-updater/restart-dismiss', 'POST'],
    ])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('GET /status 直接从 deps.history() 读取历史并改口已生效，UpdaterState 不持有历史镜像', async () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  assert.equal('history' in state, false)
  assert.equal('setHistory' in state, false)

  const repoEntries = [
    {
      name: 'pkg-a', from: '1.0.0', to: '2.0.0', result: 'succeeded', trigger: 'manual', status: 'restart-required',
      note: '已覆盖安装，重启 DSH 后生效', needsRestart: true, finishedAt: '2026-12-01T09:00:00.000Z',
    },
  ]
  const { routes } = mountWithSealedContext({
    history: async () => repoEntries,
    bootStartedAt: '2026-12-01T10:00:00.000Z',
  })
  const route = routes.get('/plugins/dsh-plugin-updater/status')
  const res = fakeRes()
  route.handler(fakeReq('GET', '/plugins/dsh-plugin-updater/status'), res)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(res.status, 200)
  const body = JSON.parse(res.chunks.join(''))
  assert.equal(body.history.length, 1)
  assert.equal(body.history[0].note, '已覆盖安装，已生效')
  assert.equal(body.history[0].needsRestart, false)
})

function fakePostJsonReq(path, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  return {
    method: 'POST',
    url: path,
    headers: { host: '127.0.0.1:12345', ...headers },
    async *[Symbol.asyncIterator]() { yield payload },
  }
}

test('GET /status 透出 policies 且 POST /policy 支持更新、重置与 400/403 参数与同源校验', async () => {
  const { createMemoryPolicyStore, createPolicyRepository } = await import('../lib/test/domain/policy.js')
  const policyRepo = createPolicyRepository(createMemoryPolicyStore({ 'pkg-init': { manualOnly: true } }))
  await policyRepo.load()

  const { routes } = mountWithSealedContext({
    policies: () => policyRepo.all(),
    updatePolicy: (name, patch) => policyRepo.update(name, patch),
  })

  // 1. GET /status 透出 policies
  const statusRes = fakeRes()
  routes.get('/plugins/dsh-plugin-updater/status').handler(fakeReq('GET', '/plugins/dsh-plugin-updater/status'), statusRes)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(statusRes.status, 200)
  assert.deepEqual(JSON.parse(statusRes.chunks.join('')).policies, { 'pkg-init': { manualOnly: true } })

  const policyRoute = routes.get('/plugins/dsh-plugin-updater/policy')
  assert.ok(policyRoute !== undefined, 'POST /policy 路由应已注册')

  // 2. 跨源请求返回 403
  const res403 = fakeRes()
  await policyRoute.handler(
    fakePostJsonReq('/plugins/dsh-plugin-updater/policy', { name: 'pkg-a', manualOnly: true }, { origin: 'http://evil.example' }),
    res403,
  )
  assert.equal(res403.status, 403)

  // 3. 非法参数返回 400（缺 name / 非法字段类型 / 空补丁）
  for (const badBody of [
    {},
    { name: '   ', manualOnly: true },
    { name: 'pkg-a' },
    { name: 'pkg-a', manualOnly: 'yes' },
    { name: 'pkg-a', skipVersion: 123 },
    { name: 'pkg-a', reset: 'true' },
  ]) {
    const res400 = fakeRes()
    await policyRoute.handler(fakePostJsonReq('/plugins/dsh-plugin-updater/policy', badBody), res400)
    assert.equal(res400.status, 400, `期望 400: ${JSON.stringify(badBody)}`)
  }

  // 4. 正常更新与重置返回 { ok: true, policies }
  const resUpdate = fakeRes()
  await policyRoute.handler(
    fakePostJsonReq('/plugins/dsh-plugin-updater/policy', { name: 'pkg-a', skipVersion: '2.1.0', manualOnly: true }),
    resUpdate,
  )
  assert.equal(resUpdate.status, 200)
  assert.deepEqual(JSON.parse(resUpdate.chunks.join('')), {
    ok: true,
    policies: {
      'pkg-init': { manualOnly: true },
      'pkg-a': { manualOnly: true, skipVersion: '2.1.0' },
    },
  })

  const resReset = fakeRes()
  await policyRoute.handler(
    fakePostJsonReq('/plugins/dsh-plugin-updater/policy', { name: 'pkg-a', reset: true }),
    resReset,
  )
  assert.equal(resReset.status, 200)
  assert.deepEqual(JSON.parse(resReset.chunks.join('')), {
    ok: true,
    policies: { 'pkg-init': { manualOnly: true } },
  })
})

test('client/api updatePolicy 请求 POST /policy 并发送 JSON 载荷', async () => {
  const { updatePolicy } = await import('../lib/test/client-api.js')
  const calls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push([url, init?.method, init?.body])
    return { ok: true, status: 200, json: async () => ({ ok: true, policies: { 'pkg-a': { manualOnly: true } } }) }
  }
  try {
    const res = await updatePolicy('pkg-a', { manualOnly: true })
    assert.equal(res.ok, true)
    assert.deepEqual(res.policies, { 'pkg-a': { manualOnly: true } })
    assert.deepEqual(calls, [
      ['/plugins/dsh-plugin-updater/policy', 'POST', JSON.stringify({ name: 'pkg-a', manualOnly: true })],
    ])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('POST /update 透传 confirmMajor 并在未确认时原样返回 requiresMajorConfirm', async () => {
  const calls = []
  const { routes } = mountWithSealedContext({
    update: async (name, opts) => {
      calls.push([name, opts])
      if (opts?.confirmMajor !== true) {
        return { ok: false, requiresMajorConfirm: true, message: '需要大版本确认' }
      }
      return { ok: true, message: '更新成功' }
    },
  })
  const updateRoute = routes.get('/plugins/dsh-plugin-updater/update')
  assert.ok(updateRoute !== undefined, 'POST /update 路由应已注册')

  const resBlocked = fakeRes()
  await updateRoute.handler(fakePostJsonReq('/plugins/dsh-plugin-updater/update', { name: 'pkg-major' }), resBlocked)
  assert.equal(resBlocked.status, 200)
  assert.deepEqual(JSON.parse(resBlocked.chunks.join('')), {
    ok: false,
    requiresMajorConfirm: true,
    message: '需要大版本确认',
  })

  const resConfirmed = fakeRes()
  await updateRoute.handler(
    fakePostJsonReq('/plugins/dsh-plugin-updater/update', { name: 'pkg-major', confirmMajor: true }),
    resConfirmed,
  )
  assert.equal(resConfirmed.status, 200)
  assert.deepEqual(JSON.parse(resConfirmed.chunks.join('')), { ok: true, message: '更新成功' })
  assert.deepEqual(calls, [
    ['pkg-major', undefined],
    ['pkg-major', { confirmMajor: true }],
  ])
})

test('client/api updatePlugin 支持透传 confirmMajor 选项', async () => {
  const { updatePlugin } = await import('../lib/test/client-api.js')
  const calls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push([url, init?.method, init?.body])
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  try {
    await updatePlugin('pkg-a')
    await updatePlugin('pkg-major', { confirmMajor: true })
    assert.deepEqual(calls, [
      ['/plugins/dsh-plugin-updater/update', 'POST', JSON.stringify({ name: 'pkg-a' })],
      ['/plugins/dsh-plugin-updater/update', 'POST', JSON.stringify({ name: 'pkg-major', confirmMajor: true })],
    ])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('POST /policy 支持 stabilityDismissedAt 合法写入/清除，并对非法时间戳返回 400', async () => {
  const { createMemoryPolicyStore, createPolicyRepository } = await import('../lib/test/domain/policy.js')
  const policyRepo = createPolicyRepository(createMemoryPolicyStore())
  await policyRepo.load()

  const { routes } = mountWithSealedContext({
    policies: () => policyRepo.all(),
    updatePolicy: (name, patch) => policyRepo.update(name, patch),
  })
  const policyRoute = routes.get('/plugins/dsh-plugin-updater/policy')
  assert.ok(policyRoute !== undefined, 'POST /policy 路由应已注册')

  // 非法值返回 400
  for (const bad of ['not-a-date', '12345', 123, true, {}]) {
    const res400 = fakeRes()
    await policyRoute.handler(
      fakePostJsonReq('/plugins/dsh-plugin-updater/policy', { name: 'pkg-flaky', stabilityDismissedAt: bad }),
      res400,
    )
    assert.equal(res400.status, 400, `期望 400: ${JSON.stringify(bad)}`)
  }

  // 合法 ISO 时间戳写入成功并持久化
  const iso = '2026-12-02T10:15:00.000Z'
  const resSet = fakeRes()
  await policyRoute.handler(
    fakePostJsonReq('/plugins/dsh-plugin-updater/policy', { name: 'pkg-flaky', stabilityDismissedAt: iso }),
    resSet,
  )
  assert.equal(resSet.status, 200)
  assert.deepEqual(JSON.parse(resSet.chunks.join('')), {
    ok: true,
    policies: { 'pkg-flaky': { stabilityDismissedAt: iso } },
  })

  // 传 null 清除忽略时间并移除空策略项
  const resClear = fakeRes()
  await policyRoute.handler(
    fakePostJsonReq('/plugins/dsh-plugin-updater/policy', { name: 'pkg-flaky', stabilityDismissedAt: null }),
    resClear,
  )
  assert.equal(resClear.status, 200)
  assert.deepEqual(JSON.parse(resClear.chunks.join('')), {
    ok: true,
    policies: {},
  })
})
