import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { analyzeTimelineMix, createAssetStore, renderTimeline, type RenderedTimeline } from '@vis/assets'
import { createCanvasService } from '@vis/canvas-core'
import { measureTimelineExport, resolveTimelineInputs } from '@vis/hosting'
import { TimelineExportQcReport, type TimelineDoc } from '@vis/protocol'
import { eq, openSpaceDb, readEventsAfter, spaceSchema as s } from '@vis/storage'
import { createNodeWithSlot, insertOperation } from '../../../packages/canvas/core/src/write'
import { builtinFontPath } from './fonts'
import { createMediaTaskService, MediaScheduler } from './media-tasks'
import type { measureExport } from './timeline-export'

type Measure = typeof measureExport
const user = { kind: 'user' } as const
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

const report = (timelineRevision = 1): TimelineExportQcReport => ({
  version: 1, timelineRevision, durationMs: 1000, settings: { blackMinMs: 100, freezeMinMs: 500, gapMaxMs: 1000, safeWidthPct: 90 },
  audio: { integratedLufs: -20, loudnessRangeLu: 1, maxShortTermLufs: null, truePeakDbtp: -3 },
  video: { black: { items: [], total: 0 }, frozen: { items: [], total: 0 } }, captions: { items: [], total: 0 }, gaps: { items: [], total: 0 }, unavailable: [],
})
const clip = (id: string, assetVersionId: string, startMs: number, outMs: number) =>
  ({ id, source: { nodeId: 'source', assetVersionId }, startMs, inMs: 0, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 })

async function store() {
  const dir = mkdtempSync(join(tmpdir(), 'vis-export-qc-'))
  const db = openSpaceDb(':memory:')
  const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
  insertOperation(db, { id: 'seed', actor: user }, 1)
  cleanups.push(() => { db.$client.close(); rmSync(dir, { recursive: true, force: true }) })
  const timeline = (doc: TimelineDoc) => createNodeWithSlot(db, { spaceKind: 'project' }, { kind: 'timeline', x: 0, y: 0, w: 320, h: 200, title: 'Cut', content: { timeline: doc } }, 'seed', 1)
  return { dir, db, assets, canvas: createCanvasService({ db, role: { spaceKind: 'project' } }), timeline }
}

/** A task service whose renderer writes a placeholder file at once, so only the measuring step is under test */
async function fixture(measure: Measure, options: { qcTimeoutMs?: number; timeoutMs?: number } = {}) {
  const base = await store()
  const { dir, db, assets } = base
  const source = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('fake video source')), kind: 'video', mime: 'video/mp4', origin: 'import', width: 320, height: 240, durationMs: 1000 })
  const node = base.timeline({ version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('a', source.assetVersionId, 0, 1000)] }] })
  const path = join(dir, 'output.mp4')
  const disposed = vi.fn(async () => {})
  const render: typeof renderTimeline = async (): Promise<RenderedTimeline> => {
    writeFileSync(path, 'fake export')
    return { path, kind: 'video', mime: 'video/mp4', width: 320, height: 240, durationMs: 1000, mode: 'encode', dispose: disposed }
  }
  const measureSpy = vi.fn(measure)
  const start = () => {
    const service = createMediaTaskService({ db, assets, role: { spaceKind: 'project' }, scheduler: new MediaScheduler(), measureExport: measureSpy, ...options,
      timeline: { render, detectEncoder: async () => ({ name: 'none', args: [], hardware: false }) } })
    cleanups.push(() => service.stop())
    return service
  }
  const request = { requestId: 'export', operation: 'timeline.export' as const, params: {}, nodeId: node.nodeId, slotId: node.slotId, expectedRevision: 1 }
  const statuses = () => readEventsAfter(db, 0).filter(event => event.type === 'mediaTask.stateChanged').map(event => (event.payload as { status: string }).status)
  return { ...base, node, path, disposed, measure: measureSpy, start, service: start(), request, statuses }
}

