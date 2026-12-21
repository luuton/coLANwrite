/** 以首次变更开始计时，连续填写时也能定期看到统计；慢请求期间只积攒一次刷新。 */
export function createSummaryRefresh(load: () => Promise<void>, isHidden: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false
  let running = false
  let generation = 0

  function arm(): void {
    if (!pending || running || timer !== undefined || isHidden()) return
    timer = setTimeout(() => {
      timer = undefined
      if (!isHidden()) void now()
    }, 800)
  }

  async function now(): Promise<void> {
    if (running) {
      pending = true
      return
    }
    clearTimeout(timer)
    timer = undefined
    pending = false
    running = true
    const token = generation
    try {
      await load()
    } finally {
      if (token === generation) {
        running = false
        arm()
      }
    }
  }

  return {
    now,
    schedule() {
      pending = true
      arm()
    },
    onVisibilityChange: arm,
    cancel() {
      generation += 1
      clearTimeout(timer)
      timer = undefined
      pending = false
      running = false
    },
  }
}
