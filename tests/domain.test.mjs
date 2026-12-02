/** 领域内核层（src/domain/*）纯业务行为测试与架构合规校验。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseNotifications } from '../lib/test/domain/detector.js'
import { mergeExemption } from '../lib/test/domain/exemption.js'
import {
  FAILURE_CODE,
  httpFailureCode,
  outcome,
  queuedFailureCode,
} from '../lib/test/domain/failure.js'
import {
  claimRestartPending,
  createHistoryRepository,
  createMemoryStore as createHistoryMemoryStore,
  lastAttemptAt,
  markEffective,
  pruneHistory,
  RESTART_NOTE,
} from '../lib/test/domain/history.js'
import {
  canTransition,
  createDeferredQueue,
  drainProbe,
  formatRestartItems,
  isPostRestartPhase,
  register,
  restartProbe,
  verdict,
} from '../lib/test/domain/deferred.js'
import {
  createMemoryStore as createMachineMemoryStore,
  crossedRestartBoundary,
  resume,
  schedule,
} from '../lib/test/domain/restart-machine.js'
import {
  canRollbackEntry,
  rollbackOptions,
  shouldAutoRollback,
} from '../lib/test/domain/rollback.js'
import {
  createRollbackController,
  executeRollbackChannel,
} from '../lib/test/app/rollback.js'
import { UpdaterState } from '../lib/test/domain/state.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { checkArchitecture } from '../scripts/check-arch.mjs'

test('src/domain/detector: parseNotifications 过滤 linked、识别暂缓版本并按名称排序', () => {
  const snap = parseNotifications({
    updates: {
      zeta: { kind: 'npm', current: '1.0.0', latest: '1.2.0' },
      alpha: {
        kind: 'npm',
        current: '2.0.0',
        heldUpdate: { latest: '2.1.0', until: '2026-12-10T00:00:00.000Z' },
      },
      linkedPkg: { kind: 'linked', current: '5.3.3-dsh.8', latest: '5.3.3-dsh.6' },
      upToDate: { kind: 'npm', current: '3.0.0', latest: '3.0.0' },
    },
  })
  assert.equal(snap.error, undefined)
  assert.equal(snap.total, 4)
  assert.deepEqual(
    snap.items.map((item) => ({
      name: item.name,
      target: item.target,
      held: item.held,
      heldUntil: item.heldUntil,
    })),
    [
      { name: 'alpha', target: '2.1.0', held: true, heldUntil: '2026-12-10T00:00:00.000Z' },
      { name: 'zeta', target: '1.2.0', held: false, heldUntil: null },
    ],
  )

  const invalid = parseNotifications({})
  assert.equal(invalid.items.length, 0)
  assert.match(invalid.error ?? '', /updates/)
})

test('src/domain/exemption: mergeExemption 合并同名行、去重并给 scope 包加引号', () => {
  const base = [
    'minimumReleaseAgeExclude:',
    '  - alpha@1.0.0',
    "  - '@scope/beta@2.0.0'",
    '',
    'onlyBuiltDependencies: []',
  ].join('\n')

  const merged = mergeExemption(base, 'alpha', '1.1.0')
  assert.equal(merged.changed, true)
  assert.match(merged.content, /- alpha@1\.0\.0 \|\| 1\.1\.0/)

  const dup = mergeExemption(merged.content, 'alpha', '1.1.0')
  assert.equal(dup.changed, false)

  const scoped = mergeExemption(base, '@scope/gamma', '3.0.0')
  assert.equal(scoped.changed, true)
  assert.match(scoped.content, /- '@scope\/gamma@3\.0\.0'/)
})

test('src/domain/failure: 失败码与文案按 restart > reinstall > retry > abandon 归类', () => {
  assert.equal(outcome({ code: FAILURE_CODE.bundleInUse, retryable: true }), 'restart')
  assert.equal(outcome({ code: 'UNKNOWN', message: 'EBUSY: resource busy', retryable: true }), 'restart')
  assert.equal(outcome({ code: FAILURE_CODE.notInstalled }), 'reinstall')
  assert.equal(outcome({ code: httpFailureCode(503) }), 'retry')
  assert.equal(outcome({ code: httpFailureCode(404) }), 'abandon')
  assert.equal(outcome({ code: queuedFailureCode('failed') }), 'abandon')
  assert.equal(outcome(undefined), 'abandon')
})

test('src/domain/history: 保留期清理、重启改口、认领孤儿记录与仓库协作', async () => {
  const bootAt = '2026-12-02T10:00:00.000Z'
  const oldEntry = {
    name: 'alpha',
    from: '1.0.0',
    to: '1.1.0',
    result: 'succeeded',
    status: 'restart-required',
    note: RESTART_NOTE,
    needsRestart: true,
    trigger: 'auto',
    finishedAt: '2026-12-02T09:00:00.000Z',
  }
  const freshEntry = {
    name: 'beta',
    from: '2.0.0',
    to: '2.1.0',
    result: 'succeeded',
    status: 'restart-required',
    note: RESTART_NOTE,
    needsRestart: true,
    trigger: 'manual',
    finishedAt: '2026-12-02T11:00:00.000Z',
  }
  const expiredEntry = {
    name: 'gamma',
    from: '0.1.0',
    to: '0.2.0',
    result: 'succeeded',
    status: 'succeeded',
    trigger: 'auto',
    finishedAt: '2026-11-01T00:00:00.000Z',
  }

  const kept = pruneHistory([freshEntry, oldEntry, expiredEntry], new Date('2026-12-02T12:00:00.000Z'), 14)
  assert.equal(kept.length, 2)
  assert.equal(lastAttemptAt(kept, 'beta', '2.1.0'), Date.parse('2026-12-02T11:00:00.000Z'))
  assert.deepEqual(claimRestartPending(kept, bootAt), { name: 'beta', target: '2.1.0' })

  const effective = markEffective(kept, bootAt)
  assert.equal(effective[1]?.note, '已生效')
  assert.equal(effective[1]?.needsRestart, false)
  assert.equal(effective[0]?.note, RESTART_NOTE)

  const repo = createHistoryRepository(createHistoryMemoryStore([freshEntry, oldEntry, expiredEntry]))
  await repo.load()
  const removed = await repo.pruneIfDue(14, new Date('2026-12-02T12:00:00.000Z'))
  assert.equal(removed, 1)
  assert.equal(await repo.markEffective(bootAt), true)
  assert.equal(repo.entries.find((e) => e.name === 'alpha')?.note, '已生效')
})

test('src/domain/deferred: 状态迁移表、阶段判定、格式化与统一队列', async () => {
  assert.equal(canTransition('pending', 'stopping'), true)
  assert.equal(canTransition('idle', 'converged'), false)
  assert.equal(isPostRestartPhase('relaunching'), true)
  assert.equal(isPostRestartPhase('pending'), false)

  const state = register({ name: 'alpha', target: '2.0.0', source: 'restart', mode: 'manual' })
  assert.equal(formatRestartItems(state), 'alpha@2.0.0')

  const waitVerdict = verdict(state, restartProbe('boot-1', true), { now: Date.now(), staleMs: 60_000 })
  assert.equal(waitVerdict.kind, 'wait')

  const drainState = register({
    name: 'beta',
    target: '3.0.0',
    source: 'drain',
    operationId: 'op-1',
    since: '2026-12-02T00:00:00.000Z',
  })
  const okVerdict = verdict(drainState, drainProbe('3.0.0', null), { now: Date.parse('2026-12-02T00:05:00.000Z'), staleMs: 60_000 })
  assert.deepEqual(okVerdict, { kind: 'succeeded', to: '3.0.0' })

  const drainStore = createMachineMemoryStore()
  let restartRegistered = null
  const queue = createDeferredQueue({
    drain: drainStore,
    restart: {
      register: async (name, target, mode) => {
        restartRegistered = register({ name, target, source: 'restart', mode })
        return restartRegistered
      },
    },
  })
  await queue.register({ name: 'beta', target: '3.0.0', source: 'drain', operationId: 'op-1' })
  assert.equal((await queue.drain())?.packageName, 'beta')
  await queue.drop()
  assert.equal(await queue.drain(), null)
  await queue.register({ name: 'alpha', target: '2.0.0', source: 'restart', mode: 'manual' })
  assert.equal(restartRegistered?.mode, 'manual')
})

test('src/domain/restart-machine: schedule 去重追加与 resume 跨重启收敛', async () => {
  const store = createMachineMemoryStore()
  await schedule(store, 'alpha', '1.1.0', 'auto')
  const batched = await schedule(store, 'beta', '2.1.0', 'manual')
  assert.equal(batched.items?.length, 2)
  assert.equal(batched.mode, 'manual')

  let boot = 'boot-1'
  const calls = []
  const actions = {
    currentBoot: async () => boot,
    hasActiveSessions: async () => false,
    stopHost: async () => { calls.push('stop') },
    relaunchHost: async () => { calls.push('relaunch') },
    runUpdate: async (name, target) => { calls.push(`update:${name}@${target}`); return { ok: true } },
    enablePlugin: async (name) => { calls.push(`enable:${name}`); return { ok: true } },
  }

  const relaunching = await resume(store, actions)
  assert.equal(relaunching?.phase, 'relaunching')
  assert.equal(crossedRestartBoundary(relaunching, 'boot-1'), false)
  assert.equal(crossedRestartBoundary(relaunching, 'boot-2'), true)

  boot = 'boot-2'
  const converged = await resume(store, actions)
  assert.equal(converged?.phase, 'converged')
  assert.equal(await store.load(), null)
  assert.deepEqual(calls, [
    'stop',
    'relaunch',
    'update:alpha@1.1.0',
    'update:beta@2.1.0',
    'enable:alpha',
    'enable:beta',
  ])
})

test('src/domain/rollback: 7 天窗口筛选、自动回退判定与统一回退控制器', async () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  const entries = [
    {
      name: 'alpha',
      from: '1.0.0',
      to: '1.1.0',
      result: 'succeeded',
      status: 'succeeded',
      operationId: 'op-1',
      trigger: 'auto',
      finishedAt: '2026-12-01T12:00:00.000Z',
    },
  ]
  assert.equal(canRollbackEntry(entries, entries[0], now), true)
  assert.deepEqual(rollbackOptions(entries, 'alpha', now), [
    { version: '1.0.0', at: '2026-12-01T12:00:00.000Z', operationId: 'op-1' },
  ])
  assert.equal(shouldAutoRollback({ configAllows: true, broken: true, justUpdated: true }), true)
  assert.equal(shouldAutoRollback({ configAllows: false, broken: true, justUpdated: true }), false)

  const channelRes = await executeRollbackChannel(
    {
      market: { rollback: async () => ({ ok: false, message: 'denied' }) },
      pnpm: { install: async () => ({ ok: true, detail: '' }) },
    },
    'alpha',
    '1.0.0',
    'op-1',
  )
  assert.deepEqual(channelRes, { ok: true, via: 'direct' })

  const repo = createHistoryRepository(createHistoryMemoryStore(entries))
  await repo.load()
  let registered = null
  const controller = createRollbackController({
    market: { rollback: async () => ({ ok: false, message: 'denied' }), isBroken: async () => true },
    pnpm: { install: async () => ({ ok: true, detail: '' }) },
    history: repo,
    deferred: {
      register: async (entry) => {
        registered = entry
        return register(entry)
      },
    },
    now: () => now,
  })
  const res = await controller.rollbackManual('alpha')
  assert.equal(res.ok, true)
  assert.equal(registered?.source, 'restart')
  assert.equal(registered?.mode, 'manual')
})

test('src/domain/state: UpdaterState 维护内存快照与配置', () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  assert.equal(state.snapshot.total, 0)
  assert.deepEqual(state.snapshot.items, [])
  assert.equal(state.config.checkIntervalSeconds, DEFAULT_CONFIG.checkIntervalSeconds)

  const nextSnap = { checkedAt: '2026-12-02T00:00:00.000Z', items: [], total: 2 }
  state.setSnapshot(nextSnap)
  assert.deepEqual(state.snapshot, nextSnap)

  const nextCfg = { ...DEFAULT_CONFIG, autoUpdate: false }
  state.setConfig(nextCfg)
  assert.equal(state.config.autoUpdate, false)
})

test('src/domain/ 下全部 8 个文件零违规通过架构守卫', () => {
  const result = checkArchitecture(process.cwd())
  const domainViolations = result.violations.filter((v) => v.file.startsWith('src/domain/'))
  assert.deepEqual(domainViolations, [])
})
