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
  assert.deepEqual(e2e1.json.installed, { 'pkg-a': '2.0.0', 'pkg-b': '2.0.0', 'pkg-c': '2.0.0' })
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

  // 7. GET /changelog?name=pkg-a&target=2.0.0&from=1.0.0 返回带 releases 的响应
  const cl = await req('/plugins/dsh-plugin-updater/changelog?name=pkg-a&target=2.0.0&from=1.0.0')
  assert.equal(cl.status, 200)
  assert.equal(cl.json.kind, 'releases')
  assert.ok(Array.isArray(cl.json.releases) && cl.json.releases.length >= 1, 'changelog 应返回非空 releases')
  assert.equal(cl.json.releases[0].tag, 'v2.0.0')
  assert.match(cl.json.releases[0].title, /pkg-a/)
  assert.match(cl.json.releases[0].body, /1\.0\.0/)
  assert.match(cl.json.releases[0].body, /2\.0\.0/)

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
  const origPkgA = e2e4.json.history.find((h) => h.name === 'pkg-a' && h.to === '2.0.0')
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

  // 10. 自动更新遇活跃会话等待：发布新版本 pkg-a@2.1.0 并开启自动更新，有活跃会话时 tick 装完后停在 pending(auto)，不触发 stop
  const pubRes = await req('/e2e/publish?name=pkg-a&target=2.1.0')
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
  assert.equal(afterAutoTick.json.installed['pkg-a'], '2.1.0', '自动更新应将 pkg-a 更新至 2.1.0')
  assert.equal(afterAutoTick.json.store?.phase, 'pending', '有活跃会话时自动模式待办应停在 pending')
  assert.equal(afterAutoTick.json.store?.mode, 'auto', '自动更新登记的待办模式应为 auto')
  assert.equal(stopCountAfter, stopCountBefore, '有活跃会话时不得触发 stop')
  assert.equal(afterAutoTick.json.boot, bootBeforeAuto, '有活跃会话时不得重启进程')

  const stAutoWait = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAutoWait.status, 200)
  assert.equal(stAutoWait.json.restart?.phase, 'pending')
  assert.equal(stAutoWait.json.restart?.mode, 'auto')

  console.log('E2E ALL PASSED: 10/10 end-to-end scenarios verified against live host', baseUrl)
} finally {
  child.kill()
}
