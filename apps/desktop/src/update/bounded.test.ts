import { expect, it, vi } from 'vitest'
import { bounded, pause } from './bounded'

const late = () => new Error('late')

it('passes an answer and a failure on, and takes nothing after its end', async () => {
  expect(await bounded(async () => 1, { ms: 1000, late })).toBe(1)
  await expect(bounded(() => { throw new Error('at once') }, { ms: 1000, late })).rejects.toThrow('at once')
  let finish!: (value: string) => void
  let told: AbortSignal | undefined
  const discard = vi.fn()
  await expect(bounded(signal => { told = signal; return new Promise<string>(resolve => { finish = resolve }) }, { ms: 10, late, discard })).rejects.toThrow('late')
  expect(told!.aborted).toBe(true)
  finish('a link')
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith('a link'))
})

it('ends at once when it is cancelled, before, while it waits and in a pause', async () => {
  const reason = new Error('cancelled')
  const run = vi.fn(() => new Promise<never>(() => {}))
  await expect(bounded(run, { ms: 60_000, late, signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  expect(run).not.toHaveBeenCalled()
  const cancel = new AbortController()
  const waits = [bounded(run, { ms: 60_000, late, signal: cancel.signal }), pause(60_000, cancel.signal)]
  cancel.abort(reason)
  for (const wait of waits) await expect(wait).rejects.toBe(reason)
})
