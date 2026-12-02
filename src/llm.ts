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

/** 提供商下面的一个模型。 */
export interface ModelInfo {
  id: string
  name: string
  /** 该模型声明支持的思考强度；拿不到时省略。 */
  efforts?: string[]
  /** 该模型的默认思考强度；省略表示沿用提供商默认。 */
  defaultEffort?: string
}

/** 一个提供商和它可选的模型。 */
export interface ProviderCatalog {
  id: string
  name: string
  models: ModelInfo[]
}

/** 宿主模型服务的最小子集。 */
interface LlmService {
  stream(options: unknown): AsyncIterable<unknown>
  listProviders?(): unknown
  listConfigurableProviders?(): unknown
  listModels?(provider: string): unknown
}

/** 从流块里取出正文；推理过程的文本不算正文。 */
function chunkText(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk
  const record = chunk as { type?: unknown; text?: unknown; delta?: unknown; content?: unknown } | null
  if (record === null || typeof record !== 'object') return ''
  if (record.type === 'reasoning-delta') return ''
  for (const key of ['text', 'delta', 'content'] as const) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return ''
}

/** 把终止块的原因说清楚：宿主的 reason 是对象（{kind, failure}），不是字符串。 */
export function describeFinish(chunk: unknown): string {
  const reason = (chunk as { reason?: unknown } | null)?.reason
  if (reason === null || reason === undefined) return '无'
  if (typeof reason === 'string') return reason
  const record = reason as { kind?: unknown; failure?: { message?: unknown; code?: unknown } }
  const kind = typeof record.kind === 'string' ? record.kind : '未知'
  const failure = record.failure
  if (failure === undefined || failure === null || typeof failure !== 'object') return kind
  const message = typeof failure.message === 'string' ? failure.message : ''
  const code = typeof failure.code === 'string' && failure.code !== '' ? `code=${failure.code}` : ''
  const detail = [message, code].filter(item => item !== '').join('，')
  return detail === '' ? kind : `${kind}：${detail}`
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
  options: { provider?: string; model?: string; reasoningEffort?: string; trace?: (chunk: unknown) => void },
): LlmClient {
  /** 发一次请求并收齐流；思考强度按传入值走。 */
  const attempt = async (prompt: string, withEffort: boolean): Promise<{ body: string; finish: string; received: number }> => {
    const parts: string[] = []
    let finish = ''
    let received = 0
    for await (const chunk of service.stream({
      ...(options.provider === undefined || options.provider === '' ? {} : { provider: options.provider }),
      ...(options.model === undefined || options.model === '' ? {} : { model: options.model }),
      ...(withEffort && options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      // 宿主要求消息内容是一组内容块；直接给字符串会被适配器丢掉，模型只收到空输入。
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }],
    })) {
      received += 1
      options.trace?.(chunk)
      if ((chunk as { type?: unknown } | null)?.type === 'finish') finish = describeFinish(chunk)
      parts.push(chunkText(chunk))
    }
    return { body: parts.join(''), finish, received }
  }
  return {
    async complete(prompt: string): Promise<string> {
      let result = await attempt(prompt, options.reasoningEffort !== undefined)
      // 不少模型只支持部分思考强度（例如 workbuddy 的 hy4flash-free 只认 high），
      // 传 low 会被适配器直接拒绝并回一个空的终止块；去掉强度再试一次即可正常出文。
      if (result.body.trim() === '' && options.reasoningEffort !== undefined
        && /UNSUPPORTED_REASONING_EFFORT|reasoning effort/i.test(result.finish)) {
        result = await attempt(prompt, false)
      }
      // 空结果最常见的原因是调用参数不对，把 finish 原因与收到几块带出去才查得动。
      if (result.body.trim() === '') {
        throw new Error(`模型返回空内容（finish: ${result.finish === '' ? '无' : result.finish}，收到 ${result.received} 块）`)
      }
      return result.body
    },
  }
}

/** 一次试调模型拿到的流块摘要。 */
export interface LlmProbeResult {
  ok: boolean
  /** 模型回复的正文；失败时没有。 */
  text?: string
  /** 失败原因。 */
  error?: string
  /** 收到的每个流块的类型、文本长度与终止块的失败原因。 */
  chunks: Array<{ type: string; length: number; reason?: string }>
}

/**
 * 用当前配置试调一次模型，并把收到的流块摘要带回来。
 *
 * 播报连续几天只记「模型返回空内容」，查不动；这里把流块类型与 finish 原因暴露出来，
 * 设置页的「测试模型」也用它。
 * @param service - 宿主模型服务。
 * @param options - 提供商、模型、思考强度。
 * @param prompt - 试调用的话；越短越省。
 * @param timeoutMs - 超时时间。
 * @returns 试调结果。
 */
