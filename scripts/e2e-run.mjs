/**
 * 自动化端到端 E2E 验证脚本：
 * 拉起真实的 scripts/e2e-host.mjs HTTP 服务，走完完整用户旅程并断言每一步结果。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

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

  console.log('E2E ALL PASSED: 13/13 end-to-end scenarios verified against live host', baseUrl)
} finally {
  child.kill()
}
