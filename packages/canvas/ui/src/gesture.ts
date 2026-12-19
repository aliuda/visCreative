export type FrameScheduler = {
  /** Queue one run for the next animation frame; further calls before it runs are absorbed. */
  schedule(): void
  /** Drop a queued run, for a drag stop that computes its own final layout. */
  cancel(): void
  readonly pending: boolean
}

/**
 * Coalesces pointer moves to one run per animation frame. The run reads the latest pointer payload itself, so
 * absorbed moves lose nothing.
 */
export function createFrameScheduler(run: () => void,
  request: (callback: () => void) => number = callback => requestAnimationFrame(callback),
  cancelRequest: (handle: number) => void = handle => cancelAnimationFrame(handle)): FrameScheduler {
  let handle = 0
  return {
    schedule() {
      if (handle) return
      handle = request(() => {
        handle = 0
        run()
      })
    },
    cancel() {
      if (handle) cancelRequest(handle)
      handle = 0
    },
    get pending() { return handle !== 0 },
  }
}
