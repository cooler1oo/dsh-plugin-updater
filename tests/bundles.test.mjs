/**
 * 两处防复发逻辑的单元测试：不碰 link 安装的插件、失败后补回被摘掉的 bundle。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseNotifications } from '../lib/test/domain/detector.js'
import { mergeBundles } from '../lib/test/infra/profile-file.js'

test('link 安装的插件不进可更新列表', () => {
  const snap = parseNotifications({ updates: {
    '@kb1slnlabs/dsh-ponytail': { kind: 'linked', current: '5.3.3-dsh.8', latest: '5.3.3-dsh.6', updateAvailable: false },
    a: { kind: 'npm', current: '1.0.0', latest: '1.1.0', updateAvailable: true },
  } })
  assert.deepEqual(snap.items.map(item => item.name), ['a'])
})

test('等待重启的插件不重新启用（否则文件又被锁上）', () => {
  assert.deepEqual(mergeBundles(['a', 'c'], ['a', 'b', 'c'], 'b'), ['a', 'c'])
})

test('补回被摘掉的 bundle 时保持原位置', () => {
  assert.deepEqual(mergeBundles(['a', 'c'], ['a', 'b', 'c']), ['a', 'b', 'c'])
  assert.deepEqual(mergeBundles(['a', 'c'], ['a', 'c']), ['a', 'c'])
  assert.deepEqual(mergeBundles([], ['a', 'b']), ['a', 'b'])
  assert.deepEqual(mergeBundles(['x', 'a'], ['a', 'b']), ['x', 'a', 'b'])
})
