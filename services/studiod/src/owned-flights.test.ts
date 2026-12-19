import { describe, expect, it, vi } from 'vitest'
import { createOwnedFlights, type FlightProgress } from './owned-flights'

/** A flight body the test settles by hand; it records the signal it ran under */
function gate<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const done = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  const runs: { signal: AbortSignal; progress: FlightProgress }[] = []
  const start = (signal: AbortSignal, progress: FlightProgress) => {
    runs.push({ signal, progress })
    return done
  }
  return { start, runs, resolve, reject }
}

const reason = (r: string) => expect.objectContaining({ details: expect.objectContaining({ reason: r }) })
const wait = { waitMs: 20, timeoutMs: 60_000 }

describe('owned flights', () => {
  it('shares one run between identical calls and answers pending, with progress, until it is ready', async () => {
    const flights = createOwnedFlights()
    const body = gate<string>()
    const first = flights.run('k', 'a', body.start, { ...wait, waitMs: 0 })
    const second = flights.run('k', 'b', body.start, { ...wait, waitMs: 0 })
    expect(await first).toEqual({ status: 'pending' })
    expect(await second).toEqual({ status: 'pending' })
    body.runs[0]!.progress(0.4)
    expect(await flights.run('k', 'a', body.start, { ...wait, waitMs: 0 })).toEqual({ status: 'pending', progress: 0.4 })
    const ready = flights.run('k', 'a', body.start, { ...wait, waitMs: 5000 })
    body.resolve('frames')
    expect(await ready).toEqual({ status: 'ready', value: 'frames' })
    expect(body.runs).toHaveLength(1)
    // A finished flight is gone: its products live in the caches, and the next call starts a new run.
    const again = gate<string>()
    const next = flights.run('k', 'a', again.start, wait)
    again.resolve('fresh')
    expect(await next).toEqual({ status: 'ready', value: 'fresh' })
  })

  it('keeps running while any owner remains and aborts when the last owner is cancelled', async () => {
    const flights = createOwnedFlights()
    const body = gate<string>()
    await flights.run('k', 'a', body.start, wait)
    await flights.run('k', 'b', body.start, wait)
    await flights.run('k', 'a', body.start, wait)
    flights.cancelSession('a')
    expect(body.runs[0]!.signal.aborted).toBe(false)
    flights.cancelSession('unrelated')
    expect(body.runs[0]!.signal.aborted).toBe(false)
    flights.cancelSession('b')
    expect(body.runs[0]!.signal.aborted).toBe(true)
    expect(body.runs[0]!.signal.reason).toEqual(reason('media.cancelled'))
    body.reject(body.runs[0]!.signal.reason)
    // A cancellation is not remembered: asking again starts a new run at once.
    const again = gate<string>()
    const next = flights.run('k', 'c', again.start, wait)
    again.resolve('fresh')
    expect(await next).toEqual({ status: 'ready', value: 'fresh' })
  })

  it('gives a waiter that is still waiting the cancellation, and starts afresh while the aborted run settles', async () => {
    const flights = createOwnedFlights()
    const body = gate<string>()
    const waiting = flights.run('k', 'a', body.start, { ...wait, waitMs: 5000 })
    flights.cancelSession('a')
    // The run ignores its signal for now; a new request must not join it.
    const fresh = gate<string>()
    const next = flights.run('k', 'b', fresh.start, { ...wait, waitMs: 5000 })
    expect(fresh.runs).toHaveLength(1)
    body.resolve('too late')
    await expect(waiting).rejects.toEqual(reason('media.cancelled'))
    fresh.resolve('fresh')
    expect(await next).toEqual({ status: 'ready', value: 'fresh' })
  })

  it('starts nothing for a caller that is already gone', async () => {
    const flights = createOwnedFlights()
    const body = gate<string>()
    const gone = new AbortController()
    gone.abort(new Error('closed'))
    await expect(flights.run('k', 'a', body.start, { ...wait, signal: gone.signal })).rejects.toThrow('closed')
    expect(body.runs).toHaveLength(0)
  })

  it('detaches only the waiter whose connection dropped', async () => {
    const flights = createOwnedFlights()
    const body = gate<string>()
    const dropped = new AbortController()
    const detached = flights.run('k', 'a', body.start, { ...wait, waitMs: 5000, signal: dropped.signal })
    const staying = flights.run('k', 'b', body.start, { ...wait, waitMs: 5000 })
    dropped.abort(new Error('closed'))
    await expect(detached).rejects.toThrow('closed')
    expect(body.runs[0]!.signal.aborted).toBe(false)
    body.resolve('kept')
    expect(await staying).toEqual({ status: 'ready', value: 'kept' })
  })

  it('times out, and remembers a failure for a minute', async () => {
    let clock = 1000
    const flights = createOwnedFlights({ now: () => clock })
    const slow = gate<string>()
    const timedOut = flights.run('slow', 'a', slow.start, { waitMs: 5000, timeoutMs: 10 })
    await expect(timedOut).rejects.toEqual(reason('media.timeout'))
    expect(slow.runs[0]!.signal.aborted).toBe(true)
    await expect(flights.run('slow', 'a', gate<string>().start, wait)).rejects.toEqual(reason('media.timeout'))

    const failing = gate<string>()
    const failed = flights.run('bad', 'a', failing.start, { ...wait, waitMs: 5000 })
    failing.reject(new Error('broken source'))
    await expect(failed).rejects.toThrow('broken source')
    const retry = gate<string>()
    await expect(flights.run('bad', 'b', retry.start, wait)).rejects.toThrow('broken source')
    expect(retry.runs).toHaveLength(0)
    clock += 60_001
    const later = flights.run('bad', 'b', retry.start, { ...wait, waitMs: 5000 })
    retry.resolve('recovered')
    expect(await later).toEqual({ status: 'ready', value: 'recovered' })
  })

  it('caps the wait at 25 seconds', async () => {
    vi.useFakeTimers()
    try {
      const flights = createOwnedFlights()
      const body = gate<string>()
      let outcome: unknown
      void flights.run('k', 'a', body.start, { waitMs: 60_000, timeoutMs: 120_000 }).then(value => { outcome = value })
      await vi.advanceTimersByTimeAsync(24_999)
      expect(outcome).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(outcome).toEqual({ status: 'pending' })
      body.resolve('done')
    } finally { vi.useRealTimers() }
  })

  it('close aborts every flight, waits until each has settled, refuses new runs and can be called twice', async () => {
    const flights = createOwnedFlights()
    const first = gate<string>()
    const second = gate<string>()
    const waiting = flights.run('one', 'a', first.start, { ...wait, waitMs: 5000 })
    await flights.run('two', 'b', second.start, { ...wait, waitMs: 0 })
    let closed = false
    const closing = flights.close().then(() => { closed = true })
    expect(first.runs[0]!.signal.aborted && second.runs[0]!.signal.aborted).toBe(true)
    await expect(waiting).rejects.toEqual(reason('media.interrupted'))
    await new Promise(resolve => setTimeout(resolve, 20))
    // Both runs still hold files or the database until they return.
    expect(closed).toBe(false)
    first.resolve('ignored')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(closed).toBe(false)
    second.reject(new Error('aborted'))
    await closing
    expect(closed).toBe(true)
    await flights.close()
    await expect(flights.run('three', 'a', gate<string>().start, wait)).rejects.toEqual(reason('media.interrupted'))
  })
})

it('ignores a cancelled flight deadline while its replacement is running', async () => {
  vi.useFakeTimers()
  const flights = createOwnedFlights()
  const old = gate<string>()
  const next = gate<string>()
  try {
    const first = flights.run('k', 'a', old.start, { waitMs: 0, timeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(0)
    expect(await first).toEqual({ status: 'pending' })
    flights.cancelSession('a')
    const replacement = flights.run('k', 'b', next.start, { ...wait, waitMs: 500 })
    await vi.advanceTimersByTimeAsync(101)
    next.resolve('fresh')
    expect(await replacement).toEqual({ status: 'ready', value: 'fresh' })
    await expect(flights.run('k', 'b', next.start, wait)).resolves.toMatchObject({ status: 'ready' })
  } finally {
    vi.useRealTimers()
    old.resolve('old')
    next.resolve('fresh')
    await flights.close()
  }
})
