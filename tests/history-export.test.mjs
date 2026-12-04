/** 共享历史筛选、敏感路径脱敏与 Markdown 导出（src/shared/history-export.ts）测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildHistoryMarkdown,
  extractPluginNames,
  filterHistoryEntries,
  formatExportTimestamp,
  redactSensitivePaths,
} from '../lib/test/shared/history-export.js'

/** 构造一条测试用历史记录。 */
function makeEntry(overrides = {}) {
  return {
    name: 'alpha',
    from: '1.0.0',
    to: '1.1.0',
    result: 'succeeded',
    status: 'succeeded',
    trigger: 'auto',
    finishedAt: '2026-12-03T08:00:00.000Z',
    ...overrides,
  }
}

test('filterHistoryEntries 按插件名与状态组合筛选且不修改原数组', () => {
  const entries = [
    makeEntry({ name: 'alpha', result: 'succeeded', status: 'succeeded' }),
    makeEntry({ name: 'alpha', result: 'failed', status: 'permanent' }),
    makeEntry({ name: 'beta', result: 'deferred', status: 'deferred' }),
    makeEntry({ name: 'beta', result: 'skipped', status: 'skipped' }),
    makeEntry({ name: 'gamma', result: 'succeeded', status: 'succeeded' }),
  ]

  assert.equal(filterHistoryEntries(entries).length, 5)
  assert.equal(filterHistoryEntries(entries, { plugin: 'all', status: 'all' }).length, 5)
  assert.equal(filterHistoryEntries(entries, { plugin: 'alpha' }).length, 2)
  assert.deepEqual(
    filterHistoryEntries(entries, { plugin: 'alpha', status: 'failed' }).map(e => `${e.name}:${e.result}`),
    ['alpha:failed'],
  )
  assert.deepEqual(
    filterHistoryEntries(entries, { status: 'succeeded' }).map(e => e.name),
    ['alpha', 'gamma'],
  )
  assert.deepEqual(
    filterHistoryEntries(entries, { status: 'deferred-or-skipped' }).map(e => `${e.name}:${e.result}`),
    ['beta:deferred', 'beta:skipped'],
  )
  assert.equal(entries.length, 5)
})

test('extractPluginNames 提取去重排序后的插件名列表', () => {
  const entries = [
    makeEntry({ name: 'zeta' }),
    makeEntry({ name: 'alpha' }),
    makeEntry({ name: 'zeta' }),
    makeEntry({ name: 'beta' }),
    makeEntry({ name: '' }),
  ]
  assert.deepEqual(extractPluginNames(entries), ['alpha', 'beta', 'zeta'])
  assert.deepEqual(extractPluginNames([]), [])
})

test('redactSensitivePaths 脱敏 Windows 反斜杠、正斜杠、转义双反斜杠、大小写盘符及空格/中文用户名', () => {
  assert.equal(
    redactSensitivePaths('EBUSY: unlink C:\\Users\\Alice\\AppData\\Local\\dsh\\pkg.js'),
    'EBUSY: unlink C:\\Users\\<USER>\\AppData\\Local\\dsh\\pkg.js',
  )
  assert.equal(
    redactSensitivePaths('open C:/Users/Alice/.dsh/profiles/desktop/package.json'),
    'open C:/Users/<USER>/.dsh/profiles/desktop/package.json',
  )
  assert.equal(
    redactSensitivePaths('{"path":"c:\\\\users\\\\bob\\\\.dsh\\\\store"}'),
    '{"path":"c:\\\\Users\\\\<USER>\\\\.dsh\\\\store"}',
  )
  assert.equal(
    redactSensitivePaths('locked d:\\Users\\John Doe\\AppData\\Roaming\\foo and D:\\Users\\张三\\Desktop\\bar'),
    'locked d:\\Users\\<USER>\\AppData\\Roaming\\foo and D:\\Users\\<USER>\\Desktop\\bar',
  )
  assert.equal(
    redactSensitivePaths('HOME=C:\\Users\\Alice'),
    'HOME=C:\\Users\\<USER>',
  )
  assert.equal(
    redactSensitivePaths('mixed C:\\Users\\John Doe/AppData/Local/dsh'),
    'mixed C:\\Users\\<USER>/AppData/Local/dsh',
  )
})

