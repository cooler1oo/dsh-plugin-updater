/**
 * 插件更新台前后端唯一共享契约类型定义（零外部依赖）。
 */
export type { UpdaterConfig } from './config.ts'

/** 单个插件的更新状态。 */
export interface UpdateItem {
  /** 包名，如 `billion-context`。 */
  name: string
  /** 安装来源：`npm` 或 `github`。 */
  source: string
  /** 当前已安装版本。 */
  installed: string
  /** 可安装的目标版本；无更新时为 null。 */
  target: string | null
  /** 是否被发布年龄策略暂缓（需要加豁免才能装）。 */
  held: boolean
  /** 暂缓到期时间（ISO 字符串）；不暂缓时为 null。 */
  heldUntil: string | null
}

/** 一次检测的完整结果。 */
export interface UpdateSnapshot {
  /** 最近一次检测时间（ISO 字符串）。 */
  checkedAt: string
  /** 检测到的可更新项。 */
  items: UpdateItem[]
  /** 扫描的插件总数。 */
  total: number
  /** 检测失败时的错误信息。 */
  error?: string
}

/** 向后兼容别名：等同于 UpdateSnapshot。 */
export type Snapshot = UpdateSnapshot

/** 单条手动更新的附加选项。 */
export interface UpdateOptions {
  /** 用户已二次确认跨大版本升级。 */
  confirmMajor?: boolean
}

/** 单条手动更新的基础返回结构。 */
export interface UpdateResult {
  ok: boolean
  message?: string
  halted?: boolean
  requiresMajorConfirm?: boolean
}

/** 失败后该做什么。 */
export type FailureAction = 'retry' | 'restart' | 'reinstall' | 'abandon'

/** 失败信息。 */
export interface Failure {
  code: string
  message: string
  retryable?: boolean
}

/**
 * 一次更新的结局。
 *
 * - succeeded：已经装好
 * - retryable：稍后再试可能成功（市场忙、有会话占用）
 * - restart-required：文件被占用，必须重启 DSH 才能继续
 * - reinstall-required：包已损坏或目录被清空，需要重装
 * - permanent：重试也不会好
 * - deferred：已排进市场/重启队列，还没执行
 * - skipped：市场认为无需动作，或插件不在可更新列表
 */
export type UpdateStatus =
  | 'succeeded'
  | 'retryable'
  | 'restart-required'
  | 'reinstall-required'
  | 'permanent'
  | 'deferred'
  | 'skipped'

/** 一次更新的结果。 */
export interface UpdateOutcome {
  name: string
  /** 市场操作 id；回退需要它。 */
  operationId?: string
  from: string
  to: string
  /**
   * succeeded：已装好；failed：失败；skipped：市场认为无需动作；
   * deferred：已排进市场队列，等条件满足后自行执行。
   */
  result: 'succeeded' | 'failed' | 'skipped' | 'deferred'
  failure?: Failure
  /** 给人看的补充说明（例如排队原因）。 */
  note?: string
  finishedAt: string
  /**
   * 对外的结局分类。
   *
   * 控制台与历史都读这一个字段，不再各自拿失败码猜结局。
   */
  status?: UpdateStatus
  /** 失败码；成功时没有。 */
  failureCode?: string
  /** 失败后该做什么；由 failure 统一分类，调用方据此决定下一步。 */
  action?: FailureAction
  /** 是否必须重启 DSH 才能完成。 */
  needsRestart?: boolean
  /** 本次尝试结束时的已装版本。 */
  installedVersion?: string
  /** 本次编排的耗时（毫秒）。 */
  durationMs?: number
}

/** 历史记录的执行方式。 */
export type Trigger = 'auto' | 'manual' | 'restart-resume'

/** 一条历史记录。 */
export interface HistoryEntry extends UpdateOutcome {
  /** 谁触发的：自动、手动，或重启后补做。 */
  trigger: Trigger
  /** 是否走了重启链路。 */
  restarted?: boolean
  /** 结局分类；写历史前一定填好。 */
  status: UpdateStatus
  /** 该成功记录被回退的时间（ISO 字符串）；未回退或旧数据没有此字段。 */
  rolledBackAt?: string
  /** 回退到了哪个版本。 */
  rolledBackTo?: string
}

