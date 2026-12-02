/**
 * 更新编排的单元测试。
 *
 * 四类外部依赖（market / pnpm / profile / history）全部用内存桩替代，
 * 只断言编排做出的决定：走哪条路、何时排队、写什么历史。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UpdaterState } from '../lib/test/domain/state.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { createRunUpdate } from '../lib/test/app/update-flow.js'
import { STALE_PENDING_MS } from '../lib/test/app/deferred-coordinator.js'
import { createDeferredQueue } from '../lib/test/domain/deferred.js'
import { createAdapters } from '../lib/test/app/adapters.js'

const ITEM = { name: 'dsh-pet', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }

function outcome(result, extra = {}) {
  return { name: 'dsh-pet', from: '1.0.0', to: '1.1.0', result, finishedAt: new Date().toISOString(), ...extra }
}

function setup(overrides = {}) {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({ checkedAt: new Date().toISOString(), items: [{ ...ITEM }], total: 1 })
  const calls = { pnpm: [], restore: [], scheduled: [], workspace: 0, updates: 0, installed: 0, operation: 0 }
  const log = []
  const box = { current: null }
  const historyEntries = []
  const adapters = {
    market: {
      detect: async () => state.snapshot,
      update: async () => { calls.updates += 1; return outcome('succeeded') },
      operationState: async () => { calls.operation += 1; return { state: 'running' } },
      installedVersions: async () => { calls.installed += 1; return {} },
      waitReady: async () => true,
      rollback: async () => ({ ok: true }),
    },
    pnpm: {
      install: async (name, target) => { calls.pnpm.push([name, target]); return { ok: true, detail: 'stub' } },
    },
    profile: {
      workspaceFile: () => { calls.workspace += 1; return null },
      profileDirs: () => [],
      readBundles: () => null,
      restoreBundles: (expected, skip) => { calls.restore.push([expected, skip]); return true },
      readDependency: () => '1.0.0',
      hasPackage: () => true,
      enablePlugin: async () => {},
      disablePlugin: async () => {},
      hostActions: () => ({}),
    },
    history: {
      load: async () => historyEntries,
      append: async (entry) => { historyEntries.unshift(entry); return [...historyEntries] },
    },
  }
  Object.assign(adapters.market, overrides.market ?? {})
  Object.assign(adapters.pnpm, overrides.pnpm ?? {})
  Object.assign(adapters.profile, overrides.profile ?? {})
  Object.assign(adapters.history, overrides.history ?? {})
  const deferred = createDeferredQueue({
    drain: {
      load: async () => box.current,
      save: overrides.drainSave ?? (async (state) => { box.current = state }),
      clear: async () => { box.current = null },
    },
    restart: {
      register: overrides.restartRegister
        ?? (async (name, target) => { calls.scheduled.push([name, target]); return null }),
    },
  })
  const runUpdate = createRunUpdate({
    state,
    ...adapters,
    deferred,
    log: (message) => log.push(message),
  })
  return { state, runUpdate, calls, log, historyEntries, box }
}

test('市场更新成功：写历史、移出快照、不碰 pnpm', async () => {
  const { state, runUpdate, calls, historyEntries } = setup()
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(calls.pnpm.length, 0)
  assert.equal(historyEntries.length, 1)
  assert.equal(historyEntries[0].trigger, 'manual')
  assert.equal(historyEntries[0].result, 'succeeded')
  assert.deepEqual(state.snapshot.items, [])
})

test('preferDirect：跳过市场，直接覆盖安装目标版本', async () => {
  const { state, runUpdate, calls, historyEntries } = setup()
  state.setConfig({ ...DEFAULT_CONFIG, preferDirect: true })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(calls.updates, 0)
  assert.deepEqual(calls.pnpm, [['dsh-pet', '1.1.0']])
  assert.equal(historyEntries[0].result, 'succeeded')
  assert.equal(historyEntries[0].note, '已覆盖安装，重启 DSH 后生效')
})

test('市场排队：记录操作 id 并停住本轮，不写历史', async () => {
  const { runUpdate, box, historyEntries } = setup({
    market: { update: async () => outcome('deferred', { operationId: 'op1', note: '等会话空闲' }) },
  })
  const result = await runUpdate('dsh-pet', 'auto')
  assert.equal(result.halted, true)
  assert.equal(box.current.packageName, 'dsh-pet')
  assert.equal(box.current.operationId, 'op1')
  assert.equal(Number.isFinite(Date.parse(box.current.since)), true)
  assert.equal(historyEntries.length, 0)
})

test('市场失败时 pnpm 直装兜底，历史记为成功', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'UPDATE_FAILED', message: '市场通道失败' } }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(result.message, '已安装，请点击顶部「立即重启 DSH」生效')
  assert.deepEqual(calls.pnpm, [['dsh-pet', '1.1.0']])
  assert.equal(historyEntries[0].result, 'succeeded')
  assert.match(historyEntries[0].note, /pnpm/)
})

test('市场说没装时不走 pnpm 直装，只补回 bundles', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'NOT_INSTALLED', message: '插件目录不存在' } }) },
    profile: { readBundles: () => ['dsh-pet'] },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(calls.pnpm.length, 0)
  assert.deepEqual(calls.restore, [[['dsh-pet'], undefined]])
  assert.equal(historyEntries[0].result, 'failed')
})

test('bundle-in-use：排重启队列、保留停用状态、停住本轮', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'bundle-in-use', message: '插件正在使用' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
    profile: { readBundles: () => ['dsh-pet'] },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.halted, true)
  assert.deepEqual(calls.scheduled, [['dsh-pet', '1.1.0']])
  assert.deepEqual(calls.restore, [[['dsh-pet'], 'dsh-pet']])
  assert.equal(historyEntries[0].result, 'failed')
})

test('市场忙：不排重启，halted 让整轮停下', async () => {
  const { runUpdate } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'OPERATION_BUSY', message: '市场忙' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.halted, true)
})

test('新鲜排队登记：每次先打市场确认，操作还在跑就拦下', async () => {
  const { runUpdate, calls, box } = setup()
  box.current = {
    phase: 'pending', packageName: 'other', target: '2', source: 'drain',
    operationId: 'op9', from: '1', note: '排队中', since: new Date().toISOString(), attempts: 0, updatedAt: new Date().toISOString(),
  }
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(result.halted, true)
  assert.equal(calls.updates, 0)
  // 判定要现场问市场两问：已装版本与操作状态各一次。
  assert.equal(calls.installed, 1)
  assert.equal(calls.operation, 1)
})

test('排队登记市场答不上来（unknown）：继续等，不清登记', async () => {
  const { runUpdate, calls, box } = setup({ market: { operationState: async () => ({ state: 'unknown' }) } })
  box.current = {
    phase: 'pending', packageName: 'other', target: '2', source: 'drain',
    operationId: 'op9', from: '1', note: '排队中', since: new Date().toISOString(), attempts: 0, updatedAt: new Date().toISOString(),
  }
  const result = await runUpdate('dsh-pet')
  assert.equal(result.halted, true)
  assert.notEqual(box.current, null)
  assert.equal(calls.updates, 0)
})

test('排队登记已成功：守卫补写一条历史并清登记，本轮继续更新', async () => {
  const { runUpdate, box, calls, historyEntries } = setup({ market: { operationState: async () => ({ state: 'succeeded' }) } })
  box.current = {
    phase: 'pending', packageName: 'other', target: '2', source: 'drain',
    operationId: 'op9', from: '1', note: '排队中', since: new Date().toISOString(), attempts: 0, updatedAt: new Date().toISOString(),
  }
  const result = await runUpdate('dsh-pet')
  assert.equal(box.current, null)
  assert.equal(historyEntries.length, 2)
  const settled = historyEntries.find((entry) => entry.name === 'other')
  assert.equal(settled.result, 'succeeded')
  assert.equal(settled.installedVersion, '2')
  assert.equal(result.ok, true)
  assert.equal(calls.updates, 1)
})

test('排队登记已失败：守卫补写失败历史并清登记，本轮继续更新', async () => {
  const { runUpdate, box, calls, historyEntries } = setup({ market: { operationState: async () => ({ state: 'failed' }) } })
  box.current = {
    phase: 'pending', packageName: 'other', target: '2', source: 'drain',
    operationId: 'op9', from: '1', note: '排队中', since: new Date().toISOString(), attempts: 0, updatedAt: new Date().toISOString(),
  }
  const result = await runUpdate('dsh-pet')
  assert.equal(box.current, null)
  const settled = historyEntries.find((entry) => entry.name === 'other')
  assert.equal(settled.result, 'failed')
  assert.equal(settled.failureCode, 'QUEUED_FAILED')
  assert.equal(historyEntries.length, 2)
  assert.equal(calls.updates, 1)
  assert.equal(result.ok, true)
})

test('排队登记落盘失败：不抛穿本次更新，只记日志', async () => {
  const { runUpdate, log } = setup({
    market: { update: async () => outcome('deferred', { operationId: 'op1', note: '等会话空闲' }) },
    drainSave: async () => { throw new Error('磁盘满') },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(result.halted, true)
  assert.ok(log.some((line) => line.includes('落盘失败')))
})

test('过期排队登记：补记超时历史、清掉后继续更新', async () => {
  const { runUpdate, calls, box, historyEntries } = setup()
  box.current = {
    phase: 'pending', packageName: 'other', target: '2', source: 'drain',
    operationId: 'op9', from: '1', note: '排队中', attempts: 0, updatedAt: new Date().toISOString(),
    since: new Date(Date.now() - STALE_PENDING_MS - 1000).toISOString(),
  }
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(box.current, null)
  assert.equal(calls.updates, 1)
  const settled = historyEntries.find((entry) => entry.name === 'other')
  assert.equal(settled.failureCode, 'PENDING_TIMEOUT')
  assert.equal(historyEntries.length, 2)
})

test('排队登记在市场查不到操作：当作已丢失，清掉后继续更新', async () => {
  const { runUpdate, calls, box } = setup({ market: { operationState: async () => null } })
  box.current = {
    phase: 'pending', packageName: 'other', target: '2', source: 'drain',
    operationId: 'op9', from: '1', note: '排队中', since: new Date().toISOString(), attempts: 0, updatedAt: new Date().toISOString(),
  }
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(box.current, null)
  assert.equal(calls.updates, 1)
})

test('暂缓版本：找不到 profile 文件时记日志但不阻断', async () => {
  const { state, runUpdate, calls, log } = setup()
  state.setSnapshot({ checkedAt: new Date().toISOString(), items: [{ ...ITEM, held: true }], total: 1 })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(calls.workspace, 1)
  assert.ok(log.some((line) => line.includes('豁免跳过')))
})

test('成功路径也会补回被市场摘掉的 bundles', async () => {
  const { runUpdate, calls, log } = setup({ profile: { readBundles: () => ['dsh-pet'] } })
  await runUpdate('dsh-pet')
  assert.deepEqual(calls.restore, [[['dsh-pet'], undefined]])
  assert.ok(log.some((line) => line.includes('补回')))
})

test('不在快照里的插件直接拒绝', async () => {
  const { runUpdate } = setup()
  const result = await runUpdate('ghost')
  assert.equal(result.ok, false)
})

test('history 适配器收到当前触发来源', async () => {
  const { runUpdate, historyEntries } = setup()
  await runUpdate('dsh-pet', 'auto')
  assert.equal(historyEntries[0].trigger, 'auto')
})
test('成功：outcome 带状态、已装版本、耗时与触发来源', async () => {
  const { runUpdate, historyEntries } = setup()
  const result = await runUpdate('dsh-pet', 'restart-resume')
  assert.equal(result.ok, true)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.failureCode, undefined)
  assert.equal(result.needsRestart, false)
  assert.equal(result.installedVersion, '1.1.0')
  assert.equal(typeof result.durationMs, 'number')
  assert.equal(result.trigger, 'restart-resume')
  // 控制台历史与返回值读同一条记录：字段名与值完全一致。
  assert.equal(historyEntries[0].status, result.status)
  assert.equal(historyEntries[0].installedVersion, result.installedVersion)
  assert.equal(historyEntries[0].durationMs, result.durationMs)
})

test('可重试失败：状态为 retryable，带失败码并停住本轮', async () => {
  const { runUpdate, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'OPERATION_BUSY', message: '市场忙' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(result.status, 'retryable')
  assert.equal(result.failureCode, 'OPERATION_BUSY')
  assert.equal(result.needsRestart, false)
  assert.equal(result.installedVersion, '1.0.0')
  assert.equal(result.halted, true)
  assert.equal(historyEntries[0].status, 'retryable')
  assert.equal(historyEntries[0].failureCode, 'OPERATION_BUSY')
})

test('需重启：bundle-in-use 记为 restart-required 并排进重启队列', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'bundle-in-use', message: '插件正在使用' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet', 'auto')
  assert.equal(result.ok, false)
  assert.equal(result.status, 'restart-required')
  assert.equal(result.needsRestart, true)
  assert.equal(result.failureCode, 'bundle-in-use')
  assert.equal(result.halted, true)
  assert.deepEqual(calls.scheduled, [['dsh-pet', '1.1.0']])
  assert.equal(historyEntries[0].status, 'restart-required')
  assert.equal(historyEntries[0].needsRestart, true)
})

test('永久失败：状态为 permanent，不停整轮', async () => {
  const { runUpdate, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'UPDATE_FAILED', message: '包装不上' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet', 'auto')
  assert.equal(result.ok, false)
  assert.equal(result.status, 'permanent')
  assert.equal(result.failureCode, 'UPDATE_FAILED')
  assert.equal(result.needsRestart, false)
  assert.equal(result.installedVersion, '1.0.0')
  assert.equal(result.halted, false)
  assert.equal(historyEntries[0].status, 'permanent')
})

test('需重装：NOT_INSTALLED 不调用 pnpm 直装', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'NOT_INSTALLED', message: '插件目录不存在' } }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(calls.pnpm.length, 0, 'NOT_INSTALLED 不该走 pnpm 直装')
  assert.equal(result.status, 'reinstall-required')
  assert.equal(historyEntries[0].status, 'reinstall-required')
})

test('需重装：outcome 保留 reinstall 分类，不是永久失败', async () => {
  const { runUpdate } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'NOT_INSTALLED', message: '插件目录不存在' } }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.action, 'reinstall')
  assert.equal(result.status, 'reinstall-required')
  assert.equal(result.halted, false)
})

test('createAdapters 装配四类适配器，方法可调用', () => {
  const adapters = createAdapters()
  assert.deepEqual(Object.keys(adapters).sort(), ['history', 'market', 'pnpm', 'profile'])
  for (const method of ['detect', 'update', 'operationState', 'installedVersions', 'waitReady', 'rollback']) {
    assert.equal(typeof adapters.market[method], 'function', 'market.' + method)
  }
  assert.equal(typeof adapters.pnpm.install, 'function')
  assert.equal(typeof adapters.pnpm.reinstall, 'function', '提供带安全校验的重装动作')
  for (const method of ['workspaceFile', 'profileDirs', 'readBundles', 'readDependency', 'hasPackage', 'restoreBundles', 'enablePlugin', 'disablePlugin', 'hostActions']) {
    assert.equal(typeof adapters.profile[method], 'function', 'profile.' + method)
  }
  assert.equal(typeof adapters.history.load, 'function')
  assert.equal(typeof adapters.history.append, 'function')
})

test('适配器桩测：market 收到快照里的待更项', async () => {
  let received = null
  const { runUpdate } = setup({
    market: { update: async (item) => { received = item; return outcome('succeeded') } },
  })
  await runUpdate('dsh-pet')
  assert.deepEqual(received, ITEM)
})

test('适配器桩测：pnpm 直装拿包名与目标版本，失败详情写日志', async () => {
  const { runUpdate, calls, log } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'UPDATE_FAILED', message: '市场通道失败' } }) },
    pnpm: { install: async (name, target) => { calls.pnpm.push([name, target]); return { ok: false, detail: 'stub-locked' } } },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.deepEqual(calls.pnpm, [['dsh-pet', '1.1.0']])
  assert.ok(log.some((line) => line.includes('stub-locked')))
})

test('适配器桩测：profile 用失败前快照补回 bundles，重启项跳过自己', async () => {
  const { runUpdate, calls } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'bundle-in-use', message: '插件正在使用' } }) },
    profile: { readBundles: () => ['dsh-pet'] },
  })
  await runUpdate('dsh-pet')
  assert.deepEqual(calls.restore, [[['dsh-pet'], 'dsh-pet']])
})

test('适配器桩测：history.append 收到已分类的完整记录', async () => {
  const { runUpdate, historyEntries } = setup()
  await runUpdate('dsh-pet', 'auto')
  const entry = historyEntries[0]
  assert.equal(entry.name, 'dsh-pet')
  assert.equal(entry.trigger, 'auto')
  assert.equal(entry.status, 'succeeded')
  assert.equal(typeof entry.durationMs, 'number')
})

test('一批更新里已有别的重启待办：本插件照样装完，提示等整批结束后统一重启', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'bundle-in-use', message: '插件正在使用' } }) },
    restartRegister: async (name, target) => {
      calls.scheduled.push([name, target])
      return { packageName: 'other-plugin', target: '2.0.0', phase: 'pending' }
    },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false, '市场说文件被占用，这次没装成')
  assert.equal(result.halted, true, '先停下本轮，重启后由重启链路续做')
  assert.equal(calls.scheduled.length, 1, '照样登记（已有待办时由存储返回第一条）')
  assert.match(result.message, /需要重启 DSH/) 
})



test('preferDirect 失败且命中文件占用：停用插件、直接记为 restart-required 并登记重启待办，不回退调用市场', async () => {
  const registered = []
  const disabled = []
  const { state, runUpdate, calls, historyEntries } = setup({
    pnpm: {
      install: async () => ({ ok: false, detail: 'EBUSY: resource busy or locked, rename' }),
    },
    profile: {
      disablePlugin: async (name) => { disabled.push(name); return { ok: true } },
    },
    restartRegister: async (name, target, mode) => {
      registered.push([name, target, mode])
      return null
    },
  })
  state.setConfig({ ...DEFAULT_CONFIG, preferDirect: true })
  const result = await runUpdate('dsh-pet', 'manual')
  assert.equal(calls.updates, 0, '命中占用短路后不得回退调用市场')
  assert.deepEqual(disabled, ['dsh-pet'], '命中占用短路时必须停用插件避免重启后仍被锁')
  assert.equal(result.ok, false)
  assert.equal(result.halted, true)
  assert.equal(result.status, 'restart-required')
  assert.equal(historyEntries[0].status, 'restart-required')
  assert.equal(historyEntries[0].failureCode, 'DIRECT_FAILED')
  assert.deepEqual(registered, [['dsh-pet', '1.1.0', 'manual']])
})

test('登记重启待办时显式透传 mode 并区分手动/自动提示文案', async () => {
  const registered = []
  const { state, runUpdate } = setup({
    restartRegister: async (name, target, mode) => {
      registered.push([name, target, mode])
      return null
    },
  })
  state.setConfig({ ...DEFAULT_CONFIG, preferDirect: true })

  const manualRes = await runUpdate('dsh-pet', 'manual')
  assert.equal(manualRes.message, '已安装，请点击顶部「立即重启 DSH」生效')
  state.setSnapshot({ checkedAt: new Date().toISOString(), items: [{ ...ITEM }], total: 1 })
  const autoRes = await runUpdate('dsh-pet', 'auto')
  assert.equal(autoRes.message, '已安装，等本批全部更新完成后统一重启 DSH 加载新版本')

  assert.deepEqual(registered, [
    ['dsh-pet', '1.1.0', 'manual'],
    ['dsh-pet', '1.1.0', 'auto'],
  ])
})
