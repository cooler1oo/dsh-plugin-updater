/** 更新说明（releases.atom、区间筛选、网络兜底与前端 API 参数透传）的单元测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseReleases, pickReleases, repoFromPackage, createChangelogClient } from '../lib/test/infra/changelog.js'
import { fetchChangelog } from '../lib/test/client-api.js'

const SAMPLE_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.5.3</id>
    <title>v1.5.3</title>
    <content type="html">&lt;p&gt;未来版本&lt;/p&gt;</content>
  </entry>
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
  assert.equal(notes.length, 4)
  assert.equal(notes[1].tag, 'v1.5.2')
  assert.equal(notes[1].body, '修复 & 优化')
  assert.equal(notes[2].body, '新增功能 A')
})

test('pickReleases 只挑出 (from, to] 区间内的版本说明，排除 <=from 与 >to', () => {
  const notes = parseReleases(SAMPLE_ATOM)
  const picked = pickReleases(notes, '1.5.0', '1.5.2')
  assert.deepEqual(picked.map(n => n.tag), ['v1.5.2', 'v1.5.1'])
  // 支持带 v 前缀的版本号
  assert.deepEqual(pickReleases(notes, 'v1.5.1', 'v1.5.2').map(n => n.tag), ['v1.5.2'])
  // 同版本区间为空
  assert.deepEqual(pickReleases(notes, '1.5.2', '1.5.2'), [])
  // 缺少目标版本时返回空
  assert.deepEqual(pickReleases(notes, '1.5.0', ''), [])
  // 缺少 from 时返回 <=to 的版本
  assert.deepEqual(pickReleases(notes, undefined, '1.5.1').map(n => n.tag), ['v1.5.1', 'v1.5.0'])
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
  assert.deepEqual(first.releases.map(r => r.tag), ['v1.5.2', 'v1.5.1'])
  const second = await client.fetch('demo-pkg', '1.5.1', '1.5.0')
  assert.deepEqual(second.releases.map(r => r.tag), ['v1.5.1'])
  assert.equal(metaCalls, 1, '同一包的仓库地址应被缓存')
})

test('网络失败、无 GitHub 仓库、atom 为空或区间无命中时返回 kind=none 而不抛错', async () => {
  const errClient = createChangelogClient({
    registryOf: async () => 'https://registry.example',
    fetchText: async () => { throw new Error('network down') },
  })
  const resErr = await errClient.fetch('demo-pkg', '1.5.2', '1.5.0')
  assert.equal(resErr.kind, 'none')
  assert.deepEqual(resErr.releases, [])

  const noRepoClient = createChangelogClient({
    registryOf: async () => 'https://registry.example',
    fetchText: async () => JSON.stringify({ homepage: 'https://example.com' }),
  })
  const resNoRepo = await noRepoClient.fetch('demo-pkg', '1.5.2', '1.5.0')
  assert.equal(resNoRepo.kind, 'none')
  assert.deepEqual(resNoRepo.releases, [])

  const regFailClient = createChangelogClient({
    registryOf: async () => { throw new Error('registry read failed') },
  })
  const resRegFail = await regFailClient.fetch('demo-pkg', '1.5.2', '1.5.0')
  assert.equal(resRegFail.kind, 'none')
  assert.deepEqual(resRegFail.releases, [])
})

test('client/api fetchChangelog 在提供 from 时拼接 &from=...，为空时省略', async () => {
  const urls = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    return { ok: true, status: 200, json: async () => ({ kind: 'releases', releases: [] }) }
  }
  try {
    await fetchChangelog('@scope/pkg', '1.5.2', '1.5.0')
    await fetchChangelog('demo', '1.5.2')
    await fetchChangelog('demo', '1.5.2', '')
  } finally {
    globalThis.fetch = prevFetch
  }
  assert.equal(urls[0], '/plugins/dsh-plugin-updater/changelog?name=%40scope%2Fpkg&target=1.5.2&from=1.5.0')
  assert.equal(urls[1], '/plugins/dsh-plugin-updater/changelog?name=demo&target=1.5.2')
  assert.equal(urls[2], '/plugins/dsh-plugin-updater/changelog?name=demo&target=1.5.2')
})

test('repoInfoFromPackage 同时提取 owner/repo 与 monorepo directory', async () => {
  const { repoInfoFromPackage } = await import('../lib/test/infra/changelog.js')
  assert.deepEqual(
    repoInfoFromPackage({
      repository: {
        type: 'git',
        url: 'git+https://github.com/org/mono.git',
        directory: 'packages/plugin-a/',
      },
    }),
    { repo: 'org/mono', directory: 'packages/plugin-a' },
  )
  assert.deepEqual(
    repoInfoFromPackage({ homepage: 'https://github.com/foo/bar#readme' }),
    { repo: 'foo/bar' },
  )
  assert.equal(repoInfoFromPackage({ homepage: 'https://example.com' }), null)
})

test('4 级多源降级：Tier 1 github-release 命中时标注 source=github-release', async () => {
  const client = createChangelogClient({
    registryOf: async () => 'https://registry.npmjs.org',
    fetchText: async (url) => {
      if (url.startsWith('https://registry.npmjs.org/')) {
        return JSON.stringify({ repository: 'https://github.com/demo/repo.git' })
      }
      if (url === 'https://github.com/demo/repo/releases.atom') return SAMPLE_ATOM
      return null
    },
  })
  const res = await client.fetch('demo-pkg', '1.5.2', '1.5.0')
  assert.equal(res.kind, 'releases')
  assert.equal(res.source, 'github-release')
  assert.deepEqual(res.releases.map(r => r.tag), ['v1.5.2', 'v1.5.1'])
})

test('4 级多源降级：Tier 2 repo-changelog 支持 monorepo directory 优先与 jsDelivr 镜像兜底', async () => {
  const tried = []
  const md = `## 2.1.0 - 2026-11-23\n\n- monorepo 新功能\n`
  const client = createChangelogClient({
    registryOf: async () => 'https://registry.npmjs.org',
    fetchText: async (url) => {
      tried.push(url)
      if (url.startsWith('https://registry.npmjs.org/')) {
        return JSON.stringify({
          repository: { url: 'https://github.com/org/mono.git', directory: 'packages/my-plugin' },
        })
      }
      // releases.atom 与 raw.githubusercontent.com 均失败
      if (url === 'https://cdn.jsdelivr.net/gh/org/mono@HEAD/packages/my-plugin/CHANGELOG.md') {
        return md
      }
      return null
    },
  })
  const res = await client.fetch('my-plugin', '2.1.0', '2.0.0')
  assert.equal(res.kind, 'releases')
  assert.equal(res.source, 'repo-changelog')
  assert.deepEqual(res.releases.map(r => r.tag), ['2.1.0'])
  assert.ok(tried.includes('https://raw.githubusercontent.com/org/mono/HEAD/packages/my-plugin/CHANGELOG.md'))
  assert.ok(tried.includes('https://raw.githubusercontent.com/org/mono/HEAD/CHANGELOG.md'))
  assert.ok(tried.includes('https://cdn.jsdelivr.net/gh/org/mono@HEAD/packages/my-plugin/CHANGELOG.md'))
})

test('4 级多源降级：Tier 3 npm-cdn 在公共源启用（jsDelivr → unpkg），私有 registry 自动跳过', async () => {
  const md = `## 3.0.0\n\n- 来自 unpkg 的更新说明\n`
  const publicTried = []
  const publicClient = createChangelogClient({
    registryOf: async () => 'https://registry.npmmirror.com',
    fetchText: async (url) => {
      publicTried.push(url)
      if (url === 'https://unpkg.com/@scope/pkg@3.0.0/CHANGELOG.md') return md
      return null
    },
  })
  const pubRes = await publicClient.fetch('@scope/pkg', '3.0.0', '2.9.0')
  assert.equal(pubRes.kind, 'releases')
  assert.equal(pubRes.source, 'npm-cdn')
  assert.deepEqual(pubRes.releases.map(r => r.tag), ['3.0.0'])
  assert.ok(publicTried.includes('https://cdn.jsdelivr.net/npm/@scope/pkg@3.0.0/CHANGELOG.md'))
  assert.ok(publicTried.includes('https://unpkg.com/@scope/pkg@3.0.0/CHANGELOG.md'))

  const privateTried = []
  const privateClient = createChangelogClient({
    registryOf: async () => 'https://npm.company.internal',
    fetchText: async (url) => {
      privateTried.push(url)
      return null
    },
  })
  const privRes = await privateClient.fetch('@scope/pkg', '3.0.0', '2.9.0')
  assert.equal(privRes.kind, 'none')
  assert.ok(
    privateTried.every(u => !u.includes('cdn.jsdelivr.net/npm/') && !u.includes('unpkg.com/')),
    '私有 registry 不得请求公共 npm CDN',
  )
})

test('4 级多源降级：Tier 4 local-package 在网络/前三级失败时本地兜底，标注 source=local-package', async () => {
  const localMd = `## 1.4.0\n\n- 本地包内 CHANGELOG 说明\n`
  const client = createChangelogClient({
    registryOf: async () => { throw new Error('offline') },
    readLocalChangelog: async (pkg) => (pkg === 'local-only-pkg' ? localMd : null),
    installedVersionOf: async () => '1.4.0',
  })
  const res = await client.fetch('local-only-pkg', '1.4.0', '1.3.0')
  assert.equal(res.kind, 'releases')
  assert.equal(res.source, 'local-package')
  assert.deepEqual(res.releases.map(r => r.tag), ['1.4.0'])
  assert.ok(res.releases[0].body.includes('本地包内 CHANGELOG 说明'))
})

test('Tier 2 repo-changelog 使用短超时并发探测 raw 候选路径并保持 directory 优先级', async () => {
  const timeouts = []
  let active = 0
  let maxActive = 0
  const client = createChangelogClient({
    registryOf: async () => 'https://registry.npmjs.org',
    fetchText: async (url, timeoutMs) => {
      if (url.startsWith('https://registry.npmjs.org/')) {
        return JSON.stringify({
          repository: { url: 'https://github.com/org/mono.git', directory: 'packages/sub' },
        })
      }
      if (url.startsWith('https://raw.githubusercontent.com/')) {
        timeouts.push(timeoutMs)
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        active -= 1
        if (url.endsWith('/packages/sub/CHANGELOG.md')) return '## 1.1.0\n\n- 子包优先\n'
        if (url.endsWith('/CHANGELOG.md')) return '## 1.1.0\n\n- 根目录不应覆盖子包\n'
      }
      return null
    },
  })
  const res = await client.fetch('sub-pkg', '1.1.0', '1.0.0')
  assert.equal(res.kind, 'releases')
  assert.equal(res.source, 'repo-changelog')
  assert.ok(res.releases[0].body.includes('子包优先'))
  assert.ok(maxActive >= 2, '多候选路径应并发探测，避免串行超时放大')
  assert.ok(timeouts.length > 0 && timeouts.every(ms => ms <= 5000), 'repo-changelog 探测超时应收紧至 <= 5000ms')
})
