/**
 * 跨控制器共享写互斥锁（app 层）。
 *
 * 串行化更新调度（update / updateAll / tick / restartNow / dismissRestart）、
 * 健康修复（repair）与手动回退（rollbackManual）的磁盘与宿主写入操作，
 * 避免并发改写 profile package.json、bundles 或 node_modules。
 */

/** 非阻塞共享写互斥锁接口。 */
export interface WriteLock {
  /** 当前是否正被任一写操作持有。 */
  readonly busy: boolean
  /** 尝试非阻塞获取写锁；成功返回幂等释放函数，已被占用返回 null。 */
  tryAcquire(): (() => void) | null
}

/** 构造轻量内存级共享写互斥锁。 */
export function createWriteLock(): WriteLock {
  let held = false

  const tryAcquire = (): (() => void) | null => {
    if (held) return null
    held = true
    let released = false
    return () => {
      if (released) return
      released = true
      held = false
    }
  }

  return {
    get busy() {
      return held
    },
    tryAcquire,
  }
}
