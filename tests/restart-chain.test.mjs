/**
 * 直装更新 → 排队重启 → 重启后收尾 的整条链路。
 *
 * 用内存桩模拟宿主：不杀进程、不碰真实 profile，只验证状态怎么走、
 * 哪一步该触发重启、重启后提示会不会改口。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { UpdaterState } from '../lib/test/domain/state.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { createRunUpdate } from '../lib/test/app/update-flow.js'
import { schedule, resume, createMemoryStore } from '../lib/test/domain/restart-machine.js'
import { markEffective, RESTART_NOTE } from '../lib/test/domain/history.js'

/** 造一个只够跑一次直装更新的假环境。 */
function makeEnv() {
  const snapshot = {
    checkedAt: new Date().toISOString(),
    total: 1,
    items: [{ name: 'pkg', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }],
  }
  const state = new UpdaterState({ ...DEFAULT_CONFIG, preferDirect: true })
  state.setSnapshot(snapshot)
  const calls = []
  let entries = []
  const history = {
    load: async () => entries,
    append: async (entry) => { entries = [entry, ...entries]; return entries },
    replace: async (next) => { entries = next },
  }
  const market = {
    detect: async () => snapshot,
    update: async () => { throw new Error('直装成功时不该走市场') },
    operationState: async () => null,
    installedVersions: async () => ({ pkg: '2.0.0' }),
    waitReady: async () => true,
    rollback: async () => ({ ok: true }),
  }
  const pnpm = {
    install: async (name, target) => { calls.push('install:' + name + '@' + target); return { ok: true, detail: 'download ok' } },
  }
  const profile = {
    workspaceFile: () => null,
    profileDirs: () => [],
    readBundles: () => [],
    readDependency: () => '1.0.0',
    hasPackage: () => true,
    restoreBundles: () => false,
    enablePlugin: async () => ({ ok: true }),
    disablePlugin: async () => ({ ok: true }),
    hostActions: () => ({}),
  }
  const restartStore = createMemoryStore()
  let registered = null
  const deferred = {
    drain: async () => null,
    // 真实实现里 restart 登记会写进重启协调器的存储：这里照做，才能接着跑 resume。
    register: async (entry) => { registered = entry; return await schedule(restartStore, entry.name, entry.target) },
    drop: async () => {},
  }
  const runUpdate = createRunUpdate({ state, market, pnpm, profile, history, deferred, log: () => {} })
  return { state, runUpdate, calls, restartStore, getRegistered: () => registered }
}

test('直装成功后立刻记成"需要重启"，并登记重启待办', async () => {
  const env = makeEnv()
  const result = await env.runUpdate('pkg', 'auto')

  assert.equal(result.ok, true)
  assert.equal(result.status, 'restart-required', '文件换了但宿主还是旧代码，必须重启才算装上')
  assert.equal(result.needsRestart, true)
  assert.equal(result.halted, undefined, '同一批里的其它插件还要继续装，整批结束才统一重启')
  assert.match(result.message ?? '', /本批全部更新完成后统一重启/)
  assert.equal(env.getRegistered().name, 'pkg')
  assert.equal(env.getRegistered().target, '2.0.0')
  const saved = await env.restartStore.load()
  assert.equal(saved.phase, 'pending')
})

test('模拟重启：先停宿主、再拉起，跨 boot 后更新并重新启用，最后清空待办', async () => {
  const env = makeEnv()
  await env.runUpdate('pkg', 'auto')

  const boot = { value: 'boot-A' }
  const seen = []
  const actions = {
    currentBoot: async () => boot.value,
    hasActiveSessions: async () => false,
    stopHost: async () => { seen.push('stop') },
    relaunchHost: async () => { seen.push('relaunch') },
    // 重启后文件已经是 2.0.0，市场侧确认无需再装；这里模拟"版本已对上"。
    runUpdate: async () => { seen.push('update'); return { ok: true } },
    enablePlugin: async (name) => { seen.push('enable:' + name); return { ok: true } },
  }

  const first = await resume(env.restartStore, actions)
  assert.equal(first.phase, 'relaunching')
  assert.deepEqual(seen, ['stop', 'relaunch'], '第一次只停宿主并拉起，更新等新进程')

  boot.value = 'boot-B'
  const final = await resume(env.restartStore, actions)
  assert.equal(final.phase, 'converged')
  assert.deepEqual(seen, ['stop', 'relaunch', 'update', 'enable:pkg'])
  assert.equal(await env.restartStore.load(), null, '收尾后清空，下次启动不会重演')
})

test('有会话在跑时不重启，待办停在 pending', async () => {
  const env = makeEnv()
  await env.runUpdate('pkg', 'auto')
  const seen = []
  const actions = {
    currentBoot: async () => 'boot-A',
    hasActiveSessions: async () => true,
    stopHost: async () => { seen.push('stop') },
    relaunchHost: async () => { seen.push('relaunch') },
    runUpdate: async () => ({ ok: true }),
    enablePlugin: async () => ({ ok: true }),
  }
  const state = await resume(env.restartStore, actions)
  assert.equal(state.phase, 'pending')
  assert.deepEqual(seen, [])
})

test('重启后把"重启 DSH 后生效"改成"已生效"', () => {
  const before = {
    name: 'pkg', from: '1.0.0', to: '2.0.0', result: 'succeeded',
    status: 'restart-required', needsRestart: true,
    note: '已覆盖安装，' + RESTART_NOTE, finishedAt: '2026-12-02T01:00:00.000Z',
  }
  const [changed] = markEffective([before], '2026-12-02T02:00:00.000Z')
  assert.equal(changed.note, '已覆盖安装，已生效')
  assert.equal(changed.needsRestart, false)

  // 本次启动之后才写的记录：还没重启过，保持原话。
  const [same] = markEffective([{ ...before, finishedAt: '2026-12-02T03:00:00.000Z' }], '2026-12-02T02:00:00.000Z')
  assert.equal(same.note, '已覆盖安装，' + RESTART_NOTE)
  assert.equal(same.needsRestart, true)

  // 不知道启动时间就原样返回。
  assert.deepEqual(markEffective([before]), [before])
})
