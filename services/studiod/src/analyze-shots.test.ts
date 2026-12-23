// RFC 0058 2.2 video.shots with a mocked detector: caching, paging, the shared slot and keyframe delivery.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { analyzeShots as detect, extractShotKeyframes } from '@vis/assets'
import { media, SHOT_REFERENCE, type ShotAnalysis, type ShotMeasure } from '@vis/protocol'
import { spaceSchema as s } from '@vis/storage'
import { createShotAnalyzer, type ShotsRequest } from './analyze-shots'
import { createMediaEvidence } from './media-evidence'
import { openSpaceHost, type SpaceHost } from './space-host'
import { createTranscriber } from './transcribe'

vi.mock('@vis/assets', async original => ({
  ...await original<typeof import('@vis/assets')>(),
  analyzeShots: vi.fn(), extractShotKeyframes: vi.fn(), detectFfmpegVersion: vi.fn(async () => '9.0.2'),
}))
const detector = vi.mocked(detect)
const extractor = vi.mocked(extractShotKeyframes)

const cleanup: (() => Promise<void>)[] = []
beforeEach(() => {
  detector.mockReset()
  extractor.mockReset()
  extractor.mockImplementation(async (_path, atMs, { dir }) => atMs.map((ms, i) => {
    writeFileSync(join(dir, `${i}.jpg`), `frame ${ms}`)
    return `${i}.jpg`
  }))
})
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

const shot = (i: number, over: Partial<ShotMeasure> = {}): ShotMeasure => ({ startMs: i * 1000, endMs: (i + 1) * 1000, keyframeMs: i * 1000 + 500, blackMs: 0, blur: 2, shakePercent: 0.1, ...over })
const analysisOf = (count: number, over: Partial<ShotAnalysis> = {}): ShotAnalysis =>
  ({ durationMs: count * 1000, shots: Array.from({ length: count }, (_, i) => shot(i)), unavailable: [], truncated: false, ...over })

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vis-analyze-shots-'))
  const defaults = { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }
  const host = openSpaceHost('shots', dir, { kind: 'project', runtimes: {}, providers: [], defaults }, join(dir, 'project'))
  let closed = false
  const close = async () => { if (!closed) { closed = true; await host.close() } }
  cleanup.push(async () => { await close(); rmSync(dir, { recursive: true, force: true }) })
  const register = async (kind: 'video' | 'audio' | 'image', name: string, assetId?: string) => host.assets.registerVersion(host.db, {
    staged: await host.assets.stageBytes(Buffer.from(name)), kind, mime: `${kind}/x-test`, origin: 'import', durationMs: 5000, ...(assetId ? { assetId } : {}) })
  const place = (assetVersionId: string, kind: 'video' | 'audio' | 'image') => {
    const nodeId = host.canvas.apply({ kind: 'user' }, { requestId: `place-${assetVersionId}`, ops: [{ op: 'node.create', tempId: 'n', kind, content: { assetVersionId } }] }).idMap.n!
    return { nodeId, slotId: host.canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.slotId }
  }
  const { assetVersionId } = await register('video', 'clip')
  const analyze = createShotAnalyzer({ db: host.db, flights: host.flights, tools: { cache: host.inspectCache } })
  const request: ShotsRequest = { source: { path: '/clip', mime: 'video/mp4', durationMs: 5000 }, assetVersionId, owner: 'a', waitMs: 5000 }
  return { dir, host, close, register, place, assetVersionId, analyze, request }
}

const evidenceOf = (host: SpaceHost) => createMediaEvidence({
  db: host.db, flights: host.flights, previews: host.mediaPreviews, transcriber: createTranscriber({ openai: async () => undefined }),
  soundSource: host.mediaTasks.soundSource, shots: { cache: host.inspectCache, videoSource: host.mediaTasks.videoSource },
})
const until = async (check: () => boolean) => { while (!check()) await new Promise(resolve => setTimeout(resolve, 5)) }

