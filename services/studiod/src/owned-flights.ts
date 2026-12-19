import { VisError } from '@vis/domain'

// RFC 0058 1.1/1.2: one run of an expensive read per content key, shared by every caller that asks for the same thing.
// Callers wait a bounded time and come back; the run keeps going while any session that asked for it is still live.

/** Longest a call blocks before answering pending, so every call stays under the 35 s client deadline */
export const MAX_FLIGHT_WAIT_MS = 25_000
const FAILURE_MEMO_MS = 60_000

export type FlightProgress = (progress: number) => void
export type FlightOutcome<T> = { status: 'ready'; value: T } | { status: 'pending'; progress?: number }

export type OwnedFlights = {
  /**
   * Join the flight for key or start it, and wait up to waitMs for its value. owner is the session that asked; the
   * flight is aborted only when every owner has been cancelled. signal detaches this waiter alone (a dropped connection).
   */
  run<T>(key: string, owner: string, start: (signal: AbortSignal, progress: FlightProgress) => Promise<T>, opts: { waitMs: number; timeoutMs: number; signal?: AbortSignal }): Promise<FlightOutcome<T>>
  /** Remove the session from every flight, aborting the flights nobody else owns */
  cancelSession(owner: string): void
  /** Abort every flight and wait until all of them have settled; later runs are refused */
  close(): Promise<void>
}

type Flight = {
  owners: Set<string>
  controller: AbortController
  settled: Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }>
  progress?: number
}

const cancelled = () => VisError.of('unavailable', 'media.cancelled', {}, 'Local media processing was cancelled because no live session still asks for it')

export function createOwnedFlights(deps: { now?: () => number } = {}): OwnedFlights {
  const now = deps.now ?? Date.now
  const flights = new Map<string, Flight>()
  // Aborted flights leave the map at once so a new request starts fresh, but close() still waits for them.
  const live = new Set<Promise<unknown>>()
  const failures = new Map<string, { error: unknown; until: number }>()
  let closing: Promise<void> | undefined

  function abort(key: string, flight: Flight, reason: unknown) {
    if (flights.get(key) === flight) flights.delete(key)
    flight.controller.abort(reason)
  }

  function start(key: string, work: (signal: AbortSignal, progress: FlightProgress) => Promise<unknown>, timeoutMs: number): Flight {
    const controller = new AbortController()
    const flight: Flight = { owners: new Set(), controller, settled: undefined as never }
    const timer = setTimeout(() => {
      if (flights.get(key) !== flight) return
      const reason = VisError.of('unavailable', 'media.timeout', {}, 'Local media processing exceeded its time limit')
      // A timeout repeats for a minute like other failures; cancellations and shutdown do not stick.
      failures.set(key, { error: reason, until: now() + FAILURE_MEMO_MS })
      abort(key, flight, reason)
    }, timeoutMs)
    timer.unref?.()
    const done = (async () => {
      try {
        return { ok: true as const, value: await work(controller.signal, progress => { flight.progress = progress }) }
      } catch (error) {
        if (!controller.signal.aborted) failures.set(key, { error, until: now() + FAILURE_MEMO_MS })
        return { ok: false as const, error }
      } finally {
        clearTimeout(timer)
        if (flights.get(key) === flight) flights.delete(key)
      }
    })()
    // Waiters hear about an abort at once; close() waits for the run itself to return.
    const aborted = new Promise<{ ok: false; error: unknown }>(resolve => {
      controller.signal.addEventListener('abort', () => resolve({ ok: false, error: controller.signal.reason }), { once: true })
    })
    flight.settled = Promise.race([done, aborted])
    live.add(done)
    void done.then(() => live.delete(done))
    flights.set(key, flight)
    return flight
  }

  return {
    async run(key, owner, work, opts) {
      if (closing) throw VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing is stopping')
      // A caller already gone must not start a render nobody waits for.
      opts.signal?.throwIfAborted()
      for (const [failed, { until }] of failures) if (until <= now()) failures.delete(failed)
      const failure = failures.get(key)
      if (failure) throw failure.error
      const flight = flights.get(key) ?? start(key, work, opts.timeoutMs)
      flight.owners.add(owner)
      let timer: ReturnType<typeof setTimeout> | undefined
      let detach: (() => void) | undefined
      const waited = await Promise.race([
        flight.settled,
        new Promise<'pending'>(resolve => { timer = setTimeout(() => resolve('pending'), Math.max(0, Math.min(opts.waitMs, MAX_FLIGHT_WAIT_MS))) }),
        ...(opts.signal ? [new Promise<never>((_, reject) => {
          const signal = opts.signal!
          detach = () => signal.removeEventListener('abort', onAbort)
          const onAbort = () => reject(signal.reason)
          signal.addEventListener('abort', onAbort, { once: true })
        })] : []),
      ]).finally(() => { clearTimeout(timer); detach?.() })
      if (waited === 'pending') return { status: 'pending', ...(flight.progress !== undefined ? { progress: flight.progress } : {}) }
      if (!waited.ok) throw waited.error
      return { status: 'ready', value: waited.value as never }
    },
    cancelSession(owner) {
      for (const [key, flight] of [...flights]) {
        if (!flight.owners.delete(owner) || flight.owners.size) continue
        abort(key, flight, cancelled())
      }
    },
    close() {
      closing ??= (async () => {
        const reason = VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing is stopping')
        for (const [key, flight] of [...flights]) abort(key, flight, reason)
        await Promise.all(live)
      })()
      return closing
    },
  }
}