test('redactSensitivePaths 兼容 macOS /Users 与 Linux /home 路径且重复调用幂等', () => {
  const mixed = 'mac /Users/alice/.dsh/app and linux /home/dev_user/workspace/plugin'
  const redacted = redactSensitivePaths(mixed)
  assert.equal(
    redacted,
    'mac /Users/<USER>/.dsh/app and linux /home/<USER>/workspace/plugin',
  )
  assert.equal(redactSensitivePaths(redacted), redacted)
})

test('formatExportTimestamp 按本地时间生成 YYYYMMDD-HHmm 格式', () => {
  const localDate = new Date(2026, 2, 5, 9, 7, 30)
  assert.equal(formatExportTimestamp(localDate), '20260305-0907')
  assert.match(formatExportTimestamp(), /^\d{8}-\d{4}$/)
})

test('buildHistoryMarkdown 输出含筛选摘要、统计、脱敏备注与失败原因的简体中文报告', () => {
  const entries = [
    makeEntry({
      name: 'alpha',
      from: '1.0.0',
      to: '1.1.0',
      result: 'succeeded',
      status: 'succeeded',
      trigger: 'manual',
      note: '安装路径 C:\\Users\\Alice\\.dsh\\pkg | 正常',
      finishedAt: '2026-12-03T08:00:00.000Z',
    }),
    makeEntry({
      name: 'alpha',
      from: '1.1.0',
      to: '1.2.0',
      result: 'failed',
      status: 'restart-required',
      trigger: 'auto',
      failure: {
        code: 'EBUSY',
        message: 'EBUSY: resource busy\nC:\\Users\\张三\\AppData\\Local\\dsh\\index.js',
      },
      finishedAt: '2026-12-03T09:30:00.000Z',
    }),
    makeEntry({
      name: 'beta',
      from: '2.0.0',
      to: '2.1.0',
      result: 'deferred',
      status: 'deferred',
      trigger: 'restart-resume',
      note: '会话占用，排队等待',
      finishedAt: '2026-12-03T07:00:00.000Z',
    }),
  ]

  const md = buildHistoryMarkdown(entries, {
    plugin: 'alpha',
    status: 'all',
    exportedAt: new Date(2026, 11, 3, 22, 15, 0),
  })

  assert.ok(md.includes('# DSH 插件更新记录'))
  assert.ok(md.includes('2026-12-03 22:15'))
  assert.ok(md.includes('插件：`alpha`'))
  assert.ok(md.includes('状态：全部'))
  assert.ok(md.includes('共 2 条'))
  assert.ok(md.includes('成功 1'))
  assert.ok(md.includes('失败 1'))
  // 脱敏生效：不含原始用户名，包含 <USER>
  assert.ok(!md.includes('Alice'))
  assert.ok(!md.includes('张三'))
  assert.ok(md.includes('C:\\Users\\<USER>\\.dsh\\pkg'))
  assert.ok(md.includes('C:\\Users\\<USER>\\AppData\\Local\\dsh\\index.js'))
  // beta 被 plugin 筛选排除
  assert.ok(!md.includes('| beta |'))
  // 按时间倒序：失败记录（09:30）排在成功记录（08:00）之前
  assert.ok(md.indexOf('1.1.0 → 1.2.0') < md.indexOf('1.0.0 → 1.1.0'))
  // 表格管道符已转义
  assert.ok(md.includes('\\|'))
})

test('buildHistoryMarkdown 在空列表或筛选无匹配时安全兜底', () => {
  const md = buildHistoryMarkdown([], {
    plugin: 'all',
    status: 'failed',
    exportedAt: new Date(2026, 11, 3, 22, 15, 0),
  })
  assert.ok(md.includes('# DSH 插件更新记录'))
  assert.ok(md.includes('插件：全部插件'))
  assert.ok(md.includes('状态：仅失败'))
  assert.ok(md.includes('共 0 条'))
  assert.ok(md.includes('没有匹配的更新记录'))
})

import { downloadTextFile } from '../lib/test/client/format.js'

test('downloadTextFile 在无 DOM 环境下安全空操作', () => {
  assert.doesNotThrow(() => {
    downloadTextFile('dsh-updater-history-20261203-2215.md', '# test')
  })
})