it('analyzes the whole source once; ranges, pages and later calls answer from the database', async () => {
  const { analyze, request, assetVersionId } = await fixture()
  detector.mockResolvedValue(analysisOf(130))
  // The first request names a range, and the stored analysis still covers everything
  const ranged = await analyze({ ...request, range: { startMs: 1500, endMs: 3000 } })
  expect(media.analyze.result.parse(ranged)).toEqual(ranged)
  // Half-open: the shot that starts at 3000 does not overlap
  expect(ranged).toMatchObject({ status: 'ready', operation: 'video.shots', assetVersionId, durationMs: 130_000, reference: SHOT_REFERENCE, shots: [{ startMs: 1000 }, { startMs: 2000 }] })
  const starts: number[] = []
  let cursor: string | undefined
  const cursors: (string | undefined)[] = []
  do {
    const page = await analyze({ ...request, ...(cursor ? { cursor } : {}) })
    if (page.status !== 'ready' || page.operation !== 'video.shots') throw new Error('Expected shots')
    starts.push(...page.shots.map(item => item.startMs))
    cursors.push(cursor = page.nextCursor)
  } while (cursor)
  expect(cursors).toEqual([`${assetVersionId}.60`, `${assetVersionId}.120`, undefined])
  expect(starts).toEqual(Array.from({ length: 130 }, (_, i) => i * 1000))
  expect(detector).toHaveBeenCalledTimes(1)
  expect(detector).toHaveBeenCalledWith('/clip', expect.objectContaining({ durationMs: 5000, timeoutMs: 30 * 60_000 }))
})

