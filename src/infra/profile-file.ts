/**
 * profile 配置文件的真实读写与发布年龄豁免写入（infra 层）。
 *
 * 路径优先用宿主注入的 `DSH_PROFILE_DIR`。但实测官方桌面端**不注入**这个
 * 变量（dshmarket 自己也完全不读它，而是自己拼 `<DSH_HOME>/profiles/<profile>`），
 * 所以只认这个变量会让豁免写入静默失效——表现为"点了更新，市场仍报暂缓"。
 *
 * 这里改成候选列表：注入目录 → `<DSH_HOME>/profiles/<profile>` → `~/.dsh/profiles/desktop`，
 * 取第一个真实存在 `pnpm-workspace.yaml` 的目录。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { mergeExemption } from '../domain/exemption.ts'
import type { MergeResult } from '../domain/exemption.ts'

/** 注入点：把文件读写换掉，测试就不必碰真实配置。 */
export interface ConfigFile {
  read(): string
  write(content: string): void
}

/**
 * 对文件执行豁免合并（组合 domain/exemption.ts 的纯合并规则）。
 * @param file - 配置文件读写接口。
 * @param name - 包名。
 * @param version - 目标版本。
 * @returns 合并结果。
 */
export function applyExemption(file: ConfigFile, name: string, version: string): MergeResult {
  const result = mergeExemption(file.read(), name, version)
  if (result.changed) file.write(result.content)
  return result
}

/** profile 名；桌面端是 desktop，允许环境变量覆盖。 */
function profileName(): string {
  const injected = process.env.DSH_PROFILE
  if (typeof injected === 'string' && injected !== '') return injected
  return 'desktop'
}

/** DSH 主目录；与宿主保持一致（DSH_HOME 优先，否则 ~/.dsh）。 */
function dshHome(): string {
  const injected = process.env.DSH_HOME
  if (typeof injected === 'string' && injected !== '') return injected
  return join(homedir(), '.dsh')
}

/**
 * 候选 profile 目录，按可信度排序。
 * @returns 目录列表（可能含重复的等价路径，调用方只取第一个命中的）。
 */
export function profileDirs(): string[] {
  const dirs: string[] = []
  const injected = process.env.DSH_PROFILE_DIR
  if (typeof injected === 'string' && injected !== '') dirs.push(injected)
  const fromHome = join(dshHome(), 'profiles', profileName())
  if (!dirs.includes(fromHome)) dirs.push(fromHome)
  const fallback = join(homedir(), '.dsh', 'profiles', 'desktop')
  if (!dirs.includes(fallback)) dirs.push(fallback)
  return dirs
}

/**
 * 找到真正的 profile 目录。
 * @returns 第一个含 `pnpm-workspace.yaml` 的候选；都不存在时返回 null。
 */
export function profileDir(): string | null {
  for (const dir of profileDirs()) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
  }
  return null
}

/** 定位 `pnpm-workspace.yaml`；找不到时返回 null。 */
export function workspaceFile(): ConfigFile | null {
  const dir = profileDir()
  if (dir === null) return null
  const path = join(dir, 'pnpm-workspace.yaml')
  return {
    read: () => readFileSync(path, 'utf8'),
    write: (fileContent: string) => { writeFileSync(path, fileContent, 'utf8') },
  }
}

/** profile 的 package.json 路径；找不到 profile 目录时返回 null。 */
function profilePackageJson(): string | null {
  const dir = profileDir()
  return dir === null ? null : join(dir, 'package.json')
}

/** 读出 `dsh.profile.bundles`；读不到时返回 null。 */
export function readBundles(): string[] | null {
  const path = profilePackageJson()
  if (path === null) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      dsh?: { profile?: { bundles?: unknown } }
    }
    const bundles = parsed.dsh?.profile?.bundles
    if (!Array.isArray(bundles)) return null
    return bundles.filter((item): item is string => typeof item === 'string')
  } catch {
    return null
  }
}

/** 读出 profile package.json 的完整 dependencies 映射；读不到时返回 null。 */
export function readDependencies(): Record<string, string> | null {
  const path = profilePackageJson()
  if (path === null) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { dependencies?: unknown }
    const deps = parsed.dependencies
    if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim() !== '') out[k] = v
    }
    return out
  } catch {
    return null
  }
}

