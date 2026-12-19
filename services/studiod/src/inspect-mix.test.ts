import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { analyzeTimelineMix, type TimelineMixOverview } from '@vis/assets'
import { createInspectCache } from './inspect-cache'
import { inspectMix } from './inspect-mix'
import type { InspectRun } from './timeline-inspect'

vi.mock('@vis/assets', () => ({ analyzeTimelineMix: vi.fn() }))

const request = { range: { startMs: 500, endMs: 2500 }, windowMs: 1000, silence: { thresholdDb: -35, minSilenceMs: 500 } }
const overview: TimelineMixOverview = {
  integratedLufs: -20, loudnessRangeLu: 0, truePeakDbtp: -19, samplePeakDbfs: -20, fullScaleSamples: 0, silences: [],
  windows: [500, 1500].map(startMs => ({ startMs, peakDbfs: -20, shortTermLufs: null })),
}
const source = {
  kind: 'audio' as const, path: resolve('tone.wav'),
  audio: { codec: 'pcm_f32le', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
}
let dir: string
let run: InspectRun
let controller: AbortController

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-mix-cache-'))
  controller = new AbortController()
  run = {
    prep: {
      keyBase: 'base', docHash: 'hash', doc: { version: 1, tracks: [] }, durationMs: 3000, fonts: new Map(),
      paths: [source.path], sources: new Map([['tone', source]]), ffmpegPath: 'ffmpeg',
    },
    signal: controller.signal, cache: createInspectCache({ dir }), progress: vi.fn(), limit: task => task(),
  }
  vi.mocked(analyzeTimelineMix).mockReset().mockResolvedValue(overview)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('reuses the prepared probes and caches by content, range, window and silence parameters', async () => {
  const limit = vi.spyOn(run, 'limit')
  expect(await inspectMix(run, request)).toEqual(overview)
  const [doc, sources, opts] = vi.mocked(analyzeTimelineMix).mock.calls[0]!
  expect(doc).toBe(run.prep.doc)
  expect(sources).toBe(run.prep.sources)
  expect(opts).toMatchObject({ ...request, signal: run.signal, onProgress: run.progress, ffmpegPath: 'ffmpeg' })
  expect(await opts.probe!(source.path)).toMatchObject({ audio: source.audio })
  expect(await inspectMix(run, request)).toEqual(overview)
  expect(limit).toHaveBeenCalledTimes(1)
  await inspectMix(run, { ...request, range: { ...request.range, startMs: 0 } })
  await inspectMix(run, { ...request, windowMs: 1500 })
  await inspectMix(run, { ...request, silence: { ...request.silence, thresholdDb: -45 } })
  await inspectMix(run, { ...request, silence: { ...request.silence, minSilenceMs: 1000 } })
  await inspectMix({ ...run, prep: { ...run.prep, keyBase: 'other' } }, request)
  expect(analyzeTimelineMix).toHaveBeenCalledTimes(6)
})

it('checks again after acquiring the slot when another flight published while queued', async () => {
  const queued: InspectRun = { ...run, limit: async task => {
    await inspectMix(run, request)
    return task()
  } }
  expect(await inspectMix(queued, request)).toEqual(overview)
  expect(analyzeTimelineMix).toHaveBeenCalledTimes(1)
  expect(vi.mocked(analyzeTimelineMix).mock.calls[0]![2].signal).toBe(run.signal)
})

it('does no work after cancellation in the render queue', async () => {
  run.limit = task => {
    controller.abort(new Error('Stopped while queued'))
    return task()
  }
  await expect(inspectMix(run, request)).rejects.toThrow('Stopped while queued')
  expect(analyzeTimelineMix).not.toHaveBeenCalled()
})

it('does not publish the result of a cancelled measurement', async () => {
  vi.mocked(analyzeTimelineMix).mockImplementationOnce(async () => {
    controller.abort(new Error('Stopped while rendering'))
    return overview
  })
  await expect(inspectMix(run, request)).rejects.toThrow('Stopped while rendering')
  expect(await inspectMix({ ...run, signal: new AbortController().signal }, request)).toEqual(overview)
  expect(analyzeTimelineMix).toHaveBeenCalledTimes(2)
})
