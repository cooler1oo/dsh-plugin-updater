/** 增量播报的测试：每次更新只写一条、占位让位、到点收尾不调模型。 */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBroadcastSync } from '../lib/test/broadcast-sync.js'
import { broadcastFileName } from '../lib/test/broadcast.js'
import { markAppended } from '../lib/test/broadcast-file.js'
import { broadcastDir, listAppended, writeBroadcast } from '../lib/test/broadcast-file.js'

const TODAY = '2026年12月2日'
const DATE_NOON = new Date(2026, 11, 2, 12, 0, 0)
const DATE_LATE = new Date(2026, 11, 2, 23, 30, 0)

const update = {
  name: 'dsh-plugin-wallpaper-engine', from: '1.4.3', to: '1.5.1',
  result: 'succeeded', note: '', trigger: 'auto', finishedAt: '2026-12-02T04:00:00.000Z',
  status: 'succeeded', installedVersion: '1.5.1',
}

/** 假模型：按提示词里的包名回一段播报。 */
const fakeLlm = {
  complete: async (prompt) => prompt.includes('dsh-unlag')
    ? '**unlag**：1.17.13 → 1.17.14\n\n改了什么。\n\n**对你的影响**：提示更清楚。'
    : '**wallpaper**：1.4.3 → 1.5.1\n\n改了什么。\n\n**对你的影响**：不再闪一下。',
}
/** 假 changelog：永远返回一条发布说明。 */
const fakeChangelog = { fetch: async () => ({ kind: 'releases', commits: [], releases: [{ tag: 'v1.5.1', title: '', body: '修好了侧栏颜色' }] }) }

let dir = ''
let logs = []
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'upd-sync-'))
  process.env.DSH_PLUGIN_DATA_DIR = dir
})
after(() => {
  delete process.env.DSH_PLUGIN_DATA_DIR
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  logs = []
  rmSync(broadcastDir(), { recursive: true, force: true })
})

function make(overrides = {}) {
  return createBroadcastSync({
    history: () => [update],
    today: () => TODAY,
    config: () => ({ broadcastTime: '23:10' }),
    llm: () => fakeLlm,
    modelLabel: () => '测试模型',
    changelog: fakeChangelog,
    log: (message) => logs.push(message),
    now: () => DATE_NOON,
    ...overrides,
  })
}

const file = (date = TODAY, hasUpdates = true) => join(broadcastDir(), '2026年12月', broadcastFileName(date, hasUpdates))

