/** 领域层更新说明解析器（Atom / Markdown 状态机、SemVer 区间筛选与截断）单元测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_RELEASE_BODY,
  parseReleases,
  parseMarkdownChangelog,
  pickReleases,
} from '../lib/test/domain/changelog-parser.js'

test('MAX_RELEASE_BODY 为 1000，parseReleases 超长正文截断并在末尾加省略号', () => {
  assert.equal(MAX_RELEASE_BODY, 1000)
  const longText = 'A'.repeat(1050)
  const atom = `<feed><entry><id>tag:github.com,2008:Repository/1/v1.0.0</id><title>v1.0.0</title><content>${longText}</content></entry></feed>`
  const notes = parseReleases(atom)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].body.length, 1001)
  assert.ok(notes[0].body.endsWith('…'))
  assert.equal(notes[0].body.slice(0, 1000), 'A'.repeat(1000))
})

test('pickReleases 复用 SemVer 规则正确比较预发布版本并忽略 +build 元数据', () => {
  const releases = [
    { tag: 'v1.2.0+20261201', title: 'v1.2.0', body: '正式版' },
    { tag: 'v1.2.0-rc.2', title: 'v1.2.0-rc.2', body: 'RC2' },
    { tag: 'v1.2.0-rc.1', title: 'v1.2.0-rc.1', body: 'RC1' },
    { tag: 'v1.2.0-beta.1', title: 'v1.2.0-beta.1', body: 'Beta1' },
    { tag: 'v1.2.0-alpha.1', title: 'v1.2.0-alpha.1', body: 'Alpha1' },
    { tag: 'v1.1.0', title: 'v1.1.0', body: '旧正式版' },
  ]
  // 预发布升正式版：(1.2.0-rc.1, 1.2.0] 应包含 1.2.0 与 1.2.0-rc.2
  assert.deepEqual(
    pickReleases(releases, '1.2.0-rc.1', '1.2.0').map(r => r.tag),
    ['v1.2.0+20261201', 'v1.2.0-rc.2'],
  )
  // alpha -> beta：(1.2.0-alpha.1, 1.2.0-beta.1] 应包含 beta.1，排除 alpha.1
  assert.deepEqual(
    pickReleases(releases, '1.2.0-alpha.1', '1.2.0-beta.1').map(r => r.tag),
    ['v1.2.0-beta.1'],
  )
  // 忽略 +build：(1.2.0, 1.2.0+build.9] 应为空
  assert.deepEqual(pickReleases(releases, '1.2.0', '1.2.0+build.9'), [])
})

test('parseMarkdownChangelog 解析 Keep a Changelog、Unreleased 跳过、引用链接剥离与子标题保留', () => {
  const md = `# Changelog

## [Unreleased]

### Added
- 未发布草稿不应出现在版本列表中

## [1.1.2] - 2024-09-27

### Added
- 新增多源更新说明兜底

### Fix bug in v1.1.1
- 修复 v1.1.1 遗留问题

## [1.1.1] - 2024-09-01

- 初始修复

## License

MIT License text should not leak into 1.1.1.

[unreleased]: https://github.com/demo/repo/compare/v1.1.2...HEAD
[1.1.2]: https://github.com/demo/repo/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/demo/repo/releases/tag/v1.1.1
`
  const notes = parseMarkdownChangelog(md)
  assert.deepEqual(notes.map(n => n.tag), ['1.1.2', '1.1.1'])
  assert.equal(notes[0].title, '1.1.2 - 2024-09-27')
  assert.ok(notes[0].body.includes('新增多源更新说明兜底'))
  assert.ok(notes[0].body.includes('### Fix bug in v1.1.1'))
  assert.ok(!notes[0].body.includes('未发布草稿'))
  assert.equal(notes[1].body, '- 初始修复')
  assert.ok(!notes[1].body.includes('MIT License'))
  assert.ok(!notes[1].body.includes('https://github.com/demo/repo'))
})

test('parseMarkdownChangelog 解析 Changesets、Conventional / Release Please、DSH 插件格式与 Setext 标题', () => {
  const md = `## 3.1.0

### Minor Changes
- Changesets 变更

## [9.4.0](https://github.com/org/repo/compare/v9.3.0...v9.4.0) (2024-05-01)

- Conventional 新特性

### [1.2.3]

- Patch 修复

## 1.2.0 — 2026-11-23

- DSH em-dash 格式

## 0.2.11 (2026-11-28)

- DSH 括号日期格式

## v2.0.0

- 带 v 前缀版本

5.3.0
=====

- Setext 等号标题

5.2.0
-----

- Setext 短横线标题
`
  const notes = parseMarkdownChangelog(md)
  assert.deepEqual(
    notes.map(n => n.tag),
    ['3.1.0', '9.4.0', '1.2.3', '1.2.0', '0.2.11', 'v2.0.0', '5.3.0', '5.2.0'],
  )
  assert.equal(notes[1].title, '9.4.0 (2024-05-01)')
  assert.ok(notes[0].body.includes('Changesets 变更'))
  assert.ok(notes[6].body.includes('Setext 等号标题'))
  assert.ok(notes[7].body.includes('Setext 短横线标题'))
})

test('parseMarkdownChangelog 跳过围栏代码块中的假版本标题、遇到 Unreleased 终止上一段并截断超长正文', () => {
  const longLine = 'B'.repeat(1100)
  const md = `## 2.0.0

示例说明：

\`\`\`markdown
## 9.9.9
假版本不应该被拆出
\`\`\`

~~~md
## 8.8.8
波浪线代码块里的假版本也不该被拆出
~~~

## Unreleased

- 这里的内容不应混入 2.0.0

## 1.0.0

${longLine}
`
  const notes = parseMarkdownChangelog(md)
  assert.deepEqual(notes.map(n => n.tag), ['2.0.0', '1.0.0'])
  assert.ok(notes[0].body.includes('## 9.9.9'))
  assert.ok(notes[0].body.includes('## 8.8.8'))
  assert.ok(!notes[0].body.includes('不应混入'))
  assert.equal(notes[1].body.length, 1001)
  assert.ok(notes[1].body.endsWith('…'))
})

test('parseMarkdownChangelog 按 CommonMark 规范忽略 info-string 含反引号的行内代码，不误触发未闭合围栏', () => {
  const md = `## 1.3.0

- 支持 \`\`\`foo\`\`\` 行内代码写法

## 1.2.0

- 正常解析后续版本段
`
  const notes = parseMarkdownChangelog(md)
  assert.deepEqual(notes.map(n => n.tag), ['1.3.0', '1.2.0'])
  assert.ok(notes[1].body.includes('正常解析后续版本段'))
})
