/**
 * 延迟更新统一接口的测试。
 *
 * drain 与 restart 共用同一套阶段与判定。最关键的跨进程场景是：市场把更新
 * 排进 drain 队列后宿主重启，市场那条操作记录随旧进程消失，但只要版本已经
 * 装上，就仍然要能收尾，并且不把后续更新卡住。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeferredQueue, register, verdict, canTransition } from '../lib/test/domain/deferred.js'

function memoryQueue() {
  const box = { current: null }
  const restartCalls = []
  const queue = createDeferredQueue({
    drain: {
      load: async () => box.current,
      save: async (state) => { box.current = state },
      clear: async () => { box.current = null },
    },
    restart: { register: async (name, target) => { restartCalls.push([name, target]); return null } },
  })
  return { queue, box, restartCalls }
}

/** 判定探针桩：四问都可按用例替换；默认「操作还在跑、没有会话」。 */
function probe(overrides = {}) {
  return {
    installedVersion: () => null,
    operationState: () => 'running',
    bootId: () => 'boot-B',
    hasActiveSessions: () => false,
    ...overrides,
  }
}

const SINCE = '2026-12-01T03:00:00.000Z'

/** 登记时间之后 1 秒做判定，过期上限 60 秒。 */
function policy(overrides = {}) {
  return { now: Date.parse(SINCE) + 1000, staleMs: 60000, ...overrides }
}

test('drain 排队中宿主重启后已装成：收尾成功并放行后续更新', async () => {
  const { queue } = memoryQueue()
  await queue.register({
    name: 'dsh-pet', target: '1.1.0', source: 'drain',
    operationId: 'op-1', from: '1.0.0', note: '2 个会话', since: '2026-12-01T03:00:00.000Z',
  })
  const queued = await queue.drain()
  assert.equal(queued.packageName, 'dsh-pet')
  assert.equal(queued.phase, 'pending')

  // 宿主重启：市场记录已消失（opFound=false），但新版已经装上。
  const settled = verdict(queued, probe({ installedVersion: () => '1.1.0', operationState: () => null }), policy())
  assert.equal(settled.kind, 'succeeded')
  assert.equal(settled.to, '1.1.0')

  await queue.drop()
  assert.equal(await queue.drain(), null)
  await queue.register({
    name: 'dsh-other', target: '2.0.0', source: 'drain',
    operationId: 'op-2', from: '1.9.0', note: '', since: '2026-12-01T04:00:00.000Z',
  })
  assert.equal((await queue.drain()).packageName, 'dsh-other')
})

test('drain 排队中宿主重启后没装成：放弃登记，不卡住后续更新', async () => {
  const { queue } = memoryQueue()
  await queue.register({
    name: 'dsh-pet', target: '1.1.0', source: 'drain',
    operationId: 'op-1', from: '1.0.0', note: '', since: '2026-12-01T03:00:00.000Z',
  })
  const lost = verdict(await queue.drain(), probe({ operationState: () => null }), policy())
  assert.equal(lost.kind, 'failed')
  assert.equal(lost.code, 'PENDING_LOST')
  await queue.drop()
  assert.equal(await queue.drain(), null)
})

test('register 按来源分派：restart 进重启队列，不写 drain 登记', async () => {
  const { queue, box, restartCalls } = memoryQueue()
  await queue.register({ name: 'pkg', target: '2.0.0', source: 'restart' })
  assert.deepEqual(restartCalls, [['pkg', '2.0.0']])
  assert.equal(box.current, null)
})

test('同一套判定管 restart：有会话就等，没会话就继续', () => {
  const state = register({ name: 'pkg', target: '2.0.0', source: 'restart' })
  assert.equal(verdict(state, probe({ hasActiveSessions: () => true }), policy()).kind, 'wait')
  assert.equal(verdict(state, probe(), policy()).kind, 'continue')
  assert.equal(canTransition('pending', 'stopping'), true)
  assert.equal(canTransition('pending', 'reenabling'), false)
})

test('判定只问当前来源该问的事：drain 不问启动与会话，restart 不问市场', () => {
  const never = (what) => () => { throw new Error(`不该问：${what}`) }
  const drain = register({ name: 'pkg', target: '2.0.0', source: 'drain', operationId: 'op', since: SINCE })
  assert.equal(
    verdict(drain, probe({ bootId: never('启动标识'), hasActiveSessions: never('活跃会话') }), policy()).kind,
    'wait',
  )
  const restart = register({ name: 'pkg', target: '2.0.0', source: 'restart' })
  assert.equal(
    verdict(restart, probe({ installedVersion: never('已装版本'), operationState: never('市场操作') }), policy()).kind,
    'continue',
  )
})

