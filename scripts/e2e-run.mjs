/**
 * 自动化端到端 E2E 验证脚本：
 * 拉起真实的 scripts/e2e-host.mjs HTTP 服务，走完完整用户旅程并断言每一步结果（21/21 场景）。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const { filterHistoryEntries, buildHistoryMarkdown } = await import('../lib/test/shared/history-export.js')
const { computePluginStability } = await import('../lib/test/shared/stability.js')
const { buildDiagnosticsMarkdown } = await import('../lib/test/shared/diagnostics-export.js')
const { ALERT_STORAGE_KEY, summarizeAlerts, findUnresolvedFailures } = await import('../lib/test/shared/alerts.js')
const { createAlertBridge } = await import('../lib/test/client/alert-bridge.js')

const hostScript = fileURLToPath(new URL('./e2e-host.mjs', import.meta.url))
const child = spawn(process.execPath, [hostScript], { stdio: ['ignore', 'pipe', 'pipe'] })

const baseUrl = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('E2E host 启动超时')), 15_000)
  let buf = ''
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    const m = /E2E host: (http:\/\/127\.0\.0\.1:\d+)\//.exec(buf)
    if (m) { clearTimeout(timer); resolve(m[1]) }
  })
  child.stderr.on('data', (chunk) => { buf += chunk.toString() })
  child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`E2E host 提前退出 (${code}): ${buf}`)) })
})

const req = async (path, init = {}) => {
  const res = await fetch(`${baseUrl}${path}`, init)
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-json */ }
  return { status: res.status, json, text }
}

