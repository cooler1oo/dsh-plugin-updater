/**
 * 失败原因的中文说明。
 *
 * 分组沿用 failure.ts 的 outcome()（重启 / 重装 / 重试 / 放弃），这里只在
 * 组内把能识别的具体线索说清楚：文件占用、目录不完整、市场忙、会话在跑、
 * 网络、超时、HTTP 状态、版本校验。原始英文报错由界面另显示，不拼进这句。
 */
import type { FailureAction } from './failure.ts'
import { FAILURE_CODE, HTTP_FAILURE_PREFIX, outcome } from './failure.ts'

/** 未命中任何已知类型时的固定短语。 */
export const UNKNOWN_FAILURE_MESSAGE = '插件更新失败（未知原因）'

/** 网络层失败：连不上、被中断。 */
const NETWORK = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|network|网络|连接失败|连不上/i

/** 超时：市场一直没给出终态。 */
const TIMEOUT = /timeout|timed out|超时|aborted/i

/** 版本校验：版本号不合法或市场要求版本不匹配。 */
const VERSION = /版本校验|版本不匹配|版本号.*(非法|不合法)|invalid version|version (mismatch|invalid)|semver/i

/** 描述失败所需的最少字段。 */
export interface FailureLike {
  code?: string
  message?: string
}

/** 从 HTTP 失败码里取状态码；不是 HTTP 失败时返回 null。 */
function httpStatus(code: string): number | null {
  if (!code.startsWith(HTTP_FAILURE_PREFIX)) return null
  const status = Number(code.slice(HTTP_FAILURE_PREFIX.length))
  return Number.isInteger(status) ? status : null
}

/** 按失败码给出更具体的一句。 */
const CODE_MESSAGES: Readonly<Record<string, string>> = {
  [FAILURE_CODE.operationBusy]: '市场正忙（有更新操作在跑），稍后自动重试',
  [FAILURE_CODE.agentsRunning]: '有会话正在运行，等会话结束后自动重试',
  [FAILURE_CODE.agentBarrierLost]: '等待会话让出时出错，稍后自动重试',
  [FAILURE_CODE.startFailed]: '发起更新请求失败',
  [FAILURE_CODE.updateFailed]: '市场报告这次更新失败，没有给出更具体的原因',
  [FAILURE_CODE.pendingLost]: '排队记录已失效（DSH 重启过），需要重新发起更新',
  [FAILURE_CODE.pendingTimeout]: '排队超时，更新没有执行',
  [FAILURE_CODE.deferredFailed]: '延迟更新收尾失败',
}

/**
 * 把一次失败翻译成一句中文原因。
 *
 * @param failure - 失败码与原始报错；没有失败信息时按未知原因处理。
 * @returns 一句中文原因，不含原始报错。
 */
export function describeFailure(failure: FailureLike | undefined): string {
  if (failure === undefined || failure === null) return UNKNOWN_FAILURE_MESSAGE
  const action: FailureAction = outcome(failure)

  // 这两类是硬性的：文件被占用只能重启，目录不完整只能重装。
  if (action === 'restart') return '插件文件正被运行中的 DSH 占用，重启 DSH 后才能更新'
  if (action === 'reinstall') return '插件目录不完整或安装包已损坏，需要重新安装'

  const status = httpStatus(failure.code ?? '')
  if (status !== null) {
    if (status === 429) return '市场正忙（请求太多），稍后自动重试'
    if (status >= 500) return `市场服务暂时不可用（HTTP ${status}），稍后自动重试`
    return `市场拒绝了这次更新（HTTP ${status}）`
  }

  const text = `${failure.code ?? ''} ${failure.message ?? ''}`
  const known = CODE_MESSAGES[failure.code ?? '']
  if (known !== undefined) return known
  if (NETWORK.test(text)) return '网络连接失败，连不上市场服务'
  if (TIMEOUT.test(text)) return '等待市场响应超时'
  if (VERSION.test(text)) return '版本校验失败：市场不接受这个版本号'
  // outcome() 判为可重试、但没命中更具体线索的（市场忙、会话占用等）。
  if (action === 'retry') return '市场正忙或有会话在运行，稍后自动重试'
  return UNKNOWN_FAILURE_MESSAGE
}
