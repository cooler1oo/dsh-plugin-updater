/**
 * 配置落盘：重启后设置（含模型密钥）还在。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfigFile, writeConfigFile } from '../lib/test/config-file.js'
import { DEFAULT_CONFIG } from '../lib/test/config.js'

test('配置写入后能读回', () => {
  process.env.DSH_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'upd-cfg-'))
  writeConfigFile({ ...DEFAULT_CONFIG, broadcastModel: 'demo-model' })
  assert.equal(readConfigFile().broadcastModel, 'demo-model')
  assert.equal(readConfigFile().autoUpdate, true)
})

test('配置文件损坏时退回空对象，不抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upd-cfg-'))
  process.env.DSH_PLUGIN_DATA_DIR = dir
  writeFileSync(join(dir, 'config.json'), '{not json', 'utf8')
  assert.deepEqual(readConfigFile(), {})
})
