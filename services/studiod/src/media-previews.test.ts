import * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createFfmpegMedia, type MediaTools } from '@vis/assets'
import { createMockProvider } from '@vis/generation'
import { media } from '@vis/protocol'
import { openAppDb, spaceSchema as s } from '@vis/storage'
import { createSpaceRegistry, openSpaceHost, type SpaceHost } from './space-host'
import { MediaScheduler } from './media-tasks'
import { exportTimeline } from './timeline-export'

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof childProcess>()
  return { ...original, spawn: vi.fn(original.spawn) }
})
vi.mock('./timeline-export', { spy: true })

const isDecoder = (command: unknown) => /^ffmpeg/i.test(basename(String(command)))
/** Decoder launches only: ffprobe probes and Windows taskkill go through spawn as well. */
const ffmpegLaunches = () => vi.mocked(childProcess.spawn).mock.calls.filter(([command]) => isDecoder(command))

const defaults = { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }
const user = { kind: 'user' } as const
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.clearAllMocks()
})

async function version(host: SpaceHost, path: string, kind: 'audio' | 'video' | 'image', durationMs = 10000) {
  return host.assets.registerVersion(host.db, {
    staged: await host.assets.stageFile(path), kind, mime: kind === 'audio' ? 'audio/wav' : kind === 'video' ? 'video/mp4' : 'image/png',
    origin: 'import', durationMs, ...(kind !== 'audio' ? { width: 160, height: 90 } : {}),
  }).assetVersionId
}

