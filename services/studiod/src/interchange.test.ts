// RFC 0058 1.4 against real ffmpeg sources: the OTIO bundle, relinking a moved bundle, the reference render's
// conform, the finalize invariants (atomic claim, marker commit, cleanup on failure, cancel and restart), the FCPXML
// bundle written last inside the claimed folder (1.4B) and the enqueue-time target checks.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createAssetStore, probeTimelineSource, type VideoEncoder } from '@vis/assets'
import { INCOMPLETE_MARKER, interchangeDisplayNames, PARTIAL_DOCUMENT, planBundle, runInterchange, stagingName, type InterchangeTaskKeys } from '@vis/hosting'
import type { TimelineClip, TimelineDoc, TimelineTrack } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s } from '@vis/storage'
import { checkFcpxmlShape, framesOf, parseXml, walk, type XmlTree } from '../../../packages/assets/src/interchange/fcpxml-shape'
import { createNodeWithSlot, insertOperation } from '../../../packages/canvas/core/src/write'
import { PROJECT_ROLE } from '@vis/canvas-core'
import { builtinFontPath } from './fonts'
import { createMediaTaskService, MediaScheduler } from './media-tasks'

const available = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()
const encoder: VideoEncoder = { name: 'libx264', hardware: false, args: ['-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p'] }
const user = { kind: 'user' } as const

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `c_${id}`, source: { nodeId: `n_${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (clips: TimelineClip[]): TimelineTrack => ({ id: 't_main', kind: 'video', muted: false, volume: 1, clips })
/** RFC 0058 1.4 §2.4: two 23.976 shots, the second at 1.5x with a 500 ms crossfade; 84 frames, the cut at 42 */
const worked = (a: string, b: string, text = false): TimelineDoc => ({
  version: 1,
  tracks: [track([clip(a), clip(b, { inMs: 1000, outMs: 4000, speed: 1.5, startMs: 1500, transitionIn: { kind: 'crossfade', durationMs: 500 } })])],
  ...(text ? { textTracks: [{ id: 't_text', name: 'Dialogue', hidden: false, clips: [{ id: 'x1', startMs: 0, durationMs: 1000, text: 'Morning', style: { preset: 'subtitle' as const }, fadeInMs: 0, fadeOutMs: 0 }] }] } : {}),
  markers: [{ id: 'm_end', timeMs: 3500, kind: 'beat', label: 'End' }],
})

let media: string
beforeAll(() => {
  if (!available) return
  media = mkdtempSync(join(tmpdir(), 'vis-interchange-src-'))
  // Flat dark and bright shots, so the reference render's cut and crossfade read straight off the mean luma
  const make = (name: string, color: string, timecode?: string) => execFileSync('ffmpeg', [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=64x48:r=24000/1001:d=5`, '-f', 'lavfi', '-i', 'sine=f=440:d=5:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', ...(timecode ? ['-timecode', timecode] : []), join(media, name),
  ], { stdio: 'ignore' })
  make('a.mp4', '0x202020', '01:00:00:00')
  make('b.mp4', '0xe0e0e0')
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=220:d=3:sample_rate=48000', '-c:a', 'aac', join(media, 'tone.m4a')], { stdio: 'ignore' })
})
afterAll(() => { if (media) rmSync(media, { recursive: true, force: true }) })

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(options: { text?: boolean; doc?: (ids: { a: string; b: string; tone: string }) => TimelineDoc; tools?: Parameters<typeof createMediaTaskService>[0]['timeline'] } = {}) {
  // Canonical, as the enqueue step stores canonicalTargetDir; also keeps the report's no-local-path check exact
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-interchange-')))
  const dataDir = join(dir, 'data')
  const projectDir = join(dir, 'project')
  const target = join(dir, 'exports')
  for (const path of [dataDir, projectDir, target]) mkdirSync(path)
  const db = openSpaceDb(':memory:')
  const assets = createAssetStore({ blobsDir: join(dataDir, 'blobs') })
  const register = async (file: string, displayName: string) => assets.registerVersion(db, {
    staged: await assets.stageBytes(readFileSync(join(media, file))), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 5005, width: 64, height: 48, displayName,
  }).assetVersionId
  const a = await register('a.mp4', 'Shot A')
  const b = await register('b.mp4', '海边 #2 %20')
  const tone = assets.registerVersion(db, { staged: await assets.stageBytes(readFileSync(join(media, 'tone.m4a'))), kind: 'audio', mime: 'audio/mp4', origin: 'import', durationMs: 3000, displayName: 'Tone' }).assetVersionId
  const doc = options.doc?.({ a, b, tone }) ?? worked(a, b, options.text)
  insertOperation(db, { id: 'seed', actor: user }, 1)
  const node = createNodeWithSlot(db, PROJECT_ROLE, { kind: 'timeline', x: 0, y: 0, w: 320, h: 200, title: 'Rough cut', content: { timeline: doc } }, 'seed', 1)
  const tools = { detectEncoder: async () => encoder, ...options.tools }
  const service = createMediaTaskService({ db, assets, scheduler: new MediaScheduler(), timeline: tools })
  cleanups.push(async () => {
    await service.stop()
    db.$client.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const request = (overrides: Partial<Parameters<typeof service.exportInterchange>[0]> = {}) => ({
    requestId: 'export', nodeId: node.nodeId, slotId: node.slotId, expectedRevision: 1, format: 'otio' as const, targetDir: target,
    copyMedia: true, referenceRender: false, locale: 'en' as const, roots: [dataDir, projectDir], ...overrides,
  })
  /** Keys as the enqueue step stores them, for driving runInterchange directly with finalize hooks */
  const keys = (taskId: string, options: { format?: 'otio' | 'fcpxml'; copyMedia?: boolean; referenceRender?: boolean } = {}): InterchangeTaskKeys => {
    const format = options.format ?? 'otio'
    const plan = planBundle({ canonicalTarget: target, taskId, timelineName: 'Rough cut', revision: 1, media: [...interchangeDisplayNames(db, doc, assets).values()], textTracks: [], format })
    return { format, copyMedia: options.copyMedia ?? true, referenceRender: options.referenceRender ?? false, locale: 'en', name: 'Rough cut', canonicalTargetDir: target, stagingDir: join(target, stagingName(taskId)), plan }
  }
  const run = (taskId: string, k: InterchangeTaskKeys, opts: { signal?: AbortSignal; onProgress?: (value: number) => void; onClaim?: (finalDir: string) => void } = {}, extra: Parameters<typeof runInterchange>[4] = { builtinFontPath }) =>
    runInterchange(db, assets, { id: taskId, nodeId: node.nodeId, slotId: node.slotId, expectedRevision: 1, params: k }, { onClaim: () => {}, ...opts }, { ...tools, ...extra })
  return { dir, dataDir, projectDir, target, db, assets, doc, node, service, request, keys, run, a, b, tone }
}

/** Clips that reference media files; text clips carry a generator reference instead */
const otioClips = (otio: any): any[] => otio.tracks.children.flatMap((t: any) => t.children.filter((c: any) => c.OTIO_SCHEMA === 'Clip.1' && c.media_reference.OTIO_SCHEMA === 'ExternalReference.1'))
// cpSync fails on Windows for some destinations with % in the path, so copy file by file
const copyTree = (from: string, to: string) => {
  for (const entry of readdirSync(from, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const relative = join(entry.parentPath, entry.name).slice(from.length + 1)
    mkdirSync(dirname(join(to, relative)), { recursive: true })
    copyFileSync(join(from, relative), join(to, relative))
  }
}
/** Mean luma per frame, one byte each */
const lumaFrames = (path: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:v:0', '-vf', 'scale=1:1:flags=area,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 })

describe.skipIf(!available)('editable timeline export (RFC 0058 1.4)', () => {
  it('writes an OTIO bundle that still relinks after the folder moves to a path with spaces, #, % and CJK', async () => {
    const f = await fixture({ text: true })
    const queued = await f.service.exportInterchange(f.request())
    expect(queued).toMatchObject({ operation: 'timeline.exportInterchange', nodeId: f.node.nodeId })
    // Idempotent by requestId
    expect((await f.service.exportInterchange(f.request())).taskId).toBe(queued.taskId)
    const done = await f.service.get({ taskId: queued.taskId, waitMs: 60_000 })
    expect(done.status, JSON.stringify(done.error)).toBe('succeeded')
    const result = done.interchange!
    expect(basename(result.bundleDir)).toBe('Rough cut r1')
    expect(result.files).toEqual(['Rough cut.otio', 'media/Shot A.mp4', 'media/海边 #2 %20.mp4', 'subtitles/01 Dialogue.srt', 'translation-report.json', 'translation-report.md'])
    expect(result.summary).toMatchObject({ format: 'otio', rate: { num: 24000, den: 1001 }, durationFrames: 84, clips: 2, transitions: 1, lost: 1 })
    // The result names what did not carry over, grouped and labelled in the request locale, most severe first
    expect(result.issues?.[0]).toEqual({ severity: 'lost', code: 'text_style', label: 'Text styling', count: 1 })
    expect(result.issues!.length).toBeLessThanOrEqual(8)
    // Nothing of the staging survives, and the commit removed the marker
    expect(readdirSync(f.target)).toEqual(['Rough cut r1'])
    expect(existsSync(join(result.bundleDir, INCOMPLETE_MARKER))).toBe(false)
    expect(readFileSync(join(result.bundleDir, 'subtitles/01 Dialogue.srt'), 'utf8')).toContain('Morning')
    // The bundle copies are byte-identical to the sources
    expect(readFileSync(join(result.bundleDir, 'media/Shot A.mp4')).equals(readFileSync(join(media, 'a.mp4')))).toBe(true)

    const otio = JSON.parse(readFileSync(join(result.bundleDir, 'Rough cut.otio'), 'utf8'))
    expect(otio.OTIO_SCHEMA).toBe('Timeline.1')
    const [shotA] = otioClips(otio)
    // The embedded 01:00:00:00 timecode becomes the source start (86400 frames at nominal 24)
    expect(shotA.source_range.start_time.value).toBe(86400)
    const report = JSON.parse(readFileSync(join(result.bundleDir, 'translation-report.json'), 'utf8'))
    // Caption styling stays in visCreative; the SRT carries the words
    expect(report.items.filter((item: any) => item.severity === 'lost').map((item: any) => item.code)).toEqual(['text_style'])
    expect(JSON.stringify(report)).not.toContain(f.dir.split('\\').join('/'))

    const moved = join(f.dir, 'moved dir #1 %41 剪辑', 'bundle')
    copyTree(result.bundleDir, moved)
    const document = pathToFileURL(join(moved, 'Rough cut.otio'))
    const urls = otioClips(otio).map(c => c.media_reference.target_url as string)
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      expect(url.startsWith('media/')).toBe(true)
      expect(existsSync(fileURLToPath(new URL(url, document))), `${url} -> ${fileURLToPath(new URL(url, document))}`).toBe(true)
    }
  }, 120_000)

  it('points at the original files with absolute file URLs when media is not copied', async () => {
    const f = await fixture()
    const output = await f.run('media_nocopy', f.keys('media_nocopy', { copyMedia: false }))
    expect(output.files).toEqual(['Rough cut.otio', 'translation-report.json', 'translation-report.md'])
    const otio = JSON.parse(readFileSync(join(output.bundleDir, 'Rough cut.otio'), 'utf8'))
    for (const c of otioClips(otio)) {
      const url = c.media_reference.target_url as string
      expect(url.startsWith('file://')).toBe(true)
      expect(existsSync(fileURLToPath(url))).toBe(true)
    }
  }, 60_000)

  it('conforms the reference render to the document frame for frame and probes each source once', async () => {
    const f = await fixture()
    const probed: string[] = []
    const probe: typeof probeTimelineSource = async (path, opts) => { probed.push(path); return probeTimelineSource(path, opts) }
    const output = await f.run('media_render', f.keys('media_render', { copyMedia: false, referenceRender: true }), {}, { builtinFontPath, probe })
    expect(output.files).toContain('reference-render.mp4')
    expect(probed).toHaveLength(2)
    expect(new Set(probed).size).toBe(2)
    const luma = lumaFrames(join(output.bundleDir, 'reference-render.mp4'))
    // The render has exactly the document's frames: 84 at 23.976
    expect(luma.length).toBe(output.summary.durationFrames)
    // Shot A until the transition opens (cut 42 − 6), shot B once it closes (42 + 6), a blend at the cut
    for (let frame = 0; frame < 36; frame++) expect(luma[frame], `frame ${frame}`).toBeLessThan(60)
    for (let frame = 48; frame < 84; frame++) expect(luma[frame], `frame ${frame}`).toBeGreaterThan(180)
    expect(luma[42]).toBeGreaterThan(80)
    expect(luma[42]).toBeLessThan(160)
  }, 120_000)

  it('claims a fresh folder with mkdir: an empty folder created just before finalize stays untouched', async () => {
    const f = await fixture()
    const k = f.keys('media_race', { copyMedia: false })
    const taken = join(f.target, k.plan.folder)
    const output = await f.run('media_race', k, { onProgress: value => { if (value >= 0.95 && !existsSync(taken)) mkdirSync(taken) } })
    expect(output.bundleDir).toBe(join(f.target, `${k.plan.folder} (2)`))
    expect(readdirSync(taken)).toEqual([])
    expect(readdirSync(f.target).sort()).toEqual([k.plan.folder, `${k.plan.folder} (2)`])
  }, 60_000)

  it('leaves nothing behind when cancelled while staging, before the claim or after it', async () => {
    const f = await fixture()
    const cancelAt = async (taskId: string, hook: (controller: AbortController) => { onProgress?: (value: number) => void; onClaim?: (finalDir: string) => void }) => {
      const controller = new AbortController()
      await expect(f.run(taskId, f.keys(taskId), { signal: controller.signal, ...hook(controller) })).rejects.toThrow()
      expect(readdirSync(f.target)).toEqual([])
    }
    // While copying media: the staging folder exists and holds the documents
    await cancelAt('media_copy', controller => ({ onProgress: value => { if (value > 0.1 && value < 0.95 && existsSync(join(f.target, stagingName('media_copy')))) controller.abort(new Error('cancelled')) } }))
    await cancelAt('media_preclaim', controller => ({ onProgress: value => { if (value >= 0.95) controller.abort(new Error('cancelled')) } }))
    let claimed = ''
    await cancelAt('media_claimed', controller => ({
      onClaim: dir => {
        claimed = dir
        expect(existsSync(join(dir, INCOMPLETE_MARKER))).toBe(true)
        controller.abort(new Error('cancelled'))
      },
    }))
    expect(claimed).not.toBe('')
  }, 60_000)

  it('removes the staging folder and the marked bundle folder when finalize fails', async () => {
    const f = await fixture()
    const foreign = join(f.target, stagingName('media_other'))
    mkdirSync(foreign)
    await expect(f.run('media_fail', f.keys('media_fail'), { onClaim: () => { throw new Error('database is locked') } })).rejects.toThrow('database is locked')
    // Another task's staging folder is not ours to remove
    expect(readdirSync(f.target)).toEqual([basename(foreign)])
  }, 60_000)

  it('cancels a running export through the service without leaving a folder', async () => {
    let cancel: (() => void) | undefined
    const gate = new Promise<void>(resolve => { cancel = resolve })
    // Hold the first probe until the test cancels, so the cancel lands mid-run
    const probe: typeof probeTimelineSource = async (path, opts) => { await gate; return probeTimelineSource(path, opts) }
    const g = await fixture({ tools: { probe } })
    const queued = await g.service.exportInterchange(g.request())
    expect((await g.service.get({ taskId: queued.taskId, waitMs: 5000 })).status).not.toBe('queued')
    g.service.cancel(queued.taskId)
    cancel!()
    const done = await g.service.get({ taskId: queued.taskId, waitMs: 30_000 })
    expect(done.status).toBe('failed')
    expect(done.error?.code).toBe('media.cancelled')
    expect(done.interchange).toBeUndefined()
    expect(readdirSync(g.target)).toEqual([])
  }, 60_000)

  it('recovers on restart: an interrupted task loses its staging and its marked bundle, nothing else', async () => {
    const f = await fixture()
    const k = f.keys('media_crashed')
    const finalDir = join(f.target, k.plan.folder)
    mkdirSync(k.stagingDir)
    writeFileSync(join(k.stagingDir, 'Rough cut.otio'), '{}')
    mkdirSync(finalDir)
    writeFileSync(join(finalDir, INCOMPLETE_MARKER), '')
    const complete = join(f.target, 'Earlier r1')
    mkdirSync(complete)
    writeFileSync(join(complete, 'Earlier.otio'), '{}')
    const foreign = join(f.target, stagingName('media_other'))
    mkdirSync(foreign)
    f.db.insert(s.mediaTasks).values({
      id: 'media_crashed', requestId: 'crashed', status: 'running', operation: 'timeline.exportInterchange', nodeId: f.node.nodeId, slotId: f.node.slotId,
      expectedRevision: 1, sourceLayoutRevision: 1, sourceAssetVersionId: null, sessionId: null, params: { ...k, finalDir, targetDir: f.target }, createdAt: 1, updatedAt: 1,
    }).run()
    const restarted = createMediaTaskService({ db: f.db, assets: f.assets, scheduler: new MediaScheduler() })
    try {
      expect(readdirSync(f.target).sort()).toEqual([basename(foreign), 'Earlier r1'].sort())
      expect(f.db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, 'media_crashed')).get()?.status).toBe('failed')
    } finally { await restarted.stop() }
  }, 60_000)

  it('recovers a claim the crash kept from being recorded: the marker names the task, unmarked folders stay', async () => {
    const f = await fixture()
    const k = f.keys('media_unrecorded')
    mkdirSync(k.stagingDir)
    writeFileSync(join(k.stagingDir, 'Rough cut.otio'), '{}')
    // The first candidate is a folder the author already had; the crash came after claiming the second one
    const users = join(f.target, k.plan.folder)
    mkdirSync(users)
    const claimed = join(f.target, `${k.plan.folder} (2)`)
    mkdirSync(join(claimed, 'media'), { recursive: true })
    writeFileSync(join(claimed, INCOMPLETE_MARKER), 'media_unrecorded')
    writeFileSync(join(claimed, 'media', 'Shot A.mp4'), 'partial')
    // Another task's marked folder and an unmarked one are not ours
    const others = join(f.target, `${k.plan.folder} (3)`)
    mkdirSync(others)
    writeFileSync(join(others, INCOMPLETE_MARKER), 'media_other')
    const unmarked = join(f.target, `${k.plan.folder} (4)`)
    mkdirSync(unmarked)
    writeFileSync(join(unmarked, 'notes.txt'), 'keep')
    // finalDir was never stored: the task only knows its staging folder and plan
    f.db.insert(s.mediaTasks).values({
      id: 'media_unrecorded', requestId: 'unrecorded', status: 'running', operation: 'timeline.exportInterchange', nodeId: f.node.nodeId, slotId: f.node.slotId,
      expectedRevision: 1, sourceLayoutRevision: 1, sourceAssetVersionId: null, sessionId: null, params: { ...k, targetDir: f.target }, createdAt: 1, updatedAt: 1,
    }).run()
    const restarted = createMediaTaskService({ db: f.db, assets: f.assets, scheduler: new MediaScheduler() })
    try {
      expect(readdirSync(f.target).sort()).toEqual([basename(users), basename(others), basename(unmarked)].sort())
      expect(readdirSync(users)).toEqual([])
      expect(readFileSync(join(unmarked, 'notes.txt'), 'utf8')).toBe('keep')
      expect(f.db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, 'media_unrecorded')).get()?.status).toBe('failed')
    } finally { await restarted.stop() }
  }, 60_000)

  it('writes the task ID into the marker before the claim is recorded', async () => {
    const f = await fixture()
    let marker = ''
    await f.run('media_marker', f.keys('media_marker', { copyMedia: false }), { onClaim: dir => { marker = readFileSync(join(dir, INCOMPLETE_MARKER), 'utf8') } })
    expect(marker).toBe('media_marker')
  }, 60_000)
})

