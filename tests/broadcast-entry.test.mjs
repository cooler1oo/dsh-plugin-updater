/** 发布说明解析、单条播报拼装与"已写入"索引的测试。 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseReleases, pickReleases, repoFromPackage, describeChangelog } from '../lib/test/changelog.js'
import {
  buildEntryPrompt, generateEntry, upsertEntry, emptyBroadcast, broadcastFileName, isLegacySection, sectionOf,
  stripImpact,
} from '../lib/test/broadcast.js'
import { listAppended, markAppended, removeBroadcast, broadcastDir, writeBroadcast } from '../lib/test/broadcast-file.js'

const ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1336114531/v1.5.1</id>
    <title>📝 v1.5.1：更新公告 &amp; 修复</title>
    <content type="html">&lt;p&gt;补上创意工坊下载&lt;/p&gt;&lt;p&gt;修复深色主题&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1336114531/v1.5.0</id>
    <title>v1.5.0：旧版本</title>
    <content type="html">旧版本说明</content>
  </entry>
</feed>`

test('解析 releases.atom：取到 tag、标题与去标签的正文', () => {
  const notes = parseReleases(ATOM)
  assert.equal(notes.length, 2)
  assert.equal(notes[0].tag, 'v1.5.1')
  assert.match(notes[0].title, /更新公告 & 修复/)
  assert.match(notes[0].body, /补上创意工坊下载/)
  assert.equal(notes[0].body.includes('<'), false, '正文里不应残留 HTML 标签')
})

test('解析 releases.atom：空白输入返回空列表', () => {
  assert.deepEqual(parseReleases(''), [])
})

test('按 (已装版本, 目标版本] 挑选发布说明', () => {
  const notes = parseReleases(ATOM)
  const picked = pickReleases(notes, '1.5.0', '1.5.1')
  assert.deepEqual(picked.map(note => note.tag), ['v1.5.1'])
  assert.deepEqual(pickReleases(notes, undefined, '1.5.1').map(n => n.tag), ['v1.5.1', 'v1.5.0'])
  assert.deepEqual(pickReleases(notes, '1.5.1', '1.5.1'), [], '没有新版本时不挑任何说明')
})

test('从 npm 元数据里找 GitHub 仓库', () => {
  assert.equal(repoFromPackage({ repository: { url: 'git+https://github.com/elysia395/dsh-wallpaper-engine.git' } }), 'elysia395/dsh-wallpaper-engine')
  assert.equal(repoFromPackage({ homepage: 'https://github.com/YV3507/dsh-mobile-plugin' }), 'YV3507/dsh-mobile-plugin')
  assert.equal(repoFromPackage({ bugs: { url: 'https://github.com/a/b/issues' } }), 'a/b')
  assert.equal(repoFromPackage({ homepage: 'https://example.com' }), null)
  assert.equal(repoFromPackage(null), null)
})

test('说明优先用发布说明，没有时才用提交列表', () => {
  const releases = describeChangelog({ kind: 'releases', commits: [], releases: [{ tag: 'v1.5.1', title: '', body: '修好了侧栏颜色' }] })
  assert.deepEqual(releases, ['v1.5.1：修好了侧栏颜色'])
  const commits = describeChangelog({ kind: 'commits', commits: [{ sha: 'c18f6b7d', message: 'fix: 截断', date: '' }], releases: [] })
  assert.deepEqual(commits, ['fix: 截断 (c18f6b7d)'])
  assert.deepEqual(describeChangelog({ kind: 'none', commits: [], releases: [] }), [])
})

const update = {
  name: 'dsh-plugin-wallpaper-engine', from: '1.4.3', to: '1.5.1',
  result: 'succeeded', note: '', trigger: 'auto', finishedAt: '2026-12-02T06:00:00.000Z',
  status: 'succeeded', installedVersion: '1.5.1',
}

test('单条播报提示词：首行固定版本变化，标明说明来自发布说明', () => {
  const prompt = buildEntryPrompt({ update, notes: ['v1.5.1：修好了侧栏颜色'], source: 'releases' })
  assert.match(prompt, /## dsh-plugin-wallpaper-engine：1\.4\.3 → 1\.5\.1/)
  assert.match(prompt, /对应版本的发布说明/)
  assert.doesNotMatch(prompt, /对你的影响\*\*：/, '不再要求写"对你的影响"段')
  const fallback = buildEntryPrompt({ update, notes: [], source: 'releases' })
  assert.match(fallback, /没有拿到该版本的说明/)
})

test('generateEntry：去掉首尾空白；空输出报错；"对你的影响"段被剔除', async () => {
  assert.equal(await generateEntry({ complete: async () => '\n 内容 \n' }, { update, notes: [], source: 'none' }), '内容')
  await assert.rejects(generateEntry({ complete: async () => '   ' }, { update, notes: [], source: 'none' }), /模型返回空内容/)
  const body = await generateEntry({
    complete: async () => '## a：1 → 2\n\n改了什么。\n\n**对你的影响**：不用再手动重启。',
  }, { update, notes: [], source: 'none' })
  assert.equal(body, '## a：1 → 2\n\n改了什么。')
  assert.equal(stripImpact('## a：1 → 2\n\n对你的影响：没有变化。'), '## a：1 → 2')
})

test('upsertEntry：没有旧文时补标题；有旧文时只接新段落并换掉元信息', () => {
  const fresh = upsertEntry(null, '2026年12月2日', '**a**：1 → 2', '---\n\n旧元信息')
  assert.match(fresh, /^# 2026年12月2日 · 插件更新播报/)
  assert.match(fresh, /\*\*a\*\*：1 → 2/)
  assert.match(fresh, /旧元信息\n$/)

  const old = '# 2026年12月2日 · 插件更新播报\n\n**a**：1 → 2\n\n---\n\n旧元信息\n'
  const next = upsertEntry(old, '2026年12月2日', '**b**：3 → 4', '---\n\n新元信息')
  assert.equal((next.match(/# 2026年12月2日 · 插件更新播报/g) ?? []).length, 1, '标题只能有一个')
  assert.match(next, /\*\*a\*\*：1 → 2/)
  assert.match(next, /\*\*b\*\*：3 → 4/)
  assert.equal(next.includes('旧元信息'), false)
  assert.match(next, /新元信息\n$/)
})

test('upsertEntry：同一个插件的新段落替换旧段落，不再留下重复的旧版本说明', () => {
  const old = [
    '# 2026年12月2日 · 插件更新播报',
    '',
    '## dsh-plugin-wallpaper-engine：1.4.3 → 1.5.1',
    '',
    '本次为版本更新，未获取到具体改动说明。',
    '',
    '## dsh-unlag：1.17.13 → 1.17.14',
    '',
    '**dsh-unlag**：1.17.13 → 1.17.14',
    '',
    '旧版没有说明。',
    '',
    '---',
    '',
    '旧元信息',
  ].join('\n')
  const next = upsertEntry(old, '2026年12月2日',
    '## dsh-plugin-wallpaper-engine：1.4.3 → 1.5.1\n\n修好了侧栏颜色。', '---\n\n新元信息')
  assert.equal((next.match(/dsh-plugin-wallpaper-engine：/g) ?? []).length, 1, '旧段落要被替换掉')
  assert.match(next, /修好了侧栏颜色/)
  assert.equal(next.includes('未获取到具体改动说明'), false)
  assert.match(next, /## dsh-unlag：1\.17\.13 → 1\.17\.14/, '别的插件不受影响')
  assert.match(next, /新元信息\n$/)
})

test('sectionOf 与 isLegacySection：能认出旧写法，也能找到某个插件的段落', () => {
  const text = [
    '# 标题',
    '',
    '## a：1 → 2',
    '',
    '本次为版本更新，未获取到具体改动说明。',
    '',
    '**b**：3 → 4',
    '',
    '修好了侧栏颜色。',
    '',
    '---',
    '',
    '元信息',
  ].join('\n')
  assert.match(sectionOf(text, 'a') ?? '', /未获取到具体改动说明/)
  assert.equal(isLegacySection('## a：1 → 2\n\n**对你的影响**：没有变化。'), true, '旧的"对你的影响"段也算旧写法')
  assert.equal(isLegacySection(sectionOf(text, 'a') ?? ''), true)
  assert.equal(isLegacySection(sectionOf(text, 'b') ?? ''), false)
  assert.equal(sectionOf(text, 'c'), null)
  assert.equal(isLegacySection(sectionOf(text, 'b') ?? ''), false)
})

test('当日无更新占位不调模型、文件名带标注', () => {
  assert.match(emptyBroadcast('2026年12月2日'), /当日无插件更新/)
  assert.match(broadcastFileName('2026年12月2日', false), /当日无更新内容/)
})

let dir = ''
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'upd-broadcast-'))
  process.env.DSH_PLUGIN_DATA_DIR = dir
})
after(() => {
  delete process.env.DSH_PLUGIN_DATA_DIR
  rmSync(dir, { recursive: true, force: true })
})

test('已写入索引：同名同版本不重复记，能读回', () => {
  assert.deepEqual(listAppended('2026年12月2日'), [])
  markAppended('2026年12月2日', 'pkg', '2.0.0')
  markAppended('2026年12月2日', 'pkg', '2.0.0')
  markAppended('2026年12月2日', 'pkg', '2.1.0')
  const list = listAppended('2026年12月2日')
  assert.deepEqual(list.map(item => item.to), ['2.0.0', '2.1.0'])
  assert.deepEqual(listAppended('2026年12月1日'), [])
})

test('索引文件损坏时当空处理，不影响播报', () => {
  mkdirSync(join(broadcastDir()), { recursive: true })
  writeFileSync(join(broadcastDir(), '_entries.json'), '{坏掉的 JSON', 'utf8')
  assert.deepEqual(listAppended('2026年12月2日'), [])
})

test('removeBroadcast 能删掉占位文件，并拒绝穿越路径', () => {
  writeBroadcast('2026年12月2日', broadcastFileName('2026年12月2日', false), emptyBroadcast('2026年12月2日'))
  const placeholder = join(broadcastDir(), '2026年12月', broadcastFileName('2026年12月2日', false))
  assert.equal(existsSync(placeholder), true)
  removeBroadcast('2026年12月2日', broadcastFileName('2026年12月2日', false))
  assert.equal(existsSync(placeholder), false)
  removeBroadcast('2026年12月2日', '../escape.md')
  removeBroadcast('不是日期', 'x.md')
})
