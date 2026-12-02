/** 审查修复与功能补全的回归测试：重启阶段推进、重启脚本、播报日期扫描、失败重装与自动回退、密钥脱敏。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { canTransition, verdict, restartProbe } from '../lib/test/deferred.js'
import { resume, createMemoryStore } from '../lib/test/restart-machine.js'
import { buildRelaunchCommand } from '../lib/test/host-actions.js'
import { mergeExemption } from '../lib/test/exemption.js'
import { updateOne } from '../lib/test/updater.js'
import { safePackageDir } from '../lib/test/pnpm-update.js'
import { successesOn } from '../lib/test/broadcast-scheduler.js'
import { writeBroadcast, listBroadcastDates, isValidBroadcastDate, readBroadcast } from '../lib/test/broadcast-file.js'
import { createRunUpdate } from '../lib/test/update-flow.js'
import { UpdaterState } from '../lib/test/state.js'
import { DEFAULT_CONFIG } from '../lib/test/config.js'
import { mountRoutes, MASKED_API_KEY, sanitizeConfig } from '../lib/test/routes.js'
import { formatLocalDateTime, formatLogLine, formatLocalDate, dayLabel } from '../lib/test/client-format.js'

test('#01: stopping 阶段在 bootId 变化后允许推进到 updating 并完成收敛', async () => {
  assert.equal(canTransition('stopping', 'updating'), true)
  const store = createMemoryStore()
  await store.save({
    phase: 'stopping',
    packageName: 'demo-pkg',
    target: '2.0.0',
    source: 'restart',
    since: '2026-12-01T00:00:00.000Z',
    bootBefore: 'boot-1',
    attempts: 0,
    updatedAt: '2026-12-01T00:00:00.000Z',
  })
  // bootId 未变时继续等待
  assert.equal(
    verdict(await store.load(), restartProbe('boot-1', false), { now: Date.now(), staleMs: Infinity }).kind,
    'wait',
  )
  // bootId 变化后推进更新并重新启用
  const calls = []
  const settled = await resume(store, {
    currentBoot: async () => 'boot-2',
    hasActiveSessions: async () => false,
    stopHost: async () => { calls.push('stop') },
    relaunchHost: async () => { calls.push('relaunch') },
    runUpdate: async (name) => { calls.push('update:' + name); return { ok: true } },
    enablePlugin: async (name) => { calls.push('enable:' + name); return { ok: true } },
  })
  assert.equal(settled.phase, 'converged')
  assert.deepEqual(calls, ['update:demo-pkg', 'enable:demo-pkg'])
  assert.equal(await store.load(), null)
})

test('#01: buildRelaunchCommand 使用完整路径并尊重 hideWindow 开关', () => {
  const hidden = buildRelaunchCommand('1234', 'C:\\Program Files\\DSH\\DeepSeek Harness.exe', true)
  assert.match(hidden, /taskkill\.exe \/PID 1234 \/T \/F/)
  assert.match(hidden, /-WindowStyle Hidden/)
  assert.match(hidden, /DeepSeek Harness\.exe/)

  const visible = buildRelaunchCommand('1234', 'C:\\DSH\\DeepSeek Harness.exe', false)
  assert.equal(visible.includes('-WindowStyle Hidden'), false)
})

test('#03: listBroadcastDates 扫描历史播报并按日期倒序排列，readBroadcast 拒绝路径穿越', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upd-bc-list-'))
  process.env.DSH_PLUGIN_DATA_DIR = dir
  writeBroadcast('2026年11月28日', '2026年11月28日-插件更新播报.md', '# 11.28')
  writeBroadcast('2026年12月1日', '2026年12月1日-插件更新播报（当日无更新内容）.md', '# 12.1')
  writeBroadcast('2026年11月30日', '2026年11月30日-插件更新播报.md', '# 11.30')

  assert.deepEqual(listBroadcastDates(), ['2026年12月1日', '2026年11月30日', '2026年11月28日'])
  assert.equal(isValidBroadcastDate('2026年12月1日'), true)
  assert.equal(isValidBroadcastDate('../2026年12月1日'), false)
  assert.equal(readBroadcast('../secret', 'x.md'), null)
})

test('#03: successesOn 按本地日期筛选且排除回退记录', () => {
  const localMorning = new Date(2026, 11, 1, 1, 30, 0).toISOString()
  const outcomes = [
    { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'succeeded', finishedAt: localMorning },
    { name: 'pkg-b', from: '1.1.0', to: '1.0.0', result: 'succeeded', note: '回退', finishedAt: localMorning },
    { name: 'pkg-c', from: '1.0.0', to: '1.1.0', result: 'failed', finishedAt: localMorning },
  ]
  const picked = successesOn(outcomes, '2026年12月1日')
  assert.equal(picked.length, 1)
  assert.equal(picked[0].name, 'pkg-a')
})

test('#05: updateOne 捕获 poll 抛错并返回结构化失败结果', async () => {
  const out = await updateOne(
    {
      start: async () => ({ operationId: 'op-1', state: 'running' }),
      poll: async () => { throw new Error('ECONNRESET') },
    },
    { name: 'demo', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null },
  )
  assert.equal(out.result, 'failed')
  assert.match(out.failure.message, /ECONNRESET/)
  assert.equal(out.failure.retryable, true)
})

test('#05: mergeExemption 精确比对完整版本号，不被子串误判', () => {
  const yaml = 'minimumReleaseAgeExclude:\n  - demo@1.2.10\n'
  const merged = mergeExemption(yaml, 'demo', '1.2.1')
  assert.equal(merged.changed, true)
  assert.match(merged.content, /demo@1\.2\.10 \|\| 1\.2\.1/)
  // 再次添加 1.2.1 应判为已存在
  assert.equal(mergeExemption(merged.content, 'demo', '1.2.1').changed, false)
})

test('#05/#08: safePackageDir 拒绝路径穿越包名', () => {
  assert.ok(safePackageDir('/tmp/profile', '@scope/pkg-a') !== null)
  assert.equal(safePackageDir('/tmp/profile', '../outside'), null)
})

test('#06/#08: update-flow 支持 reinstall 清理重装，并在失败损坏时触发 autoRollback', async () => {
  const state = new UpdaterState({ ...DEFAULT_CONFIG, autoRollback: true })
  state.setSnapshot({
    checkedAt: '2026-12-01T00:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-x', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }],
  })
  let reinstalled = false
  const historyList = []
  const runUpdate = createRunUpdate({
    state,
    market: {
      detect: async () => state.snapshot,
      update: async () => ({
        name: 'pkg-x', from: '1.0.0', to: '2.0.0', result: 'failed',
        finishedAt: '2026-12-01T00:00:01.000Z',
        failure: { code: 'NOT_INSTALLED', message: 'ENOTEMPTY' },
      }),
      operationState: async () => null,
      installedVersions: async () => ({}),
      waitReady: async () => true,
      rollback: async () => ({ ok: true }),
      isBroken: async () => false,
    },
    pnpm: {
      install: async () => ({ ok: true, detail: 'installed' }),
      reinstall: async () => { reinstalled = true; return { ok: true, detail: 'rebuilt' } },
    },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => null,
      readDependency: () => '1.0.0',
      hasPackage: () => true,
      restoreBundles: () => false,
      enablePlugin: async () => ({ ok: true }),
      disablePlugin: async () => ({ ok: true }),
      hostActions: () => { throw new Error('unused') },
    },
    history: {
      load: async () => historyList,
      append: async (e) => { historyList.unshift(e); return historyList },
      replace: async () => undefined,
    },
    deferred: {
      register: async () => null,
      drain: async () => null,
      drop: async () => undefined,
    },
    log: () => undefined,
  })
  const res = await runUpdate('pkg-x', 'manual')
  assert.equal(reinstalled, true)
  assert.equal(res.ok, true)

  // 再测 autoRollback：市场失败、直装失败且 isBroken=true 时触发自动回退
  state.setSnapshot({
    checkedAt: '2026-12-01T00:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-y', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }],
  })
  let rolledBackOp = null
  const runUpdate2 = createRunUpdate({
    state,
    market: {
      detect: async () => state.snapshot,
      update: async () => ({
        name: 'pkg-y', operationId: 'op-99', from: '1.0.0', to: '2.0.0', result: 'failed',
        finishedAt: '2026-12-01T00:00:02.000Z',
        failure: { code: 'UPDATE_FAILED', message: 'boom' },
      }),
      operationState: async () => null,
      installedVersions: async () => ({}),
      waitReady: async () => true,
      rollback: async (opId) => { rolledBackOp = opId; return { ok: true } },
      isBroken: async () => true,
    },
    pnpm: { install: async () => ({ ok: false, detail: 'fail' }) },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => null,
      readDependency: () => '1.0.0',
      hasPackage: () => true,
      restoreBundles: () => false,
      enablePlugin: async () => ({ ok: true }),
      disablePlugin: async () => ({ ok: true }),
      hostActions: () => { throw new Error('unused') },
    },
    history: {
      load: async () => historyList,
      append: async (e) => { historyList.unshift(e); return historyList },
      replace: async () => undefined,
    },
    deferred: {
      register: async () => null,
      drain: async () => null,
      drop: async () => undefined,
    },
    log: () => undefined,
  })
  const res2 = await runUpdate2('pkg-y', 'manual')
  assert.equal(rolledBackOp, 'op-99')
  assert.match(res2.note ?? '', /已自动回退/)
})

test('#08: routes 脱敏 API 密钥且回传占位符时不覆盖原密钥', async () => {
  assert.equal(sanitizeConfig({ ...DEFAULT_CONFIG, broadcastCustomApiKey: 'sk-secret' }).broadcastCustomApiKey, MASKED_API_KEY)
  const routes = new Map()
  const state = new UpdaterState({ ...DEFAULT_CONFIG, broadcastCustomApiKey: 'sk-real-key' })
  let lastPatched = null
  mountRoutes(
    { webServer: { port: 12345, register: (r) => { routes.set(r.path, r); return () => {} } } },
    state,
    {
      stores: { pending: { load: async () => null }, restart: { load: async () => null } },
      setConfig: (patch) => { lastPatched = patch },
    },
  )
  const req = {
    method: 'POST',
    url: '/plugins/dsh-plugin-updater/config',
    headers: { host: '127.0.0.1:12345' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ broadcastCustomApiKey: MASKED_API_KEY, autoUpdate: false }))
    },
  }
  const chunks = []
  const res = {
    status: 0, headersSent: false,
    writeHead(code) { this.status = code; this.headersSent = true },
    end(c) { if (c) chunks.push(String(c)) },
  }
  await routes.get('/plugins/dsh-plugin-updater/config').handler(req, res)
  assert.equal(res.status, 200)
  assert.equal('broadcastCustomApiKey' in lastPatched, false)
  assert.equal(JSON.parse(chunks.join('')).config.broadcastCustomApiKey, MASKED_API_KEY)
})

test('#09: 客户端时间格式化工具函数正常工作', () => {
  assert.equal(formatLocalDate('2026-12-01'), '2026年12月1日')
  assert.equal(formatLocalDate('2026年12月1日'), '2026年12月1日')
  assert.equal(formatLocalDateTime('not-a-date'), 'not-a-date')
  assert.match(formatLogLine('2026-12-01T00:00:00.000Z [info] ok'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[info\] ok$/)
  assert.equal(dayLabel('2026-12-01', new Date(2026, 11, 1, 12, 0, 0)), '今天')
})
