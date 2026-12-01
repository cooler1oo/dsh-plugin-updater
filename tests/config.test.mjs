/** 配置默认值与活动时段判定的测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inActiveWindow } from '../lib/test/window.js'
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/test/config.js'

test('活动时段内返回 true', () => {
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 12, 0)), true)
})

test('时段外返回 false', () => {
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 3, 0)), false)
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 23, 30)), false)
})

test('边界：开始时刻算在内，结束时刻不算', () => {
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 8, 0)), true)
  assert.equal(inActiveWindow('08:00-23:10', new Date(2026, 10, 30, 23, 10)), false)
})

test('跨午夜时段正确处理', () => {
  assert.equal(inActiveWindow('22:00-06:00', new Date(2026, 10, 30, 23, 0)), true)
  assert.equal(inActiveWindow('22:00-06:00', new Date(2026, 10, 30, 3, 0)), true)
  assert.equal(inActiveWindow('22:00-06:00', new Date(2026, 10, 30, 12, 0)), false)
})

test('格式非法时按全天放行，避免误停', () => {
  assert.equal(inActiveWindow('乱写', new Date(2026, 10, 30, 3, 0)), true)
})

/** 默认配置的每一项都必须与约定一致。 */
test('默认配置与约定一致', () => {
  assert.deepEqual(DEFAULT_CONFIG, {
    autoUpdate: true,
    preferDirect: false,
    checkIntervalSeconds: 30,
    activeWindow: '08:00-23:10',
    allowRestart: true,
    restartWhenIdleOnly: true,
    hideWindowOnRestart: true,
    broadcastTime: '23:10',
    broadcastProvider: '',
    broadcastModel: '',
    broadcastCustomBaseUrl: '',
    broadcastCustomApiKey: '',
    broadcastReasoningEffort: 'low',
    autoRollback: true,
    notifyMode: 'banner',
    historyRetentionDays: 14,
  })
})

test('normalizeConfig 缺失项落回默认值', () => {
  assert.deepEqual(normalizeConfig({ checkIntervalSeconds: 120 }), { ...DEFAULT_CONFIG, checkIntervalSeconds: 120 })
})

test('normalizeConfig 接受非对象输入', () => {
  assert.deepEqual(normalizeConfig(null), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig('乱写'), DEFAULT_CONFIG)
})

test('normalizeConfig 拒绝非法类型，逐项落回默认值', () => {
  const config = normalizeConfig({
    autoUpdate: 'yes', checkIntervalSeconds: 'abc', activeWindow: 5,
    broadcastModel: null, notifyMode: 'loud',
  })
  assert.deepEqual(config, DEFAULT_CONFIG)
})

test('normalizeConfig 把检查间隔夹进 10..86400 并取整', () => {
  assert.equal(normalizeConfig({ checkIntervalSeconds: 0 }).checkIntervalSeconds, 10)
  assert.equal(normalizeConfig({ checkIntervalSeconds: 999999 }).checkIntervalSeconds, 86400)
  assert.equal(normalizeConfig({ checkIntervalSeconds: 12.6 }).checkIntervalSeconds, 13)
})

test('保留期只接受 7..365 的整数，非法值落回默认 14', () => {
  assert.equal(normalizeConfig({ historyRetentionDays: 7 }).historyRetentionDays, 7)
  assert.equal(normalizeConfig({ historyRetentionDays: 30 }).historyRetentionDays, 30)
  assert.equal(normalizeConfig({ historyRetentionDays: 365 }).historyRetentionDays, 365)
  assert.equal(normalizeConfig({ historyRetentionDays: 3 }).historyRetentionDays, 14)
  assert.equal(normalizeConfig({ historyRetentionDays: 400 }).historyRetentionDays, 14)
  assert.equal(normalizeConfig({ historyRetentionDays: 14.5 }).historyRetentionDays, 14)
  assert.equal(normalizeConfig({ historyRetentionDays: '30' }).historyRetentionDays, 14)
})

test('normalizeConfig 忽略未知字段', () => {
  assert.equal('bogusKey' in normalizeConfig({ bogusKey: 1 }), false)
})