try {
  // 1. 跨源安全校验 (403) + 初始状态含 3 个待更新插件（pkg-a、pkg-b、pkg-c）
  const badOrigin = await req('/plugins/dsh-plugin-updater/status', { headers: { origin: 'https://evil.example' } })
  assert.equal(badOrigin.status, 403, '外部 Origin 必须返回 403')

  const st0 = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(st0.status, 200)
  assert.deepEqual(
    st0.json.snapshot.items.map((item) => item.name),
    ['pkg-a', 'pkg-b', 'pkg-c'],
    '初始状态应包含 3 个待更新插件',
  )

  // 2. 配置校验：合法修改生效，非法值保留当前值
  const cfg1 = await req('/plugins/dsh-plugin-updater/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ checkIntervalSeconds: 45, activeWindow: '09:00-21:00' }),
  })
  assert.equal(cfg1.status, 200)
  assert.equal(cfg1.json.config.checkIntervalSeconds, 45)
  assert.equal(cfg1.json.config.activeWindow, '09:00-21:00')

  const cfgBad = await req('/plugins/dsh-plugin-updater/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ activeWindow: 'not-a-window', checkIntervalSeconds: 'oops' }),
  })
  assert.equal(cfgBad.status, 200)
  assert.equal(cfgBad.json.config.checkIntervalSeconds, 45)
  assert.equal(cfgBad.json.config.activeWindow, '09:00-21:00')

  // 3. 手动「全部更新」依次装完 3 个插件，中途不重启、装完也不自动重启
  const updAll = await req('/plugins/dsh-plugin-updater/update-all', { method: 'POST' })
  assert.equal(updAll.status, 200)
  assert.equal(updAll.json.ok, true)
  assert.equal(updAll.json.done, 3)

  const e2e1 = await req('/e2e/state')
  assert.deepEqual(e2e1.json.installed, { 'pkg-a': '1.1.0', 'pkg-b': '1.1.0', 'pkg-c': '1.1.0' })
  assert.equal(e2e1.json.boot, 'boot-A', '手动全部更新结束后不得自动重启')
  assert.equal(e2e1.json.events.includes('stop'), false)
  assert.equal(e2e1.json.events.includes('relaunch'), false)

  const stPending = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stPending.status, 200)
  assert.equal(stPending.json.restart?.phase, 'pending')
  assert.equal(stPending.json.restart?.mode, 'manual')
  assert.deepEqual(
    stPending.json.restart?.items.map((item) => item.packageName),
    ['pkg-a', 'pkg-b', 'pkg-c'],
    '待重启清单应包含全部 3 个插件',
  )

  // 4. 后台 /e2e/tick 巡查不会替手动待办擅自重启
  const tickBeforeRestart = await req('/e2e/tick')
  assert.equal(tickBeforeRestart.status, 200)
  const e2eAfterTick = await req('/e2e/state')
  assert.equal(e2eAfterTick.json.boot, 'boot-A', '后台巡查不得替 manual 待办擅自重启')
  assert.equal(e2eAfterTick.json.events.includes('stop'), false)
  assert.equal(e2eAfterTick.json.store?.phase, 'pending')
  assert.equal(e2eAfterTick.json.store?.mode, 'manual')

  // 5. 开启活跃会话后点击一键重启 -> 立即触发 stop -> relaunch -> boot-B
  const sessRes = await req('/e2e/sessions?active=1')
  assert.equal(sessRes.status, 200)
  assert.equal(sessRes.json.sessions, true)

  const restartRes = await req('/plugins/dsh-plugin-updater/restart', { method: 'POST' })
  assert.equal(restartRes.status, 200)
  assert.equal(restartRes.json.ok, true)

  const e2e2 = await req('/e2e/state')
  assert.equal(e2e2.json.boot, 'boot-B', '一键重启应立即进入 boot-B')
  const stopIdx = e2e2.json.events.indexOf('stop')
  const relaunchIdx = e2e2.json.events.indexOf('relaunch')
  assert.ok(stopIdx >= 0 && relaunchIdx > stopIdx, '应按 stop -> relaunch 顺序触发重启')
  assert.equal(e2e2.json.store?.phase, 'relaunching')

  // 6. 新进程首轮 /e2e/tick -> 重启续做无条件收敛，3 个插件全部 enable、待办清空、磁盘历史全部改口「已生效」
  const tickAfterRestart = await req('/e2e/tick')
  assert.equal(tickAfterRestart.status, 200)
  const e2e3 = await req('/e2e/state')
  assert.equal(e2e3.json.store, null, '重启续做完成后应清空待办')
  for (const name of ['pkg-a', 'pkg-b', 'pkg-c']) {
    assert.ok(e2e3.json.events.includes(`enable:${name}`), `重启续做应重新启用 ${name}`)
  }
  assert.equal(e2e3.json.history.length, 3)
  for (const entry of e2e3.json.history) {
    assert.match(entry.note, /已生效/, `磁盘历史 ${entry.name} 应改口为「已生效」`)
    assert.equal(entry.needsRestart, false)
  }

  const stAfter = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAfter.json.restart, null)
  for (const entry of stAfter.json.history) {
    assert.match(entry.note, /已生效/)
  }

  // 7. GET /changelog?name=pkg-a&target=1.1.0&from=1.0.0 返回带 releases 的响应
  const cl = await req('/plugins/dsh-plugin-updater/changelog?name=pkg-a&target=1.1.0&from=1.0.0')
  assert.equal(cl.status, 200)
  assert.equal(cl.json.kind, 'releases')
  assert.ok(Array.isArray(cl.json.releases) && cl.json.releases.length >= 1, 'changelog 应返回非空 releases')
  assert.equal(cl.json.releases[0].tag, 'v1.1.0')
  assert.match(cl.json.releases[0].title, /pkg-a/)
  assert.match(cl.json.releases[0].body, /1\.0\.0/)
  assert.match(cl.json.releases[0].body, /1\.1\.0/)

  // 8. 查询 pkg-a 可回退版本并执行手动直装回退到 1.0.0 + 测试 POST /restart-dismiss 清除待办
  const opts = await req('/plugins/dsh-plugin-updater/rollback-versions?name=pkg-a')
  assert.equal(opts.status, 200)
  assert.equal(opts.json.options.length, 1)
  assert.equal(opts.json.options[0].version, '1.0.0')

  const rb = await req('/plugins/dsh-plugin-updater/rollback', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
  })
  assert.equal(rb.status, 200)
  assert.equal(rb.json.ok, true)
  assert.match(rb.json.message, /重启 DSH 后生效/)

  const e2e4 = await req('/e2e/state')
  assert.equal(e2e4.json.installed['pkg-a'], '1.0.0')
  assert.equal(e2e4.json.history.length, 4)
  assert.equal(e2e4.json.history[0].name, 'pkg-a')
  assert.equal(e2e4.json.history[0].to, '1.0.0')
  assert.equal(e2e4.json.history[0].note, '回退，重启 DSH 后生效')
  assert.equal(e2e4.json.history[0].status, 'restart-required')
  const origPkgA = e2e4.json.history.find((h) => h.name === 'pkg-a' && h.to === '1.1.0')
  assert.ok(origPkgA !== undefined && origPkgA.rolledBackAt !== undefined, '原记录应打标 rolledBackAt')
  assert.equal(origPkgA.rolledBackTo, '1.0.0')

  const stAfterRb = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAfterRb.json.restart?.phase, 'pending')
  assert.equal(stAfterRb.json.restart?.mode, 'manual')
  assert.ok(
    stAfterRb.json.restart?.items.some((item) => item.packageName === 'pkg-a' && item.target === '1.0.0'),
    '顶部待重启卡片应包含回退项 pkg-a@1.0.0',
  )

  const dismissRes = await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })
  assert.equal(dismissRes.status, 200)
  assert.equal(dismissRes.json.ok, true)

  const stDismissed = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stDismissed.json.restart, null, 'restart-dismiss 后待办应被清除')
  const e2e5 = await req('/e2e/state')
  assert.equal(e2e5.json.store, null)

  // 9. /client.js 返回 200 且包含 dsh-plugin-updater
  const clientRes = await req('/client.js')
  assert.equal(clientRes.status, 200)
  assert.match(clientRes.text, /dsh-plugin-updater/)

  // 10. 自动更新遇活跃会话等待：发布同主版本新版本 pkg-a@1.2.0 并开启自动更新，有活跃会话时 tick 装完后停在 pending(auto)，不触发 stop
  const pubRes = await req('/e2e/publish?name=pkg-a&target=1.2.0')
  assert.equal(pubRes.status, 200)

  const sessActive = await req('/e2e/sessions?active=1')
  assert.equal(sessActive.status, 200)
  assert.equal(sessActive.json.sessions, true)

  const cfgAuto = await req('/plugins/dsh-plugin-updater/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      autoUpdate: true,
      allowRestart: true,
      restartWhenIdleOnly: true,
      activeWindow: '00:00-23:59',
    }),
  })
  assert.equal(cfgAuto.status, 200)
  assert.equal(cfgAuto.json.config.autoUpdate, true)

  const beforeAutoTick = await req('/e2e/state')
  const stopCountBefore = beforeAutoTick.json.events.filter((e) => e === 'stop').length
  const bootBeforeAuto = beforeAutoTick.json.boot

  const autoTick = await req('/e2e/tick')
  assert.equal(autoTick.status, 200)

  const afterAutoTick = await req('/e2e/state')
  const stopCountAfter = afterAutoTick.json.events.filter((e) => e === 'stop').length
  assert.equal(afterAutoTick.json.installed['pkg-a'], '1.2.0', '自动更新应将 pkg-a 更新至 1.2.0')
  assert.equal(afterAutoTick.json.store?.phase, 'pending', '有活跃会话时自动模式待办应停在 pending')
  assert.equal(afterAutoTick.json.store?.mode, 'auto', '自动更新登记的待办模式应为 auto')
  assert.equal(stopCountAfter, stopCountBefore, '有活跃会话时不得触发 stop')
  assert.equal(afterAutoTick.json.boot, bootBeforeAuto, '有活跃会话时不得重启进程')

  const stAutoWait = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAutoWait.status, 200)
  assert.equal(stAutoWait.json.restart?.phase, 'pending')
  assert.equal(stAutoWait.json.restart?.mode, 'auto')

  // 清理场景 10 遗留的待重启待办，进入 M1 端到端验证场景
  const dismiss10 = await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })
  assert.equal(dismiss10.status, 200)
  assert.equal(dismiss10.json.ok, true)

  // 11. 历史记录超 200 条不截断（#57）：真实写入超过 200 条保留期内的历史记录，GET /history 与 GET /status 均完整保留
  const histBeforeSeed = await req('/plugins/dsh-plugin-updater/history')
  assert.equal(histBeforeSeed.status, 200)
  const seedCount = 210
  const seedRes = await req(`/e2e/seed-history?count=${seedCount}`)
  assert.equal(seedRes.status, 200)
  const expectedHistCount = histBeforeSeed.json.entries.length + seedCount
  assert.ok(expectedHistCount > 200, '预期历史条数必须大于 200')
  assert.equal(seedRes.json.total, expectedHistCount, '仓库追加后不得在 200 条处截断')

  const histAfterSeed = await req('/plugins/dsh-plugin-updater/history')
  assert.equal(histAfterSeed.status, 200)
  assert.equal(histAfterSeed.json.entries.length, expectedHistCount, 'GET /history 应完整保留超过 200 条记录')

  const stAfterSeed = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAfterSeed.status, 200)
  assert.equal(stAfterSeed.json.history.length, expectedHistCount, 'GET /status 应完整保留超过 200 条记录')

  // 12. 插件更新策略全链路（#58）：manualOnly + skipVersion 生效、批量与自动跳过不写刷屏历史、单条手动可更新并自动清 skipVersion、支持 reset
  await req('/e2e/publish?name=pkg-a&target=1.3.0')
  await req('/e2e/publish?name=pkg-b&target=1.2.0')
  await req('/e2e/publish?name=pkg-c&target=1.2.0')

  const polManual = await req('/plugins/dsh-plugin-updater/policy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-a', manualOnly: true }),
  })
  assert.equal(polManual.status, 200)
  assert.equal(polManual.json.ok, true)
  assert.equal(polManual.json.policies['pkg-a']?.manualOnly, true)

  const polSkip = await req('/plugins/dsh-plugin-updater/policy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-b', skipVersion: '1.2.0' }),
  })
  assert.equal(polSkip.status, 200)
  assert.equal(polSkip.json.ok, true)
  assert.equal(polSkip.json.policies['pkg-b']?.skipVersion, '1.2.0')

  const stWithPolicy = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stWithPolicy.status, 200)
  assert.equal(stWithPolicy.json.policies['pkg-a']?.manualOnly, true, 'GET /status 应透出 manualOnly 策略')
  assert.equal(stWithPolicy.json.policies['pkg-b']?.skipVersion, '1.2.0', 'GET /status 应透出 skipVersion 策略')

  // 12a. POST /update-all 仅更新未受限的 pkg-c，跳过 pkg-a 与 pkg-b 且不写刷屏跳过历史
  const histBeforePolicyBatch = (await req('/plugins/dsh-plugin-updater/history')).json.entries.length
  const updAllPolicy = await req('/plugins/dsh-plugin-updater/update-all', { method: 'POST' })
  assert.equal(updAllPolicy.status, 200)
  assert.equal(updAllPolicy.json.ok, true)
  assert.equal(updAllPolicy.json.done, 1, 'update-all 应跳过 manualOnly 与 skipVersion，仅更新 pkg-c')

  const e2eAfterPolicyBatch = await req('/e2e/state')
  assert.equal(e2eAfterPolicyBatch.json.installed['pkg-c'], '1.2.0')
  assert.equal(e2eAfterPolicyBatch.json.installed['pkg-a'], '1.2.0', 'manualOnly 的 pkg-a 不应被 update-all 更新')
  assert.equal(e2eAfterPolicyBatch.json.installed['pkg-b'], '1.1.0', 'skipVersion 命中的 pkg-b 不应被 update-all 更新')
  assert.equal(
    e2eAfterPolicyBatch.json.history.length,
    histBeforePolicyBatch + 1,
    '被策略跳过的插件不得写入刷屏跳过历史',
  )

  await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })

  // 12b. /e2e/tick 同样跳过受限插件且不写刷屏跳过历史
  const histBeforePolicyTick = (await req('/plugins/dsh-plugin-updater/history')).json.entries.length
  const policyTick = await req('/e2e/tick')
  assert.equal(policyTick.status, 200)
  const e2eAfterPolicyTick = await req('/e2e/state')
  assert.equal(e2eAfterPolicyTick.json.installed['pkg-a'], '1.2.0', '自动巡查应跳过 manualOnly 插件')
  assert.equal(e2eAfterPolicyTick.json.installed['pkg-b'], '1.1.0', '自动巡查应跳过 skipVersion 插件')
  assert.equal(
    e2eAfterPolicyTick.json.history.length,
    histBeforePolicyTick,
    '自动巡查跳过受限插件时不得写入刷屏跳过历史',
  )

  // 12c. 单独 POST /update 可手动更新被 skipVersion 跳过的 pkg-b，且装上后自动清除 skipVersion
  const manualSkipUpd = await req('/plugins/dsh-plugin-updater/update', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-b' }),
  })
  assert.equal(manualSkipUpd.status, 200)
  assert.equal(manualSkipUpd.json.ok, true)

  const stAfterManualSkip = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAfterManualSkip.json.policies['pkg-b'], undefined, '手动装上 skipVersion 后应自动清除该策略')
  const e2eAfterManualSkip = await req('/e2e/state')
  assert.equal(e2eAfterManualSkip.json.installed['pkg-b'], '1.2.0')

  // 12d. reset 恢复默认，清除 pkg-a 的 manualOnly
  const polReset = await req('/plugins/dsh-plugin-updater/policy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-a', reset: true }),
  })
  assert.equal(polReset.status, 200)
  assert.equal(polReset.json.ok, true)
  assert.equal(polReset.json.policies['pkg-a'], undefined, 'reset 后应清除 pkg-a 的策略')

  await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })

  // 13. 大版本护栏全链路（#59）：发布 1.2.0 -> 2.0.0，批量与自动拦截不写历史，单条未确认返回 requiresMajorConfirm，确认后成功更新并自动清理 approvedMajorVersion
  const pubMajor = await req('/e2e/publish?name=pkg-a&target=2.0.0')
  assert.equal(pubMajor.status, 200)

  const histBeforeMajor = (await req('/plugins/dsh-plugin-updater/history')).json.entries.length

  // 13a. POST /update-all 默认拦截跨大版本，不写刷屏历史
  const updAllMajor = await req('/plugins/dsh-plugin-updater/update-all', { method: 'POST' })
  assert.equal(updAllMajor.status, 200)
  assert.equal(updAllMajor.json.done, 0, 'update-all 必须默认拦截跨大版本升级')
  const e2eAfterMajorAll = await req('/e2e/state')
  assert.equal(e2eAfterMajorAll.json.installed['pkg-a'], '1.2.0')
  assert.equal(e2eAfterMajorAll.json.history.length, histBeforeMajor, '大版本护栏拦截不得写入刷屏历史')

  // 13b. /e2e/tick 默认拦截跨大版本，不写刷屏历史
  const tickMajor = await req('/e2e/tick')
  assert.equal(tickMajor.status, 200)
  const e2eAfterMajorTick = await req('/e2e/state')
  assert.equal(e2eAfterMajorTick.json.installed['pkg-a'], '1.2.0')
  assert.equal(e2eAfterMajorTick.json.history.length, histBeforeMajor, '自动巡查拦截大版本不得写入刷屏历史')

  // 13c. POST /update 不带 confirmMajor 时返回 requiresMajorConfirm: true
  const majorUnconfirmed = await req('/plugins/dsh-plugin-updater/update', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-a' }),
  })
  assert.equal(majorUnconfirmed.status, 200)
  assert.equal(majorUnconfirmed.json.ok, false)
  assert.equal(majorUnconfirmed.json.requiresMajorConfirm, true, '未带 confirmMajor 时必须返回 requiresMajorConfirm: true')
  const e2eAfterUnconfirmed = await req('/e2e/state')
  assert.equal(e2eAfterUnconfirmed.json.installed['pkg-a'], '1.2.0')
  assert.equal(e2eAfterUnconfirmed.json.history.length, histBeforeMajor)

  // 13d. POST /update 带 confirmMajor: true 后成功更新，且装上后自动清理 approvedMajorVersion
  const majorConfirmed = await req('/plugins/dsh-plugin-updater/update', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-a', confirmMajor: true }),
  })
  assert.equal(majorConfirmed.status, 200)
  assert.equal(majorConfirmed.json.ok, true)

  const e2eAfterConfirmed = await req('/e2e/state')
  assert.equal(e2eAfterConfirmed.json.installed['pkg-a'], '2.0.0', '带 confirmMajor: true 后应成功更新至 2.0.0')
  assert.equal(
    e2eAfterConfirmed.json.policies['pkg-a']?.approvedMajorVersion,
    undefined,
    '跨大版本装上后应自动清理 approvedMajorVersion',
  )
  assert.equal(e2eAfterConfirmed.json.history.length, histBeforeMajor + 1)
  assert.equal(e2eAfterConfirmed.json.history[0].name, 'pkg-a')
  assert.equal(e2eAfterConfirmed.json.history[0].from, '1.2.0')
  assert.equal(e2eAfterConfirmed.json.history[0].to, '2.0.0')

  const stAfterConfirmed = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAfterConfirmed.status, 200)
  assert.equal(stAfterConfirmed.json.policies['pkg-a'], undefined, 'GET /status 中不应残留已清理的 approvedMajorVersion')

  await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })

  // 14. M2-1 多源更新说明（#63）：验证 github-release / repo-changelog / npm-cdn / local-package 四级来源标注、(from, to] 区间过滤与 Markdown 解析
  const clGithub = await req('/plugins/dsh-plugin-updater/changelog?name=pkg-a&target=1.1.0&from=1.0.0')
  assert.equal(clGithub.status, 200)
  assert.equal(clGithub.json.kind, 'releases')
  assert.equal(clGithub.json.source, 'github-release', 'pkg-a 应命中 Tier 1 github-release')
  assert.deepEqual(
    clGithub.json.releases.map((r) => r.tag),
    ['v1.1.0'],
    'pkg-a (1.0.0, 1.1.0] 应仅包含 v1.1.0，排除 v1.0.0 与 v1.2.0',
  )

  const clRepo = await req('/plugins/dsh-plugin-updater/changelog?name=pkg-b&target=1.2.0&from=1.0.0')
  assert.equal(clRepo.status, 200)
  assert.equal(clRepo.json.kind, 'releases')
  assert.equal(clRepo.json.source, 'repo-changelog', 'pkg-b 应降级命中 Tier 2 repo-changelog')
  assert.deepEqual(
    clRepo.json.releases.map((r) => r.tag),
    ['1.2.0', '1.1.0'],
    'pkg-b Markdown 解析与 (1.0.0, 1.2.0] 区间过滤应排除 Unreleased 与 1.0.0',
  )
  assert.match(clRepo.json.releases[0].body, /仓库 CHANGELOG 多源兜底/)

  const clNpmCdn = await req('/plugins/dsh-plugin-updater/changelog?name=pkg-npm-cdn&target=1.2.0&from=1.1.0')
  assert.equal(clNpmCdn.status, 200)
  assert.equal(clNpmCdn.json.kind, 'releases')
  assert.equal(clNpmCdn.json.source, 'npm-cdn', 'pkg-npm-cdn 无 GitHub 仓库时应降级命中 Tier 3 npm-cdn')
  assert.deepEqual(
    clNpmCdn.json.releases.map((r) => r.tag),
    ['1.2.0'],
    'pkg-npm-cdn (1.1.0, 1.2.0] 区间过滤应仅包含 1.2.0',
  )
  assert.match(clNpmCdn.json.releases[0].body, /npm CDN 兜底新增变更说明/)

  const clLocal = await req('/plugins/dsh-plugin-updater/changelog?name=pkg-c&target=1.2.0&from=1.0.0')
  assert.equal(clLocal.status, 200)
  assert.equal(clLocal.json.kind, 'releases')
  assert.equal(clLocal.json.source, 'local-package', 'pkg-c 应降级命中 Tier 4 local-package')
  assert.deepEqual(
    clLocal.json.releases.map((r) => r.tag),
    ['1.2.0', '1.1.0'],
    'pkg-c 本地包 CHANGELOG 解析与 (1.0.0, 1.2.0] 区间过滤应准确',
  )
  assert.match(clLocal.json.releases[0].body, /离线说明解析/)

  // 15. M2-3 稳定性画像与忽略时间戳持久化（#65）：造 3 次失败触发低稳定性、POST /policy 写入与校验、忽略不阻断批量更新、新失败后自动复现
  const sensitiveFailNote = '安装失败：无法访问 C:\\Users\\Alice\\AppData\\Local\\dsh\\plugins\\pkg-c'
  const seedFail3 = await req(
    `/e2e/seed-history?name=pkg-c&count=3&result=failed&trigger=auto&note=${encodeURIComponent(sensitiveFailNote)}`,
  )
  assert.equal(seedFail3.status, 200)

  const stBeforeDismiss = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stBeforeDismiss.status, 200)
  const stabBefore = computePluginStability(stBeforeDismiss.json.history, stBeforeDismiss.json.policies)
  const pkgCBefore = stabBefore.find((item) => item.name === 'pkg-c')
  assert.ok(pkgCBefore !== undefined, '稳定性画像应包含 pkg-c')
  assert.ok(pkgCBefore.failedCount >= 3, 'pkg-c 失败次数应至少为 3')
  assert.equal(pkgCBefore.isLowStability, true, 'pkg-c 应触发低稳定性阈值')
  assert.equal(pkgCBefore.suggestionVisible, true, '忽略前应展示低稳定性建议')
  assert.ok(typeof pkgCBefore.lastIncidentAt === 'string' && pkgCBefore.lastIncidentAt !== '')

  // 15a. 非法时间戳返回 400
  const badDismiss = await req('/plugins/dsh-plugin-updater/policy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-c', stabilityDismissedAt: 'not-a-timestamp' }),
  })
  assert.equal(badDismiss.status, 400, '非法 stabilityDismissedAt 必须返回 400')

  // 15b. 合法写入 stabilityDismissedAt 并在 GET /status 透出，忽略建议生效
  const dismissStab = await req('/plugins/dsh-plugin-updater/policy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg-c', stabilityDismissedAt: pkgCBefore.lastIncidentAt }),
  })
  assert.equal(dismissStab.status, 200)
  assert.equal(dismissStab.json.ok, true)
  assert.equal(dismissStab.json.policies['pkg-c']?.stabilityDismissedAt, pkgCBefore.lastIncidentAt)

  const stAfterDismiss = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAfterDismiss.status, 200)
  assert.equal(
    stAfterDismiss.json.policies['pkg-c']?.stabilityDismissedAt,
    pkgCBefore.lastIncidentAt,
    'GET /status 应透出 stabilityDismissedAt',
  )
  const stabDismissed = computePluginStability(stAfterDismiss.json.history, stAfterDismiss.json.policies)
  const pkgCDismissed = stabDismissed.find((item) => item.name === 'pkg-c')
  assert.equal(pkgCDismissed?.isLowStability, true)
  assert.equal(pkgCDismissed?.suggestionVisible, false, '写入忽略时间戳后建议应被抑制')

  // 15c. stabilityDismissedAt 不影响批量更新门控
  await req('/e2e/publish?name=pkg-c&target=1.3.0')
  const updAllWithDismiss = await req('/plugins/dsh-plugin-updater/update-all', { method: 'POST' })
  assert.equal(updAllWithDismiss.status, 200)
  assert.equal(updAllWithDismiss.json.ok, true)
  assert.equal(updAllWithDismiss.json.done, 1, '仅有 stabilityDismissedAt 不得阻塞 update-all 批量更新')
  const e2eAfterDismissBatch = await req('/e2e/state')
  assert.equal(e2eAfterDismissBatch.json.installed['pkg-c'], '1.3.0')
  assert.equal(
    e2eAfterDismissBatch.json.policies['pkg-c']?.stabilityDismissedAt,
    pkgCBefore.lastIncidentAt,
    '更新成功后应保留 stabilityDismissedAt',
  )
  await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })

  // 15d. 新增一次更晚的失败后，建议自动重新浮现
  await new Promise((resolve) => setTimeout(resolve, 25))
  const seedFailNew = await req(
    `/e2e/seed-history?name=pkg-c&count=1&result=failed&trigger=manual&note=${encodeURIComponent(sensitiveFailNote)}`,
  )
  assert.equal(seedFailNew.status, 200)

  const stReappear = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stReappear.status, 200)
  const stabReappear = computePluginStability(stReappear.json.history, stReappear.json.policies)
  const pkgCReappear = stabReappear.find((item) => item.name === 'pkg-c')
  assert.ok(pkgCReappear !== undefined && pkgCReappear.failedCount >= 4)
  assert.equal(pkgCReappear.suggestionVisible, true, '新增失败晚于忽略时间后，低稳定性建议应自动重新浮现')

  // 16. M2-2 / M2-3 筛选与 <USER> 脱敏导出（#64 & #65）：基于 live host 真实 status 与 logs 验证筛选准确性、Markdown 完整结构与零用户名泄露
  const logs16 = await req('/plugins/dsh-plugin-updater/logs')
  assert.equal(logs16.status, 200)
  assert.ok(
    logs16.json.lines.some((line) => line.includes('Alice')),
    'live host 原始运行日志应包含未脱敏的测试路径以便验证脱敏',
  )

  const filteredPkgCFailed = filterHistoryEntries(stReappear.json.history, { plugin: 'pkg-c', status: 'failed' })
  assert.ok(filteredPkgCFailed.length >= 4, '按 pkg-c + failed 筛选应命中全部失败记录')
  for (const entry of filteredPkgCFailed) {
    assert.equal(entry.name, 'pkg-c')
    assert.equal(entry.result, 'failed')
  }
  assert.ok(
    filteredPkgCFailed.some((entry) => (entry.note ?? '').includes('Alice')),
    'live host 原始历史记录应包含未脱敏的测试路径以便验证脱敏',
  )

  const historyMd = buildHistoryMarkdown(stReappear.json.history, { plugin: 'pkg-c', status: 'failed' })
  assert.match(historyMd, /^# DSH 插件更新记录/m)
  assert.match(historyMd, /筛选条件：插件：`pkg-c` · 状态：仅失败/)
  assert.match(historyMd, /\| 时间 \| 插件 \| 版本变更 \| 结果 \| 触发方式 \| 备注 \/ 失败原因 \|/)
  assert.ok(historyMd.includes('C:\\Users\\<USER>\\'), '历史 Markdown 导出应将本机用户名脱敏为 <USER>')
  assert.equal(historyMd.includes('Alice'), false, '历史 Markdown 导出不得泄露原始用户名 Alice')

  const diagnosticsMd = buildDiagnosticsMarkdown({
    config: stReappear.json.config,
    policies: stReappear.json.policies,
    history: stReappear.json.history,
    logs: logs16.json.lines,
  })
  for (const heading of [
    '# DSH 插件更新台综合诊断包',
    '## 全局配置摘要',
    '## 插件更新策略清单',
    '## 插件稳定性画像（近 30 天）',
    '## 最近更新记录摘要',
    '## 最近运行日志',
  ]) {
    assert.ok(diagnosticsMd.includes(heading), `综合诊断包应包含区块：${heading}`)
  }
  assert.ok(diagnosticsMd.includes('pkg-c'), '综合诊断包应包含 pkg-c 稳定性与记录信息')
  assert.ok(diagnosticsMd.includes('稳定性偏低'), '综合诊断包稳定性画像应标注低稳定性状态')
  assert.ok(diagnosticsMd.includes('C:\\Users\\<USER>\\'), '综合诊断包应将历史与日志中的本机用户名脱敏为 <USER>')
  assert.equal(diagnosticsMd.includes('Alice'), false, '综合诊断包不得泄露原始用户名 Alice')


  // 17. M3-1 本机健康体检三类异常扫描（^/~ 不误报）、短 TTL 缓存与并发互斥一键修复（#69）
  const injHealth = await req('/e2e/inject-health')
  assert.equal(injHealth.status, 200)

  const stHealth1 = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stHealth1.status, 200)
  assert.equal(stHealth1.json.health.ok, false)
  const hKinds = stHealth1.json.health.issues.map((i) => `${i.name}:${i.kind}`).sort()
  assert.deepEqual(
    hKinds,
    ['pkg-b:missing-bundle', 'pkg-b:version-mismatch', 'pkg-c:broken-package'],
    '应识别三类异常且满足 ^1.0.0 的 pkg-a 不误报',
  )
  const readsAfterFirst = (await req('/e2e/state')).json.healthScanReads
  // 短 TTL 缓存：再次 /status 不增加扫盘次数
  await req('/plugins/dsh-plugin-updater/status')
  assert.equal((await req('/e2e/state')).json.healthScanReads, readsAfterFirst, '/status 应复用短 TTL 体检缓存')
  // 显式 GET /health 强刷重扫
  const forceHealth = await req('/plugins/dsh-plugin-updater/health')
  assert.equal(forceHealth.status, 200)
  assert.equal((await req('/e2e/state')).json.healthScanReads, readsAfterFirst + 1, 'GET /health 应强制重扫')

  // 未二次确认返回 400
  const unconfirmedRepair = await req('/plugins/dsh-plugin-updater/health-repair', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  })
  assert.equal(unconfirmedRepair.status, 400, '未携带 confirm:true 的修复请求必须返回 400')

  // 并发两次一键修复：一次成功，一次被互斥锁拦截返回 busy:true
  const [repA, repB] = await Promise.all([
    req('/plugins/dsh-plugin-updater/health-repair', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
    }),
    req('/plugins/dsh-plugin-updater/health-repair', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
    }),
  ])
  const repairResults = [repA.json, repB.json]
  const okRepair = repairResults.find((r) => r.ok === true)
  const busyRepair = repairResults.find((r) => r.busy === true)
  assert.ok(okRepair, '并发修复应有一次正常完成: ' + JSON.stringify(repairResults))
  assert.ok(busyRepair, '并发修复另一次应被互斥锁拦截')
  assert.equal(okRepair.repaired, 3)
  assert.equal(okRepair.report.ok, true, '修复完成后最新体检报告应为健康')

  // 18. M3-2 持久化「临时勿扰 2 小时」重启恢复、阻断自动更新/pending 自动重启且不阻断跨重启收尾（#70）
  const badSnooze = await req('/plugins/dsh-plugin-updater/snooze', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'invalid' }),
  })
  assert.equal(badSnooze.status, 400, '非法勿扰参数必须返回 400')

  const snoozeOn = await req('/plugins/dsh-plugin-updater/snooze', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'enable' }),
  })
  assert.equal(snoozeOn.status, 200)
  assert.equal(snoozeOn.json.ok, true)
  assert.equal(typeof snoozeOn.json.snoozeUntil, 'string')

  // 模拟进程重启从 snooze-state.json 恢复勿扰状态
  const reloadedSnooze = await req('/e2e/reload-snooze')
  assert.equal(reloadedSnooze.json.snoozeUntil, snoozeOn.json.snoozeUntil, '重启后 snooze-state.json 勿扰应保持有效')

  // 开启 autoUpdate + 新版本 + pending auto 重启：勿扰期内 /e2e/tick 均被阻断
  await req('/plugins/dsh-plugin-updater/config', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ autoUpdate: true, activeWindow: '00:00-23:59' }),
  })
  await req('/e2e/publish?name=pkg-a&target=1.4.0')
  await req('/e2e/seed-restart?phase=pending&mode=auto&name=pkg-a&target=1.4.0')
  await req('/e2e/tick')
  const stDuringSnooze = await req('/e2e/state')
  assert.notEqual(stDuringSnooze.json.installed['pkg-a'], '1.4.0', '勿扰期间不得执行后台自动更新')
  assert.equal(stDuringSnooze.json.store?.phase, 'pending', '勿扰期间不得推进 pending 自动重启')

  // 跨过重启边界进入 relaunching：即使仍在勿扰期内也必须无条件收敛完成
  await req('/e2e/seed-restart?phase=relaunching&mode=auto&name=pkg-a&target=1.4.0')
  await req('/e2e/tick')
  const stAfterPostRestart = await req('/e2e/state')
  assert.equal(stAfterPostRestart.json.store, null, '跨重启收尾绝不被勿扰阻断，应无条件收敛清空待办')

  // 手动解除勿扰
  const snoozeOff = await req('/plugins/dsh-plugin-updater/snooze', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'clear' }),
  })
  assert.equal(snoozeOff.status, 200)
  assert.equal(snoozeOff.json.snoozeUntil, null)

  // 19. M3-3 整秒归一化 bootStartedAt 与告警消除契约（失败不被 skipped/deferred 提前消除，仅被更新的 succeeded 消除）（#71）
  const stBoot = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stBoot.status, 200)
  assert.match(stBoot.json.bootStartedAt, /\.000Z$/, 'bootStartedAt 必须按整秒归一化（.000Z）')

  // 给 pkg-alert 写入失败，再写入更晚的 skipped 与 deferred -> 失败告警仍保留
  await req('/e2e/seed-history?name=pkg-alert&count=1&result=failed&trigger=auto&note=模拟更新失败')
  await new Promise((resolve) => setTimeout(resolve, 15))
  await req('/e2e/seed-history?name=pkg-alert&count=1&result=skipped&trigger=auto&note=跳过')
  await new Promise((resolve) => setTimeout(resolve, 15))
  await req('/e2e/seed-history?name=pkg-alert&count=1&result=deferred&trigger=auto&note=排队中')

  const stAlert1 = await req('/plugins/dsh-plugin-updater/status')
  const unresolved1 = findUnresolvedFailures(stAlert1.json.history)
  assert.ok(unresolved1.some((e) => e.name === 'pkg-alert'), 'skipped/deferred 不得提前消除 pkg-alert 的失败告警')
  const summary1 = summarizeAlerts({
    health: stAlert1.json.health,
    history: stAlert1.json.history,
    restart: stAlert1.json.restart,
    allowRestart: stAlert1.json.config?.allowRestart,
  })
  assert.equal(summary1.hasAlerts, true)

  // 19b. 实例化真实前端 createAlertBridge，用 live host 的真实 status 验证每启动单键去重与会话抑制锁
  const makeMemoryStorage = () => {
    const store = new Map()
    return {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, String(v)) },
    }
  }
  const storage19 = makeMemoryStorage()
  const bridge19 = createAlertBridge({ storage: storage19 })
  bridge19.onStatus(stAlert1.json)
  assert.equal(bridge19.getSnapshot().summary.hasAlerts, true, '真实状态桥应汇总出告警')
  assert.equal(bridge19.getSnapshot().toastVisible, true, '首次拉回告警应弹出悬浮推送卡片')
  assert.equal(
    storage19.getItem(ALERT_STORAGE_KEY),
    stAlert1.json.bootStartedAt,
    '弹出后应按整秒 bootStartedAt 写入单键 localStorage 去重',
  )

  // 打开面板隐去悬浮卡并锁死本次会话，关面板后再推同批状态不得回弹
  bridge19.setPanelOpen(true)
  assert.equal(bridge19.getSnapshot().toastVisible, false)
  assert.equal(bridge19.getSnapshot().suppressedForSession, true)
  bridge19.setPanelOpen(false)
  bridge19.onStatus(stAlert1.json)
  assert.equal(bridge19.getSnapshot().toastVisible, false, '会话抑制锁生效后关闭面板不得回弹悬浮卡')

  // 同一次启动内新建状态桥（模拟刷新页面）共享 localStorage 单键，不重复弹窗
  const bridgeSameBoot = createAlertBridge({ storage: storage19 })
  bridgeSameBoot.onStatus(stAlert1.json)
  assert.equal(bridgeSameBoot.getSnapshot().toastVisible, false, '同一 bootStartedAt 内单键去重不得重复弹窗')

  // 边界 1：先开面板再拉回告警，关闭面板后不得回弹
  const bridgeBoundary1 = createAlertBridge({ storage: makeMemoryStorage() })
  bridgeBoundary1.setPanelOpen(true)
  bridgeBoundary1.onStatus(stAlert1.json)
  assert.equal(bridgeBoundary1.getSnapshot().toastVisible, false)
  assert.equal(bridgeBoundary1.getSnapshot().suppressedForSession, true)
  bridgeBoundary1.setPanelOpen(false)
  bridgeBoundary1.onStatus(stAlert1.json)
  assert.equal(bridgeBoundary1.getSnapshot().toastVisible, false, '先开面板后拉回告警，关面板后不得回弹')

  // 边界 2：开机已在持久化勿扰期时不提前锁死会话，解除勿扰后应恢复弹出 1 次
  const storageBoundary2 = makeMemoryStorage()
  const bridgeBoundary2 = createAlertBridge({ storage: storageBoundary2 })
  const futureSnooze = new Date(Date.now() + 3_600_000).toISOString()
  bridgeBoundary2.onStatus({ ...stAlert1.json, snoozeUntil: futureSnooze })
  assert.equal(bridgeBoundary2.getSnapshot().toastVisible, false, '勿扰期内不得弹出悬浮卡')
  assert.equal(bridgeBoundary2.getSnapshot().suppressedForSession, false, '开机已在勿扰期不得提前置会话抑制锁')
  bridgeBoundary2.onStatus({ ...stAlert1.json, snoozeUntil: null })
  assert.equal(bridgeBoundary2.getSnapshot().toastVisible, true, '解除勿扰后应恢复弹出 1 次悬浮卡')
  assert.equal(storageBoundary2.getItem(ALERT_STORAGE_KEY), stAlert1.json.bootStartedAt)

  // 给 pkg-alert 写入更晚的终态 succeeded -> pkg-alert 失败告警消除
  await new Promise((resolve) => setTimeout(resolve, 15))
  await req('/e2e/seed-history?name=pkg-alert&count=1&result=succeeded&trigger=auto&note=更新成功')
  const stAlert2 = await req('/plugins/dsh-plugin-updater/status')
  const unresolved2 = findUnresolvedFailures(stAlert2.json.history)
  assert.equal(unresolved2.some((e) => e.name === 'pkg-alert'), false, '更新的终态 succeeded 应消除 pkg-alert 的失败告警')

  // 20. 跨模块联动（#74/#77）：待重启解锁插件不被 /health 误报为「启用清单丢失」，也不会被 /health-repair 写回启用清单
  await req('/e2e/seed-restart?phase=pending&mode=manual&name=pkg-b&target=1.2.0')
  const injPending = await req('/e2e/inject-health?mode=pending-restart')
  assert.equal(injPending.status, 200)

  const healthPending = await req('/plugins/dsh-plugin-updater/health')
  assert.equal(healthPending.status, 200)
  assert.equal(healthPending.json.ok, false)
  assert.deepEqual(
    healthPending.json.issues.map((i) => `${i.name}:${i.kind}`),
    ['pkg-c:missing-bundle'],
    '待重启中的 pkg-b 不得被 /health 误报，仅真实丢失清单的 pkg-c 应报出',
  )

  const repairPending = await req('/plugins/dsh-plugin-updater/health-repair', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
  })
  assert.equal(repairPending.status, 200)
  assert.equal(repairPending.json.ok, true)
  assert.equal(repairPending.json.repaired, 1)
  assert.equal(repairPending.json.report.ok, true)

  const stateAfterPendingRepair = await req('/e2e/state')
  assert.ok(stateAfterPendingRepair.json.enabledBundles.includes('pkg-c'), '真实丢失的 pkg-c 应被补回启用清单')
  assert.equal(
    stateAfterPendingRepair.json.enabledBundles.includes('pkg-b'),
    false,
    '待重启中的 pkg-b 绝不可被 /health-repair 写回启用清单',
  )
  await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })

  // 21. 跨模块联动（#74/#77）：/health-repair 与更新操作撞共享写锁（验证跨控制器互斥与锁释放后恢复可用）
  await req('/e2e/inject-health')
  await req('/e2e/publish?name=pkg-a&target=1.5.0')

  const updateInFlight = req('/plugins/dsh-plugin-updater/update', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'pkg-a' }),
  })
  // 等待更新请求进入 pnpm.install（400ms）并持锁后，发起 /health-repair 撞共享写锁
  await new Promise((resolve) => setTimeout(resolve, 60))
  const repairContended = await req('/plugins/dsh-plugin-updater/health-repair', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
  })
  assert.equal(repairContended.status, 200)
  assert.equal(repairContended.json.ok, false, '更新进行中时 /health-repair 必须被共享写锁拦截')
  assert.equal(repairContended.json.busy, true, '撞共享写锁时应返回 busy: true')
  assert.match(repairContended.json.message, /正在执行更新、回退或健康修复/)

  const updateDone = await updateInFlight
  assert.equal(updateDone.status, 200)
  assert.equal(updateDone.json.ok, true, '持锁的更新请求应正常完成')

  // 共享写锁释放后，再次调用 /health-repair 应正常执行成功
  const repairAfterLock = await req('/plugins/dsh-plugin-updater/health-repair', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
  })
  assert.equal(repairAfterLock.status, 200)
  assert.equal(repairAfterLock.json.ok, true, '共享写锁释放后 /health-repair 应正常完成')
  assert.notEqual(repairAfterLock.json.busy, true)
  assert.equal(repairAfterLock.json.report.ok, true)
  await req('/plugins/dsh-plugin-updater/restart-dismiss', { method: 'POST' })

  console.log('E2E ALL PASSED: 21/21 end-to-end scenarios verified against live host', baseUrl)
} finally {
  child.kill()
}
