/**
 * 重启状态机的单元测试。
 *
 * 核心断言：进程重启后能从落盘状态恢复并继续，不丢进度、不重复执行。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canTransition, schedule, resume, crossedRestartBoundary, createMemoryStore,
} from '../lib/test/domain/restart-machine.js'

/** 造一个可观察动作调用的假环境。 */
function makeActions(overrides = {}) {
  const calls = []
  const boot = { value: 'boot-A' }
  const base = {
    currentBoot: async () => boot.value,
    hasActiveSessions: async () => false,
    stopHost: async () => { calls.push('stop') },
    relaunchHost: async () => { calls.push('relaunch') },
    runUpdate: async (name, target) => { calls.push(`update:${name}@${target}`); return { ok: true } },
    enablePlugin: async (name) => { calls.push(`enable:${name}`); return { ok: true } },
  }
  return { actions: { ...base, ...overrides }, calls, boot }
}

test('阶段迁移表拒绝非法跳转', () => {
  assert.equal(canTransition('idle', 'pending'), true)
  assert.equal(canTransition('idle', 'updating'), false)
  assert.equal(canTransition('converged', 'updating'), false)
})

test('有会话运行时停在 pending，不重启', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  const { actions, calls } = makeActions({ hasActiveSessions: async () => true })
  const state = await resume(store, actions)
  assert.equal(state.phase, 'pending')
  assert.deepEqual(calls, [])
})

test('无会话时依次执行 停止 → 拉起', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  const { actions, calls } = makeActions()
  const state = await resume(store, actions)
  assert.equal(state.phase, 'relaunching')
  assert.deepEqual(calls, ['stop', 'relaunch'])
})

test('重启后（bootId 变化）从落盘状态继续到完成', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  const first = makeActions()
  await resume(store, first.actions)

  // 模拟进程重启：bootId 变了，状态仍在磁盘上。
  const second = makeActions()
  second.boot.value = 'boot-B'
  const final = await resume(store, second.actions)

  assert.equal(final.phase, 'converged')
  assert.deepEqual(second.calls, ['update:pkg@2.0.0', 'enable:pkg'])
  assert.equal(await store.load(), null, '完成后应清空状态')
})

test('bootId 未变时不越过重启边界', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  const { actions } = makeActions()
  await resume(store, actions)
  const state = await store.load()
  assert.equal(crossedRestartBoundary(state, 'boot-A'), false)
  const again = await resume(store, makeActions().actions)
  assert.equal(again.phase, 'relaunching', '未重启则应停在原地等待')
})

test('更新失败进入 failed 并记录原因', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  const first = makeActions()
  await resume(store, first.actions)
  const second = makeActions({ runUpdate: async () => ({ ok: false, message: '插件被占用' }) })
  second.boot.value = 'boot-B'
  const final = await resume(store, second.actions)
  assert.equal(final.phase, 'failed')
  assert.equal(final.failure.code, 'UPDATE_FAILED')
  assert.match(final.failure.message, /占用/)
})

test('停止失败进入 failed，不继续拉起', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  const { actions, calls } = makeActions({ stopHost: async () => { throw new Error('无权结束进程') } })
  const state = await resume(store, actions)
  assert.equal(state.phase, 'failed')
  assert.equal(state.failure.code, 'STOP_FAILED')
  assert.equal(calls.includes('relaunch'), false)
})

test('重新启用失败进入 failed', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  const first = makeActions()
  await resume(store, first.actions)
  const second = makeActions({ enablePlugin: async () => ({ ok: false, message: '启用被拒绝' }) })
  second.boot.value = 'boot-B'
  const final = await resume(store, second.actions)
  assert.equal(final.phase, 'failed')
  assert.equal(final.failure.code, 'ENABLE_FAILED')
})

test('无落盘状态时 resume 返回 null', async () => {
  const store = createMemoryStore()
  const { actions } = makeActions()
  assert.equal(await resume(store, actions), null)
})

test('failed 状态启动时直接返回，不再执行任何动作', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg', '2.0.0')
  await resume(store, makeActions().actions)
  const failing = makeActions({ runUpdate: async () => ({ ok: false, message: '插件被占用' }) })
  failing.boot.value = 'boot-B'
  const failedState = await resume(store, failing.actions)
  assert.equal(failedState.phase, 'failed')

  // 下一次启动：不会再尝试，也不会改状态，失败不会随每次启动重演。
  const idle = makeActions()
  idle.boot.value = 'boot-C'
  const again = await resume(store, idle.actions)
  assert.equal(again.phase, 'failed')
  assert.deepEqual(idle.calls, [])
  assert.deepEqual(await store.load(), failedState)
})

