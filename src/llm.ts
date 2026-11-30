/**
 * 模型调用。
 *
 * 通过宿主提供的模型服务生成播报正文。服务对象优先从 `ctx.remote.llm`
 * 取（新版宿主），取不到再退回 `ctx.llm`（旧版），两者取不到就报错，
 * 由上层记录并补写。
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
 * @param ctx - 宿主上下文。
 * @returns 模型服务；找不到时 null。
 */
export function findLlmService(ctx: unknown): LlmService | null {
  const record = ctx as { llm?: unknown; remote?: unknown; get?: (k: string) => unknown } | null
  if (record === null || record === undefined) return null
  const candidates: unknown[] = []
  if (typeof record.get === 'function') candidates.push(record.get('llm'))
  const remote = record.remote as { llm?: unknown } | undefined
  if (remote !== undefined) candidates.push(remote.llm)
  candidates.push(record.llm)
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && typeof (candidate as LlmService).stream === 'function') {
      return candidate as LlmService
    }
  }
  return null
}
