/**
 * profile 配置文件的真实读写。
 *
 * 路径从 `DSH_PROFILE_DIR` 读；它由 DSH 在启动时注入。读不到时返回
 * null，调用方据此跳过豁免而不是猜测路径。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ConfigFile } from './exemption.ts'

/** 定位 `pnpm-workspace.yaml`；找不到时返回 null。 */
export function workspaceFile(): ConfigFile | null {
  const dir = process.env.DSH_PROFILE_DIR
  if (typeof dir !== 'string' || dir === '') return null
  const path = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(path)) return null
  return {
    read: () => readFileSync(path, 'utf8'),
    write: (content: string) => { writeFileSync(path, content, 'utf8') },
  }
}
