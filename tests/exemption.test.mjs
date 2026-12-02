/**
 * 豁免合并的单元测试。
 *
 * 只测外部可观察行为：给一份配置文本，断言合并后的文本符合 pnpm 的读取规则。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeExemption } from '../lib/test/domain/exemption.js'
import { applyExemption } from '../lib/test/infra/profile-file.js'

const BASE = [
  'packages:',
  '  - .',
  'minimumReleaseAgeExclude:',
  '  - billion-context@0.1.217',
  '  - dsh-cost-meter@1.9.98',
].join('\n') + '\n'

test('版本追加到已有同名行，不新增行', () => {
  const out = mergeExemption(BASE, 'billion-context', '0.1.218')
  assert.equal(out.changed, true)
  assert.match(out.content, /- billion-context@0\.1\.217 \|\| 0\.1\.218/)
  assert.equal(out.content.split('billion-context').length - 1, 1, '不应出现两行同名规则')
})

test('重复添加同一版本不会产生重复内容', () => {
  const once = mergeExemption(BASE, 'billion-context', '0.1.218')
  const twice = mergeExemption(once.content, 'billion-context', '0.1.218')
  assert.equal(twice.changed, false)
  assert.equal(twice.content, once.content)
})

test('带引号的行把版本加在引号内', () => {
  const quoted = "minimumReleaseAgeExclude:\n  - '@michengai/x@1.0.0'\n"
  const out = mergeExemption(quoted, '@michengai/x', '1.0.1')
  assert.match(out.content, /'@michengai\/x@1\.0\.0 \|\| 1\.0\.1'/)
})

test('没有同名行时新增一行到列表末尾', () => {
  const out = mergeExemption(BASE, 'new-pkg', '2.0.0')
  assert.equal(out.changed, true)
  assert.match(out.content, /- new-pkg@2\.0\.0/)
  const lines = out.content.split('\n')
  const idx = lines.findIndex(l => l.includes('new-pkg'))
  assert.equal(lines[idx - 1].includes('dsh-cost-meter'), true, '应插在列表末尾而不是其它位置')
})

test('新增带 @ 的包名要加引号，否则 pnpm 拒绝加载整个配置', () => {
  const out = mergeExemption(BASE, '@scope/pkg', '1.0.0')
  assert.match(out.content, /  - '@scope\/pkg@1\.0\.0'/)
  assert.equal(out.content.includes('  - @scope/pkg'), false)
})

test('配置缺少排除列表时给出原因且不改动', () => {
  const out = mergeExemption('packages:\n  - .\n', 'x', '1.0.0')
  assert.equal(out.changed, false)
  assert.match(out.reason, /minimumReleaseAgeExclude/)
})

test('applyExemption 只在有改动时写文件', () => {
  let written = null
  const file = { read: () => BASE, write: (c) => { written = c } }
  applyExemption(file, 'billion-context', '0.1.218')
  assert.notEqual(written, null)
  written = null
  applyExemption(file, 'billion-context', '0.1.217')
  assert.equal(written, null)
})

test('不影响列表之外的内容', () => {
  const out = mergeExemption(BASE, 'billion-context', '0.1.218')
  assert.equal(out.content.startsWith('packages:\n  - .\n'), true)
})
