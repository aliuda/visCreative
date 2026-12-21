import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAssetStore, type AssetStore, type ProbedStreams } from '@vis/assets'
import { createCanvasService } from '@vis/canvas-core'
import type { TimelineDoc, TimelinePatchOp } from '@vis/protocol'
import { currentSeq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createInspectCache } from './inspect-cache'
import type { FrameArtifact } from './inspect-picture'
import { createOwnedFlights, type OwnedFlights } from './owned-flights'
import { createTimelineInspect, frameAt, mixWindowMs, sheetInstants, type InspectRunners } from './timeline-inspect'

const streams: ProbedStreams = {
  video: { codec: 'h264', width: 64, height: 48, pixelFormat: 'yuv420p', frameRate: '30/1', timeBase: '1/15360' },
  audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
}
const reason = (r: string) => expect.objectContaining({ details: expect.objectContaining({ reason: r }) })
const frameArtifact = (index: number): FrameArtifact => ({ frameIndex: index, frameStartMs: Math.round(index * 1000 / 30), path: `/cache/${index}.jpg`, width: 64, height: 48 })

describe('timeline inspection service', () => {
  let dir: string
  let db: SpaceDb
  let assets: AssetStore
  let flights: OwnedFlights
  let probe: ReturnType<typeof vi.fn>
  let nodeId: string
  let slotId: string
  let shot: string
  const user = { kind: 'user' } as const
  let serial = 0

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-inspect-'))
    db = openSpaceDb(':memory:')
    assets = createAssetStore({ blobsDir: join(dir, 'blobs'), releaseMode: 'retain' })
    flights = createOwnedFlights()
    probe = vi.fn(async () => structuredClone(streams))
    shot = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('shot')), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 2000, width: 64, height: 48 }).assetVersionId
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const source = canvas.apply(user, { requestId: 'source', ops: [{ op: 'node.create', tempId: 'shot', kind: 'video', content: { assetVersionId: shot } }] }).idMap.shot!
    nodeId = canvas.apply(user, { requestId: 'timeline', ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', content: { timelineFrom: [source] } }] }).idMap.cut!
    slotId = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.slotId
  })
  afterEach(async () => {
    await flights.close()
    db.$client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const service = (runners: Partial<InspectRunners> = {}, over: { flights?: OwnedFlights } = {}) => createTimelineInspect({
    db, assets, flights: over.flights ?? flights, cache: createInspectCache({ dir: join(dir, 'cache') }), probe: probe as never,
    runners: { frames: async (_run, nominal) => new Map(nominal.map(index => [index, frameArtifact(index)])), ...runners },
  })
  const slotDoc = () => {
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const content = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.content as { doc: TimelineDoc }
    return content.doc
  }
  const patch = (ops: TimelinePatchOp[]) => {
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const slot = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
    canvas.apply(user, { requestId: `patch-${++serial}`, ops: [{ op: 'timeline.patch', slotId, expectedRevision: slot.revision, ops }] })
  }
  const caller = { owner: 'session-a' }

  it('captures the document and its pins without touching files, probes or processes', async () => {
    const resolveBlob = vi.spyOn(assets, 'resolveBlob')
    const run = vi.fn<OwnedFlights['run']>(async () => ({ status: 'pending' }))
    const inspect = service({}, { flights: { ...flights, run: run as OwnedFlights['run'] } })
    expect(await inspect.inspect({ mode: 'frames', nodeId, slotId, atMs: [0] }, caller)).toEqual({ status: 'pending', mode: 'frames', source: { nodeId, slotId, revision: 1 }, retryAfterMs: 2000 })
    expect(await inspect.inspect({ mode: 'audio', nodeId, slotId, waitMs: 0 }, caller)).toMatchObject({ status: 'pending', retryAfterMs: 5000 })
    await expect(inspect.inspect({ mode: 'frames', nodeId, slotId, atMs: [2000] }, caller)).rejects.toEqual(reason('timeline.range_outside'))
    await expect(inspect.inspect({ mode: 'sheet', nodeId, slotId, range: { startMs: 0, endMs: 2001 } }, caller)).rejects.toEqual(reason('timeline.range_outside'))
    expect(resolveBlob).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(2)
    // Equal requests share a key; another mode, time or pinned file does not.
    const keys = () => run.mock.calls.map(call => call[0])
    await inspect.inspect({ mode: 'frames', nodeId, slotId, atMs: [0, 0] }, caller)
    expect(keys()[2]).toBe(keys()[0])
    await inspect.inspect({ mode: 'frames', nodeId, slotId, atMs: [40] }, caller)
    expect(keys()[3]).not.toBe(keys()[0])
    expect(run.mock.calls[0]![3]).toMatchObject({ waitMs: 20_000, timeoutMs: 30 * 60_000 })
    // A candidate is validated in its own flight, never in one a stored document of the same content started.
    await inspect.inspect({ mode: 'frames', doc: slotDoc(), atMs: [0] }, caller)
    expect(keys()[4]).not.toBe(keys()[0])
  })

  it('keeps a frame queued behind a long mix past the frame runner deadline', async () => {
    function gate() {
      let resolve!: () => void
      const promise = new Promise<void>(done => { resolve = done })
      return { promise, resolve }
    }
    const held = gate()
    const release = gate()
    const queued = gate()
    const inspect = service({
      mix: run => run.limit(async () => {
        held.resolve()
        await release.promise
        throw new Error('mix finished')
      }),
      frames: run => {
        queued.resolve()
        return run.limit(async () => new Map([[0, frameArtifact(0)]]))
      },
    })
    await inspect.inspect({ mode: 'audio', nodeId, slotId, waitMs: 0 }, caller)
    await held.promise
    const request = { mode: 'frames' as const, nodeId, slotId, atMs: [0] }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = inspect.inspect({ ...request, waitMs: 0 }, caller)
      await queued.promise
      await vi.advanceTimersByTimeAsync(6 * 60_000)
      expect(await first).toMatchObject({ status: 'pending' })
      const poll = inspect.inspect(request, caller)
      release.resolve()
      await expect(poll).resolves.toMatchObject({ status: 'ready' })
    } finally {
      release.resolve()
      vi.useRealTimers()
    }
  })

  it('hides retained snapshots until the owner is restored', async () => {
    const inspect = service()
    const request = { mode: 'frames' as const, atMs: [0], snapshotId: 'snap_deleted' }
    db.insert(s.timelineSnapshots).values({ id: request.snapshotId, slotId, name: 'Cut', timelineDoc: slotDoc(), sourceRevision: 1, actorKind: 'user', createdAt: 1, updatedAt: 1 }).run()
    db.update(s.nodes).set({ deletedAt: 1 }).run()
    await expect(inspect.inspect(request, caller)).rejects.toEqual(reason('canvas.slot_not_found'))
    db.update(s.nodes).set({ deletedAt: null }).run()
    expect(await inspect.inspect(request, caller)).toMatchObject({ status: 'ready' })
  })

  it('resolves every source form to its own identity', async () => {
    const inspect = service()
    const frames = { mode: 'frames' as const, atMs: [0] }
    const doc = slotDoc()
    patch([{ kind: 'output.set', output: { width: 640, height: 360, fps: 24 } }])
    expect(await inspect.inspect({ ...frames, nodeId, slotId }, caller)).toMatchObject({ status: 'ready', source: { nodeId, slotId, revision: 2 }, fps: 24 })
    expect(await inspect.inspect({ ...frames, nodeId, slotId, revision: 1 }, caller)).toMatchObject({ source: { nodeId, slotId, revision: 1 }, fps: 30, durationMs: 2000 })
    await expect(inspect.inspect({ ...frames, nodeId, slotId, revision: 9 }, caller)).rejects.toEqual(reason('timeline.revision_missing'))
    await expect(inspect.inspect({ ...frames, nodeId: 'node_other', slotId }, caller)).rejects.toEqual(reason('canvas.slot_not_found'))
    db.insert(s.timelineSnapshots).values({ id: 'snap_1', slotId, name: 'Cut A', timelineDoc: doc, sourceRevision: 1, actorKind: 'user', createdAt: 1, updatedAt: 1 }).run()
    const snapshot = await inspect.inspect({ ...frames, snapshotId: 'snap_1' }, caller)
    expect(snapshot).toMatchObject({ status: 'ready', source: { snapshotId: 'snap_1' }, durationMs: 2000, docHash: expect.stringMatching(/^[a-f0-9]{16}$/) })
    await expect(inspect.inspect({ ...frames, snapshotId: 'snap_missing' }, caller)).rejects.toEqual(reason('timeline.snapshot_not_found'))
    const candidate = await inspect.inspect({ ...frames, doc }, caller)
    expect(candidate).toMatchObject({ status: 'ready', source: { candidate: true } })
    // The same document hashes the same, whatever it came from.
    expect((candidate as { docHash: string }).docHash).toBe((snapshot as { docHash: string }).docHash)
    const broken: TimelineDoc = { ...doc, tracks: [{ ...doc.tracks[0]!, clips: [{ ...doc.tracks[0]!.clips[0]!, source: { nodeId: 'node_gone', assetVersionId: 'version_gone' } }] }] }
    await expect(inspect.inspect({ ...frames, doc: broken }, caller)).rejects.toEqual(reason('timeline.inspect_invalid'))
  })

  it('shares one flight between identical calls: pending at zero wait with the resolved revision, then ready', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const frames = vi.fn<InspectRunners['frames']>(async (_run, nominal) => {
      await gate
      return new Map(nominal.map(index => [index, frameArtifact(index)]))
    })
    const inspect = service({ frames })
    const request = { mode: 'frames' as const, nodeId, slotId, atMs: [100] }
    expect(await inspect.inspect({ ...request, waitMs: 0 }, caller)).toEqual({ status: 'pending', mode: 'frames', source: { nodeId, slotId, revision: 1 }, retryAfterMs: 2000 })
    const ready = inspect.inspect({ ...request, revision: 1, waitMs: 5000 }, { owner: 'session-b' })
    const again = inspect.inspect({ ...request, waitMs: 5000 }, caller)
    release()
    expect(await ready).toMatchObject({ status: 'ready', frames: [{ atMs: 100, frameIndex: 3, frameStartMs: 100, path: '/cache/3.jpg' }] })
    expect(await again).toEqual(await ready)
    expect(frames).toHaveBeenCalledTimes(1)
    expect(frames.mock.calls[0]![1]).toEqual([3])
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('assembles each caller\'s answer in its own order with its own duplicates', async () => {
    const frames = vi.fn<InspectRunners['frames']>(async (run, nominal) => {
      expect(run.prep.picture).toEqual({ fps: 30, frameRate: '30/1', width: 64, height: 48 })
      return new Map(nominal.map(index => [index, frameArtifact(index)]))
    })
    const inspect = service({ frames })
    const one = await inspect.inspect({ mode: 'frames', nodeId, slotId, atMs: [2, 1, 2] }, caller)
    const two = await inspect.inspect({ mode: 'frames', nodeId, slotId, atMs: [3] }, caller)
    expect(one).toMatchObject({ mode: 'frames', fps: 30, width: 64, height: 48, frames: [{ atMs: 2, frameIndex: 0 }, { atMs: 1, frameIndex: 0 }, { atMs: 2, frameIndex: 0 }] })
    expect(two).toMatchObject({ frames: [{ atMs: 3, frameIndex: 0, frameStartMs: 0, path: '/cache/0.jpg' }] })
    expect(frames.mock.calls.map(call => call[1])).toEqual([[0], [0]])
  })

  it('hands sheets and mix overviews the planned instants and windows', async () => {
    const sheet = vi.fn<InspectRunners['sheet']>(async (_run, nominal) => ({
      path: '/cache/sheet.jpg', width: 640, height: 240, columns: 2, rows: 2,
      tiles: nominal.map(index => ({ frameIndex: index, frameStartMs: Math.round(index * 1000 / 30), label: `${index}` })),
    }))
    const overview = { integratedLufs: -20, loudnessRangeLu: 2, truePeakDbtp: -1, samplePeakDbfs: -1.5, fullScaleSamples: 0, windows: [{ startMs: 0, peakDbfs: -2, shortTermLufs: null }], silences: [] }
    const mix = vi.fn<InspectRunners['mix']>(async () => overview)
    const inspect = service({ sheet, mix })
    const seq = currentSeq(db)
    expect(await inspect.inspect({ mode: 'sheet', nodeId, slotId, count: 4 }, caller)).toMatchObject({
      mode: 'sheet', range: { startMs: 0, endMs: 2000 }, path: '/cache/sheet.jpg', columns: 2, rows: 2,
      tiles: [{ atMs: 250, frameIndex: 7 }, { atMs: 750, frameIndex: 22 }, { atMs: 1250, frameIndex: 37 }, { atMs: 1750, frameIndex: 52 }],
    })
    expect(sheet.mock.calls[0]![1]).toEqual([7, 22, 37, 52])
    expect(await inspect.inspect({ mode: 'audio', nodeId, slotId, range: { startMs: 500, endMs: 1500 }, silence: { thresholdDb: -50 } }, caller)).toEqual({
      status: 'ready', mode: 'audio', source: { nodeId, slotId, revision: 1 }, docHash: expect.any(String), durationMs: 2000,
      range: { startMs: 500, endMs: 1500 }, measuredAt: 'mix', windowMs: 1000, ...overview,
    })
    expect(mix.mock.calls[0]![1]).toEqual({ range: { startMs: 500, endMs: 1500 }, windowMs: 1000, silence: { thresholdDb: -50, minSilenceMs: 500 } })
    expect(mix.mock.calls[0]![0].prep.picture).toBeUndefined()
    // Inspection writes no content: no event, node, slot revision or media task.
    expect(currentSeq(db)).toBe(seq)
    expect(db.select().from(s.mediaTasks).all()).toEqual([])
  })

  it('refuses a missing source file from inside the flight', async () => {
    rmSync(assets.blobPath(assets.getVersion(db, shot)!.blobHash))
    await expect(service().inspect({ mode: 'frames', nodeId, slotId, atMs: [0] }, caller)).rejects.toEqual(reason('timeline.source_missing'))
  })

  it('maps times to frames the way an export cuts them', () => {
    expect(frameAt(33, 30)).toBe(0)
    expect(frameAt(34, 30)).toBe(1)
    expect(frameAt(1001, 30000 / 1001)).toBe(30)
    expect(sheetInstants({ startMs: 0, endMs: 1000 }, 2)).toEqual([250, 750])
    expect(mixWindowMs(2000)).toBe(1000)
    expect(mixWindowMs(30 * 60_000)).toBe(7500)
    expect(Math.ceil(30 * 60_000 / mixWindowMs(30 * 60_000))).toBeLessThanOrEqual(240)
  })
})