const elements = (root: XmlTree, name: string) => {
  const found: XmlTree[] = []
  walk(root, node => { if (node.name === name) found.push(node) })
  return found
}
/** Start timecode in frames at the nominal rate, as the IR reads it (non-drop) */
const timecodeFrames = (raw: string | undefined, rate: { num: number; den: number }) => {
  if (!raw) return 0
  const [h, m, sec, fr] = raw.split(/[:;]/).map(Number) as [number, number, number, number]
  const nominal = Math.round(rate.num / rate.den)
  return ((h * 60 + m) * 60 + sec) * nominal + fr
}

describe.skipIf(!available)('FCPXML bundle (RFC 0058 1.4B)', () => {
  it('B7: writes the document last with absolute URLs into the bundle, and a moved bundle carries what Relink Files matches on', async () => {
    const f = await fixture({ text: true })
    const queued = await f.service.exportInterchange(f.request({ requestId: 'fcpxml', format: 'fcpxml' }))
    const done = await f.service.get({ taskId: queued.taskId, waitMs: 60_000 })
    expect(done.status, JSON.stringify(done.error)).toBe('succeeded')
    const result = done.interchange!
    expect(result.files).toEqual(['Rough cut.fcpxml', 'media/Shot A.mp4', 'media/海边 #2 %20.mp4', 'subtitles/01 Dialogue.srt', 'translation-report.json', 'translation-report.md'])
    expect(result.summary).toMatchObject({ format: 'fcpxml', rate: { num: 24000, den: 1001 }, durationFrames: 84, clips: 2, transitions: 1 })
    expect(readdirSync(f.target)).toEqual(['Rough cut r1'])
    expect(readdirSync(result.bundleDir).sort()).toEqual(['Rough cut.fcpxml', 'media', 'subtitles', 'translation-report.json', 'translation-report.md'])
    const report = JSON.parse(readFileSync(join(result.bundleDir, 'translation-report.json'), 'utf8'))
    expect(report.format).toBe('fcpxml')
    expect(report.items.map((item: any) => item.code)).toContain('audio_crossfade_curve')
    expect(report.items.map((item: any) => item.code)).not.toContain('link_absent')

    const root = parseXml(readFileSync(join(result.bundleDir, 'Rough cut.fcpxml'), 'utf8'))
    expect(checkFcpxmlShape(root)).toEqual([])
    expect(root.attrs.version).toBe('1.11')
    const assets = elements(root, 'asset')
    expect(assets).toHaveLength(2)
    // Absolute URLs of the copies at their final location, encoded per RFC 3986
    for (const asset of assets) {
      const src = elements(asset, 'media-rep')[0]!.attrs.src!
      expect(src.startsWith('file:///')).toBe(true)
      expect(existsSync(fileURLToPath(src)), src).toBe(true)
      expect(dirname(fileURLToPath(src))).toBe(join(result.bundleDir, 'media'))
    }
    expect(assets.map(a => elements(a, 'media-rep')[0]!.attrs.src!.split('/').at(-1))).toContain('%E6%B5%B7%E8%BE%B9%20%232%20%2520.mp4')

    // Structural relink data only; the real Relink Files check is the Final Cut Pro sign-off
    const moved = join(f.dir, 'moved dir #1 %41 剪辑', 'bundle')
    copyTree(result.bundleDir, moved)
    const basenames = assets.map(a => decodeURIComponent(elements(a, 'media-rep')[0]!.attrs.src!.split('/').at(-1)!))
    expect(new Set(basenames).size).toBe(basenames.length)
    const formats = new Map(elements(root, 'format').map(node => [node.attrs.id!, node]))
    for (const [index, asset] of assets.entries()) {
      const file = join(moved, 'media', basenames[index]!)
      expect(existsSync(file), file).toBe(true)
      const probed = await probeTimelineSource(file)
      const [num, den] = probed.video!.frameRate.split('/').map(Number) as [number, number]
      const rate = { num, den }
      expect(formats.get(asset.attrs.format!)!.attrs.frameDuration).toBe(`${den}/${num}s`)
      expect(framesOf(asset.attrs.start!, rate)).toBe(timecodeFrames(probed.timecodes?.[0]?.raw, rate))
      expect(framesOf(asset.attrs.duration!, rate)).toBe(probed.video!.frames)
      expect(asset.attrs).toMatchObject({ hasVideo: '1', hasAudio: '1', audioChannels: String(probed.audio!.channels), audioRate: String(probed.audio!.sampleRate) })
    }
    expect(framesOf(assets[0]!.attrs.start!, { num: 24000, den: 1001 })).toBe(86400)
  }, 120_000)

  it('removes the claimed folder when writing the document fails after the claim', async () => {
    const f = await fixture()
    // A directory where the document goes makes the final rename fail
    await expect(f.run('media_doc', f.keys('media_doc', { format: 'fcpxml' }), { onClaim: dir => mkdirSync(join(dir, 'Rough cut.fcpxml')) }))
      .rejects.toMatchObject({ details: { reason: 'interchange.finalize_failed' } })
    expect(readdirSync(f.target)).toEqual([])
    // A leftover partial document makes the exclusive write fail
    await expect(f.run('media_partial', f.keys('media_partial', { format: 'fcpxml' }), { onClaim: dir => writeFileSync(join(dir, PARTIAL_DOCUMENT), '') }))
      .rejects.toMatchObject({ details: { reason: 'interchange.finalize_failed' } })
    expect(readdirSync(f.target)).toEqual([])
  }, 60_000)

  it('leaves nothing behind when cancelled after the media moved in but before the document is written', async () => {
    const f = await fixture()
    const controller = new AbortController()
    let claimed = ''
    await expect(f.run('media_late', f.keys('media_late', { format: 'fcpxml' }), {
      signal: controller.signal,
      onClaim: dir => { claimed = dir },
      onProgress: value => { if (value > 0.95) controller.abort(new Error('cancelled')) },
    })).rejects.toThrow()
    expect(claimed).not.toBe('')
    expect(readdirSync(f.target)).toEqual([])
  }, 60_000)

  it('writes the audio-only shape with an .m4a reference render', async () => {
    const f = await fixture({ doc: ({ tone }) => ({ version: 1, tracks: [{ id: 't_music', kind: 'audio', muted: false, volume: 1, clips: [clip(tone, { startMs: 250, outMs: 1000 })] }] }) })
    const output = await f.run('media_audio', f.keys('media_audio', { format: 'fcpxml', referenceRender: true }))
    expect(output.files).toEqual(['Rough cut.fcpxml', 'media/Tone.m4a', 'reference-render.m4a', 'translation-report.json', 'translation-report.md'])
    const root = parseXml(readFileSync(join(output.bundleDir, 'Rough cut.fcpxml'), 'utf8'))
    expect(checkFcpxmlShape(root)).toEqual([])
    expect(elements(root, 'asset')[0]!.attrs).toMatchObject({ hasVideo: '0', hasAudio: '1' })
    expect(elements(root, 'spine')[0]!.children.map(node => node.name)).toEqual(['gap'])
  }, 120_000)

  it('refuses an empty timeline at enqueue, before any task or file exists', async () => {
    const f = await fixture({ doc: () => ({ version: 1, tracks: [] }) })
    await expect(f.service.exportInterchange(f.request({ requestId: 'empty', format: 'fcpxml' }))).rejects.toMatchObject({ details: { reason: 'timeline.empty' } })
    expect(f.db.select().from(s.mediaTasks).all()).toEqual([])
    expect(readdirSync(f.target)).toEqual([])
  }, 60_000)
})