test('批量登记：同批多个插件去重追加到 items，保留顶层兼容字段与模式语义', async () => {
  const store = createMemoryStore()
  const first = await schedule(store, 'pkg-a', '1.1.0', 'auto')
  assert.equal(first.packageName, 'pkg-a')
  assert.equal(first.target, '1.1.0')
  assert.equal(first.mode, 'auto')
  assert.deepEqual(first.items, [{ packageName: 'pkg-a', target: '1.1.0' }])

  // 追加第二个插件
  const second = await schedule(store, 'pkg-b', '2.0.0', 'auto')
  assert.equal(second.packageName, 'pkg-a')
  assert.equal(second.mode, 'auto')
  assert.deepEqual(second.items, [
    { packageName: 'pkg-a', target: '1.1.0' },
    { packageName: 'pkg-b', target: '2.0.0' },
  ])

  // 重复登记已有插件时去重并更新目标版本，同时显式 manual 覆盖模式
  const updated = await schedule(store, 'pkg-b', '2.1.0', 'manual')
  assert.equal(updated.mode, 'manual')
  assert.deepEqual(updated.items, [
    { packageName: 'pkg-a', target: '1.1.0' },
    { packageName: 'pkg-b', target: '2.1.0' },
  ])

  // 省略 mode 时保留已有 manual 模式
  const keepManual = await schedule(store, 'pkg-c', '3.0.0')
  assert.equal(keepManual.mode, 'manual')
  assert.deepEqual(keepManual.items, [
    { packageName: 'pkg-a', target: '1.1.0' },
    { packageName: 'pkg-b', target: '2.1.0' },
    { packageName: 'pkg-c', target: '3.0.0' },
  ])
})

test('批量重启后（bootId 变化）逐个更新并重新启用全部插件，全部完成后清空待办', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg-a', '1.1.0', 'auto')
  await schedule(store, 'pkg-b', '2.0.0', 'auto')

  const first = makeActions()
  const relaunching = await resume(store, first.actions)
  assert.equal(relaunching.phase, 'relaunching')

  const second = makeActions()
  second.boot.value = 'boot-B'
  const final = await resume(store, second.actions)

  assert.equal(final.phase, 'converged')
  assert.deepEqual(second.calls, [
    'update:pkg-a@1.1.0',
    'update:pkg-b@2.0.0',
    'enable:pkg-a',
    'enable:pkg-b',
  ])
  assert.equal(await store.load(), null)
})

test('批量重启收尾时某个插件启用失败进入 failed，不清空待办', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg-a', '1.1.0', 'auto')
  await schedule(store, 'pkg-b', '2.0.0', 'auto')
  await resume(store, makeActions().actions)

  const second = makeActions({
    enablePlugin: async (name) => name === 'pkg-b'
      ? { ok: false, message: 'pkg-b 启用失败' }
      : { ok: true },
  })
  second.boot.value = 'boot-B'
  const final = await resume(store, second.actions)

  assert.equal(final.phase, 'failed')
  assert.equal(final.failure.code, 'ENABLE_FAILED')
  assert.match(final.failure.message, /pkg-b/)
  assert.notEqual(await store.load(), null)
})

test('resume 支持 ignoreActiveSessions 绕过会话检查立即停宿主', async () => {
  const store = createMemoryStore()
  await schedule(store, 'pkg-a', '2.0.0', 'manual')
  const { actions, calls } = makeActions({ hasActiveSessions: async () => true })
  const state = await resume(store, actions, { ignoreActiveSessions: true })
  assert.equal(state.phase, 'relaunching')
  assert.deepEqual(calls, ['stop', 'relaunch'])
})

test('已有 manual pending，后续 auto 追加后仍为 manual', async () => {
  const store = createMemoryStore()
  const first = await schedule(store, 'pkg-a', '1.1.0', 'manual')
  assert.equal(first.mode, 'manual')

  const second = await schedule(store, 'pkg-b', '2.0.0', 'auto')
  assert.equal(second.mode, 'manual', '既有 manual 待办不得被后台 auto 覆写')
  assert.deepEqual(second.items, [
    { packageName: 'pkg-a', target: '1.1.0' },
    { packageName: 'pkg-b', target: '2.0.0' },
  ])
})
