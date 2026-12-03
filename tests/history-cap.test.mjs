/** 更新记录 5000 条安全兜底上限与保留期解耦的单元测试（#57）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HISTORY_SAFETY_LIMIT,
  appendEntry,
  createHistoryRepository,
  createMemoryStore,
} from '../lib/test/domain/history.js'
import { rollbackOptions } from '../lib/test/domain/rollback.js'
import { createHistoryStore } from '../lib/test/infra/history-store.js'

const makeEntry = (index, finishedAt = '2026-12-01T12:00:00.000Z') => ({
  name: `pkg-${index}`,
  from: '1.0.0',
  to: '1.1.0',
  result: 'succeeded',
  trigger: 'auto',
  status: 'succeeded',
  finishedAt,
})

test('连续追加超过 200 条未超期记录时不再在 200 条处截断，并导出 5000 安全上限常量', async () => {
  assert.equal(HISTORY_SAFETY_LIMIT, 5000)

  const memStore = createMemoryStore()
  for (let i = 1; i <= 250; i += 1) {
    await appendEntry(memStore, makeEntry(i))
  }
  const appended = await memStore.load()
  assert.equal(appended.length, 250)
  assert.equal(appended[0].name, 'pkg-250')
  assert.equal(appended[249].name, 'pkg-1')

  const repo = createHistoryRepository(createMemoryStore())
  for (let i = 1; i <= 250; i += 1) {
    await repo.append(makeEntry(i))
  }
  assert.equal(repo.entries.length, 250)
  assert.equal(repo.entries[0].name, 'pkg-250')
  assert.equal(repo.entries[249].name, 'pkg-1')
})

test('记录数超过 5000 条安全兜底上限时丢弃最老记录并保留最新 5000 条', async () => {
  // 倒序预置 5000 条（索引 0 为最新 pkg-5000，索引 4999 为最老 pkg-1）
  const seed = Array.from({ length: HISTORY_SAFETY_LIMIT }, (_, idx) => makeEntry(HISTORY_SAFETY_LIMIT - idx))
  const store = createMemoryStore(seed)
  const repo = createHistoryRepository(store)
  await repo.load()

  for (let i = 1; i <= 5; i += 1) {
    await repo.append(makeEntry(HISTORY_SAFETY_LIMIT + i))
  }

  assert.equal(repo.entries.length, 5000)
  assert.equal(repo.entries[0].name, 'pkg-5005')
  assert.equal(repo.entries[4999].name, 'pkg-6')

  const persisted = await store.load()
  assert.equal(persisted.length, 5000)
  assert.equal(persisted[0].name, 'pkg-5005')
  assert.equal(persisted[4999].name, 'pkg-6')
})

test('超过 200 条记录时保留期清理生效，且当日调小保留期后按新天数裁剪', async () => {
  process.env.DSH_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'upd-hist-cap-prune-'))
  const store = createHistoryStore()
  const now = new Date('2026-12-01T12:00:00.000Z')
  const dayMs = 24 * 60 * 60 * 1000
  const daysAgo = (d) => new Date(now.getTime() - d * dayMs).toISOString()

  // 100 条 3 天前 + 100 条 10 天前 + 60 条 25 天前 = 260 条
  const entries = [
    ...Array.from({ length: 100 }, (_, i) => makeEntry(i + 1, daysAgo(3))),
    ...Array.from({ length: 100 }, (_, i) => makeEntry(i + 101, daysAgo(10))),
    ...Array.from({ length: 60 }, (_, i) => makeEntry(i + 201, daysAgo(25))),
  ]
  await store.save(entries)

  const repo = createHistoryRepository(store)
  await repo.load()
  assert.equal(repo.entries.length, 260)

  // 日常巡查按 14 天清理：删掉 60 条 25 天前的记录，保留 200 条
  const removed14 = await repo.pruneIfDue(14, now)
  assert.equal(removed14, 60)
  assert.equal(repo.entries.length, 200)
  assert.equal((await store.load()).length, 200)

  // 同日未调小保留期时去重跳过
  const removedSame = await repo.pruneIfDue(14, new Date('2026-12-01T13:00:00.000Z'))
  assert.equal(removedSame, 0)

  // 当日调小保留期为 7 天后，按新天数裁剪掉 10 天前的 100 条
  const removed7 = await repo.pruneIfDue(7, new Date('2026-12-01T14:00:00.000Z'))
  assert.equal(removed7, 100)
  assert.equal(repo.entries.length, 100)
  assert.equal((await store.load()).length, 100)
})

test('旧版历史文件（≤ 200 条）零迁移读取并继续追加，既有回退候选计算无回归', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'upd-hist-cap-legacy-'))
  process.env.DSH_PLUGIN_DATA_DIR = dir
  const now = new Date('2026-12-01T12:00:00.000Z')

  // 写入 150 条旧版历史（无 status 字段），其中最老一条为可回退目标
  const legacy = Array.from({ length: 150 }, (_, idx) => ({
    name: idx === 149 ? 'dsh-target' : `legacy-${idx}`,
    from: idx === 149 ? '1.0.0' : '0.1.0',
    to: idx === 149 ? '1.2.0' : '0.2.0',
    result: 'succeeded',
    trigger: 'auto',
    finishedAt: '2026-11-29T10:00:00.000Z',
  }))
  writeFileSync(join(dir, 'history.json'), JSON.stringify(legacy), 'utf8')

  const repo = createHistoryRepository(createHistoryStore())
  await repo.load()
  assert.equal(repo.entries.length, 150)
  assert.equal(repo.entries[149].status, 'succeeded')

  // 继续追加 100 条（总计 250 条），最老的旧记录仍在且回退选项正常
  for (let i = 1; i <= 100; i += 1) {
    await repo.append(makeEntry(i, '2026-12-01T11:00:00.000Z'))
  }
  assert.equal(repo.entries.length, 250)
  assert.equal(repo.entries[249].name, 'dsh-target')

  const options = rollbackOptions(repo.entries, 'dsh-target', now)
  assert.equal(options.length, 1)
  assert.equal(options[0].version, '1.0.0')
})
