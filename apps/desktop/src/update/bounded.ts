/**
 * RFC 0065: one wait with an end. After `ms`, or as soon as `signal` aborts, the promise rejects and `run`'s own signal aborts,
 * whether or not `run` listens. A result that still arrives belongs to nobody then: `discard` gets it, so it cannot reach a
 * later attempt.
 */
export function bounded<T>(run: (signal: AbortSignal) => Promise<T> | T, { ms, late, signal, discard }: { ms: number; late: () => unknown; signal?: AbortSignal | undefined; discard?: (result: T) => void }): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const own = new AbortController()
    let over = false
    const end = () => { over = true; clearTimeout(timer); signal?.removeEventListener('abort', cancelled) }
    const giveUp = (reason: unknown) => { if (over) return; end(); reject(reason); own.abort(reason) }
    const cancelled = () => giveUp(signal!.reason)
    const timer = setTimeout(() => giveUp(late()), ms)
    signal?.addEventListener('abort', cancelled, { once: true })
    // Started in a promise, so a synchronous throw is a rejection as well
    Promise.resolve().then(() => run(own.signal)).then(
      result => { if (over) discard?.(result); else { end(); resolve(result) } },
      error => { if (!over) { end(); reject(error) } },
    )
  })
}

/** A pause that a cancel ends at once. */
export const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason)
  const cancelled = () => { clearTimeout(timer); reject(signal!.reason) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', cancelled); resolve() }, ms)
  signal?.addEventListener('abort', cancelled, { once: true })
})
