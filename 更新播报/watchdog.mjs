#!/usr/bin/env node
/**
 * DSH 插件更新看门狗（零 token，不唤醒模型）
 * 由 Windows 计划任务每 10 分钟直接调用 node.exe 触发；仅在 08:00–23:10（Asia/Shanghai）且 DSH 在线时工作。
 * 职责：检测 → 合并发布年龄豁免 → 串行触发更新 → 记录"更新事实"供 23:10 模型写播报。
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const BASE = process.env.DSH_WEB_URL || 'http://127.0.0.1:28871'
const WS = 'C:/Users/39681/.dsh/profiles/desktop/pnpm-workspace.yaml'
const STATE = join(HERE, '_watchdog-state.json')
const LOG = join(HERE, '_watchdog.log')
const START_HOUR = 8, END_HOUR = 23, END_MIN = 10

const log = (...a) => {
  const line = '[watchdog] ' + new Date().toISOString() + ' ' + a.join(' ') + '\n'
  try { appendFileSync(LOG, line, 'utf8') } catch {}
  console.log(line.trim())
}
const json = async (url, init) => {
  const r = await fetch(url, init)
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url)
  return r.json()
}
const readState = () => {
  if (!existsSync(STATE)) return { operations: [], broadcastFacts: [] }
  try { return JSON.parse(readFileSync(STATE, 'utf8')) }
  catch { return { operations: [], broadcastFacts: [] } }
}
const writeState = (s) => writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n', 'utf8')

function inWindow() {
  const [h, m] = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date()).split(':').map(Number)
  if (h < START_HOUR) return false
  if (h > END_HOUR || (h === END_HOUR && m >= END_MIN)) return false
  return true
}

async function detect() {
  try {
    await json(BASE + '/dsh-market/update-notifications', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ check: true }),
    })
  } catch {}
  const data = await json(BASE + '/dsh-market/update-notifications')
  const updates = data.updates || {}
  const found = []
  for (const [name, s] of Object.entries(updates)) {
    const target = s.compatibleVersion || s.heldUpdate?.latest || (s.latest && s.latest !== s.current ? s.latest : null)
    if (s.updateAvailable !== true && target === null) continue
    found.push({ name, from: s.current || s.version, to: target, held: !!s.heldUpdate })
  }
  return found
}

function lineHead(line) {
  const m = line.match(/^\s*-\s*(.+?)\s*$/)
  if (!m) return null
  return m[1].replace(/^['"]|['"]$/g, '').split('||')[0].trim()
}

/** 把目标版本合并进同名现有行（pnpm 只读第一行，绝不能另起同名新行） */
function addExemption(name, installed, version) {
  const lines = readFileSync(WS, 'utf8').split(/\r?\n/)
  let idx = lines.findIndex(l => lineHead(l) === name + '@' + installed)
  if (idx < 0) idx = lines.findIndex(l => { const h = lineHead(l); return h && h.startsWith(name + '@') })
  if (idx >= 0) {
    const line = lines[idx]
    if (line.includes(version)) return false
    const q = line.includes("'") ? "'" : (line.includes('"') ? '"' : null)
    if (q) lines[idx] = line.replace(new RegExp(q + '\s*$'), ' || ' + version + q)
    else lines[idx] = line + ' || ' + version
  } else {
    const anchor = lines.findIndex(l => l.trim() === 'minimumReleaseAgeExclude:')
    if (anchor < 0) return false
    let end = anchor + 1
    while (end < lines.length && (lines[end].trim() === '' || lines[end].startsWith('  -'))) end++
    lines.splice(end, 0, '  - ' + name + '@' + installed + ' || ' + version)
  }
  writeFileSync(WS, lines.join('\n'), 'utf8')
  return true
}

/** 仅在无任何会话运行时安全重启 DSH，使 bundle-in-use 的插件更新得以继续 */
async function autoRestartIfIdle(s) {
  if (!s.operations.some(o => o.status === 'retry-after-restart')) return
  let status
  try { status = await json(BASE + '/dsh-market/status') } catch { return }
  const agents = status.runningAgents || []
  if (agents.length > 0) { log('有会话运行中，暂不重启 DSH', agents.join(',')); return }
  if (status.active || status.busy || status.drainActive) { log('DSH 正忙，暂不重启'); return }
  const last = s.lastRestartAt || 0
  if (Date.now() - last < 10 * 60 * 1000) { log('重启冷却中，跳过'); return }
  s.lastRestartAt = Date.now()
  writeState(s)
  log('无会话运行，正在安全重启 DSH 以便完成被占用插件的更新')
  try {
    const ps = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' -and $_.CommandLine -eq '\"D:\\deepseek\\DeepSeek Harness.exe\"' } | Select-Object -First 1 -ExpandProperty ProcessId"
    const pid = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 30000 }).trim()
    if (!pid) throw new Error('未找到 DSH 主进程')
    execFileSync('taskkill.exe', ['/PID', pid, '/T', '/F'], { encoding: 'utf8', timeout: 30000 })
    execFileSync('powershell.exe', ['-NoProfile', '-Command', "Start-Process 'D:\\deepseek\\DeepSeek Harness.exe'"], { encoding: 'utf8', timeout: 30000 })
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 1000))
      try {
        const cap = await json(BASE + '/dsh-market/api/v1/capabilities')
        if (cap && cap.bootId && cap.bootId !== s.bootId) {
          s.bootId = cap.bootId
          s.operations = s.operations.filter(o => o.status !== 'retry-after-restart')
          writeState(s)
          log('DSH 已重启，已清除待重试项，下轮将重新更新', cap.bootId)
          return
        }
      } catch {}
    }
    log('DSH 重启后等待上线超时，下轮继续')
  } catch (e) { log('自动重启失败', e.message) }
}

