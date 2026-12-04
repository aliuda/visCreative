import { expect, it, vi } from 'vitest'
import type { MediaPreview } from '@vis/protocol'
import { createPeaksCache } from './peaks'

it('shares pending and fulfilled previews by immutable asset version across nodes and panels', async () => {
  const peaks: MediaPreview = { kind: 'peaks', durationMs: 180_000, binsPerSecond: 50, peaks: [.2, .8] }
  const preview = vi.fn(async () => peaks)
  const load = createPeaksCache()
  const first = load('audio', preview)
  expect(load('audio', preview)).toBe(first)
  expect(await first).toBe(peaks)
  expect(await load('audio', preview)).toBe(peaks)
  expect(preview).toHaveBeenCalledExactlyOnceWith('audio', 'peaks')
  await load('another-version', preview)
  expect(preview).toHaveBeenCalledTimes(2)
})

it('returns the flat placeholder on preview errors, retries them later, and ignores unexpected preview kinds', async () => {
  const load = createPeaksCache()
  const rejected = vi.fn(async (): Promise<MediaPreview> => { throw new Error('Preview unavailable') })
  expect(await load('failed', rejected)).toBeUndefined()
  expect(await load('failed', rejected)).toBeUndefined()
  expect(rejected).toHaveBeenCalledTimes(2)
  expect(await load('filmstrip', async () => ({ kind: 'filmstrip', durationMs: 1000, frames: 1, frameWidth: 160, frameHeight: 90, intervalMs: 1000 }))).toBeUndefined()
})

it('keeps each loader’s previews apart, since version ids are only unique inside one project', async () => {
  const load = createPeaksCache()
  const first: MediaPreview = { kind: 'peaks', durationMs: 1000, binsPerSecond: 50, peaks: [.1] }
  const second: MediaPreview = { kind: 'peaks', durationMs: 1000, binsPerSecond: 50, peaks: [.9] }
  const projectA = vi.fn(async () => first)
  const projectB = vi.fn(async () => second)
  expect(await load('version_1', projectA)).toBe(first)
  expect(await load('version_1', projectB)).toBe(second)
  expect(projectB).toHaveBeenCalledTimes(1)
})

it('forgets a released loader’s previews, pending ones included, when its access ends', async () => {
  const load = createPeaksCache()
  const peaks: MediaPreview = { kind: 'peaks', durationMs: 1000, binsPerSecond: 50, peaks: [.5] }
  let resolve!: (value: MediaPreview) => void
  const preview = vi.fn(() => new Promise<MediaPreview>(done => { resolve = done }))
  const pending = load('version_1', preview)
  load.release(preview)
  resolve(peaks)
  await pending
  void load('version_1', preview)
  expect(preview).toHaveBeenCalledTimes(2)
})
