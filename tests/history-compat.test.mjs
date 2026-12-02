/** 旧版本历史没有 status 字段：读盘时要按同一套分类补算，不能当成永久失败。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'updater-history-'))
process.env.DSH_PLUGIN_DATA_DIR = dir
const { createHistoryStore } = await import('../lib/test/infra/history-store.js')

test('旧历史缺 status：load 补算分类，可重试记录不被判成永久失败', async () => {
  writeFileSync(join(dir, 'history.json'), JSON.stringify([
    {
      name: 'dsh-pet', from: '1.0.0', to: '1.1.0', result: 'failed',
      failure: { code: 'OPERATION_BUSY', message: '市场忙' },
      finishedAt: '2026-11-30T10:00:00.000Z', trigger: 'auto',
    },
    {
      name: 'dsh-context', from: '0.9.0', to: '0.10.0', result: 'succeeded',
      finishedAt: '2026-11-30T11:00:00.000Z', trigger: 'auto',
    },
  ]), 'utf8')
  const entries = await createHistoryStore().load()
  assert.equal(entries[0].status, 'retryable')
  assert.equal(entries[1].status, 'succeeded')
})