it('refuses any other cursor before work starts', async () => {
  const { analyze, request, assetVersionId } = await fixture()
  for (const cursor of ['', 'other.60', '60', `${assetVersionId}`, `${assetVersionId}.-1`, `${assetVersionId}.6e1`, `${assetVersionId}.060`, `${assetVersionId}.1.0`]) {
    await expect(analyze({ ...request, cursor })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.cursor_stale' } })
  }
  expect(detector).not.toHaveBeenCalled()
})

it('derives flags on read and passes on what could not be measured', async () => {
  const { analyze, request } = await fixture()
  detector.mockResolvedValue(analysisOf(0, { durationMs: 3000, unavailable: ['shake'], shots: [
    shot(0, { blackMs: 600, blur: null, shakePercent: null }), shot(1, { blur: 20, shakePercent: null }), shot(2, { shakePercent: null }),
  ] }))
  expect(await analyze(request)).toMatchObject({ unavailable: ['shake'], shots: [{ flags: ['black'], blur: null, shakePercent: null }, { flags: ['blurry'] }, { flags: [] }] })
})

it('decodes again when the stored row has another schema version', async () => {
  const { analyze, request, host, assetVersionId } = await fixture()
  host.db.insert(s.mediaShotAnalyses).values({ assetVersionId, schemaVersion: 99, analysis: analysisOf(1), createdAt: 1 }).run()
  detector.mockResolvedValue(analysisOf(3))
  expect(await analyze(request)).toMatchObject({ durationMs: 3000 })
  expect(host.db.select().from(s.mediaShotAnalyses).all()).toMatchObject([{ schemaVersion: 1 }])
})

it('answers pending when the wait expires, shares the run, and is ready afterwards', async () => {
  const { analyze, request, assetVersionId } = await fixture()
  let finish!: (value: ShotAnalysis) => void
  detector.mockReturnValue(new Promise(resolve => { finish = resolve }))
  const pending = await analyze({ ...request, waitMs: 0 })
  expect(pending).toEqual({ operation: 'video.shots', status: 'pending', assetVersionId, retryAfterMs: 5000 })
  expect(media.analyze.result.parse(pending)).toEqual(pending)
  const waiting = [analyze(request), analyze({ ...request, owner: 'b', range: { startMs: 0, endMs: 500 } })]
  await until(() => detector.mock.calls.length > 0)
  finish(analysisOf(2))
  expect((await Promise.all(waiting)).map(result => result.status)).toEqual(['ready', 'ready'])
  expect(detector).toHaveBeenCalledTimes(1)
})

it('decodes one source at a time across projects and looks at the row again once it holds the slot', async () => {
  const [first, second] = [await fixture(), await fixture()]
  let finish!: (value: ShotAnalysis) => void
  detector.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const running = first.analyze(first.request)
  await until(() => detector.mock.calls.length === 1)
  const queued = second.analyze(second.request)
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(detector).toHaveBeenCalledTimes(1)
  // Another writer stored the row while the second flight queued
  second.host.db.insert(s.mediaShotAnalyses).values({ assetVersionId: second.assetVersionId, schemaVersion: 1, analysis: analysisOf(4), createdAt: 1 }).run()
  finish(analysisOf(1))
  expect(await running).toMatchObject({ durationMs: 1000 })
  expect(await queued).toMatchObject({ durationMs: 4000 })
  expect(detector).toHaveBeenCalledTimes(1)
})

it('closes a project queued behind another decode without waiting for it, and stores nothing after an abort', async () => {
  const [first, second] = [await fixture(), await fixture()]
  let finish!: (value: ShotAnalysis) => void
  detector.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const running = first.analyze(first.request).catch((error: unknown) => error)
  await until(() => detector.mock.calls.length === 1)
  const queued = second.analyze(second.request).catch((error: unknown) => error)
  await second.close()
  expect(await queued).toMatchObject({ details: { reason: 'media.interrupted' } })
  first.host.flights.cancelSession('a')
  expect(await running).toMatchObject({ details: { reason: 'media.cancelled' } })
  // A detector that ignores the abort still cannot write
  finish(analysisOf(1))
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(first.host.db.select().from(s.mediaShotAnalyses).all()).toEqual([])
})

it('asks the file for an unrecorded duration, and says so when nobody knows it', async () => {
  const { host, request } = await fixture()
  const { durationMs: _unknown, ...source } = request.source
  const probe = vi.fn(async () => ({ durationMs: undefined as number | undefined }))
  const analyze = createShotAnalyzer({ db: host.db, flights: host.flights, tools: { cache: host.inspectCache, probe } })
  await expect(analyze({ ...request, source })).rejects.toMatchObject({ details: { reason: 'media.duration_unknown' } })
  expect(detector).not.toHaveBeenCalled()
  const other = await fixture()
  probe.mockResolvedValue({ durationMs: 7000 })
  detector.mockResolvedValue(analysisOf(7))
  const known = createShotAnalyzer({ db: other.host.db, flights: other.host.flights, tools: { cache: other.host.inspectCache, probe } })
  expect(await known({ ...other.request, source })).toMatchObject({ status: 'ready' })
  expect(probe).toHaveBeenLastCalledWith('/clip', 'video/mp4', expect.any(AbortSignal))
  expect(detector).toHaveBeenCalledWith('/clip', expect.objectContaining({ durationMs: 7000 }))
})

it('extracts only the keyframes of the page, at 960 pixels, into the shared cache, checking FFmpeg before the first lookup', async () => {
  const { analyze, request, host, assetVersionId, dir } = await fixture()
  detector.mockResolvedValue(analysisOf(70))
  const order: string[] = []
  const { useFfmpeg, lookup } = host.inspectCache
  vi.spyOn(host.inspectCache, 'useFfmpeg').mockImplementation(version => { order.push(`ffmpeg ${version}`); return useFfmpeg(version) })
  vi.spyOn(host.inspectCache, 'lookup').mockImplementation(key => { order.push('lookup'); return lookup(key) as never })
  const second = await analyze({ ...request, keyframes: true, cursor: `${assetVersionId}.60` })
  if (second.status !== 'ready' || second.operation !== 'video.shots') throw new Error('Expected shots')
  expect(order[0]).toBe('ffmpeg 9.0.2')
  expect(order.filter(step => step.startsWith('ffmpeg'))).toHaveLength(1)
  expect(extractor).toHaveBeenCalledTimes(1)
  expect(extractor.mock.calls[0]![1]).toEqual(Array.from({ length: 10 }, (_, i) => (60 + i) * 1000 + 500))
  expect(extractor.mock.calls[0]![2]).toMatchObject({ maxSize: 960 })
  for (const item of second.shots) {
    expect(readFileSync(item.keyframePath!, 'utf8')).toBe(`frame ${item.keyframeMs}`)
    expect(dirname(dirname(item.keyframePath!))).toBe(join(dir, 'cache', 'inspect'))
  }
  expect(basename(second.shots[0]!.keyframePath!)).toBe('shot-00-01-00.500.jpg')
  // Cached images are not extracted again; a missing one alone is
  await analyze({ ...request, keyframes: true, cursor: `${assetVersionId}.60` })
  expect(extractor).toHaveBeenCalledTimes(1)
  rmSync(second.shots[3]!.keyframePath!)
  await analyze({ ...request, keyframes: true, cursor: `${assetVersionId}.60` })
  expect(extractor.mock.calls[1]![1]).toEqual([63_500])
})

it('gives keyframe paths to Agents only and extracts nothing for the UI', async () => {
  const { host, place, assetVersionId, dir } = await fixture()
  detector.mockResolvedValue(analysisOf(2))
  const evidence = evidenceOf(host)
  const p = { operation: 'video.shots' as const, ...place(assetVersionId, 'video'), params: { keyframes: true } }
  for (const caller of [{ owner: 'ui' }, { owner: 'ui', agent: false }]) {
    const result = await evidence.analyze(p, caller)
    expect(result).toMatchObject({ status: 'ready', shots: [{ startMs: 0 }, { startMs: 1000 }] })
    expect(JSON.stringify(result)).not.toContain('keyframePath')
  }
  expect(extractor).not.toHaveBeenCalled()
  const forAgent = JSON.stringify(await evidence.analyze(p, { owner: 'a', agent: true }))
  expect(forAgent).toContain(JSON.stringify(join(dir, 'cache', 'inspect')).slice(1, -1))
  // Unless the Agent did not ask
  expect(JSON.stringify(await evidence.analyze({ ...p, params: {} }, { owner: 'a', agent: true }))).not.toContain('keyframePath')
  expect(readdirSync(join(dir, 'cache', 'inspect')).filter(name => /^[a-f0-9]{64}$/.test(name))).toHaveLength(2)
})

it('authorizes a video the slot holds or held, and names the picture rather than sound when it refuses', async () => {
  const { host, register, place, assetVersionId } = await fixture()
  detector.mockResolvedValue(analysisOf(1))
  const evidence = evidenceOf(host)
  const run = (at: { nodeId: string; slotId: string; assetVersionId?: string }) => evidence.analyze({ operation: 'video.shots', ...at }, { owner: 'a' })
  const video = place(assetVersionId, 'video')
  const next = (await register('video', 'clip v2')).assetVersionId
  host.canvas.apply({ kind: 'user' }, { requestId: 'replace', ops: [{ op: 'slot.setAsset', slotId: video.slotId, expectedRevision: 1, assetVersionId: next }] })
  expect(await run(video)).toMatchObject({ assetVersionId: next })
  expect(await run({ ...video, assetVersionId })).toMatchObject({ assetVersionId })
  const stranger = (await register('video', 'elsewhere')).assetVersionId
  await expect((async () => run({ ...video, assetVersionId: stranger }))()).rejects.toMatchObject({ code: 'not_found', details: { reason: 'media.source_not_found' } })
  for (const kind of ['audio', 'image'] as const) {
    const at = place((await register(kind, `a ${kind}`)).assetVersionId, kind)
    const refused = await (async () => run(at))().catch((error: unknown) => error)
    expect(refused).toMatchObject({ code: 'invalid_params', details: { reason: 'media.kind_mismatch' }, message: expect.not.stringMatching(/audio|sound/i) })
  }
})

it('returns the labels that overlap the page, read after the wait', async () => {
  const { analyze, request, host, assetVersionId } = await fixture()
  detector.mockResolvedValue(analysisOf(5))
  const { labels: [, , last] } = host.shotLabels.write({ requestId: 'l', assetVersionId, ops: [
    { op: 'add', startMs: 0, endMs: 1000, text: 'Pier' }, { op: 'add', startMs: 1500, endMs: 2500, text: 'Gulls' }, { op: 'add', startMs: 4000, endMs: 5000, text: 'Boat' },
  ] }, { kind: 'user' })
  const result = await analyze({ ...request, range: { startMs: 1000, endMs: 2000 } })
  expect(result).toMatchObject({ labels: [{ text: 'Gulls', editedBy: 'user', revision: 1 }] })
  expect(await analyze({ ...request, range: { startMs: 4200, endMs: 4300 } })).toMatchObject({ labels: [last] })
})
