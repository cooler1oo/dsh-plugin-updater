/**
 * 状态机需要的宿主动作的真实实现。
 *
 * 这里的每一步都会真实影响 DSH 进程，因此都做了前置检查：
 * 有会话在跑时不重启，重启后靠 bootId 变化确认新进程已就绪。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { MachineActions } from './restart-machine.ts'
import { baseUrl } from './market.ts'

const run = promisify(execFile)

/** Windows 上 DSH 主进程的可执行文件名。 */
const HOST_EXE = 'DeepSeek Harness.exe'

/** 读取当前 bootId。 */
async function readBoot(): Promise<string> {
  const res = await fetch(`${baseUrl()}/dsh-market/api/v1/capabilities`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json() as { bootId?: string }
  return body.bootId ?? 'unknown'
}

/** 读取是否有会话在运行。 */
async function readActiveSessions(): Promise<boolean> {
  const res = await fetch(`${baseUrl()}/dsh-market/status`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) return true
  const body = await res.json() as { runningAgents?: unknown }
  const agents = Array.isArray(body.runningAgents) ? body.runningAgents : []
  return agents.length > 0
}

/** 结束 DSH 主进程。 */
async function killHost(): Promise<void> {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq '${HOST_EXE}' } | Select-Object -First 1 -ExpandProperty ProcessId`
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 30000 })
  const pid = stdout.trim()
  if (pid === '') throw new Error('未找到 DSH 主进程')
  await run('taskkill.exe', ['/PID', pid, '/T', '/F'], { timeout: 30000 })
}

/** 拉起 DSH。 */
async function startHost(): Promise<void> {
  await run('powershell.exe', ['-NoProfile', '-Command', `Start-Process '${HOST_EXE}'`], { timeout: 30000 })
}

/** 调用市场更新接口。 */
async function startUpdate(name: string): Promise<{ ok: boolean; message?: string }> {
  const res = await fetch(`${baseUrl()}/dsh-market/api/v1/updates`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ packageName: name, busyPolicy: 'drain' }),
    signal: AbortSignal.timeout(30000),
  })
  const body = await res.json().catch(() => null) as {
    error?: string
    operation?: { state?: string; failure?: { message?: string } }
    failure?: { message?: string }
  } | null
  if (!res.ok) return { ok: false, message: body?.error ?? `HTTP ${res.status}` }
  // 200 不等于装好：市场可能只是排进队列或直接拒绝，续跑链路不能当成成功。
  const failure = body?.operation?.failure ?? body?.failure
  if (failure?.message !== undefined) return { ok: false, message: failure.message }
  const state = body?.operation?.state ?? ''
  if (state === 'deferred' || state === 'failed' || state === 'rejected') {
    return { ok: false, message: `市场未执行（${state}）` }
  }
  return { ok: true }
}

/**
 * 启用或停用插件。
 * @param name - 插件名。
 * @param enabled - true 启用，false 停用。
 * @returns 是否成功。
 */
export async function setPluginEnabled(name: string, enabled: boolean): Promise<{ ok: boolean; message?: string }> {
  const res = await fetch(`${baseUrl()}/dsh-market/toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, enabled }),
    signal: AbortSignal.timeout(30000),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string } | null
    return { ok: false, message: body?.error ?? `HTTP ${res.status}` }
  }
  return { ok: true }
}

/** 构造真实动作集合。 */
export function createHostActions(): MachineActions {
  return {
    currentBoot: readBoot,
    hasActiveSessions: readActiveSessions,
    stopHost: killHost,
    relaunchHost: startHost,
    runUpdate: (name) => startUpdate(name),
    enablePlugin: (name) => setPluginEnabled(name, true),
  }
}
