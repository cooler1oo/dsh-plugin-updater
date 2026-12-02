/** changelog 解析的测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseChangelog, describeChangelog } from '../lib/test/changelog.js'

test('解析真实形状的响应', () => {
  const result = parseChangelog({
    kind: 'commits',
    commits: { items: [
      { sha: 'c18f6b7decef3f47ba06b7771fd1c1795fec15f8', message: 'fix: 修复跨批次截断', date: '2026-11-30T02:26:07Z' },
    ] },
  })
  assert.equal(result.kind, 'commits')
  assert.equal(result.commits.length, 1)
  assert.equal(result.commits[0].sha, 'c18f6b7d', 'sha 应截断为 8 位')
})

test('没有提交时返回空列表', () => {
  assert.deepEqual(parseChangelog({ kind: 'none' }).commits, [])
  assert.deepEqual(parseChangelog(null).commits, [])
})

test('跳过缺少 message 的条目', () => {
  const result = parseChangelog({ commits: { items: [{ sha: 'a' }, { sha: 'b', message: 'ok' }] } })
  assert.equal(result.commits.length, 1)
})

test('超长 message 被截断', () => {
  const long = 'x'.repeat(500)
  const result = parseChangelog({ commits: { items: [{ sha: 'a', message: long }] } })
  assert.equal(result.commits[0].message.length, 300)
})

test('不按条数截断，接口给几条就返回几条', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ sha: 's' + i, message: 'm' + i }))
  assert.equal(parseChangelog({ commits: { items } }).commits.length, 30)
})

test('describeChangelog 把说明压成每行一条', () => {
  const lines = describeChangelog({ kind: 'commits', commits: [{ sha: 'abc12345', message: 'fix: x', date: '' }] })
  assert.deepEqual(lines, ['fix: x (abc12345)'])
  assert.deepEqual(describeChangelog({ kind: 'none', commits: [] }), [])
})