describe('editable export target at enqueue (RFC 0058 1.4)', () => {
  it('refuses the data and project folders and a missing folder before any task exists', async () => {
    if (!available) return
    const f = await fixture()
    await expect(f.service.exportInterchange(f.request({ requestId: 'in-data', targetDir: f.dataDir }))).rejects.toMatchObject({ details: { reason: 'interchange.target_inside_app' } })
    await expect(f.service.exportInterchange(f.request({ requestId: 'in-project', targetDir: join(f.projectDir) }))).rejects.toMatchObject({ details: { reason: 'interchange.target_inside_app' } })
    await expect(f.service.exportInterchange(f.request({ requestId: 'missing', targetDir: join(f.dir, 'missing') }))).rejects.toMatchObject({ details: { reason: 'interchange.target_invalid' } })
    // FCPXML only references media by absolute URL, so it always copies (RFC 0058 1.4B)
    await expect(f.service.exportInterchange(f.request({ requestId: 'fcpxml', format: 'fcpxml', copyMedia: false }))).rejects.toMatchObject({ details: { reason: 'interchange.copy_required' } })
    await expect(f.service.exportInterchange(f.request({ requestId: 'stale', expectedRevision: 2 }))).rejects.toMatchObject({ code: 'revision_conflict' })
    expect(f.db.select().from(s.mediaTasks).all()).toEqual([])
    expect(readdirSync(f.target)).toEqual([])
  })
})