/** 允许的 npm 包名字符：防止路径穿越。 */
export const SAFE_PACKAGE_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i

/** 校验目标包目录严格落在 profile/node_modules 安全边界内。 */
export function safePackageDir(dir: string, name: string): string | null {
  if (!SAFE_PACKAGE_NAME.test(name)) return null
  const root = resolve(dir, 'node_modules')
  const dest = resolve(root, name)
  if (!dest.startsWith(root + sep)) return null
  return dest
}

/** 读取 node_modules/<name>/package.json 中的实际版本号；目录残缺或无效时返回 null。 */
export function readInstalledVersion(name: string, baseDir: string | null = profileDir()): string | null {
  if (baseDir === null) return null
  const pkgDir = safePackageDir(baseDir, name.trim())
  if (pkgDir === null) return null
  const pkgPath = join(pkgDir, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    if (typeof parsed.version !== 'string') return null
    const trimmed = parsed.version.trim()
    return trimmed === '' ? null : trimmed
  } catch {
    return null
  }
}

/** 读出依赖表里某个包的版本写法；没有这一行时返回 null。 */
export function readDependency(name: string): string | null {
  const path = profilePackageJson()
  if (path === null) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { dependencies?: Record<string, unknown> }
    const spec = parsed.dependencies?.[name]
    return typeof spec === 'string' ? spec : null
  } catch {
    return null
  }
}

/**
 * 把依赖表里某个包的版本写法改成指定值；没有这一行就补一行。
 * @param name - 包名。
 * @param version - 版本。
 * @returns 是否写入成功。
 */
export function setDependency(name: string, version: string): boolean {
  const path = profilePackageJson()
  if (path === null) return false
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { dependencies?: Record<string, string> }
    parsed.dependencies = { ...(parsed.dependencies ?? {}), [name]: version }
    writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * node_modules 里是否真有这个包。
 *
 * 只看目录在不在不够：市场更新失败后目录可能还在、里面已经被清空（实测残留 0 个文件）。
 */
export function hasPackage(name: string): boolean {
  const dir = profileDir()
  if (dir === null) return false
  const pkgDir = safePackageDir(dir, name.trim())
  return pkgDir !== null && existsSync(join(pkgDir, 'package.json'))
}

/**
 * 把 expected 里缺失的条目按原位置补进 current。
 *
 * 每个缺失项插在期望列表里它前一个（也已存在于当前列表的）插件之后，
 * 这样既补回了条目，也保住了原本的加载顺序。
 * @param current - 当前的 bundles。
 * @param expected - 更新前的 bundles 快照。
 * @param skip - 故意不补回的插件（正等重启解锁的那个）。
 * @returns 补全后的新数组；没有缺失时内容与 current 相同。
 */
export function mergeBundles(current: string[], expected: string[], skip?: string): string[] {
  const next = [...current]
  for (let i = 0; i < expected.length; i++) {
    const name = expected[i]
    if (name === skip || name === undefined || next.includes(name)) continue
    let at = 0
    for (let j = i - 1; j >= 0; j--) {
      const prev = expected[j]
      const found = prev === undefined ? -1 : next.indexOf(prev)
      if (found >= 0) { at = found + 1; break }
    }
    next.splice(at, 0, name)
  }
  return next
}

/**
 * 补回被摘掉的 bundles。
 *
 * 市场更新失败后会还原 package.json，却不还原它自己摘掉的 bundles，插件因此
 * 从"启用"变成"停用"（实测三条更新失败后三个插件全部消失）。只补缺失项，
 * 用户在此期间手动停用别的插件不受影响。
 * @param expected - 更新前的 bundles 快照。
 * @param skip - 故意不补回的插件（正等重启解锁的那个）。
 * @returns 是否真的写过文件。
 */
export function restoreBundles(expected: string[], skip?: string): boolean {
  const path = profilePackageJson()
  const current = readBundles()
  if (path === null || current === null) return false
  const merged = mergeBundles(current, expected, skip)
  if (merged.length === current.length) return false
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      dsh?: { profile?: { bundles?: unknown } }
    }
    if (parsed.dsh?.profile === undefined) return false
    parsed.dsh.profile.bundles = merged
    writeFileSync(path, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}