function fixture(media?: MediaTools) {
  const dir = mkdtempSync(join(tmpdir(), 'vis previews \u6d4b\u8bd5-'))
  const host = openSpaceHost('preview-space', dir, { kind: 'project', runtimes: {}, providers: [], defaults, ...(media ? { media } : {}) }, join(dir, 'user project'))
  cleanups.push(async () => { await host.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, host, cacheDir: join(dir, 'cache', 'previews') }
}

it('resolves only registered project versions and rejects unsupported preview kinds before spawning tools', async () => {
  const f = fixture()
  const image = join(f.dir, 'image.png')
  writeFileSync(image, 'fake still')
  const id = await version(f.host, image, 'image')
  await expect(f.host.mediaPreviews.get({ assetVersionId: 'unknown', kind: 'peaks' })).rejects.toMatchObject({ code: 'not_found', details: { reason: 'asset.version_not_found' } })
  for (const kind of ['peaks', 'filmstrip', 'poster', 'beats'] as const) {
    await expect(f.host.mediaPreviews.get({ assetVersionId: id, kind })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.kind_mismatch' } })
  }
  const audio = await version(f.host, image, 'audio')
  for (const kind of ['filmstrip', 'poster', 'thumbnail'] as const) {
    await expect(f.host.mediaPreviews.get({ assetVersionId: audio, kind })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.kind_mismatch' } })
  }
  expect(childProcess.spawn).not.toHaveBeenCalled()
})

it('forwards configured ffmpeg and ffprobe paths from the media tools into timeline export', async () => {
  const tools = createFfmpegMedia({ ffmpegPath: 'C:/custom tools/ffmpeg.exe', ffprobePath: 'C:/custom probe/ffprobe.exe' })
  const f = fixture(tools)
  const file = join(f.dir, 'source.mp4')
  writeFileSync(file, 'fake video')
  const assetVersionId = await version(f.host, file, 'video')
  const source = f.host.canvas.apply(user, { requestId: 'source', ops: [{ op: 'node.create', tempId: 'source', kind: 'video', content: { assetVersionId } }] })
  f.host.canvas.apply(user, { requestId: 'timeline', ops: [{ op: 'node.create', tempId: 'timeline', kind: 'timeline', content: { timelineFrom: [source.idMap.source!] } }] })
  const node = f.host.canvas.get({}).nodes.find(node => node.kind === 'timeline')!
  const slot = node.slots[0]!
  vi.mocked(exportTimeline).mockResolvedValueOnce({
    outputs: [{ path: file, kind: 'video', mime: 'video/mp4', durationMs: 1000, width: 160, height: 90 }],
    dispose: async () => {},
  })
  const task = await f.host.mediaTasks.process(user, { requestId: 'export', operation: 'timeline.export', nodeId: node.nodeId, slotId: slot.slotId, expectedRevision: slot.revision, params: {}, waitMs: 1000 })
  expect(task.status).toBe('succeeded')
  expect(exportTimeline).toHaveBeenCalledWith(f.host.db, f.host.assets, expect.anything(), expect.anything(), tools.paths)
})

const available = (() => {
  try { childProcess.execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
})()

describe.skipIf(!available)('Project previews with real ffmpeg', { timeout: 30_000 }, () => {
  let sources: string
  let audio: string
  let video: string
  let silent: string
  beforeAll(() => {
    sources = mkdtempSync(join(tmpdir(), 'vis-preview-sources-'))
    audio = join(sources, 'three minutes stereo.wav')
    video = join(sources, 'ten seconds.mp4')
    silent = join(sources, 'silent.mp4')
    const ffmpeg = (args: string[]) => childProcess.execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { windowsHide: true, shell: false })
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=180', '-ac', '2', '-c:a', 'pcm_s16le', '-y', audio])
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=10', '-i', audio, '-t', '10', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', video])
    ffmpeg(['-i', video, '-an', '-c:v', 'copy', '-y', silent])
  }, 30_000)
  afterAll(() => { if (sources) rmSync(sources, { recursive: true, force: true }) })

  it('caches an image thumbnail through the thumbnail route without changing its source version', async () => {
    const f = fixture()
    const image = join(f.dir, 'panel.png')
    childProcess.execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:size=1280x720', '-frames:v', '1', '-y', image], { shell: false })
    const id = await version(f.host, image, 'image')
    const result = await f.host.mediaPreviews.get({ assetVersionId: id, kind: 'thumbnail' })
    expect(result).toMatchObject({ kind: 'thumbnail', width: 960, height: 540 })
    expect(media.preview.result.safeParse(result).success).toBe(true)
    expect(await f.host.mediaPreviews.get({ assetVersionId: id, kind: 'thumbnail' })).toEqual(result)
    expect(ffmpegLaunches()).toHaveLength(1)
  })

  it('answers a transparent image with a PNG thumbnail inside the protocol shape', async () => {
    const f = fixture()
    const image = join(f.dir, 'cutout.png')
    childProcess.execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red@0.5:size=1280x720,format=rgba', '-frames:v', '1', '-pix_fmt', 'rgba', '-y', image], { shell: false })
    const id = await version(f.host, image, 'image')
    const result = await f.host.mediaPreviews.get({ assetVersionId: id, kind: 'thumbnail' })
    expect(result).toEqual({ kind: 'thumbnail', width: 960, height: 540, path: expect.stringMatching(/\.png$/) })
    expect(media.preview.result.safeParse(result).success).toBe(true)
    expect(readFileSync(result.kind === 'thumbnail' ? result.path! : '').subarray(1, 4).toString('latin1')).toBe('PNG')
  })

  it('generates contract-valid stereo peaks once, shares concurrent requests and isolates version IDs', async () => {
    const f = fixture()
    const firstId = await version(f.host, audio, 'audio', 180000)
    const secondId = await version(f.host, audio, 'audio', 180000)
    const params = { assetVersionId: firstId, kind: 'peaks' } as const
    const [first, concurrent] = await Promise.all([f.host.mediaPreviews.get(params), f.host.mediaPreviews.get(params)])
    expect(first).toEqual(concurrent)
    expect(media.preview.result.safeParse(first).success).toBe(true)
    expect(first).toMatchObject({ kind: 'peaks', durationMs: 180000, binsPerSecond: 50 })
    if (first.kind === 'peaks') expect(first.peaks).toHaveLength(9000)
    expect(ffmpegLaunches()).toHaveLength(1)
    expect(await f.host.mediaPreviews.get(params)).toEqual(first)
    expect(ffmpegLaunches()).toHaveLength(1)
    await f.host.mediaPreviews.get({ ...params, assetVersionId: secondId })
    expect(ffmpegLaunches()).toHaveLength(2)
    expect(readdirSync(f.cacheDir)).toHaveLength(2)
    expect(existsSync(join(f.host.rootPath, 'cache'))).toBe(false)
    expect(f.host.db.select().from(s.mediaTasks).all()).toEqual([])
  })

  it('returns a ten-second JPEG strip, peaks from video audio, and media.no_audio for silent video', async () => {
    const f = fixture()
    const id = await version(f.host, video, 'video')
    const strip = await f.host.mediaPreviews.get({ assetVersionId: id, kind: 'filmstrip' })
    expect(media.preview.result.safeParse(strip).success).toBe(true)
    expect(strip).toMatchObject({ kind: 'filmstrip', frames: 10, durationMs: 10000 })
    if (strip.kind === 'filmstrip') expect(existsSync(strip.path!)).toBe(true)
    await f.host.mediaPreviews.get({ assetVersionId: id, kind: 'filmstrip' })
    expect(ffmpegLaunches()).toHaveLength(1)
    const peaks = await f.host.mediaPreviews.get({ assetVersionId: id, kind: 'peaks' })
    expect(peaks.kind).toBe('peaks')
    if (peaks.kind === 'peaks') {
      expect(peaks.durationMs).toBeGreaterThanOrEqual(10000)
      expect(peaks.durationMs).toBeLessThan(10050)
    }
    const silentId = await version(f.host, silent, 'video')
    await expect(f.host.mediaPreviews.get({ assetVersionId: silentId, kind: 'peaks' })).rejects.toMatchObject({ details: { reason: 'media.no_audio' } })
  })

  it('detects contract-valid beats for audio and video soundtracks once per version (issue #28)', async () => {
    const f = fixture()
    const click = join(f.dir, 'click.wav')
    childProcess.execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,0.5)\\,0.01)\\,0.8*sin(2*PI*2000*t)\\,0):s=44100:d=6', '-y', click], { windowsHide: true, shell: false })
    const clickId = await version(f.host, click, 'audio', 6000)
    const beats = await f.host.mediaPreviews.get({ assetVersionId: clickId, kind: 'beats' })
    expect(media.preview.result.safeParse(beats).success).toBe(true)
    expect(beats).toMatchObject({ kind: 'beats', durationMs: 6000 })
    if (beats.kind === 'beats') {
      expect(Math.abs(beats.bpm! - 120)).toBeLessThan(2)
      expect(beats.beatsMs.length).toBeGreaterThanOrEqual(10)
    }
    const decodes = vi.mocked(childProcess.spawn).mock.calls.length
    expect(await f.host.mediaPreviews.get({ assetVersionId: clickId, kind: 'beats' })).toEqual(beats)
    expect(vi.mocked(childProcess.spawn).mock.calls.length).toBe(decodes)
    // A steady tone under a video has no rhythm: an empty, valid answer instead of an error
    const videoId = await version(f.host, video, 'video')
    const steady = await f.host.mediaPreviews.get({ assetVersionId: videoId, kind: 'beats' })
    expect(steady).toMatchObject({ kind: 'beats', beatsMs: [] })
    expect(media.preview.result.safeParse(steady).success).toBe(true)
    const silentId = await version(f.host, silent, 'video')
    await expect(f.host.mediaPreviews.get({ assetVersionId: silentId, kind: 'beats' })).rejects.toMatchObject({ details: { reason: 'media.no_audio' } })
  })

  it('generates contract-valid posters once per immutable video version through the preview queue', async () => {
    const enqueue = vi.spyOn(MediaScheduler.prototype, 'enqueue')
    cleanups.push(async () => { enqueue.mockRestore() })
    const f = fixture()
    const id = await version(f.host, video, 'video')
    const params = { assetVersionId: id, kind: 'poster' } as const
    const [first, concurrent] = await Promise.all([f.host.mediaPreviews.get(params), f.host.mediaPreviews.get(params)])
    expect(first).toEqual(concurrent)
    expect(media.preview.result.safeParse(first).success).toBe(true)
    expect(first).toMatchObject({ kind: 'poster', width: 160, height: 90 })
    if (first.kind === 'poster') expect(existsSync(first.path!)).toBe(true)
    expect(ffmpegLaunches()).toHaveLength(1)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(await f.host.mediaPreviews.get(params)).toEqual(first)
    expect(enqueue).toHaveBeenCalledTimes(1)
    const secondId = await version(f.host, video, 'video')
    const second = await f.host.mediaPreviews.get({ ...params, assetVersionId: secondId })
    expect(second).toMatchObject({ kind: 'poster', width: 160, height: 90 })
    expect(second).not.toEqual(first)
    expect(ffmpegLaunches()).toHaveLength(2)
    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(readdirSync(f.cacheDir)).toHaveLength(4)
    await f.host.mediaPreviews.clear()
    expect(existsSync(f.cacheDir)).toBe(false)
    await f.host.mediaPreviews.close()
    await expect(f.host.mediaPreviews.get(params)).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  })

  it('finishes preview misses while both local media slots are busy and cache hits avoid the queue', async () => {
    const enqueue = vi.spyOn(MediaScheduler.prototype, 'enqueue')
    cleanups.push(async () => { enqueue.mockRestore() })
    const started: (() => void)[] = []
    const media: MediaTools = {
      probe: async () => { throw new Error('Unexpected probe') },
      extractFrames: async () => [],
      analyzeSilence: async () => ({ durationMs: 0, pointsMs: [] }),
      process: async (path, _op, _params, opts) => {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(opts!.signal!.reason)
          opts!.signal!.addEventListener('abort', abort, { once: true })
          started.push(() => { opts!.signal!.removeEventListener('abort', abort); resolve() })
        })
        return { outputs: [{ path, kind: 'image', mime: 'image/png', width: 160, height: 90 }], dispose: async () => {} }
      },
    }
    const f = fixture(media)
    const cachedId = await version(f.host, audio, 'audio', 180000)
    const freshId = await version(f.host, audio, 'audio', 180000)
    const params = { assetVersionId: cachedId, kind: 'peaks' } as const
    const cached = await f.host.mediaPreviews.get(params)
    const imageId = await version(f.host, video, 'image')
    f.host.canvas.apply(user, { requestId: 'image', ops: [{ op: 'node.create', tempId: 'image', kind: 'image', content: { assetVersionId: imageId } }] })
    const node = f.host.canvas.get({}).nodes[0]!
    const slot = node.slots[0]!
    for (const requestId of ['crop-a', 'crop-b']) {
      await f.host.mediaTasks.process(user, { requestId, operation: 'image.crop', nodeId: node.nodeId, slotId: slot.slotId, expectedRevision: slot.revision, params: { x: 0, y: 0, w: 80, h: 45 } })
    }
    await expect.poll(() => started.length).toBe(2)
    const fresh = f.host.mediaPreviews.get({ ...params, assetVersionId: freshId })
    await expect.poll(() => enqueue.mock.calls.length).toBe(4)
    expect(await f.host.mediaPreviews.get(params)).toEqual(cached)
    expect(await fresh).toEqual(cached)
    expect(ffmpegLaunches()).toHaveLength(2)
    expect(f.host.db.select().from(s.mediaTasks).all().map(task => task.status)).toEqual(['running', 'running'])
    started[0]!()
    started[1]!()
  })

  function holdDecoding() {
    const children: { finish(): void; kill: ReturnType<typeof vi.fn> }[] = []
    const spawn = vi.mocked(childProcess.spawn)
    const original = spawn.getMockImplementation()!
    spawn.mockImplementation(((command: string, ...rest: unknown[]) => {
      if (!isDecoder(command)) return (original as (...args: unknown[]) => childProcess.ChildProcess)(command, ...rest)
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) })
      let finished = false
      children.push({
        kill: child.kill,
        finish() {
          if (finished) return
          finished = true
          child.stdout.end(Buffer.alloc(16000))
          child.emit('close', 0)
        },
      })
      return child
    }) as unknown as typeof childProcess.spawn)
    cleanups.push(async () => { for (const child of children) child.finish(); spawn.mockImplementation(original) })
    return children
  }

  it('queues poster misses behind active peaks on the shared single preview slot', async () => {
    const f = fixture()
    const audioId = await version(f.host, audio, 'audio')
    const videoId = await version(f.host, video, 'video')
    const original = vi.mocked(childProcess.spawn).getMockImplementation()!
    const children = holdDecoding()
    const enqueue = vi.spyOn(MediaScheduler.prototype, 'enqueue')
    cleanups.push(async () => { enqueue.mockRestore() })
    const peaks = f.host.mediaPreviews.get({ assetVersionId: audioId, kind: 'peaks' })
    await expect.poll(() => children.length).toBe(1)
    const poster = f.host.mediaPreviews.get({ assetVersionId: videoId, kind: 'poster' })
    await expect.poll(() => enqueue.mock.calls.length).toBe(2)
    expect(ffmpegLaunches()).toHaveLength(1)
    vi.mocked(childProcess.spawn).mockImplementation(original)
    children[0]!.finish()
    await peaks
    expect(await poster).toMatchObject({ kind: 'poster', width: 160, height: 90 })
    expect(ffmpegLaunches()).toHaveLength(2)
  })

  it('prioritizes queued poster and thumbnail misses ahead of queued filmstrips and peaks while keeping FIFO within each tier', async () => {
    const f = fixture()
    const image = join(f.dir, 'panel.png')
    childProcess.execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=320x180', '-frames:v', '1', '-y', image], { shell: false })
    const firstAudioId = await version(f.host, audio, 'audio')
    const queuedAudioId = await version(f.host, audio, 'audio')
    const filmstripVideoId = await version(f.host, video, 'video')
    const posterVideoId = await version(f.host, video, 'video')
    const imageId = await version(f.host, image, 'image')
    const original = vi.mocked(childProcess.spawn).getMockImplementation()!
    const children = holdDecoding()
    const enqueue = vi.spyOn(MediaScheduler.prototype, 'enqueue')
    cleanups.push(async () => { enqueue.mockRestore() })

    // Occupy the single preview slot with an active peaks decode.
    const activePeaks = f.host.mediaPreviews.get({ assetVersionId: firstAudioId, kind: 'peaks' })
    await expect.poll(() => children.length).toBe(1)

    // Queue normal-priority work first, then high-priority poster and thumbnail requests behind them.
    const order: string[] = []
    const queuedFilmstrip = f.host.mediaPreviews.get({ assetVersionId: filmstripVideoId, kind: 'filmstrip' }).then(result => { order.push('filmstrip'); return result })
    await expect.poll(() => enqueue.mock.calls.length).toBe(2)
    const queuedPeaks = f.host.mediaPreviews.get({ assetVersionId: queuedAudioId, kind: 'peaks' }).then(result => { order.push('peaks'); return result })
    await expect.poll(() => enqueue.mock.calls.length).toBe(3)
    const queuedPoster = f.host.mediaPreviews.get({ assetVersionId: posterVideoId, kind: 'poster' }).then(result => { order.push('poster'); return result })
    await expect.poll(() => enqueue.mock.calls.length).toBe(4)
    const queuedThumbnail = f.host.mediaPreviews.get({ assetVersionId: imageId, kind: 'thumbnail' }).then(result => { order.push('thumbnail'); return result })
    await expect.poll(() => enqueue.mock.calls.length).toBe(5)

    // Release the active decode and restore real ffmpeg so each queued preview runs to completion in scheduled order.
    vi.mocked(childProcess.spawn).mockImplementation(original)
    children[0]!.finish()
    await activePeaks
    await Promise.all([queuedFilmstrip, queuedPeaks, queuedPoster, queuedThumbnail])
    expect(order).toEqual(['poster', 'thumbnail', 'filmstrip', 'peaks'])
  })

  it('runs a single preview at a time in FIFO order across projects without holding local media slots', async () => {
    const tools = createFfmpegMedia()
    vi.spyOn(tools, 'process').mockResolvedValue({ outputs: [{ path: audio, kind: 'image', mime: 'image/png', width: 160, height: 90 }], dispose: async () => {} })
    const first = fixture(tools)
    const second = fixture()
    const children = holdDecoding()
    const enqueue = vi.spyOn(MediaScheduler.prototype, 'enqueue')
    cleanups.push(async () => { enqueue.mockRestore() })
    const ids = [await version(first.host, audio, 'audio'), await version(second.host, audio, 'audio'), await version(first.host, audio, 'audio')]
    const a = first.host.mediaPreviews.get({ assetVersionId: ids[0]!, kind: 'peaks' })
    await expect.poll(() => children.length, { timeout: 5000 }).toBe(1)
    const b = second.host.mediaPreviews.get({ assetVersionId: ids[1]!, kind: 'peaks' })
    await expect.poll(() => enqueue.mock.calls.length, { timeout: 5000 }).toBe(2)
    const c = first.host.mediaPreviews.get({ assetVersionId: ids[2]!, kind: 'peaks' })
    await expect.poll(() => enqueue.mock.calls.length, { timeout: 5000 }).toBe(3)
    expect(children).toHaveLength(1)
    const imageId = await version(first.host, audio, 'image')
    first.host.canvas.apply(user, { requestId: 'image', ops: [{ op: 'node.create', tempId: 'image', kind: 'image', content: { assetVersionId: imageId } }] })
    const node = first.host.canvas.get({}).nodes[0]!
    const slot = node.slots[0]!
    const local = await first.host.mediaTasks.process(user, { requestId: 'crop', operation: 'image.crop', nodeId: node.nodeId, slotId: slot.slotId, expectedRevision: slot.revision, params: { x: 0, y: 0, w: 80, h: 45 }, waitMs: 5000 })
    expect(local.status).toBe('succeeded')
    children[0]!.finish()
    await a
    await expect.poll(() => children.length, { timeout: 5000 }).toBe(2)
    children[1]!.finish()
    await b
    await expect.poll(() => children.length, { timeout: 5000 }).toBe(3)
    children[2]!.finish()
    await c
    expect(first.host.db.select().from(s.mediaTasks).all()).toHaveLength(1)
    expect(second.host.db.select().from(s.mediaTasks).all()).toEqual([])
  }, 20_000)

  it('drops only the closing project previews and waits for its aborted decoding while preserving the other project FIFO', async () => {
    const first = fixture()
    const second = fixture()
    const children = holdDecoding()
    const enqueue = vi.spyOn(MediaScheduler.prototype, 'enqueue')
    cleanups.push(async () => { enqueue.mockRestore() })
    const firstIds = [await version(first.host, audio, 'audio'), await version(first.host, audio, 'audio')]
    const secondIds = [await version(second.host, audio, 'audio'), await version(second.host, audio, 'audio')]
    const a = first.host.mediaPreviews.get({ assetVersionId: firstIds[0]!, kind: 'peaks' })
    const aborted = expect(a).rejects.toMatchObject({ code: 'unavailable', details: { reason: 'media.interrupted' } })
    await expect.poll(() => children.length, { timeout: 5000 }).toBe(1)
    const b = second.host.mediaPreviews.get({ assetVersionId: secondIds[0]!, kind: 'peaks' })
    await expect.poll(() => enqueue.mock.calls.length, { timeout: 5000 }).toBe(2)
    const dropped = first.host.mediaPreviews.get({ assetVersionId: firstIds[1]!, kind: 'peaks' })
    const rejected = expect(dropped).rejects.toMatchObject({ code: 'unavailable', details: { reason: 'media.interrupted' } })
    await expect.poll(() => enqueue.mock.calls.length, { timeout: 5000 }).toBe(3)
    const c = second.host.mediaPreviews.get({ assetVersionId: secondIds[1]!, kind: 'peaks' })
    await expect.poll(() => enqueue.mock.calls.length, { timeout: 5000 }).toBe(4)
    let closed = false
    const closing = first.host.mediaPreviews.close().then(() => { closed = true })
    await rejected
    expect(children[0]!.kill).toHaveBeenCalledOnce()
    expect(closed).toBe(false)
    expect(children).toHaveLength(1)
    children[0]!.finish()
    await aborted
    await closing
    await expect(first.host.mediaPreviews.get({ assetVersionId: firstIds[0]!, kind: 'peaks' })).rejects.toMatchObject({ code: 'unavailable', details: { reason: 'media.interrupted' } })
    await expect.poll(() => children.length, { timeout: 5000 }).toBe(2)
    children[1]!.finish()
    await b
    await expect.poll(() => children.length, { timeout: 5000 }).toBe(3)
    children[2]!.finish()
    await c
    expect(children).toHaveLength(3)
  }, 20_000)

  it('removes the cache on project deletion while retaining project data and blobs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-preview-delete-'))
    const db = openAppDb(join(dir, 'app.db'))
    const registry = createSpaceRegistry({ appDb: db, dataDir: dir, host: { runtimes: {}, providers: [], defaults } })
    cleanups.push(async () => { await registry.closeAll(); db.$client.close(); rmSync(dir, { recursive: true, force: true }) })
    const space = registry.create({ requestId: 'project', name: 'Preview deletion', rootPath: join(dir, 'project') })
    const host = registry.get(space.spaceId)!
    const id = await version(host, video, 'video')
    const strip = await host.mediaPreviews.get({ assetVersionId: id, kind: 'filmstrip' })
    expect(strip.kind).toBe('filmstrip')
    const cacheDir = join(dir, 'spaces', space.spaceId, 'cache', 'previews')
    expect(existsSync(cacheDir)).toBe(true)
    const pending = host.mediaPreviews.get({ assetVersionId: id, kind: 'peaks' })
    const settled = pending.catch(error => error)
    await registry.delete({ requestId: 'delete', spaceId: space.spaceId })
    await settled
    expect(existsSync(cacheDir)).toBe(false)
    expect(existsSync(join(dir, 'spaces', space.spaceId, 'space.db'))).toBe(true)
    await expect(host.mediaPreviews.get({ assetVersionId: id, kind: 'filmstrip' })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  })
})

