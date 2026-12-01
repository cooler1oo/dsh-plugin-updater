/**
 * 排队登记与重启待办的磁盘读写测试。
 *
 * 这两份状态是跨进程的：写不进去或读不出来，重启后就彻底丢了，
 * 所以必须真的落到临时目录再读回来验证。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'updater-pending-'))
process.env.DSH_PLUGIN_DATA_DIR = dir

const { readPending, writePending, clearPendingUpdate, readRestartPending } =
  await import('../lib/test/state-file.js')
const { writeFileSync } = await import('node:fs')

test('没有登记时读出 null', () => {
  clearPendingUpdate()
  assert.equal(readPending(), null)
})

test('写入后能原样读回', () => {
  writePending({
    name: 'dsh-context', operationId: 'op-1',
    from: '0.88.0', to: '0.90.0', note: '已排队：2 个会话正在运行', since: '2026-12-01T03:00:00.000Z',
  })
  const back = readPending()
  assert.equal(back.name, 'dsh-context')
  assert.equal(back.operationId, 'op-1')
  assert.equal(back.from, '0.88.0')
  assert.equal(back.to, '0.90.0')
  assert.match(back.note, /2 个会话/)
})

test('清除后回到 null', () => {
  clearPendingUpdate()
  assert.equal(readPending(), null)
})

test('文件损坏时按无登记处理，不抛异常', () => {
  writeFileSync(join(dir, 'pending-update.json'), '{ 这不是 JSON', 'utf8')
  assert.equal(readPending(), null)
})

test('重启待办只在 pending 阶段可见', () => {
  writeFileSync(join(dir, 'restart-state.json'),
    JSON.stringify({ phase: 'pending', packageName: 'pkg', target: '2.0.0', attempts: 0 }), 'utf8')
  assert.deepEqual(readRestartPending(), { name: 'pkg', target: '2.0.0', attempts: 0 })

  writeFileSync(join(dir, 'restart-state.json'),
    JSON.stringify({ phase: 'converged', packageName: 'pkg', target: '2.0.0', attempts: 1 }), 'utf8')
  assert.equal(readRestartPending(), null)
})

test('清理临时目录', () => {
  rmSync(dir, { recursive: true, force: true })
})

test('排队收尾：装成了就是成功，哪怕操作记录已随宿主重启消失', async () => {
  const { drainState } = await import('../lib/test/pending.js')
  const { verdict } = await import('../lib/test/deferred.js')
  const pending = {
    name: 'dsh-context', operationId: 'op-1',
    from: '1.0.0', to: '1.1.0', note: '', since: '2026-12-01T03:00:00.000Z',
  }
  const judge = (facts = {}) => verdict(drainState(pending), {
    opState: 'running', opFound: true, installed: null,
    boot: '', hasActiveSessions: false, ageMs: 1000, staleMs: 60000, ...facts,
  })
  assert.deepEqual(judge({ opFound: false, installed: '1.1.0' }), { kind: 'succeeded', to: '1.1.0' })
  assert.deepEqual(judge(), { kind: 'wait', reason: '市场还没执行完这次排队' })
  const lost = judge({ opFound: false })
  assert.equal(lost.kind === 'failed' ? lost.code : '', 'PENDING_LOST')
  const failed = judge({ opState: 'failed' })
  assert.equal(failed.kind === 'failed' ? failed.code : '', 'QUEUED_FAILED')
  const timedOut = judge({ ageMs: 999999 })
  assert.equal(timedOut.kind === 'failed' ? timedOut.code : '', 'PENDING_TIMEOUT')
})
