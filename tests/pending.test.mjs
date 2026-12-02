/**
 * 待办存储：排队与重启两个文件共用同一套读写。
 *
 * 这两份状态跨进程：写不进去或读不出来，重启后就彻底丢了。所以每条都在
 * 临时目录里真的落盘再读回，并检查磁盘上只有一种形状。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'updater-pending-'))
process.env.DSH_PLUGIN_DATA_DIR = dir

const { createDeferredStore, PENDING_FILE, RESTART_FILE } = await import('../lib/test/infra/deferred-store.js')
const { pendingView, restartView } = await import('../lib/test/shared/views.js')
const { register, verdict } = await import('../lib/test/domain/deferred.js')

const pendingStore = createDeferredStore(PENDING_FILE)
const restartStore = createDeferredStore(RESTART_FILE)
const since = '2026-12-01T03:00:00.000Z'

async function reset() {
  await pendingStore.clear()
  await restartStore.clear()
}

test('没有待办文件时读出 null', async () => {
  await reset()
  assert.equal(await pendingStore.load(), null)
  assert.equal(await restartStore.load(), null)
})

test('保存后能原样读回，磁盘上只写统一形状', async () => {
  await reset()
  const state = register({
    name: 'dsh-context', target: '0.90.0', source: 'drain',
    operationId: 'op-1', from: '0.88.0', note: '已排队：2 个会话正在运行', since,
  })
  await pendingStore.save(state)
  assert.deepEqual(await pendingStore.load(), state)

  const onDisk = JSON.parse(readFileSync(join(dir, PENDING_FILE), 'utf8'))
  assert.equal(onDisk.packageName, 'dsh-context')
  assert.equal(onDisk.phase, 'pending')
  assert.equal(onDisk.operationId, 'op-1')
  assert.equal(onDisk.name, undefined)
  assert.equal(onDisk.to, undefined)
})

test('旧的排队文件能读入并映射成统一形状', async () => {
  await reset()
  writeFileSync(join(dir, PENDING_FILE), JSON.stringify({
    name: 'dsh-context', operationId: 'op-1', from: '0.88.0', to: '0.90.0', note: '等会话', since,
  }), 'utf8')

  const loaded = await pendingStore.load()
  assert.equal(loaded.phase, 'pending')
  assert.equal(loaded.packageName, 'dsh-context')
  assert.equal(loaded.target, '0.90.0')
  assert.equal(loaded.source, 'drain')
  assert.equal(loaded.operationId, 'op-1')
  assert.equal(loaded.from, '0.88.0')
  assert.equal(loaded.note, '等会话')
  assert.equal(loaded.since, since)

  // 读旧写新：写回后就是新形状。
  await pendingStore.save(loaded)
  const onDisk = JSON.parse(readFileSync(join(dir, PENDING_FILE), 'utf8'))
  assert.equal(onDisk.packageName, 'dsh-context')
  assert.equal(onDisk.name, undefined)
})

test('旧排队文件缺 operationId：当作没有待办', async () => {
  await reset()
  writeFileSync(join(dir, PENDING_FILE), JSON.stringify({
    name: 'dsh-context', from: '0.88.0', to: '0.90.0', since,
  }), 'utf8')
  assert.equal(await pendingStore.load(), null)
})

test('source 与文件不匹配：当作没有待办', async () => {
  await reset()
  const restartShaped = { phase: 'pending', packageName: 'pkg', target: '2.0.0', source: 'restart', since, attempts: 0, updatedAt: since }
  writeFileSync(join(dir, PENDING_FILE), JSON.stringify(restartShaped), 'utf8')
  assert.equal(await pendingStore.load(), null)

  const drainShaped = { ...restartShaped, source: 'drain' }
  writeFileSync(join(dir, RESTART_FILE), JSON.stringify(drainShaped), 'utf8')
  assert.equal(await restartStore.load(), null)
})

test('统一形状缺 since 或 updatedAt：当作没有待办，不用空串顶替', async () => {
  await reset()
  const base = { phase: 'pending', packageName: 'pkg', target: '2.0.0', source: 'restart', since, attempts: 0, updatedAt: since }
  for (const missing of ['since', 'updatedAt']) {
    const broken = { ...base }
    delete broken[missing]
    writeFileSync(join(dir, RESTART_FILE), JSON.stringify(broken), 'utf8')
    assert.equal(await restartStore.load(), null, missing)
  }
})

test('旧的重启文件照旧能读', async () => {
  await reset()
  const legacy = {
    phase: 'pending', packageName: 'pkg', target: '2.0.0', source: 'restart',
    since, attempts: 1, updatedAt: since,
  }
  writeFileSync(join(dir, RESTART_FILE), JSON.stringify(legacy), 'utf8')
  const loaded = await restartStore.load()
  assert.deepEqual(loaded, legacy)
  assert.deepEqual(restartView(loaded), {
    name: 'pkg',
    target: '2.0.0',
    attempts: 1,
    phase: 'pending',
    mode: 'auto',
    items: [{ packageName: 'pkg', target: '2.0.0' }],
  })
})

test('批量重启待办（含 items 与 mode）落盘后完整读回', async () => {
  await reset()
  const batch = {
    ...register({ name: 'pkg-a', target: '1.1.0', source: 'restart', mode: 'manual', since }),
    items: [
      { packageName: 'pkg-a', target: '1.1.0' },
      { packageName: 'pkg-b', target: '2.0.0' },
    ],
  }
  await restartStore.save(batch)
  const loaded = await restartStore.load()
  assert.deepEqual(loaded, batch)
})

test('损坏文件、缺字段、非法阶段一律当作没有待办', async () => {
  const bad = [
    '{ 这不是 JSON',
    'null',
    '[]',
    '{}',
    JSON.stringify({ phase: 'pending', target: '2.0.0', source: 'restart' }),
    JSON.stringify({ phase: 'pending', packageName: '', target: '2.0.0', source: 'restart' }),
    JSON.stringify({ phase: '乱跳', packageName: 'pkg', target: '2.0.0', source: 'restart' }),
    JSON.stringify({ phase: 'pending', packageName: 'pkg', target: '2.0.0' }),
  ]
  for (const content of bad) {
    writeFileSync(join(dir, RESTART_FILE), content, 'utf8')
    assert.equal(await restartStore.load(), null, content)
  }
})

test('清空后回到 null', async () => {
  await pendingStore.save(register({ name: 'pkg', target: '2.0.0', source: 'drain', operationId: 'op', since }))
  await pendingStore.clear()
  assert.equal(await pendingStore.load(), null)
})

test('对外状态投影如实反映 pending/relaunching/failed、mode、items 与 failureMessage', async () => {
  await reset()
  await pendingStore.save(register({
    name: 'dsh-pet', target: '1.1.0', source: 'drain', operationId: 'op-7', from: '1.0.0', note: '等会话', since,
  }))
  assert.deepEqual(pendingView(await pendingStore.load()), {
    name: 'dsh-pet', operationId: 'op-7', note: '等会话', since,
  })

  const restartState = register({ name: 'pkg', target: '2.0.0', source: 'restart', mode: 'manual', since })
  await restartStore.save(restartState)
  const loaded = await restartStore.load()
  assert.deepEqual(loaded, restartState)
  assert.deepEqual(restartView(loaded), {
    name: 'pkg',
    target: '2.0.0',
    attempts: 0,
    phase: 'pending',
    mode: 'manual',
    items: [{ packageName: 'pkg', target: '2.0.0' }],
  })
  assert.deepEqual(restartView({ ...loaded, phase: 'relaunching' }), {
    name: 'pkg',
    target: '2.0.0',
    attempts: 0,
    phase: 'relaunching',
    mode: 'manual',
    items: [{ packageName: 'pkg', target: '2.0.0' }],
  })
  assert.deepEqual(restartView({ ...loaded, phase: 'updating' }), {
    name: 'pkg',
    target: '2.0.0',
    attempts: 0,
    phase: 'relaunching',
    mode: 'manual',
    items: [{ packageName: 'pkg', target: '2.0.0' }],
  })
  assert.deepEqual(
    restartView({ ...loaded, phase: 'failed', failure: { code: 'ENABLE_FAILED', message: '重新启用被拒绝' } }),
    {
      name: 'pkg',
      target: '2.0.0',
      attempts: 0,
      phase: 'failed',
      mode: 'manual',
      items: [{ packageName: 'pkg', target: '2.0.0' }],
      failureMessage: '重新启用被拒绝',
    },
  )
  assert.equal(restartView({ ...loaded, phase: 'converged' }), null)
  assert.equal(restartView({ ...loaded, phase: 'idle' }), null)
  assert.equal(restartView(null), null)
  assert.equal(pendingView(null), null)
})

test('排队收尾：装成了就是成功，哪怕操作记录已随宿主重启消失', () => {
  const pending = register({
    name: 'dsh-context', target: '1.1.0', source: 'drain', operationId: 'op-1', from: '1.0.0', since,
  })
  const probe = (overrides = {}) => ({
    installedVersion: () => null,
    operationState: () => 'running',
    bootId: () => '',
    hasActiveSessions: () => false,
    ...overrides,
  })
  const judge = (overrides = {}, policyOverrides = {}) => verdict(
    pending,
    probe(overrides),
    { now: Date.parse(since) + 1000, staleMs: 60000, ...policyOverrides },
  )
  assert.deepEqual(judge({ installedVersion: () => '1.1.0', operationState: () => null }), { kind: 'succeeded', to: '1.1.0' })
  assert.deepEqual(judge(), { kind: 'wait', reason: '市场还没执行完这次排队' })
  const lost = judge({ operationState: () => null })
  assert.equal(lost.kind === 'failed' ? lost.code : '', 'PENDING_LOST')
  const failed = judge({ operationState: () => 'failed' })
  assert.equal(failed.kind === 'failed' ? failed.code : '', 'QUEUED_FAILED')
  const timedOut = judge({}, { now: Date.parse(since) + 999999 })
  assert.equal(timedOut.kind === 'failed' ? timedOut.code : '', 'PENDING_TIMEOUT')
})

test('清理临时目录', () => {
  rmSync(dir, { recursive: true, force: true })
})
