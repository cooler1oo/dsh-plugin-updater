/**
 * 对真实运行的 DSH 插件更新台做端到端验证（不改代码、不重启宿主）。
 *
 * 顺序：读端口 → 试调模型（看宿主真实回了什么流块）→ 为待补写日期与今天生成播报
 * → 回读播报接口 → 打印插件日志末尾。任何一步失败都打印原始响应，便于继续定位。
 *
 * 用法：node scripts/e2e-real.mjs [端口]
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dataDir = process.env.DSH_PLUGIN_DATA_DIR
  ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'plugin-data', 'dsh-plugin-updater')

function readPort() {
  const fromArg = process.argv[2]
  if (fromArg !== undefined && fromArg !== '') return Number(fromArg)
  const file = join(dataDir, 'web-port.txt')
  if (!existsSync(file)) throw new Error('找不到 web-port.txt；把 DSH 的端口作为参数传进来')
  return Number(readFileSync(file, 'utf8').trim())
}

const port = readPort()
const base = `http://127.0.0.1:${port}/plugins/dsh-plugin-updater`

/** 发请求并解析 JSON；非 2xx 直接抛出响应体。 */
async function call(path, init) {
  const res = await fetch(base + path, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${text.slice(0, 300)}`)
  return text === '' ? null : JSON.parse(text)
}

const steps = []
const record = (name, ok, detail) => { steps.push({ name, ok, detail }); console.log(`${ok ? '✔' : '✖'} ${name}：${detail}`) }

const status = await call('/status')
record('读取状态', true, `build=${status.build}，模型=${status.config.broadcastProvider || '默认'}/${status.config.broadcastModel || '默认'}`)

const probe = await call('/llm-probe')
record('试调模型', probe.ok === true,
  probe.ok === true
    ? `回复「${String(probe.text ?? '').slice(0, 40)}」，流块 ${(probe.chunks ?? []).map(c => c.type).join(', ') || '无'}`
    : `${probe.error}`)

// 主通道失败时换两种参数再试：能一次分辨「思考强度不被模型接受」还是「模型/通道不可用」。
if (probe.ok !== true) {
  for (const [label, query] of [['不带思考强度', '?noreasoning=1'], ['换默认模型', '?model=deepseek-v4.1-flash&noreasoning=1']]) {
    const variant = await call('/llm-probe' + query)
    record(`试调·${label}`, variant.ok === true,
      variant.ok === true ? `回复「${String(variant.text ?? '').slice(0, 30)}」` : String(variant.error))
  }
}

const pendingFile = join(dataDir, 'broadcasts', '_pending.json')
const pendingDates = existsSync(pendingFile)
  ? (JSON.parse(readFileSync(pendingFile, 'utf8')) ?? []).map(item => item.date)
  : []

for (const date of pendingDates) {
  const result = await call('/broadcast-generate', { method: 'POST', body: JSON.stringify({ date }) })
  record(`补写 ${date}`, result.ok === true, result.ok === true ? String(result.filename) : String(result.reason))
  if (result.ok === true) {
    const readable = await call('/broadcast?date=' + encodeURIComponent(date))
    record(`回读 ${date}`, readable !== null && String(readable.content).length > 0,
      readable === null ? '接口返回空' : `${String(readable.content).length} 字符`)
  }
}

const today = new Date()
const todayDate = `${today.getFullYear()}年${today.getMonth() + 1}月${today.getDate()}日`
const todayResult = await call('/broadcast-generate', { method: 'POST', body: JSON.stringify({ date: todayDate }) })
record(`生成 ${todayDate}`, todayResult.ok === true, todayResult.ok === true ? String(todayResult.filename) : String(todayResult.reason))

const dates = await call('/broadcasts')
record('列出播报日期', Array.isArray(dates?.dates) && dates.dates.length > 0, JSON.stringify(dates?.dates ?? []))

const logs = await call('/logs')
const relevant = (logs?.lines ?? []).filter(line => line.includes('播报')).slice(-6)
record('日志尾部', true, relevant.length === 0 ? '没有播报相关日志' : relevant.join(' | '))

const failed = steps.filter(step => !step.ok)
console.log(failed.length === 0 ? 'E2E-REAL OK' : `E2E-REAL FAILED（${failed.map(s => s.name).join('、')}）`)
process.exitCode = failed.length === 0 ? 0 : 2
