/**
 * 直装更新通道（infra 层）：从 registry 下载 tarball，解开后覆盖 node_modules/<包名>。
 *
 * 不用 `pnpm add`：它会把整棵树重新解析并逐个替换目录（实测 +190 个包），
 * 撞上运行中的 DSH 占着的文件就改名失败，失败前还会先把目录清空
 * （@tt-a1i/archify-dsh 因此被反复清空）。这里只动目标包自己的目录，
 * 装完只刷新 lockfile，不重链其它包。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { profileDir, setDependency } from './profile-file.ts'

/**
 * 跑一条命令，返回退出码与合并后的输出。
 * @param command - 命令名。
 * @param args - 参数。
 * @param cwd - 工作目录。
 * @param timeoutMs - 超时时间。
 * @returns 退出码与输出。
 */
function run(command: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise(resolvePromise => {
    // Windows 上只有 pnpm 是 .cmd 批处理需要 shell；tar.exe 直接执行，避免含空格路径被 cmd 拆断。
    const useShell = process.platform === 'win32' && command === 'pnpm'
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { cwd, shell: useShell, windowsHide: true })
    } catch (error) {
      resolvePromise({ code: -1, output: String(error) })
      return
    }
    let output = ''
    const timer = setTimeout(() => { child.kill() }, timeoutMs)
    const finish = (code: number): void => {
      clearTimeout(timer)
      resolvePromise({ code, output })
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

/** 允许的包名与版本字符：正常 npm 包不会用到其它符号。 */
const SAFE_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/

/** 没配 registry 时的默认源。 */
const DEFAULT_REGISTRY = 'https://registry.npmjs.org'

/**
 * 找 registry：环境变量 → `.npmrc`（profile 级优先于用户级）→ pnpm 自己的配置（异步）→ 官方源。
 * @returns 去掉结尾斜杠的 registry 地址。
 */
export async function readRegistry(): Promise<string> {
  const fromEnv = process.env.npm_config_registry
  if (typeof fromEnv === 'string' && /^https?:/.test(fromEnv)) return fromEnv.replace(/\/+$/, '')
  const candidates = [join(homedir(), '.npmrc')]
  const dir = profileDir()
  if (dir !== null) candidates.push(join(dir, '.npmrc'))
  let found: string | null = null
  for (const path of candidates) {
    try {
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        const match = /^\s*registry\s*=\s*(\S+)\s*$/.exec(line)
        const value = match?.[1]
        if (value !== undefined) found = value.replace(/\/+$/, '')
      }
    } catch { /* 没这个文件就跳过 */ }
  }
  if (found !== null) return found
  try {
    const asked = await run('pnpm', ['config', 'get', 'registry'], dir ?? process.cwd(), 15_000)
    const value = asked.output.trim().split(/\r?\n/).pop()?.trim()
    if (asked.code === 0 && typeof value === 'string' && /^https?:\/\//.test(value)) {
      return value.replace(/\/+$/, '')
    }
  } catch { /* pnpm 不在 PATH 就用官方源 */ }
  return DEFAULT_REGISTRY
}

/**
 * 拼 tarball 地址：带 scope 的包名在文件名里去掉 scope。
 * @param name - 包名。
 * @param version - 版本。
 * @param registry - registry 地址。
 * @returns 下载地址。
 */
export function tarballUrl(name: string, version: string, registry: string): string {
  const base = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name
  return `${registry.replace(/\/+$/, '')}/${name}/-/${base}-${version}.tgz`
}

/** 校验目标目录严格落在 profile/node_modules 安全边界内。 */
export function safePackageDir(dir: string, name: string): string | null {
  if (!SAFE_NAME.test(name)) return null
  const root = resolve(dir, 'node_modules')
  const dest = resolve(root, name)
  if (!dest.startsWith(root + sep)) return null
  return dest
}

/** 把目标包的版本写回 profile 的 package.json 依赖表。 */
export function writePackageDep(name: string, version: string): boolean {
  return setDependency(name, version)
}

/** 带超时的 tarball 下载。 */
async function downloadTarball(url: string, timeoutMs = 60_000): Promise<ArrayBuffer> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.arrayBuffer()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把包装到指定版本：下载 tarball → 解压 → 覆盖包目录 → 刷新 lockfile。
 * @param name - 包名。
 * @param target - 目标版本。
 * @param options - clean 为 true 时先清理损坏残留目录再重装。
 * @returns 是否装成，以及给人看的说明。
 */
export async function directUpdate(
  name: string,
  target: string,
  options: { clean?: boolean } = {},
): Promise<{ ok: boolean; detail: string }> {
  const dir = profileDir()
  if (dir === null) return { ok: false, detail: '找不到 profile 目录' }
  if (!SAFE_NAME.test(name) || !SAFE_VERSION.test(target)) {
    return { ok: false, detail: `包名或版本不合法：${name}@${target}` }
  }
  const dest = safePackageDir(dir, name)
  if (dest === null) return { ok: false, detail: `包目录超出安全边界：${name}` }
  if (options.clean !== true && installedVersion(dir, name) === target) {
    return { ok: true, detail: `${name}@${target} 已是目标版本` }
  }
  const url = tarballUrl(name, target, await readRegistry())
  let body: ArrayBuffer
  try {
    body = await downloadTarball(url)
  } catch (error) {
    return { ok: false, detail: `下载失败：${error instanceof Error ? error.message : String(error)}（${url}）` }
  }
  if (options.clean === true) {
    try {
      rmSync(dest, { recursive: true, force: true })
    } catch (error) {
      return { ok: false, detail: `清理残留目录失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }
  const work = mkdtempSync(join(tmpdir(), 'dsh-updater-'))
  try {
    const archive = join(work, 'package.tgz')
    writeFileSync(archive, Buffer.from(body))
    mkdirSync(dest, { recursive: true })
    const unpacked = await run('tar', ['xzf', archive, '-C', dest, '--strip-components=1'], work, 120_000)
    if (unpacked.code !== 0) {
      const locked = /Permission denied|拒绝访问|being used/i.test(unpacked.output)
      return {
        ok: false,
        detail: locked
          ? `插件文件正被运行中的 DSH 占用，覆盖安装未完成；完全退出 DSH 后再更新它：${unpacked.output.slice(-300)}`
          : `解压失败：${unpacked.output.slice(-300)}`,
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  const installed = installedVersion(dir, name)
  if (installed !== target) return { ok: false, detail: `装完是 ${installed ?? '未知版本'}，不是 ${target}` }
  const depSaved = writePackageDep(name, target)
  const lock = await run('pnpm', ['install', '--lockfile-only', '--reporter=append-only'], dir, 120_000)
  const notes: string[] = []
  if (!depSaved) notes.push('package.json 依赖行未写回')
  if (lock.code !== 0) notes.push(`lockfile 未刷新（退出码 ${lock.code}）`)
  const suffix = notes.length === 0 ? '' : `；${notes.join('，')}`
  return { ok: true, detail: `${name}@${target} 已${options.clean === true ? '清理并重新' : '覆盖'}安装，重启 DSH 后生效${suffix}` }
}

/** 清理损坏残留目录后重新直装目标版本。 */
export async function reinstall(name: string, target: string): Promise<{ ok: boolean; detail: string }> {
  return await directUpdate(name, target, { clean: true })
}
