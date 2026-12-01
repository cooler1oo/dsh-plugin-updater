/**
 * 延迟更新统一接口的测试。
 *
 * drain 与 restart 共用同一套阶段与判定。最关键的跨进程场景是：市场把更新
 * 排进 drain 队列后宿主重启，市场那条操作记录随旧进程消失，但只要版本已经
 * 装上，就仍然要能收尾，并且不把后续更新卡住。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeferredQueue, register, verdict, canTransition } from '../lib/test/deferred.js'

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

function facts(overrides = {}) {
  return {
    installed: null, opState: 'unknown', opFound: true, boot: 'boot-B',
    hasActiveSessions: false, ageMs: 1000, staleMs: 60000, ...overrides,
  }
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
  const settled = verdict(queued, facts({ installed: '1.1.0', opFound: false }))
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
  const lost = verdict(await queue.drain(), facts({ opFound: false }))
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
  assert.equal(verdict(state, facts({ hasActiveSessions: true })).kind, 'wait')
  assert.equal(verdict(state, facts()).kind, 'continue')
  assert.equal(canTransition('pending', 'stopping'), true)
  assert.equal(canTransition('pending', 'reenabling'), false)
})