test('drain 判定矩阵由探针驱动：版本、终态、超时、等待', () => {
  const drain = () => register({ name: 'pkg', target: '2.0.0', source: 'drain', operationId: 'op', since: SINCE })
  const judge = (overrides = {}, policyOverrides = {}) =>
    verdict(drain(), probe(overrides), policy(policyOverrides))

  // 版本已经对上就成功，不管市场说成功、失败还是查不到。
  assert.deepEqual(
    judge({ installedVersion: () => '2.0.0', operationState: () => null }),
    { kind: 'succeeded', to: '2.0.0' },
  )
  assert.deepEqual(
    judge({ installedVersion: () => '2.0.0', operationState: () => 'failed' }),
    { kind: 'succeeded', to: '2.0.0' },
  )
  // 操作还在：按终态收尾。
  assert.deepEqual(judge({ operationState: () => 'succeeded' }), { kind: 'succeeded', to: '2.0.0' })
  const failed = judge({ operationState: () => 'failed' })
  assert.equal(failed.kind === 'failed' ? failed.code : '', 'QUEUED_FAILED')
  assert.equal(judge({ operationState: () => 'cancelled' }).kind, 'failed')
  assert.equal(judge({ operationState: () => 'rolled-back' }).code, 'QUEUED_ROLLED-BACK')
  // 操作查不到（404）：随旧进程消失，放弃。
  assert.equal(judge({ operationState: () => null }).code, 'PENDING_LOST')
  // 市场答不上来（超时、5xx、网络异常）：不是"操作没了"，继续等，不丢登记。
  assert.deepEqual(judge({ operationState: () => 'unknown' }), { kind: 'wait', reason: '市场还没执行完这次排队' })
  // 答不上来也不能永远等：原有超时兜底照样生效。
  assert.equal(judge({ operationState: () => 'unknown' }, { now: Date.parse(SINCE) + 60000 }).code, 'PENDING_TIMEOUT')
  // 还在跑：没超时就等，超时（或时间戳损坏）就放弃。
  assert.deepEqual(judge(), { kind: 'wait', reason: '市场还没执行完这次排队' })
  assert.equal(judge({}, { now: Date.parse(SINCE) + 60000 }).code, 'PENDING_TIMEOUT')
  const broken = register({ name: 'pkg', target: '2.0.0', source: 'drain', operationId: 'op', since: '不是时间' })
  const brokenVerdict = verdict(broken, probe(), policy())
  assert.equal(brokenVerdict.kind === 'failed' ? brokenVerdict.code : '', 'PENDING_TIMEOUT')
})

test('restart 判定矩阵由探针驱动：会话、启动边界、失败不重演', () => {
  const restart = register({ name: 'pkg', target: '2.0.0', source: 'restart' })
  assert.deepEqual(verdict(restart, probe({ hasActiveSessions: () => true }), policy()), {
    kind: 'wait', reason: '有会话正在运行，等它结束再重启',
  })
  assert.deepEqual(verdict(restart, probe(), policy()), { kind: 'continue' })

  const stopping = { ...restart, phase: 'stopping' }
  assert.deepEqual(verdict(stopping, probe(), policy()), { kind: 'wait', reason: '正在停宿主，等进程重启后继续' })

  const relaunching = { ...restart, phase: 'relaunching', bootBefore: 'boot-A' }
  assert.deepEqual(verdict(relaunching, probe({ bootId: () => 'boot-A' }), policy()), {
    kind: 'wait', reason: 'bootId 没变，还没真正重启',
  })
  assert.deepEqual(verdict(relaunching, probe({ bootId: () => 'boot-B' }), policy()), { kind: 'continue' })

  const converged = { ...restart, phase: 'converged' }
  assert.deepEqual(verdict(converged, probe(), policy()), { kind: 'succeeded', to: '2.0.0' })

  const failed = { ...restart, phase: 'failed', failure: { code: 'UPDATE_FAILED', message: '插件被占用' } }
  assert.deepEqual(verdict(failed, probe(), policy()), { kind: 'failed', code: 'UPDATE_FAILED', message: '插件被占用' })
  assert.deepEqual(verdict({ ...restart, phase: 'failed' }, probe(), policy()), {
    kind: 'failed', code: 'DEFERRED_FAILED', message: '延迟更新已失败',
  })
})

test('register 转发 restart 模式参数给重启队列', async () => {
  const seen = []
  const queue = createDeferredQueue({
    drain: { load: async () => null, save: async () => undefined, clear: async () => undefined },
    restart: {
      register: async (name, target, mode) => {
        seen.push([name, target, mode])
        return register({ name, target, source: 'restart', mode })
      },
    },
  })
  const state = await queue.register({ name: 'pkg-a', target: '2.0.0', source: 'restart', mode: 'manual' })
  assert.deepEqual(seen, [['pkg-a', '2.0.0', 'manual']])
  assert.equal(state.mode, 'manual')
  assert.deepEqual(state.items, [{ packageName: 'pkg-a', target: '2.0.0' }])
})
