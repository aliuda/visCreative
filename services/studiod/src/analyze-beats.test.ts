import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { media, type MethodResult } from '@vis/protocol'
import { readEventsAfter } from '@vis/storage'
import { analyzeBeats } from './analyze-beats'
import { createMediaEvidence } from './media-evidence'
import { openSpaceHost } from './space-host'
import { createTranscriber } from './transcribe'

const request = { assetVersionId: 'recording', owner: 'a', waitMs: 5000 }
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0)) await close()
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vis-analyze-beats-'))
  const defaults = { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }
  const host = openSpaceHost('beats', dir, { kind: 'project', runtimes: {}, providers: [], defaults }, join(dir, 'project'))
  cleanup.push(async () => {
    await host.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = {
    db: host.db, flights: host.flights, previews: host.mediaPreviews,
    transcriber: createTranscriber({ openai: async () => undefined }),
  }
  return { ctx, dir, host }
}

it('pages 2500 beats after filtering a half-open source range and keeps the source metadata', async () => {
  const { ctx } = fixture()
  const beatsMs = Array.from({ length: 2502 }, (_, i) => i * 500)
  const metadata = { durationMs: 1_251_000, bpm: 120, confidence: 0.93 }
  vi.spyOn(ctx.previews, 'get').mockResolvedValue({ kind: 'beats', ...metadata, beatsMs })
  const range = { startMs: 500, endMs: 1_250_500 }
  const common = { operation: 'audio.beats', status: 'ready', assetVersionId: request.assetVersionId, ...metadata }
  const first = await analyzeBeats(ctx, { ...request, range })
  expect(media.analyze.result.parse(first)).toEqual({ ...common, beatsMs: beatsMs.slice(1, 2001), nextCursor: 'recording.2000' })
  expect(await analyzeBeats(ctx, { ...request, range, cursor: 'recording.2000' })).toEqual({ ...common, beatsMs: beatsMs.slice(2001, 2501) })
})

it('rejects malformed and cross-version cursors before preview work', async () => {
  const { ctx } = fixture()
  const get = vi.spyOn(ctx.previews, 'get')
  for (const cursor of ['', 'other.2000', 'recording.-1', 'recording.2e3', 'recording.2.0']) {
    await expect(analyzeBeats(ctx, { ...request, cursor })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.cursor_stale' } })
  }
  expect(get).not.toHaveBeenCalled()
})

function deferredPreview() {
  const { ctx } = fixture()
  let resolve!: (preview: MethodResult<'media.preview'>) => void
  const pending = new Promise<MethodResult<'media.preview'>>(done => { resolve = done })
  const get = vi.spyOn(ctx.previews, 'get').mockReturnValue(pending)
  const finish = () => resolve({ kind: 'beats', durationMs: 1000, beatsMs: [100, 600] })
  return { ctx, get, finish }
}

it('shares a pending preview across ranges and detaches a disconnected waiter independently', async () => {
  const { ctx, get, finish } = deferredPreview()
  const controller = new AbortController()
  try {
    expect(await analyzeBeats(ctx, { ...request, waitMs: 0 })).toEqual({
      operation: 'audio.beats', status: 'pending', assetVersionId: request.assetVersionId, retryAfterMs: 5000,
    })
    const detached = analyzeBeats(ctx, { ...request, signal: controller.signal })
    const other = analyzeBeats(ctx, { ...request, owner: 'b', range: { startMs: 500, endMs: 1000 } })
    controller.abort()
    await expect(detached).rejects.toBe(controller.signal.reason)
    ctx.flights.cancelSession(request.owner)
    finish()
    await expect(other).resolves.toMatchObject({ beatsMs: [600] })
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith({ assetVersionId: request.assetVersionId, kind: 'beats' })
  } finally {
    finish()
  }
})

it('cancels the last owner and remembers the audio timeout while the preview drains', async () => {
  const { ctx, finish } = deferredPreview()
  vi.useFakeTimers()
  try {
    const cancelled = analyzeBeats(ctx, request)
    ctx.flights.cancelSession(request.owner)
    await expect(cancelled).rejects.toMatchObject({ details: { reason: 'media.cancelled' } })
    const retry = analyzeBeats(ctx, { ...request, waitMs: 0 })
    await vi.advanceTimersByTimeAsync(0)
    await expect(retry).resolves.toMatchObject({ status: 'pending' })
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    await expect(analyzeBeats(ctx, request)).rejects.toMatchObject({ details: { reason: 'media.timeout' } })
  } finally {
    finish()
  }
})

const available = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version'], { windowsHide: true }).status === 0)

it.skipIf(!available)('matches preview for historical audio, reads current silence and rejects a foreign pin', async () => {
  const { ctx, host, dir } = fixture()
  async function audio(name: string, source: string) {
    const path = join(dir, name + '.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', source, path], { windowsHide: true, timeout: 10_000 })
    return host.assets.registerVersion(ctx.db, {
      staged: await host.assets.stageFile(path), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 6000,
    }).assetVersionId
  }
  const pinned = await audio('click', 'aevalsrc=if(lt(mod(t\\,0.5)\\,0.01)\\,0.8*sin(2*PI*2000*t)\\,0):s=44100:d=6')
  const current = await audio('silence', 'anullsrc=r=44100:d=6')
  const foreign = await audio('other', 'sine=d=6')
  const user = { kind: 'user' } as const
  const created = host.canvas.apply(user, { requestId: 'create', ops: [{ op: 'node.create', tempId: 'audio', kind: 'audio', content: { assetVersionId: pinned } }] })
  const nodeId = created.idMap.audio!
  const slotId = host.canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.slotId
  host.canvas.apply(user, { requestId: 'replace', ops: [{ op: 'slot.setAsset', slotId, assetVersionId: current, expectedRevision: 1 }] })
  const before = readEventsAfter(ctx.db, 0)
  const evidence = createMediaEvidence({ ...ctx, soundSource: host.mediaTasks.soundSource })
  const params = { nodeId, slotId, operation: 'audio.beats' } as const
  const result = await evidence.analyze({ ...params, assetVersionId: pinned }, request)
  const preview = await ctx.previews.get({ assetVersionId: pinned, kind: 'beats' })
  if (preview.kind !== 'beats') throw new Error('Expected a beat preview')
  expect(preview.beatsMs.length).toBeGreaterThan(8)
  expect(result).toEqual({
    operation: 'audio.beats', status: 'ready', assetVersionId: pinned, durationMs: preview.durationMs,
    bpm: preview.bpm, confidence: preview.confidence, beatsMs: preview.beatsMs,
  })
  expect(await evidence.analyze(params, request)).toEqual({ operation: 'audio.beats', status: 'ready', assetVersionId: current, durationMs: 6000, beatsMs: [] })
  expect(() => evidence.analyze({ ...params, assetVersionId: foreign }, request)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'media.source_not_found' }) }))
  expect(readEventsAfter(ctx.db, 0)).toEqual(before)
}, 30_000)

it.skipIf(!available)('propagates media.no_audio for a video without a soundtrack', async () => {
  const { ctx, host, dir } = fixture()
  const path = join(dir, 'silent.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-c:v', 'mpeg4', path], { windowsHide: true, timeout: 10_000 })
  const { assetVersionId } = host.assets.registerVersion(ctx.db, {
    staged: await host.assets.stageFile(path), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 1000, width: 64, height: 64,
  })
  await expect(analyzeBeats(ctx, { ...request, assetVersionId })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.no_audio' } })
}, 30_000)
