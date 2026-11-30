/**
 * 模型调用。
 *
 * 通过宿主提供的模型服务生成播报正文。
 *
 * 注意：DSH 的上下文对象是**严格 getter**，读取没有写进 `inject` 的服务会
 * 抛异常而不是返回 undefined。这里所有访问都做了隔离，取不到就当没有，
 * 绝不让模型服务缺失把整个插件拖垮（早先正是这个未捕获异常让 apply 中断、
 * 路由一条都没注册，界面表现为 HTTP 404）。
 */
import type { LlmClient } from './broadcast.ts'

/** 宿主模型服务的最小子集。 */
interface LlmService {
  stream(options: unknown): AsyncIterable<unknown>
}

/** 从流块里尽力取出文本。 */
function chunkText(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk
  const record = chunk as { text?: unknown; delta?: unknown; content?: unknown } | null
  if (record === null || typeof record !== 'object') return ''
  for (const key of ['text', 'delta', 'content'] as const) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return ''
}

/** 安全读取一个属性：宿主 getter 抛错时返回 undefined。 */
function safeGet(owner: unknown, key: string): unknown {
  if (owner === null || owner === undefined) return undefined
  try {
    return (owner as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

/** 判断某个值像不像模型服务。 */
function looksLikeLlm(value: unknown): value is LlmService {
  return value !== null && value !== undefined && typeof (value as LlmService).stream === 'function'
}

/**
 * 构造模型客户端。
 * @param service - 宿主模型服务。
 * @param options - 供应商与模型标识。
 * @returns 可注入的客户端。
 */
export function createLlmClient(
  service: LlmService,
  options: { provider?: string; model?: string; reasoningEffort?: string },
): LlmClient {
  return {
    async complete(prompt: string): Promise<string> {
      const parts: string[] = []
      for await (const chunk of service.stream({
        ...(options.provider === undefined || options.provider === '' ? {} : { provider: options.provider }),
        ...(options.model === undefined || options.model === '' ? {} : { model: options.model }),
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
        messages: [{ role: 'user', content: prompt }],
      })) {
        parts.push(chunkText(chunk))
      }
      return parts.join('')
    },
  }
}

/**
 * 从宿主上下文里找模型服务。
 *
 * 依次尝试 `ctx.get('llm')`、`ctx.remote.llm`、`ctx.llm`，每次访问都隔离，
 * 任何一个抛错都继续试下一个。
 * @param ctx - 宿主上下文。
 * @returns 模型服务；找不到时 null。
 */
export function findLlmService(ctx: unknown): LlmService | null {
  if (ctx === null || ctx === undefined) return null

  const get = safeGet(ctx, 'get')
  if (typeof get === 'function') {
    try {
      const direct = (get as (name: string) => unknown).call(ctx, 'llm')
      if (looksLikeLlm(direct)) return direct
    } catch {
      // 该服务未注册，继续尝试其它路径。
    }
  }

  const remote = safeGet(ctx, 'remote')
  const remoteLlm = safeGet(remote, 'llm')
  if (looksLikeLlm(remoteLlm)) return remoteLlm

  const direct = safeGet(ctx, 'llm')
  if (looksLikeLlm(direct)) return direct

  return null
}
