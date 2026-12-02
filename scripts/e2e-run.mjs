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
  // 1. 初始状态 + 跨源安全校验 (403)
  const badOrigin = await req('/plugins/dsh-plugin-updater/status', { headers: { origin: 'https://evil.example' } })
  assert.equal(badOrigin.status, 403, '外部 Origin 必须返回 403')

  const st0 = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(st0.status, 200)
  assert.equal(st0.json.snapshot.items.length, 1)
  assert.equal(st0.json.snapshot.items[0].name, 'pkg')

  // 2. 配置校验：合法修改生效，非法值保留当前值
  const cfg1 = await req('/plugins/dsh-plugin-updater/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ checkIntervalSeconds: 45, activeWindow: '09:00-21:00' }),
  })
  assert.equal(cfg1.json.config.checkIntervalSeconds, 45)
  assert.equal(cfg1.json.config.activeWindow, '09:00-21:00')

  const cfgBad = await req('/plugins/dsh-plugin-updater/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ activeWindow: 'not-a-window', checkIntervalSeconds: 'oops' }),
  })
  assert.equal(cfgBad.json.config.checkIntervalSeconds, 45)
  assert.equal(cfgBad.json.config.activeWindow, '09:00-21:00')

  // 3. 开启活跃会话 -> 触发直装更新 -> 登记重启待办但暂不重启
  await req('/e2e/sessions?active=1')
  const upd = await req('/plugins/dsh-plugin-updater/update', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg' }),
  })
  assert.equal(upd.status, 200)
  assert.equal(upd.json.ok, true)
  assert.equal(upd.json.halted, true)
  assert.match(upd.json.message, /重启 DSH 后生效/)

  const e2e1 = await req('/e2e/state')
  assert.equal(e2e1.json.installed.pkg, '2.0.0')
  assert.equal(e2e1.json.store.phase, 'pending', '有会话时必须停在 pending 不杀宿主')
  assert.equal(e2e1.json.events.includes('stop'), false)

  // 4. 结束会话 -> 自动触发 stop -> relaunch -> boot-B
  await req('/e2e/sessions?active=0')
  const e2e2 = await req('/e2e/state')
  assert.equal(e2e2.json.boot, 'boot-B', '无会话后应自动重启进入 boot-B')
  assert.ok(e2e2.json.events.includes('stop'))
  assert.ok(e2e2.json.events.includes('relaunch'))
  assert.equal(e2e2.json.store.phase, 'relaunching')

  // 5. 新进程首轮 tick -> 重启续做收敛 + 历史备注自动改口「已生效」并落盘
  await req('/e2e/tick')
  const e2e3 = await req('/e2e/state')
  assert.equal(e2e3.json.store, null, '重启续做完成后应清空待办')
  assert.ok(e2e3.json.events.includes('enable:pkg'))
  assert.match(e2e3.json.history[0].note, /已生效/, '磁盘历史应已改口为「已生效」')

  const stAfter = await req('/plugins/dsh-plugin-updater/status')
  assert.equal(stAfter.json.restart, null)
  assert.match(stAfter.json.history[0].note, /已生效/)

  // 6. 可回退版本查询 + 手动回退（直装退回 1.0.0）
  const opts = await req('/plugins/dsh-plugin-updater/rollback-versions?name=pkg')
  assert.equal(opts.json.options.length, 1)
  assert.equal(opts.json.options[0].version, '1.0.0')

  const rb = await req('/plugins/dsh-plugin-updater/rollback', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'pkg', version: '1.0.0' }),
  })
  assert.equal(rb.json.ok, true)
  const e2e4 = await req('/e2e/state')
  assert.equal(e2e4.json.installed.pkg, '1.0.0')
  assert.equal(e2e4.json.history.length, 2)
  assert.equal(e2e4.json.history[0].note, '回退')
  assert.ok(e2e4.json.history[1].rolledBackAt !== undefined)

  // 7. 客户端产物可直接提供
  const clientRes = await req('/client.js')
  assert.equal(clientRes.status, 200)
  assert.match(clientRes.text, /dsh-plugin-updater/)

  console.log('E2E ALL PASSED: 7/7 end-to-end scenarios verified against live host', baseUrl)
} finally {
  child.kill()
}
