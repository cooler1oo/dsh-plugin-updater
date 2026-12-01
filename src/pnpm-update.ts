/**
 * 兜底更新通道：直接用 pnpm 装目标版本。
 *
 * 市场的更新会把几乎整个 node_modules 重装一遍（实测 +190 个包），遇到被运行中
 * 进程占用的原生模块（dsh-mobile-tailcat-win32-x64、dsh-plugin-wallpaper-engine-pet-link）
 * 就会改名失败，失败后的清理还会删掉同目录的其它文件。
 * `pnpm add 包@版本` 只动有变化的包，实测三个包都能在 DSH 运行时装成功。
 */
import { spawn } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { profileDir } from './profile-file.ts'

/**
 * 跑一条命令，返回退出码与合并后的输出。
 * shortcut: 超时只杀外层 shell，pnpm 子进程可能残留；等出现卡死的实例再改成
 * 进程组。

 * @param command - 命令名。
 * @param args - 参数。
 * @param cwd - 工作目录。
 * @param timeoutMs - 超时时间。
 * @returns 退出码与输出。
 */
function run(command: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise(resolve => {
    // 参数里有市场下发的包名与版本：不走 shell，避免被拼成另一条命令。
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true })
    let output = ''
    const timer = setTimeout(() => { child.kill() }, timeoutMs)
    const finish = (code: number): void => {
      clearTimeout(timer)
      resolve({ code, output })
    }
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.on('error', (error) => { output += String(error); finish(-1) })
    child.on('close', (code) => { finish(code ?? -1) })
  })
}

/** 读 node_modules 里某个包实际装着的版本；读不到返回 null。 */
function installedVersion(dir: string, name: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

/**
 * 用 pnpm 直接把一个包装到指定版本。
 * @param name - 包名。
 * @param target - 目标版本。
 * @returns 是否装成，以及给人看的说明。
 */
/** 允许的包名与版本字符：正常 npm 包不会用到其它符号。 */
const SAFE_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/

export async function directUpdate(name: string, target: string): Promise<{ ok: boolean; detail: string }> {
  const dir = profileDir()
  if (dir === null) return { ok: false, detail: '找不到 profile 目录' }
  if (!SAFE_NAME.test(name) || !SAFE_VERSION.test(target)) {
    return { ok: false, detail: `包名或版本不合法：${name}@${target}` }
  }
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const result = await run(pnpm, ['add', `${name}@${target}`, '--reporter=append-only'], dir, 180_000)
  if (result.code !== 0) return { ok: false, detail: `pnpm 退出码 ${result.code}：${result.output.slice(-400)}` }
  const installed = installedVersion(dir, name)
  if (installed !== target) return { ok: false, detail: `装完是 ${installed ?? '未知版本'}，不是 ${target}` }
  return { ok: true, detail: `${name}@${target}` }
}

/**
 * 重装一个包：先清掉残留的包目录，再直装。
 *
 * 市场说「没装」或直装撞上「目录不是空的」（os error 145）时，残留目录会让
 * 直装再次失败；清掉它再装是唯一能修好的路径。
 * @param name - 包名。
 * @param target - 目标版本。
 * @returns 是否装成，以及给人看的说明。
 */
export async function reinstallDirect(name: string, target: string): Promise<{ ok: boolean; detail: string }> {
  // 先校验再删：包名不合法时绝不能碰文件系统。
  if (!SAFE_NAME.test(name) || !SAFE_VERSION.test(target)) {
    return { ok: false, detail: `包名或版本不合法：${name}@${target}` }
  }
  const dir = profileDir()
  if (dir === null) return { ok: false, detail: '找不到 profile 目录' }
  rmSync(join(dir, 'node_modules', name), { recursive: true, force: true })
  return await directUpdate(name, target)
}
