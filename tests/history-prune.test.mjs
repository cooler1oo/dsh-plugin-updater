/** 更新记录保留期清理与有状态仓库的单元测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneHistory, createHistoryRepository, RESTART_NOTE } from '../lib/test/domain/history.js'
import { createHistoryStore } from '../lib/test/infra/history-store.js'

const NOW = new Date('2026-12-01T12:00:00Z')
const entry = (iso) => ({ finishedAt: iso })

test('保留期内按原顺序保留，超期删除', () => {
  const list = [entry('2026-12-01T10:00:00Z'), entry('2026-11-18T00:00:00Z'), entry('2026-11-10T00:00:00Z')]
  const kept = pruneHistory(list, NOW, 14)
  assert.deepEqual(kept, [list[0], list[1]])
})

test('恰好等于截止时间算保留期内', () => {
  const exact = entry('2026-11-17T12:00:00Z')
  assert.deepEqual(pruneHistory([exact], NOW, 14), [exact])
})

test('时间无法解析的记录按删除处理', () => {
  assert.deepEqual(pruneHistory([entry('not-a-date'), entry('2026-12-01T00:00:00Z')], NOW, 14).length, 1)
})

test('空列表与更长的保留期', () => {
  assert.deepEqual(pruneHistory([], NOW, 14), [])
  const list = [entry('2026-11-10T00:00:00Z')]
  assert.deepEqual(pruneHistory(list, NOW, 30), list)
})

test('HistoryRepository 在真实临时目录中统一维护内存与磁盘（含保留期清理与重启改口落盘）', async () => {
  process.env.DSH_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'upd-hist-repo-'))
  const repo = createHistoryRepository(createHistoryStore())
  await repo.append({
    name: 'pkg-old', from: '1.0.0', to: '1.1.0', result: 'succeeded',
    trigger: 'auto', status: 'succeeded', finishedAt: '2026-10-01T00:00:00.000Z',
  })
  await repo.append({
    name: 'pkg-a', from: '1.0.0', to: '2.0.0', result: 'succeeded',
    note: `已覆盖安装，${RESTART_NOTE}`, needsRestart: true,
    trigger: 'manual', status: 'restart-required', finishedAt: '2026-12-01T08:00:00.000Z',
  })
  assert.equal(repo.entries.length, 2)

  // 保留期清理按天去重
  const removed1 = await repo.pruneIfDue(14, new Date('2026-12-01T12:00:00.000Z'))
  assert.equal(removed1, 1)
  assert.equal(repo.entries.length, 1)
  const removed2 = await repo.pruneIfDue(14, new Date('2026-12-01T18:00:00.000Z'))
  assert.equal(removed2, 0)

  // 重启改口直接落盘，重新 load 后依然是「已生效」
  const changed = await repo.markEffective('2026-12-01T09:00:00.000Z')
  assert.equal(changed, true)
  assert.match(repo.entries[0].note, /已生效/)
  assert.equal(repo.entries[0].needsRestart, false)

  const reloaded = createHistoryRepository(createHistoryStore())
  await reloaded.load()
  assert.match(reloaded.entries[0].note, /已生效/)
  assert.equal(reloaded.entries[0].needsRestart, false)
})
