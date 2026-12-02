/**
 * 重启链路推进入口（createRestartResume）。
 *
 * 用户报的问题就在这里：更新成功后登记了重启待办，但没人再推它。
 * 这里验证推进入口该在什么时候动手、什么时候等、重启之后怎么收尾。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../lib/test/config.js'
import { createMemoryStore, schedule } from '../lib/test/restart-machine.js'
import { createRestartResume } from '../lib/test/resume-restart.js'

const BOOT = '2026-12-02T03:00:00.000Z'

/** 造一个只够推一次重启链路的环境。 */
function makeEnv(overrides = {}) {
  const store = createMemoryStore()
  const seen = []
  const boot = { value: 'boot-A' }
  const snapshot = { checkedAt: '', total: 0, items: [] }
  const deps = {
    store,
    config: () => ({ ...DEFAULT_CONFIG, allowRestart: true, ...(overrides.config ?? {}) }),
    hostActions: () => {
      seen.push('hostActions')
      return {
        currentBoot: async () => boot.value,
        hasActiveSessions: async () => overrides.sessions === true,
        stopHost: async () => { seen.push('stop') },
        relaunchHost: async () => { seen.push('relaunch') },
        enablePlugin: async (name) => { seen.push('enable:' + name); return { ok: true } },
      }
    },
    snapshotHas: () => overrides.inSnapshot === true,
    detect: async () => {
      seen.push('detect')
      snapshot.items = [{ name: 'pkg', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }]
      snapshot.total = 1
      return snapshot
    },
    setSnapshot: (next) => { seen.push('setSnapshot'); snapshot.items = next.items },
    installedVersions: async () => overrides.installed ?? { pkg: '2.0.0' },
    runUpdate: async (name, trigger) => { seen.push('runUpdate:' + name + ':' + trigger); return { ok: true, message: 'done' } },
    history: () => overrides.history ?? [],
    bootStartedAt: () => overrides.bootAt ?? BOOT,
    waitReady: async () => { seen.push('waitReady'); return true },
    log: (message) => seen.push('log:' + message),
    // 测试里用不到快照内容，只需引用一次避免 lint 抱怨。
    snapshot,
  }
  return { store, seen, boot, resume: createRestartResume(deps) }
}

test('没有待办时什么都不做', async () => {
  const env = makeEnv()
  await env.resume()
  assert.deepEqual(env.seen, [])
})

test('配置禁止自动重启时只写日志，不停宿主', async () => {
  const env = makeEnv({ config: { allowRestart: false } })
  await schedule(env.store, 'pkg', '2.0.0')
  await env.resume()
  assert.ok(env.seen.some((line) => line.startsWith('log:') && line.includes('配置禁止自动重启')))
  assert.ok(!env.seen.includes('stop'))
})

test('有会话在跑时等一等，不刷日志', async () => {
  const env = makeEnv({ sessions: true })
  await schedule(env.store, 'pkg', '2.0.0')
  await env.resume()
  assert.ok(!env.seen.includes('stop'))
  assert.ok(!env.seen.some((line) => line.startsWith('log:重启后更新')), '每轮巡查都会经过 pending，不该每 30 秒刷一条')
})

test('空闲时停宿主拉起；重启后市场已装好则不再重复更新', async () => {
  const env = makeEnv()
  await schedule(env.store, 'pkg', '2.0.0')

  await env.resume()
  assert.deepEqual(env.seen.filter((line) => line === 'stop' || line === 'relaunch'), ['stop', 'relaunch'])

  env.boot.value = 'boot-B'
  await env.resume()
  assert.ok(env.seen.includes('detect'), '启动瞬间快照为空，先拉一次')
  assert.ok(!env.seen.some((line) => line.startsWith('runUpdate:')), '版本已经对上，别再去点一次更新')
  assert.ok(env.seen.includes('enable:pkg'))
  assert.equal(await env.store.load(), null)
  assert.ok(env.seen.some((line) => line.includes('已重新启用')))
})

test('重启后仍不在快照里则走一次更新再启用', async () => {
  const env = makeEnv({ installed: {} })
  await schedule(env.store, 'pkg', '2.0.0')
  await env.resume()
  env.boot.value = 'boot-B'
  await env.resume()
  assert.ok(env.seen.includes('runUpdate:pkg:restart-resume'))
  assert.ok(env.seen.includes('enable:pkg'))
})

test('同时触发两次只跑一遍', async () => {
  const env = makeEnv({ sessions: true })
  await schedule(env.store, 'pkg', '2.0.0')
  await Promise.all([env.resume(), env.resume()])
  assert.equal(env.seen.filter((line) => line === 'hostActions').length, 1)
})

test('历史里本进程写下的「重启后生效」会被认领并推进', async () => {
  const env = makeEnv({ sessions: true, history: [{
    name: 'pkg', from: '1.0.0', to: '2.0.0', result: 'succeeded',
    status: 'restart-required', needsRestart: true, trigger: 'auto',
    note: '已覆盖安装，重启 DSH 后生效', finishedAt: '2026-12-02T04:00:00.000Z',
  }] })
  await env.resume()
  assert.ok(env.seen.some((line) => line.includes('安排重启 DSH')))
  const saved = await env.store.load()
  assert.equal(saved.phase, 'pending')
  assert.equal(saved.packageName, 'pkg')
})

test('认领过的记录不会反复排重启', async () => {
  const env = makeEnv({ sessions: true, history: [{
    name: 'pkg', from: '1.0.0', to: '2.0.0', result: 'succeeded',
    status: 'restart-required', needsRestart: true, trigger: 'auto',
    note: '已覆盖安装，重启 DSH 后生效', finishedAt: '2026-12-02T04:00:00.000Z',
  }] })
  await env.resume()
  await env.store.clear()
  await env.resume()
  assert.equal(env.seen.filter((line) => line === 'hostActions').length, 1, '清理待办后再巡查不能重新排上')
  assert.equal(await env.store.load(), null)
})

test('waitForReady 只在启动时传 true 才等', async () => {
  const env = makeEnv({ sessions: true })
  await schedule(env.store, 'pkg', '2.0.0')
  await env.resume()
  assert.ok(!env.seen.includes('waitReady'))
  env.seen.length = 0
  await env.resume(true)
  assert.ok(env.seen.includes('waitReady'))
})