async function main() {
  if (!inWindow()) { log('不在巡查窗口（08:00–23:10），退出'); return }
  let caps
  try { caps = await json(BASE + '/dsh-market/api/v1/capabilities') }
  catch { log('DSH 未在线，退出'); return }

  const s = readState()
  // DSH 重启（bootId 变化）后，清掉等待重启的失败项，让它们重新被检测和更新
  try {
    const st = await json(BASE + '/dsh-market/status')
    const boot = st.boot || caps.bootId
    if (s.bootId && boot && s.bootId !== boot) {
      const cleared = s.operations.filter(o => o.status === 'retry-after-restart').length
      s.operations = s.operations.filter(o => o.status !== 'retry-after-restart')
      log('检测到 DSH 重启，清除待重试项', cleared)
    }
    if (boot) s.bootId = boot
  } catch {}
  let active = false
  for (const op of s.operations) {
    if (op.status !== 'queued' && op.status !== 'running') continue
    try {
      const r = await json(BASE + '/dsh-market/api/v1/operations?operationId=' + encodeURIComponent(op.operationId))
      const o = r.operation
      op.status = o.state
      if (o.state === 'succeeded') {
        s.broadcastFacts.push({
          at: new Date(o.finishedAt || Date.now()).toISOString(), name: op.packageName,
          from: op.beforeVersion, to: op.installedVersion, result: 'succeeded',
        })
        log('更新成功', op.packageName, op.beforeVersion, '→', op.installedVersion)
      } else if (['failed', 'cancelled', 'rolled-back'].includes(o.state)) {
        op.failure = o.failure
        if (o.failure?.code === 'bundle-in-use') {
          op.status = 'retry-after-restart'
          delete op.retryAt
          log('插件被占用，需重启 DSH 后重试', op.packageName)
        } else {
          log('更新失败', op.packageName, JSON.stringify(o.failure))
        }
      } else active = true
    } catch (e) { log('轮询失败', op.operationId, e.message); active = true }
  }
  writeState(s)
  if (active) { log('已有更新在进行中，本轮跳过触发'); return }

  // 有待重启重试项且无会话运行时，安全重启 DSH 让更新可继续
  await autoRestartIfIdle(s)

  const found = await detect()
  log('检测到可更新', found.length)
  for (const item of found) {
    if (s.broadcastFacts.some(f => f.name === item.name && f.to === item.to)) continue
    if (s.operations.some(o => o.packageName === item.name && o.target === item.to && ['queued', 'running'].includes(o.status))) continue
    const cooling = s.operations.find(o => o.packageName === item.name && o.target === item.to && o.status === 'retry-after-restart')
    if (cooling) { log('插件被占用，等待 DSH 重启后重试，跳过', item.name); continue }
    if (item.held) {
      const changed = addExemption(item.name, item.from, item.to)
      log('发布年龄豁免', item.name, item.to, changed ? '已合并' : '已存在')
    }
    try {
      const r = await json(BASE + '/dsh-market/api/v1/updates', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ packageName: item.name, busyPolicy: 'drain' }),
      })
      if (r.operation && r.operation.operationId) {
        s.operations.push({ operationId: r.operation.operationId, packageName: item.name,
          beforeVersion: item.from, target: item.to, status: r.operation.state, createdAt: Date.now() })
        writeState(s)
        log('已触发更新', item.name, r.operation.operationId, r.operation.state)
      } else if (r.failure?.code === 'OPERATION_BUSY') {
        log('市场忙，稍后重试', item.name)
      } else {
        log('触发失败', item.name, JSON.stringify(r.failure || r.error))
      }
    } catch (e) {
      if (e.message && e.message.includes('409')) log('市场忙（409），本轮跳过触发', item.name)
      else log('触发异常', item.name, e.message)
    }
    break
  }
}
main().catch(e => { log('致命错误', e.stack || e.message); process.exit(1) })