it('makes the first picture of a result when it is delivered, without holding the delivery back or running after a close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-previews-'))
  const host = openSpaceHost('preview-space', dir, { kind: 'project', runtimes: {}, providers: [createMockProvider({ latencyMs: 0 })], defaults, pollIntervalMs: 1 }, join(dir, 'user project'))
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }) })
  const { get } = host.mediaPreviews
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const asked = vi.spyOn(host.mediaPreviews, 'get').mockImplementationOnce(async params => { await gate; return get(params) }).mockRejectedValueOnce(new Error('No decoder'))
  const make = async (requestId: string) => {
    const { jobId } = host.generation.submit({ sessionId: null, turnId: null, inputSnapshotId: null }, { requestId, kind: 'image', prompt: requestId })
    await vi.waitFor(async () => expect((await host.generation.get({ jobId })).status).toBe('succeeded'), { timeout: 5000 })
    return (await host.generation.get({ jobId })).outputs[0]!
  }
  host.generation.start()
  // Delivered while the picture is still being made, and also when making it fails
  const first = await make('one')
  await make('two')
  expect(asked.mock.calls.map(([params]) => params.kind)).toEqual(['thumbnail', 'thumbnail'])
  release()
  await vi.waitFor(() => expect(asked.mock.settledResults[0]?.type).toBe('fulfilled'), { timeout: 5000 })

  // A local result as well
  const { nodeId, slotId, revision } = (() => { const node = host.canvas.get({}).nodes[0]!; const slot = node.slots.find(slot => slot.slotKey === 'main')!; return { nodeId: node.nodeId, slotId: slot.slotId, revision: slot.revision } })()
  const { taskId } = await host.mediaTasks.process(user, { requestId: 'crop', operation: 'image.crop', nodeId, slotId, expectedRevision: revision, params: { x: 0, y: 0, w: 64, h: 64 } })
  await vi.waitFor(() => expect(host.mediaTasks.get({ taskId })).resolves.toMatchObject({ status: 'succeeded' }), { timeout: 5000 })
  expect(asked).toHaveBeenCalledTimes(3)

  await host.close()
  await host.mediaPreviews.prepare(first.assetVersionId)
  expect(asked).toHaveBeenCalledTimes(3)
})

describe('MediaScheduler priority queuing', () => {
  it('runs higher-priority queued entries first, keeps FIFO within a priority tier, and removes only the closing owner', async () => {
    const slots = new MediaScheduler(1)
    const first = {}
    const second = {}
    const ran: string[] = []
    let releaseActive!: () => void
    const activeDone = new Promise<void>(resolve => { releaseActive = resolve })

    const active = slots.enqueue(first, async () => {
      ran.push('active')
      await activeDone
    })
    await expect.poll(() => ran).toEqual(['active'])

    const lowA = slots.enqueue(first, async () => { ran.push('low-first') }, 0)
    const lowB = slots.enqueue(second, async () => { ran.push('low-second') }, 0)
    const highA = slots.enqueue(second, async () => { ran.push('high-1') }, 1)
    const highDrop = slots.enqueue(first, async () => { ran.push('high-dropped') }, 1)
    const highB = slots.enqueue(second, async () => { ran.push('high-2') }, 1)

    slots.remove(first)
    releaseActive()
    await Promise.all([active, lowA, lowB, highA, highDrop, highB])
    expect(ran).toEqual(['active', 'high-1', 'high-2', 'low-second'])
  })
})
