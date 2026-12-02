/** 更新说明（releases.atom 与 npm 仓库解析）的单元测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseReleases, pickReleases, repoFromPackage, createChangelogClient } from '../lib/test/changelog.js'

const SAMPLE_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.5.2</id>
    <title>v1.5.2</title>
    <content type="html">&lt;p&gt;修复 &amp;amp; 优化&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.5.1</id>
    <title>v1.5.1</title>
    <content type="html">&lt;ul&gt;&lt;li&gt;新增功能 A&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.5.0</id>
    <title>v1.5.0</title>
    <content type="html">初始版本</content>
  </entry>
</feed>`

test('parseReleases 解析 tag、标题并解码清理 HTML', () => {
  const notes = parseReleases(SAMPLE_ATOM)
  assert.equal(notes.length, 3)
  assert.equal(notes[0].tag, 'v1.5.2')
  assert.equal(notes[0].body, '修复 & 优化')
  assert.equal(notes[1].body, '新增功能 A')
})

test('pickReleases 只挑出 (from, to] 区间内的版本说明', () => {
  const notes = parseReleases(SAMPLE_ATOM)
  const picked = pickReleases(notes, '1.5.0', '1.5.2')
  assert.deepEqual(picked.map(n => n.tag), ['v1.5.2', 'v1.5.1'])
  assert.deepEqual(pickReleases(notes, '1.5.2', '1.5.2'), [])
})

test('repoFromPackage 从 repository / homepage / bugs 提取 owner/repo', () => {
  assert.equal(repoFromPackage({ repository: { url: 'git+https://github.com/cooler1oo/dsh-plugin-updater.git' } }), 'cooler1oo/dsh-plugin-updater')
  assert.equal(repoFromPackage({ homepage: 'https://github.com/foo/bar#readme' }), 'foo/bar')
  assert.equal(repoFromPackage({ bugs: { url: 'https://github.com/baz/qux/issues' } }), 'baz/qux')
  assert.equal(repoFromPackage({ homepage: 'https://example.com' }), null)
})

test('createChangelogClient 通过注入的 registryOf 与 fetchText 拉取发布说明并缓存仓库', async () => {
  let metaCalls = 0
  const client = createChangelogClient({
    registryOf: async () => 'https://registry.example',
    fetchText: async (url) => {
      if (url.startsWith('https://registry.example/')) {
        metaCalls += 1
        return JSON.stringify({ repository: 'https://github.com/demo/repo.git' })
      }
      if (url === 'https://github.com/demo/repo/releases.atom') return SAMPLE_ATOM
      return null
    },
  })
  const first = await client.fetch('demo-pkg', '1.5.2', '1.5.0')
  assert.equal(first.kind, 'releases')
  assert.equal(first.releases.length, 2)
  await client.fetch('demo-pkg', '1.5.1', '1.5.0')
  assert.equal(metaCalls, 1, '同一包的仓库地址应被缓存')
})

test('网络失败时返回 kind=none 而不抛错', async () => {
  const client = createChangelogClient({
    registryOf: async () => 'https://registry.example',
    fetchText: async () => { throw new Error('network down') },
  })
  const res = await client.fetch('demo-pkg', '1.5.2')
  assert.equal(res.kind, 'none')
  assert.deepEqual(res.releases, [])
})
