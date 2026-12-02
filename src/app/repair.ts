/**
 * 市场失败后的缺失插件补装模块（app 层）。
 *
 * 独立于 update-flow 与 deferred-coordinator，避免两边为了复用补装能力产生反向依赖。
 */
import { logInfo } from '../infra/log.ts'

/** 补装所需的 profile 窄端口。 */
export interface RepairProfilePort {
  /** 读依赖表里某个包的版本写法。 */
  readDependency(name: string): string | null
  /** node_modules 里是否真有这个包。 */
  hasPackage(name: string): boolean
}

/** 补装所需的 pnpm 直装窄端口。 */
export interface RepairPnpmPort {
  /** 把包装到指定版本。 */
  install(name: string, target: string): Promise<{ ok: boolean; detail: string }>
}

/** 缺失插件补装依赖的最小窄接口集合。 */
export interface RepairDeps {
  profile: RepairProfilePort
  pnpm: RepairPnpmPort
}

/**
 * 市场失败后可能把插件连依赖行和 node_modules 一起删掉：实测 dsh-connect-workbuddy
 * 在关机时执行排队更新，失败后依赖、bundles、目录全没了，市场只留一条 broken 记录。
 * 这里按原版本用 pnpm 装回去（pnpm add 会同时写回依赖行）。
 *
 * @param deps - 只用 profile 与 pnpm 两个窄端口。
 * @param name - 包名。
 * @param from - 更新前装着的版本；拿不到就不动，避免装错版本。
 * @param log - 日志出口。
 * @returns 是否真的补装过。
 */
export async function repairRemoved(
  deps: RepairDeps,
  name: string,
  from: string | null,
  log: (message: string) => void = logInfo,
): Promise<boolean> {
  if (from === null || from === '') return false
  if (deps.profile.readDependency(name) !== null && deps.profile.hasPackage(name)) return false
  const back = await deps.pnpm.install(name, from)
  log(`补回被市场删掉的插件 ${name}@${from}：${back.ok ? '成功' : '失败'} ${back.detail}`)
  return back.ok
}
