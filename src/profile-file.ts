/**
 * profile 配置文件的真实读写。
 *
 * 路径优先用宿主注入的 `DSH_PROFILE_DIR`。但实测官方桌面端**不注入**这个
 * 变量（dshmarket 自己也完全不读它，而是自己拼 `<DSH_HOME>/profiles/<profile>`），
 * 所以只认这个变量会让豁免写入静默失效——表现为"点了更新，市场仍报暂缓"。
 *
 * 这里改成候选列表：注入目录 → `<DSH_HOME>/profiles/<profile>` → `~/.dsh/profiles/desktop`，
 * 取第一个真实存在 `pnpm-workspace.yaml` 的目录。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { ConfigFile } from './exemption.ts'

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
