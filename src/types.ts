/** 插件更新台共享类型定义。 */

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
export interface Snapshot {
  /** 最近一次检测时间（ISO 字符串）。 */
  checkedAt: string
  /** 检测到的可更新项。 */
  items: UpdateItem[]
  /** 扫描的插件总数。 */
  total: number
  /** 检测失败时的错误信息。 */
  error?: string
}

/** 配置项（与 spec 的基础组 / 高级组对应）。 */
export interface UpdaterConfig {
  autoUpdate: boolean
  checkIntervalMinutes: number
  activeWindow: string
  allowRestart: boolean
  restartWhenIdleOnly: boolean
  hideWindowOnRestart: boolean
  broadcastTime: string
  broadcastProvider: string
  broadcastModel: string
  /** 自定义接口地址（OpenAI 兼容的 base URL）。 */
  broadcastCustomBaseUrl: string
  /** 自定义接口密钥；只存本机配置文件。 */
  broadcastCustomApiKey: string
  broadcastReasoningEffort: string
  autoRollback: boolean
  notifyMode: 'banner' | 'silent'
}