describe('RFC 0058 2.3 measuring in the export task', () => {
  it('keeps the range, the options and the report together, also after a restart', async () => {
    const f = await fixture(async () => report())
    const params = { audioOnly: true, range: { startMs: 200, endMs: 800 } }
    const done = await f.service.process(user, { ...f.request, params, waitMs: 5000 })
    const expected = { status: 'succeeded', range: params.range, exportOptions: { audioOnly: true }, qcReport: report() }
    expect(done).toMatchObject(expected)
    expect(f.statuses()).toEqual(['queued', 'running', 'succeeded'])
    await f.service.stop()
    expect(await f.start().get({ taskId: done.taskId })).toEqual(done)
    // Measured from the finished file, before it was deleted
    expect(f.measure.mock.calls[0]![3].outputs[0]!.path).toBe(f.path)
    expect(f.disposed).toHaveBeenCalledTimes(1)
  })

  it('leaves out a stored report it cannot read, without losing the options', async () => {
    const f = await fixture(async () => report())
    const done = await f.service.process(user, { ...f.request, params: { quality: 'draft' }, waitMs: 5000 })
    f.db.update(s.mediaTasks).set({ params: { quality: 'draft', qcReport: { ...report(), version: 9 } } }).where(eq(s.mediaTasks.id, done.taskId)).run()
    const view = await f.service.get({ taskId: done.taskId })
    expect(view).not.toHaveProperty('qcReport')
    expect(view.exportOptions).toEqual({ quality: 'draft' })
  })

  it.each<[string, Measure]>([
    ['throws', async () => { throw new Error('broken') }],
    ['throws before it returns a promise', () => { throw new Error('broken') }],
    ['hangs and ignores its abort', () => new Promise(() => {})],
    ['returns garbage', async () => ({ ...report(), passed: true })],
  ])('finishes the export when the measurer %s', async (_name, measure) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = await fixture(measure, { qcTimeoutMs: 40 })
    const done = await f.service.process(user, { ...f.request, waitMs: 5000 })
    expect(done).toMatchObject({ status: 'succeeded', nodeIds: [expect.any(String)] })
    expect(done).not.toHaveProperty('qcReport')
    expect(f.canvas.get({ nodeIds: done.nodeIds! }).nodes).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('does not let the render time limit stop the measuring', async () => {
    const f = await fixture(async (_db, _assets, _task, _output, { signal }) => {
      await new Promise(resolve => setTimeout(resolve, 900))
      signal.throwIfAborted()
      return report()
    }, { timeoutMs: 600 })
    expect(await f.service.process(user, { ...f.request, waitMs: 5000 })).toMatchObject({ status: 'succeeded', qcReport: report() })
  })

  it.each(['cancel', 'stop'] as const)('ends the task without a node on %s while measuring', async how => {
    const f = await fixture((_db, _assets, _task, _output, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
    const task = await f.service.process(user, f.request)
    await expect.poll(() => f.measure.mock.calls.length).toBe(1)
    if (how === 'cancel') f.service.cancel(task.taskId)
    else await f.service.stop()
    await expect.poll(() => f.disposed.mock.calls.length).toBe(1)
    const view = await f.service.get({ taskId: task.taskId })
    expect(view).toMatchObject({ status: 'failed', error: { code: how === 'cancel' ? 'media.cancelled' : 'media.interrupted' } })
    expect(view).not.toHaveProperty('qcReport')
    expect(f.canvas.get({}).nodes).toHaveLength(1)
  })
})

let ffmpeg = true
try { execFileSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }) } catch { ffmpeg = false }

describe.skipIf(!ffmpeg)('RFC 0058 2.3 measuring a real export', () => {
  async function real() {
    const base = await store()
    const { dir, db, assets } = base
    const make = (name: string, args: string[]) => {
      const path = join(dir, name)
      execFileSync('ffmpeg', ['-v', 'error', ...args, '-y', path], { windowsHide: true })
      return path
    }
    const add = async (path: string, kind: 'image' | 'audio', mime: string, extra: object) =>
      assets.registerVersion(db, { staged: await assets.stageFile(path), kind, mime, origin: 'import', ...extra }).assetVersionId
    const image = await add(make('still.png', ['-f', 'lavfi', '-i', 'color=red:s=320x180', '-frames:v', '1']), 'image', 'image/png', { width: 320, height: 180 })
    const tone = await add(make('tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=4']), 'audio', 'audio/wav', { durationMs: 4000 })
    const doc: TimelineDoc = { version: 1, output: { width: 320, height: 180, fps: 30 }, tracks: [
      { id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('still', image, 0, 6000)] },
      { id: 'sound', kind: 'audio', muted: false, volume: 1, clips: [clip('one', tone, 0, 3000), clip('two', tone, 3400, 2600)] },
    ] }
    const node = base.timeline(doc)
    const service = createMediaTaskService({ db, assets, role: { spaceKind: 'project' }, scheduler: new MediaScheduler() })
    cleanups.push(() => service.stop())
    const run = (requestId: string, params: Record<string, unknown>) => service.process(user, { requestId, operation: 'timeline.export', params, nodeId: node.nodeId, slotId: node.slotId, expectedRevision: 1, waitMs: 30_000 })
    return { ...base, doc, run }
  }

  it('reports an In/Out export on the exported file\'s clock', async () => {
    const f = await real()
    const done = await f.run('range', { range: { startMs: 2000, endMs: 5000 } })
    expect(done).toMatchObject({ status: 'succeeded', range: { startMs: 2000, endMs: 5000 } })
    const qc = done.qcReport!
    // The gap at 3000-3400 on the timeline is 1000-1400 in the file
    expect(qc.gaps).toEqual({ items: [{ startMs: 1000, endMs: 1400, trackId: 'sound', trackKind: 'audio', previousClipId: 'one', nextClipId: 'two' }], total: 1 })
    expect(Math.abs(qc.durationMs - 3000)).toBeLessThanOrEqual(50)
    expect(qc.video!.frozen!.items).toEqual([{ startMs: 0, endMs: qc.durationMs, overlapsStill: true, overlapsBlack: false }])
    expect(qc.video!.black).toEqual({ items: [], total: 0 })
    expect(qc).toMatchObject({ timelineRevision: 1, captions: { items: [], total: 0 }, unavailable: [] })
  }, 40_000)

  it('measures an audio-only export within 0.5 LU of the timeline mix', async () => {
    const f = await real()
    const done = await f.run('audio', { audioOnly: true })
    const qc = done.qcReport!
    expect(qc).toMatchObject({ video: null, captions: null, unavailable: [] })
    const { sources } = await resolveTimelineInputs(f.db, f.assets, f.doc, { audioOnly: true }, { builtinFontPath })
    const mix = await analyzeTimelineMix(f.doc, sources, { windowMs: 1000, silence: { thresholdDb: -50, minSilenceMs: 500 }, signal: new AbortController().signal, timeoutMs: 20_000 })
    expect(Math.abs(qc.audio!.integratedLufs! - mix.integratedLufs!)).toBeLessThanOrEqual(0.5)
  }, 40_000)

  it('finishes and says so when FFmpeg cannot measure anything', async () => {
    const f = await store()
    const source = f.assets.registerVersion(f.db, { staged: await f.assets.stageBytes(Buffer.from('x')), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 1000 })
    const node = f.timeline({ version: 1, tracks: [{ id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a', source.assetVersionId, 0, 1000)] }],
      textTracks: [{ id: 't', hidden: false, clips: [{ id: 'c', startMs: 0, durationMs: 500, text: 'Hello', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }] })
    const output = { outputs: [{ path: join(f.dir, 'gone.mp4'), kind: 'video' as const, mime: 'video/mp4', width: 320, height: 180, durationMs: 1000 }], dispose: async () => {} }
    const qc = await measureTimelineExport(f.db, f.assets, { slotId: node.slotId, expectedRevision: 1 }, output,
      { signal: new AbortController().signal, timeoutMs: 10_000 }, { builtinFontPath: () => join(f.dir, 'missing.otf'), ffmpegPath: join(f.dir, 'no-ffmpeg') })
    expect(TimelineExportQcReport.parse(qc)).toMatchObject({ audio: null, video: null, captions: { items: [], total: 0 }, unavailable: ['audio', 'black', 'frozen', 'captionMetrics'] })
  })
})