test('更新成功后立即追加一条，带上标题、版本变化与元信息', async () => {
  await make().sync()
  const body = readFileSync(file(), 'utf8')
  assert.match(body, /^# 2026年12月2日 · 插件更新播报/)
  assert.match(body, /\*\*wallpaper\*\*：1\.4\.3 → 1\.5\.1/)
  assert.doesNotMatch(body, /对你的影响/, '模型爱写的"对你的影响"段会被剔除')
  assert.match(body, /最后更新：2026年12月2日 12:00/)
  assert.match(body, /撰写模型：测试模型/)
  assert.deepEqual(listAppended(TODAY).map(item => item.to), ['1.5.1'])
  assert.match(logs[0], /播报已追加：dsh-plugin-wallpaper-engine 1\.4\.3 → 1\.5\.1/)
})

test('同一条更新不会被写第二遍，标题也只有一个', async () => {
  const sync = make()
  await sync.sync()
  const first = readFileSync(file(), 'utf8')
  await sync.sync()
  assert.equal(readFileSync(file(), 'utf8'), first)
  assert.equal((first.match(/# 2026年12月2日 · 插件更新播报/g) ?? []).length, 1)
})

test('还没生效（needsRestart）的更新先不写', async () => {
  await make({ history: () => [{ ...update, needsRestart: true }] }).sync()
  assert.equal(existsSync(file()), false)
  assert.deepEqual(listAppended(TODAY), [])
})

test('没有模型时不动手，也不报错', async () => {
  await make({ llm: () => null }).sync()
  assert.equal(existsSync(file()), false)
})

test('两条新更新先后追加，旧段落一字不动', async () => {
  const second = { ...update, name: 'dsh-unlag', from: '1.17.13', to: '1.17.14' }
  await make().sync()
  const afterFirst = readFileSync(file(), 'utf8')
  await make({ history: () => [second, update] }).sync()
  const body = readFileSync(file(), 'utf8')
  assert.equal((body.match(/\*\*wallpaper\*\*/g) ?? []).length, 1, '旧段落不该被重复写')
  assert.equal((body.match(/\*\*unlag\*\*/g) ?? []).length, 1)
  assert.ok(body.indexOf('**unlag**') > body.indexOf('**wallpaper**'), '新段落接在后面')
  assert.ok(body.startsWith(afterFirst.split('\n---\n')[0].trim()), '旧正文原样保留在开头')
})

test('到点写过的「当日无更新」占位会让位给真正的播报', async () => {
  writeBroadcast(TODAY, broadcastFileName(TODAY, false), '# 2026年12月2日 · 插件更新播报\n\n当日无插件更新。\n')
  assert.equal(existsSync(file(TODAY, false)), true)
  await make().sync()
  assert.equal(existsSync(file(TODAY, false)), false)
  assert.match(readFileSync(file(), 'utf8'), /\*\*wallpaper\*\*/)
})

test('模型失败时记日志、不写文件，10 分钟内不重复撞同一个模型', async () => {
  let calls = 0
  const bad = { complete: async () => { calls += 1; throw new Error('模型返回空内容') } }
  const sync = make({ llm: () => bad })
  await sync.sync()
  assert.match(logs[0], /播报追加失败（dsh-plugin-wallpaper-engine）：模型返回空内容，稍后重试/)
  assert.equal(existsSync(file()), false)
  await sync.sync()
  assert.equal(calls, 1, '10 分钟内不应再试一次')
})

test('旧版"没拿到说明"的段落，拿到真实说明后整段重写，不留重复', async () => {
  const legacy = [
    '# 2026年12月2日 · 插件更新播报',
    '',
    '## dsh-plugin-wallpaper-engine：1.4.3 → 1.5.1',
    '',
    '本次为版本更新，未获取到具体改动说明。',
    '',
    '**对你的影响：** 没有可确认的变化。',
    '',
    '---',
    '',
    '旧元信息',
  ].join('\n')
  writeBroadcast(TODAY, broadcastFileName(TODAY, true), legacy)
  markAppended(TODAY, update.name, update.to)
  const llm = { complete: async () => '## dsh-plugin-wallpaper-engine：1.4.3 → 1.5.1\n\n修好了深色主题启动时的侧栏文字。\n\n**对你的影响**：启动时不再闪黑字。' }
  await make({ llm: () => llm }).sync()
  const body = readFileSync(file(), 'utf8')
  assert.equal((body.match(/dsh-plugin-wallpaper-engine：/g) ?? []).length, 1)
  assert.equal(body.includes('未获取到具体改动说明'), false)
  assert.match(body, /修好了深色主题启动时的侧栏文字/)
  assert.doesNotMatch(body, /对你的影响/, '重写后不再带"对你的影响"段')
  assert.match(logs.join('\n'), /播报已重写：dsh-plugin-wallpaper-engine/)
})

test('旧段落但拿不到新说明时不重写，也不调用模型', async () => {
  const legacy = '# 2026年12月2日 · 插件更新播报\n\n## dsh-plugin-wallpaper-engine：1.4.3 → 1.5.1\n\n本次为版本更新，未获取到具体改动说明。\n'
  writeBroadcast(TODAY, broadcastFileName(TODAY, true), legacy)
  markAppended(TODAY, update.name, update.to)
  let calls = 0
  const llm = { complete: async () => { calls += 1; return '不该被调用' } }
  const empty = { fetch: async () => ({ kind: 'none', commits: [], releases: [] }) }
  await make({ llm: () => llm, changelog: empty }).sync()
  assert.equal(readFileSync(file(), 'utf8'), legacy)
  assert.equal(calls, 0)
})

test('到点前不写占位；到点且当天没有播报时写「当日无更新」，不调用模型', () => {
  let called = 0
  make({ llm: () => { called += 1; return fakeLlm } }).closeDay()
  assert.equal(existsSync(file(TODAY, false)), false)

  make({ now: () => DATE_LATE, llm: () => { called += 1; return fakeLlm } }).closeDay()
  const body = readFileSync(file(TODAY, false), 'utf8')
  assert.match(body, /当日无插件更新/)
  assert.equal(called, 0, '占位不应调用模型')
  assert.match(logs.join('\n'), /今天没有插件更新，已写入当日播报/)
})

test('当天已经有播报时，到点不再写占位', async () => {
  await make().sync()
  make({ now: () => DATE_LATE }).closeDay()
  assert.equal(existsSync(file(TODAY, false)), false)
})
