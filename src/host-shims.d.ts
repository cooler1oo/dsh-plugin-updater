/**
 * 宿主框架的最小类型垫片。
 *
 * `@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 由 DSH 在运行期提供，
 * 本地不安装，因此只声明本插件用到的那部分接口。
 */
declare module '@deepseek-ai/cordis' {
  /** Cordis 插件上下文（仅本插件用到的成员）。 */
  export interface Context {
    /** 注册随插件卸载而清理的副作用。 */
    effect(fn: () => (() => void) | void, label?: string): void
    /** 获取宿主服务；服务就绪（或被替换）时回调，插件卸载时自动回退。 */
    inject(deps: string[], fn: (ctx: never) => void): void
    /** 其它宿主服务按需访问。 */
    [key: string]: unknown
  }
}

declare module '@deepseek-ai/schemastery' {
  /** 配置校验器。 */
  interface Schema {
    default(value: unknown): Schema
    min(value: number): Schema
    max(value: number): Schema
    /** 把外部输入校验并补全默认值。 */
    (input: unknown): unknown
  }
  /** 构造一个对象校验器。 */
  function object(shape: Record<string, Schema>): Schema
  function boolean(): Schema
  function number(): Schema
  function string(): Schema
  function union(options: Schema[]): Schema
  function constValue(value: string | number | boolean): Schema
  const z: {
    object: typeof object
    boolean: typeof boolean
    number: typeof number
    string: typeof string
    union: typeof union
    const: typeof constValue
  }
  export default z
}
