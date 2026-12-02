/**
 * 状态机需要的宿主动作的真实实现（infra 层）。
 *
 * 这里的每一步都会真实影响 DSH 进程，因此都做了前置检查：
 * 有会话在跑时不重启，重启后靠 bootId 变化确认新进程已就绪。
 */
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import type { MachineActions } from '../domain/restart-machine.ts'
import { baseUrl } from './market.ts'

const run = promisify(execFile)

/** Windows 上 DSH 主进程的可执行文件名。 */
const HOST_EXE = 'DeepSeek Harness.exe'

/** 宿主动作的运行时配置读取器。 */
export interface HostActionOptions {
  /** 是否仅在无活跃会话时重启；默认 true。 */
  restartWhenIdleOnly?: () => boolean
  /** 重启拉起新窗口时是否隐藏窗口；默认 true。 */
  hideWindowOnRestart?: () => boolean
}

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

/** 查出 DSH 主进程的 PID 与完整可执行文件路径。 */
async function findHostProcess(): Promise<{ pid: string; exePath: string }> {
  const ps = [
    `$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq '${HOST_EXE}' } | Select-Object -First 1`,
    'if ($null -ne $p) { "$($p.ProcessId)|$($p.ExecutablePath)" }',
  ].join('; ')
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 30000 })
  const line = stdout.trim()
  const sep = line.indexOf('|')
  const pid = sep >= 0 ? line.slice(0, sep).trim() : line
  const exePath = sep >= 0 ? line.slice(sep + 1).trim() : ''
  if (pid === '') throw new Error('未找到 DSH 主进程')
  return { pid, exePath: exePath === '' ? HOST_EXE : exePath }
}

/** 构造脱离当前进程树的独立拉起脚本：先结束旧宿主，等退出后再按完整路径启动新宿主。 */
export function buildRelaunchCommand(pid: string, exePath: string, hideWindow: boolean): string {
  const safePath = exePath.replace(/'/g, "''")
  const windowArg = hideWindow ? ' -WindowStyle Hidden' : ''
  return [
    `taskkill.exe /PID ${pid} /T /F | Out-Null`,
    `for ($i = 0; $i -lt 30; $i++) { if (-not (Get-Process -Id ${pid} -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 500 }`,
    `Start-Process -FilePath '${safePath}'${windowArg}`,
  ].join('; ')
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
export function createHostActions(options: HostActionOptions = {}): MachineActions {
  let targetHost: { pid: string; exePath: string } | null = null
  return {
    currentBoot: readBoot,
    hasActiveSessions: async () => {
      if (options.restartWhenIdleOnly?.() === false) return false
      return await readActiveSessions()
    },
    // 先定位宿主进程与完整路径，真正的 taskkill 放到独立拉起脚本里执行，避免在落盘 relaunching 前先把自己杀掉。
    stopHost: async () => {
      targetHost = await findHostProcess()
    },
    relaunchHost: async () => {
      const target = targetHost ?? await findHostProcess()
      targetHost = null
      const hideWindow = options.hideWindowOnRestart?.() ?? true
      const cmd = buildRelaunchCommand(target.pid, target.exePath, hideWindow)
      const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', cmd], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
    },
    runUpdate: (name) => startUpdate(name),
    enablePlugin: (name) => setPluginEnabled(name, true),
  }
}
