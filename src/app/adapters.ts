/**
 * 生产适配器集中装配工厂（app 层）。
 *
 * 仅供 src/index.ts 与测试/假宿主复用；各应用编排模块按需定义并依赖自己的窄端口，
 * 不直接依赖此处的整包宽 Adapters 类型。
 */
import type { HistoryEntry, Snapshot, UpdateItem, UpdateOutcome } from '../shared/types.ts'
import type { HistoryRepository } from '../domain/history.ts'
import { createHistoryRepository } from '../domain/history.ts'
import type { MachineActions } from '../domain/restart-machine.ts'
import { createHistoryStore } from '../infra/history-store.ts'
import type { HostActionOptions } from '../infra/host-actions.ts'
import { createHostActions, setPluginEnabled } from '../infra/host-actions.ts'
import {
  createMarketClient,
  createUpdateApi,
  detect,
  fetchInstalledVersions,
  fetchOperationState,
  rollbackOperation,
  waitForMarketReady,
} from '../infra/market.ts'
import { directUpdate } from '../infra/pnpm-update.ts'
import type { ConfigFile } from '../infra/profile-file.ts'
import {
  hasPackage,
  profileDirs,
  readBundles,
  readDependencies,
  readDependency,
  readInstalledVersion,
  restoreBundles,
  workspaceFile,
} from '../infra/profile-file.ts'
import { updateOne } from './updater.ts'

/** 市场：检测、更新、操作状态、已装版本、回退、健康探针。 */
export interface MarketAdapter {
  /** 跑一次检测。 */
  detect(): Promise<Snapshot>
  /** 触发一个插件的更新并等到终态。 */
  update(item: UpdateItem): Promise<UpdateOutcome>
  /** 查询一个市场操作的状态；操作已不存在时返回 null。 */
  operationState(operationId: string): Promise<{ state: string; installedVersion?: string } | null>
  /** 读取市场记录的已装版本表。 */
  installedVersions(): Promise<Record<string, string> | null>
  /** 等宿主 Web 服务就绪。 */
  waitReady(): Promise<boolean>
  /** 回退到某次更新前的恢复点。 */
  rollback(operationId: string): Promise<{ ok: boolean; message?: string }>
  /** 检测某插件当前是否处于损坏状态（可选，用于异常自动回退）。 */
  isBroken?(name: string): Promise<boolean>
}

/** pnpm 直装兜底。 */
export interface PnpmAdapter {
  /** 把包装到指定版本；包名与版本校验在真实实现里。 */
  install(name: string, target: string): Promise<{ ok: boolean; detail: string }>
  /** 清理损坏残留目录后重新直装（可选）。 */
  reinstall?(name: string, target: string): Promise<{ ok: boolean; detail: string }>
}

/** profile 文件与插件启停。 */
export interface ProfileAdapter {
  /** `pnpm-workspace.yaml` 的读写句柄（写发布年龄豁免）。 */
  workspaceFile(): ConfigFile | null
  /** 候选 profile 目录，用于失败时说明找过哪里。 */
  profileDirs(): string[]
  /** 读出 `dsh.profile.bundles`。 */
  readBundles(): string[] | null
  /** 读出完整的 dependencies 依赖表。 */
  readDependencies(): Record<string, string> | null
  /** 读取 node_modules 中某包的实际版本号；残缺时返回 null。 */
  readInstalledVersion(name: string): string | null
  /** 读依赖表里某个包的版本写法。 */
  readDependency(name: string): string | null
  /** node_modules 里是否真有这个包。 */
  hasPackage(name: string): boolean
  /** 补回被市场摘掉的 bundles。 */
  restoreBundles(expected: string[], skip?: string): boolean
  /** 启用插件。 */
  enablePlugin(name: string): Promise<{ ok: boolean; message?: string }>
  /** 停用插件。 */
  disablePlugin(name: string): Promise<{ ok: boolean; message?: string }>
  /** 重启链路需要的宿主动作（含启用插件）。 */
  hostActions(options?: HostActionOptions): MachineActions
}

/** 更新历史。 */
export interface HistoryAdapter {
  /** 读全部历史。 */
  load(): Promise<HistoryEntry[]>
  /** 追加一条并落盘，返回新的完整列表。 */
  append(entry: HistoryEntry): Promise<HistoryEntry[]>
  /** 整份写回：保留期清理与"已回退"标记需要改旧记录。 */
  replace(entries: HistoryEntry[]): Promise<void>
}

/** 四类适配器的集合。 */
export interface Adapters {
  market: MarketAdapter
  pnpm: PnpmAdapter
  profile: ProfileAdapter
  history: HistoryAdapter
}

/** 真实市场适配器：所有 HTTP 细节仍留在 infra/market.ts 与 app/updater.ts。 */
function createMarketAdapter(): MarketAdapter {
  const client = createMarketClient()
  const api = createUpdateApi()
  return {
    detect: () => detect(client),
    update: (item) => updateOne(api, item),
    operationState: (operationId) => fetchOperationState(operationId),
    installedVersions: () => fetchInstalledVersions(),
    waitReady: () => waitForMarketReady(),
    rollback: (operationId) => rollbackOperation(operationId),
    isBroken: async (name: string) => {
      // 如果包在 node_modules 中缺失 package.json 或已装版本表里丢失，视为已损坏。
      if (!hasPackage(name)) return true
      const versions = await fetchInstalledVersions()
      if (versions === null) return false
      return versions[name] === undefined
    },
  }
}

/** 真实 pnpm 适配器。 */
function createPnpmAdapter(): PnpmAdapter {
  return {
    install: (name, target) => directUpdate(name, target),
    reinstall: (name, target) => directUpdate(name, target, { clean: true }),
  }
}

/** 真实 profile 适配器。 */
function createProfileAdapter(): ProfileAdapter {
  return {
    workspaceFile,
    profileDirs,
    readBundles,
    readDependencies,
    readDependency,
    readInstalledVersion,
    hasPackage,
    restoreBundles,
    enablePlugin: (name) => setPluginEnabled(name, true),
    disablePlugin: (name) => setPluginEnabled(name, false),
    hostActions: (options) => createHostActions(options),
  }
}

/** 真实历史适配器。 */
function createHistoryAdapter(): HistoryRepository {
  return createHistoryRepository(createHistoryStore())
}

/** 生产适配器构造选项。 */
export interface CreateAdaptersOptions {
  /** 可选注入外部已有历史仓库实例，避免入口装配构造后再丢弃临时实例。 */
  history?: HistoryAdapter
}

/** 构造生产环境使用的四类适配器。 */
export function createAdapters(options?: CreateAdaptersOptions): Adapters {
  return {
    market: createMarketAdapter(),
    pnpm: createPnpmAdapter(),
    profile: createProfileAdapter(),
    history: options?.history ?? createHistoryAdapter(),
  }
}