/** 一个可回退的版本。 */
export interface RollbackOption {
  /** 旧版本号，也就是那次成功更新之前的版本。 */
  version: string
  /** 那次成功更新的完成时间（ISO 字符串）。 */
  at: string
  /** 市场操作 id；没有时只能走直装。 */
  operationId?: string
}

/** 一条发布说明（GitHub Release）。 */
export interface ReleaseNote {
  /** 版本 tag，如 v1.5.1。 */
  tag: string
  /** 发布标题。 */
  title: string
  /** 发布说明正文，已去掉 HTML。 */
  body: string
}

/** 更新说明命中的兜底来源。 */
export type ChangelogSource = 'github-release' | 'repo-changelog' | 'npm-cdn' | 'local-package'

/** 一次更新说明查询的结果：releases 为主数据，commits 仅作向后兼容的可选空字段。 */
export interface ChangelogResult {
  /** 说明来源：releases 表示版本发布说明，none 表示没有。 */
  kind: 'releases' | 'none'
  /** 实际命中的兜底来源；kind 为 releases 时填写。 */
  source?: ChangelogSource
  /** 发布说明列表；仅 kind 为 releases 时非空。 */
  releases: ReleaseNote[]
  /** 保留兼容字段，恒为空数组。 */
  commits?: Array<{ sha: string; message: string; date: string }>
}

/** 延迟更新的阶段；drain 只用 pending 与收尾结果，restart 走完整链路。 */
export type Phase =
  | 'idle'
  | 'pending'
  | 'stopping'
  | 'relaunching'
  | 'updating'
  | 'reenabling'
  | 'converged'
  | 'failed'

/** 待办来源。 */
export type DeferredSource = 'drain' | 'restart'

/** 重启触发模式：自动批次走自动重启，手动更新/回退等用户点击一键重启。 */
export type RestartMode = 'auto' | 'manual'

/** 批量重启清单中的单个插件项。 */
export interface RestartItem {
  packageName: string
  target: string
}

/** 延迟更新失败原因。 */
export interface DeferredFailure {
  code: string
  message: string
}

/** 一项延迟更新的状态；restart 落盘的 MachineState 就是它。 */
export interface DeferredState {
  phase: Phase
  /** 目标插件名（批量重启时保留首项，兼容旧版单包磁盘文件）。 */
  packageName: string
  /** 目标版本（批量重启时保留首项，兼容旧版单包磁盘文件）。 */
  target: string
  /** 来源：市场排队还是跨重启协调。 */
  source: DeferredSource
  /** 登记时间（ISO 字符串）。 */
  since: string
  /** restart：同一更新批次中全部待重启插件清单；缺省时回退到顶层单包字段。 */
  items?: RestartItem[]
  /** restart：触发模式（缺省按 auto 兼容旧磁盘文件）。 */
  mode?: RestartMode
  /** drain：排队说明，给界面和日志看。 */
  note?: string
  /** drain：市场那次操作的 id，收尾时用它查操作状态。 */
  operationId?: string
  /** drain：排队前的已装版本，失败补装时用。 */
  from?: string
  /** 进入 relaunching 前的 bootId，用于判断是否真的重启过。 */
  bootBefore?: string
  /** 失败时的原因。 */
  failure?: DeferredFailure
  /** 已重试次数。 */
  attempts: number
  updatedAt: string
}

/** 对外状态接口的排队投影视图。 */
export interface PendingView {
  name: string
  operationId: string
  note: string
  since: string
}

/** 对外状态接口的重启视图：如实透出等待、重启中与失败原因。 */
export interface RestartView {
  name: string
  target: string
  attempts: number
  phase: 'pending' | 'relaunching' | 'failed'
  mode: RestartMode
  items: RestartItem[]
  failureMessage?: string
}
