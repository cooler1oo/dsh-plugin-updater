/**
 * DSH 客户端运行时的最小类型垫片。
 *
 * 这些类型由宿主在运行期提供（`@deepseek-ai/dsh-client-runtime` 等），
 * 本地不安装它们，因此这里声明我们实际用到的那一小部分接口。
 */
declare module '@deepseek-ai/dsh-client-runtime/client' {
  /** 客户端插件上下文。 */
  export interface ClientContext {
    /** 槽位服务：把组件注册到宿主的界面位置。 */
    slots: {
      inject(name: string, factory: () => unknown): void
      register(slot: Record<string, unknown>, component: unknown): unknown
    }
    effect(fn: () => (() => void) | void, label?: string): void
  }
}

declare namespace JSX {
  /** 允许任何内在元素（宿主提供 React 运行期）。 */
  interface IntrinsicElements { [elem: string]: unknown }
  interface Element {}
}

declare module 'react-dom' {
  import type { ReactNode, ReactPortal } from 'react'
  export function createPortal(children: ReactNode, container: Element | DocumentFragment, key?: string | null): ReactPortal
}
