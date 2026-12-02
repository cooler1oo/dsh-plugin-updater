/**
 * 配置 store：默认值、读写盘、非法输入被拒。
 *
 * 磁盘格式是旧配置的兼容契约：结构、缩进、结尾换行都不能变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigStore } from '../lib/test/infra/config-store.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'

/** 建一个隔离的数据目录并切过去。 */
function freshDir() {
  const dir = mkdtempSync(join(tmpdir(), 'upd-store-'))
  process.env.DSH_PLUGIN_DATA_DIR = dir
  return dir
}

/** 按旧格式（2 空格缩进 + 结尾换行）序列化。 */
function oldFormat(config) {
  return JSON.stringify(config, null, 2) + '\n'
}

test('没有配置文件时 load 得到默认值', () => {
  freshDir()
  assert.deepEqual(new ConfigStore().load(), DEFAULT_CONFIG)
})

test('配置文件损坏时 load 退回默认值', () => {
  const dir = freshDir()
  writeFileSync(join(dir, 'config.json'), '{not json', 'utf8')
  assert.deepEqual(new ConfigStore().load(), DEFAULT_CONFIG)
})

test('load 先读盘，再用启动参数覆盖，其余项仍取磁盘值', () => {
  const dir = freshDir()
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ autoUpdate: false, checkIntervalSeconds: 300 }), 'utf8')
  const config = new ConfigStore().load({ checkIntervalSeconds: 50 })
  assert.equal(config.autoUpdate, false)
  assert.equal(config.checkIntervalSeconds, 50)
  assert.equal(config.historyRetentionDays, DEFAULT_CONFIG.historyRetentionDays)
})

test('patch 合并变更、返回完整配置，并按旧格式落盘', () => {
  const dir = freshDir()
  const store = new ConfigStore()
  store.load()
  const next = store.patch({ autoUpdate: false, preferDirect: true })
  assert.equal(next.autoUpdate, false)
  assert.equal(next.preferDirect, true)
  assert.equal(next.checkIntervalSeconds, DEFAULT_CONFIG.checkIntervalSeconds)
  assert.equal(
    readFileSync(join(dir, 'config.json'), 'utf8'),
    oldFormat({ ...DEFAULT_CONFIG, autoUpdate: false, preferDirect: true }),
  )
})

test('patch 拒绝非法值：保留当前有效值，未提供的项也保留当前值', () => {
  const dir = freshDir()
  const store = new ConfigStore()
  store.load()
  store.patch({ allowRestart: false, activeWindow: '09:00-18:00', checkIntervalSeconds: 120 })
  const next = store.patch({
    allowRestart: 'yes', checkIntervalSeconds: 'abc', activeWindow: 'invalid',
    notifyMode: 'loud', historyRetentionDays: 3, bogusKey: 1,
  })
  assert.equal(next.allowRestart, false)
  assert.equal(next.checkIntervalSeconds, 120)
  assert.equal(next.activeWindow, '09:00-18:00')
  assert.equal(next.notifyMode, 'banner')
  assert.equal(next.historyRetentionDays, DEFAULT_CONFIG.historyRetentionDays)
  assert.equal('bogusKey' in next, false)
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), oldFormat(next))
})

test('patch 校验 activeWindow 的 HH:MM-HH:MM 格式，非法值保留当前值', () => {
  const dir = freshDir()
  const store = new ConfigStore()
  store.load()
  assert.equal(store.patch({ activeWindow: '07:05-08:30' }).activeWindow, '07:05-08:30')
  const next = store.patch({ activeWindow: '23：10' })
  assert.equal(next.activeWindow, '07:05-08:30')
  assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).activeWindow, '07:05-08:30')
})

test('patch 把检查间隔夹进 10..86400', () => {
  freshDir()
  const store = new ConfigStore()
  store.load()
  assert.equal(store.patch({ checkIntervalSeconds: 0 }).checkIntervalSeconds, 10)
  assert.equal(store.patch({ checkIntervalSeconds: 999999 }).checkIntervalSeconds, 86400)
  assert.equal(store.patch({ checkIntervalSeconds: 12.6 }).checkIntervalSeconds, 13)
})

test('写出的文件只含配置字段，旧盘里的多余字段不再回写', () => {
  const dir = freshDir()
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ autoUpdate: false, legacyField: 'x' }), 'utf8')
  const store = new ConfigStore()
  store.load()
  store.patch({ preferDirect: true })
  const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved).sort(), Object.keys(DEFAULT_CONFIG).sort())
  assert.equal(saved.autoUpdate, false)
  assert.equal(saved.preferDirect, true)
})
