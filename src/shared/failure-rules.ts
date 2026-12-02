/**
 * 失败码常量与纯分类规则（零外部依赖，前后端与领域层唯一真相来源）。
 *
 * 顺序是硬性的：文件被占用（restart）必须排在可重试（retry）前面，
 * 否则 Windows 下替换正在被打开的文件失败会被当成临时故障，无限重试。
 */
import type { FailureAction } from './types.ts'

/** 失败码常量表：产生失败的地方引用常量，判断失败的地方走 classifyFailure()。 */
export const FAILURE_CODE = {
  /** 插件 bundle 正被运行中的进程占用，只有重启能解锁。 */
  bundleInUse: 'bundle-in-use',
  /** 市场要求重启后才能继续。 */
  restartRequired: 'RESTART_REQUIRED',
  /** 市场有其它更新在跑。 */
  operationBusy: 'OPERATION_BUSY',
  /** 有 agent 会话正在运行。 */
  agentsRunning: 'AGENTS_RUNNING',
  /** 等待会话让出的屏障丢了。 */
  agentBarrierLost: 'AGENT_BARRIER_LOST',
  /** 插件目录被清空或包不完整，直装会再撞一次 145，需要重装。 */
  notInstalled: 'NOT_INSTALLED',
  /** 市场报告更新失败。 */
  updateFailed: 'UPDATE_FAILED',
  /** 轮询等不到终态。 */
  updateTimeout: 'UPDATE_TIMEOUT',
  /** 触发更新时抛错。 */
  startFailed: 'START_FAILED',
  /** 排队登记失效（宿主重启过，那次排队不可能再执行）。 */
  pendingLost: 'PENDING_LOST',
  /** 排队超时仍未落地。 */
  pendingTimeout: 'PENDING_TIMEOUT',
  /** 延迟更新收尾时没有更具体的原因。 */
  deferredFailed: 'DEFERRED_FAILED',
} as const

/** 市场 HTTP 失败码前缀。 */
export const HTTP_FAILURE_PREFIX = 'HTTP_'

/** 排队终态失败码前缀。 */
export const QUEUED_FAILURE_PREFIX = 'QUEUED_'

/** 把 HTTP 状态码变成失败码。 */
export function httpFailureCode(status: number): string {
  return `${HTTP_FAILURE_PREFIX}${status}`
}

/** 把排队终态变成失败码。 */
export function queuedFailureCode(state: string): string {
  return `${QUEUED_FAILURE_PREFIX}${state.toUpperCase()}`
}

/** 从 HTTP 失败码里解析状态码；不是 HTTP 失败时返回 null。 */
export function parseHttpFailureStatus(code: string): number | null {
  if (!code.startsWith(HTTP_FAILURE_PREFIX)) return null
  const status = Number(code.slice(HTTP_FAILURE_PREFIX.length))
  return Number.isInteger(status) ? status : null
}

/** 失败码 → 动作。 */
export const FAILURE_CODE_ACTIONS: Readonly<Record<string, FailureAction>> = {
  [FAILURE_CODE.bundleInUse]: 'restart',
  [FAILURE_CODE.restartRequired]: 'restart',
  [FAILURE_CODE.notInstalled]: 'reinstall',
  [FAILURE_CODE.operationBusy]: 'retry',
  [FAILURE_CODE.agentsRunning]: 'retry',
  [FAILURE_CODE.agentBarrierLost]: 'retry',
  [FAILURE_CODE.updateFailed]: 'abandon',
  [FAILURE_CODE.updateTimeout]: 'abandon',
  [FAILURE_CODE.startFailed]: 'abandon',
  [FAILURE_CODE.pendingLost]: 'abandon',
  [FAILURE_CODE.pendingTimeout]: 'abandon',
  [FAILURE_CODE.deferredFailed]: 'abandon',
}

/** 失败文案 → 动作；按优先级排列。 */
export const FAILURE_TEXT_ACTIONS: ReadonlyArray<readonly [RegExp, FailureAction]> = [
  [
    /bundle[ _-]in[ _-]use|os error 32\b|\bEPERM\b|\bEBUSY\b|另一个程序|正在使用此文件|进程无法访问|正在被打开|被占用|being used by another process/i,
    'restart',
  ],
  [
    /NOT_INSTALLED|os error 145\b|\bENOTEMPTY\b|目录不是空|directory not empty|包损坏|插件目录[^，。]*不存在/i,
    'reinstall',
  ],
  [
    /OPERATION_BUSY|AGENTS_RUNNING|AGENT_BARRIER_LOST|市场忙|会话正在运行|有会话在跑/i,
    'retry',
  ],
]

/** 描述失败所需的最少字段。 */
export interface RawFailure {
  code?: string
  message?: string
  retryable?: boolean
}

/** 按码归类；含 HTTP_<状态码>。没有对应项时返回 null。 */
function codeAction(code: string): FailureAction | null {
  const known = FAILURE_CODE_ACTIONS[code]
  if (known !== undefined) return known
  const status = parseHttpFailureStatus(code)
  if (status === null) return null
  // 限流与服务端临时故障值得等下一轮；其余 HTTP 错误重试也不会变。
  return status === 429 || status >= 500 ? 'retry' : 'abandon'
}

/** 按文案归类；先命中的规则优先。 */
function textAction(text: string): FailureAction | null {
  for (const [pattern, action] of FAILURE_TEXT_ACTIONS) {
    if (pattern.test(text)) return action
  }
  return null
}

/**
 * 把一次失败归成四个动作之一（零外部依赖的纯函数分类）。
 *
 * @param raw - 失败码与文案；没有失败信息时按放弃处理。
 * @returns 该做什么。
 */
export function classifyFailure(raw: RawFailure | undefined | null): FailureAction {
  if (raw === undefined || raw === null) return 'abandon'
  const byCode = raw.code === undefined || raw.code === '' ? null : codeAction(raw.code)
  if (byCode === 'restart') return 'restart'

  const byText = textAction(`${raw.code ?? ''} ${raw.message ?? ''}`)
  if (byText === 'restart') return 'restart'
  if (byCode === 'reinstall' || byText === 'reinstall') return 'reinstall'
  if (byCode === 'retry' || byText === 'retry' || raw.retryable === true) return 'retry'
  return 'abandon'
}