export async function probeLlm(
  service: LlmService,
  options: { provider?: string; model?: string; reasoningEffort?: string },
  prompt = '只回复两个字：可用',
  timeoutMs = 30_000,
): Promise<LlmProbeResult> {
  const chunks: Array<{ type: string; length: number; reason?: string }> = []
  const client = createLlmClient(service, {
    ...options,
    trace: (chunk) => {
      const type = typeof (chunk as { type?: unknown } | null)?.type === 'string'
        ? String((chunk as { type: string }).type)
        : typeof chunk
      chunks.push(type === 'finish'
        ? { type, length: chunkText(chunk).length, reason: describeFinish(chunk) }
        : { type, length: chunkText(chunk).length })
    },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<{ ok: false; error: string }>(resolve => {
    timer = setTimeout(() => { resolve({ ok: false, error: `模型在 ${Math.round(timeoutMs / 1000)} 秒内没有返回` }) }, timeoutMs)
    timer.unref?.()
  })
  const call = client.complete(prompt).then(
    text => ({ ok: true as const, text }),
    (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
  )
  try {
    const result = await Promise.race([call, timeout])
    return { ...result, chunks }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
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

type UnknownRecord = Record<string, unknown>

/** 取一个名字字段，缺失时回退到 id。 */
function pickName(record: UnknownRecord, keys: readonly string[], fallback: string): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return fallback
}

/**
 * 读出宿主当前可用的提供商与模型。
 *
 * 与其它插件在同一宿主版本上的做法一致：先 `listProviders()`，没有就退到
 * `listConfigurableProviders()`，再逐个 `listModels(id)`。任何一步抛错都当空的，
 * 界面退化成手动填写，不至于打不开设置页。
 * @param service - 宿主模型服务；可能为 null。
 * @returns 提供商目录，顺序跟随宿主。
 */
export async function listModelProviders(service: LlmService | null): Promise<ProviderCatalog[]> {
  if (service === null) return []
  const invoke = (key: string, ...args: unknown[]): unknown => {
    const fn = safeGet(service, key)
    if (typeof fn !== 'function') return undefined
    try { return (fn as (...a: unknown[]) => unknown).apply(service, args) } catch { return undefined }
  }

  let raw = await invoke('listProviders')
  if (!Array.isArray(raw) || raw.length === 0) raw = await invoke('listConfigurableProviders')
  if (!Array.isArray(raw)) return []

  const catalog: ProviderCatalog[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as UnknownRecord
    const id = typeof record.id === 'string' ? record.id : typeof record.provider === 'string' ? record.provider : ''
    if (id === '') continue
    const models: ModelInfo[] = []
    const listed = await invoke('listModels', id)
    if (Array.isArray(listed)) {
      for (const model of listed) {
        if (model === null || typeof model !== 'object') continue
        const m = model as UnknownRecord
        const mid = typeof m.id === 'string' ? m.id : ''
        if (mid === '') continue
        // 思考强度按模型逐个声明（例如 workbuddy 的 hy4flash-free 只认 high），
        // 只有 resolveModelInfo 才带这份信息；服务方法名不是适配器上的 resolveModel。
        const resolved = await invoke('resolveModelInfo', id, mid)
        const reasoning = (resolved as UnknownRecord | null | undefined)?.reasoning as UnknownRecord | undefined
        const rawEfforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
        const efforts = rawEfforts
          .map(effort => (effort as UnknownRecord | null)?.id)
          .filter((effort): effort is string => typeof effort === 'string' && effort !== '')
        const defaultEffort = typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : undefined
        models.push({
          id: mid,
          name: pickName(m, ['name', 'displayName'], mid),
          ...(efforts.length > 0 ? { efforts } : {}),
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
        })
      }
    }
    catalog.push({ id, name: pickName(record, ['name', 'displayName'], id), models })
  }
  return catalog
}

/**
 * 自定义接口的模型客户端。
 *
 * 只走 OpenAI 兼容的 `POST {baseURL}/chat/completions`，非流式：播报只有一小段
 * 文本，流式不值得那份复杂度。密钥只保存在本机配置文件里。
 * @param options - 接口地址、密钥与模型标识。
 * @returns 可注入的客户端。
 */
export function createCustomLlmClient(options: { baseUrl: string; apiKey: string; model: string }): LlmClient {
  return {
    async complete(prompt: string): Promise<string> {
      const base = options.baseUrl.replace(/\/+$/, '')
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (options.apiKey !== '') headers.authorization = `Bearer ${options.apiKey}`
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: options.model, stream: false, messages: [{ role: 'user', content: prompt }] }),
        signal: AbortSignal.timeout(60000),
      })
      if (!response.ok) throw new Error(`自定义模型接口返回 HTTP ${response.status}`)
      const data = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
      const text = data.choices?.[0]?.message?.content
      if (typeof text !== 'string') throw new Error('自定义模型接口返回的内容无法解析')
      return text
    },
  }
}
