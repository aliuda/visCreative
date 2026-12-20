import * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { audioPeaks, createPreviewCache, filmstrip, poster, renderPreview } from './preview'
import { probeMedia, type ToolSpawner } from './index'

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof childProcess>()
  return { ...original, spawn: vi.fn(original.spawn) }
})

const isDecoder = (command: unknown) => /^ffmpeg/i.test(basename(String(command)))
/** Decoder launches only: ffprobe probes and Windows taskkill go through spawn as well. */
const ffmpegLaunches = () => vi.mocked(childProcess.spawn).mock.calls.filter(([command]) => isDecoder(command))
/** Replace the next decoder launch, letting other launches before it reach the real tool. */
function mockNextDecoder(launch: typeof childProcess.spawn) {
  const spawn = vi.mocked(childProcess.spawn)
  const real = spawn.getMockImplementation()!
  spawn.mockImplementation(((command: string, ...rest: unknown[]) => {
    if (!isDecoder(command)) return (real as (...args: unknown[]) => childProcess.ChildProcess)(command, ...rest)
    spawn.mockImplementation(real)
    return (launch as (...args: unknown[]) => childProcess.ChildProcess)(command, ...rest)
  }) as typeof childProcess.spawn)
}

const available = (() => {
  try { childProcess.execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
})()
const ffmpeg = (args: string[]) => childProcess.execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { stdio: 'pipe' })
function dimensions(path: string) {
  return JSON.parse(childProcess.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'json', path], { encoding: 'utf8' })).streams[0] as { width: number; height: number }
}

describe.skipIf(!available)('Streaming media previews', () => {
  let dir: string
  let audio: string
  let video: string
  let short: string
  let silent: string
  let image: string
  let cacheSequence = 0
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis preview \u6d4b\u8bd5-'))
    audio = join(dir, 'tone and silence.wav')
    video = join(dir, 'video with audio.mp4')
    short = join(dir, 'short.mp4')
    silent = join(dir, 'silent.mp4')
    image = join(dir, 'still.png')
    ffmpeg(['-f', 'lavfi', '-i', 'aevalsrc=if(lt(t\\,1)\\,sin(2*PI*440*t)\\,0):s=8000:d=2', '-y', audio])
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=3.2', '-i', audio, '-c:v', 'mpeg4', '-c:a', 'aac', '-y', video])
    ffmpeg(['-i', video, '-t', '0.2', '-an', '-c:v', 'copy', '-y', short])
    ffmpeg(['-i', video, '-an', '-c:v', 'copy', '-y', silent])
    ffmpeg(['-f', 'lavfi', '-i', 'color=red:size=80x40', '-frames:v', '1', '-y', image])
  }, 20_000)
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })
  beforeEach(() => vi.clearAllMocks())
  const newCache = () => {
    const cacheDir = join(dir, `cache-${cacheSequence++}`)
    const limit = vi.fn()
    return { cache: createPreviewCache({ dir: cacheDir, limit: <T>(task: () => Promise<T>) => { limit(); return task() } }), cacheDir, limit }
  }

  it('streams full-scale tone and silence into normalized peaks with the expected bin count', async () => {
    const result = await audioPeaks(audio)
    expect(result).toMatchObject({ durationMs: 2000, binsPerSecond: 50 })
    expect(result.peaks).toHaveLength(100)
    expect(result.peaks.slice(0, 50).every(peak => peak >= 0.99 && peak <= 1)).toBe(true)
    expect(result.peaks.slice(50).every(peak => peak === 0)).toBe(true)
    expect(result.peaks.every(peak => Number(peak.toFixed(3)) === peak)).toBe(true)
  })

  it('reduces bin density to keep long inputs within the requested storage bound', async () => {
    const result = await audioPeaks(audio, { maxBins: 7 })
    expect(result.peaks).toHaveLength(7)
    expect(result.binsPerSecond).toBeLessThanOrEqual(3.5)
    expect(result.durationMs).toBe(2000)
  })

  it('handles split PCM samples and bounds peaks when decoded audio exceeds the container duration', async () => {
    mockNextDecoder((() => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
      queueMicrotask(() => {
        const bytes = Buffer.alloc(64000)
        for (let offset = 0; offset < bytes.length; offset += 2) bytes.writeInt16LE(-32768, offset)
        child.stdout.write(bytes.subarray(0, 1))
        child.stdout.write(bytes.subarray(1, 17))
        child.stdout.end(bytes.subarray(17))
        child.emit('close', 0)
      })
      return child
    }) as unknown as typeof childProcess.spawn)
    const result = await audioPeaks(audio, { maxBins: 7 })
    expect(result.durationMs).toBe(4000)
    expect(result.peaks).toHaveLength(7)
    expect(result.peaks.every(peak => peak === 1)).toBe(true)
    expect(result.binsPerSecond).toBeLessThan(2)
  })

  it('reads only the first audio stream of a video and rejects video without audio', async () => {
    const result = await audioPeaks(video)
    expect(result.durationMs).toBeGreaterThanOrEqual(2000)
    expect(result.durationMs).toBeLessThan(2200)
    expect(Math.max(...result.peaks)).toBeGreaterThan(0.9)
    await expect(audioPeaks(silent)).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.no_audio' } })
  })

  it('honors abort before probing and while decoding PCM', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(audioPeaks(audio, { signal: controller.signal })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    const active = new AbortController()
    const original = vi.mocked(childProcess.spawn).getMockImplementation()!
    mockNextDecoder(((...args: Parameters<typeof childProcess.spawn>) => {
      const child = original(...args)
      child.stdout?.once('data', () => active.abort())
      return child
    }) as typeof childProcess.spawn)
    await expect(audioPeaks(audio, { signal: active.signal })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  })

  it('tiles evenly spaced frames with even widths into one JPEG', async () => {
    const out = join(dir, 'strip.jpg')
    const result = await filmstrip(video, out)
    expect(result).toEqual({ durationMs: 3200, frameWidth: 96, frameHeight: 54, intervalMs: 1000, frames: 4 })
    expect(dimensions(out)).toEqual({ width: result.frameWidth * result.frames, height: result.frameHeight })
    const limited = await filmstrip(video, out, { maxFrames: 2 })
    expect(limited).toMatchObject({ frames: 2, intervalMs: 1600 })
    expect(dimensions(out)).toEqual({ width: limited.frameWidth * 2, height: 54 })
  })

  it('returns one frame for a short video, rejects audio and images, and honors abort', async () => {
    const out = join(dir, 'short strip.jpg')
    expect(await filmstrip(short, out)).toMatchObject({ frames: 1, intervalMs: 1000, durationMs: 200 })
    expect(dimensions(out)).toEqual({ width: 96, height: 54 })
    await expect(filmstrip(audio, out)).rejects.toMatchObject({ details: { reason: 'media.kind_mismatch' } })
    await expect(filmstrip(image, out)).rejects.toMatchObject({ details: { reason: 'media.kind_mismatch' } })
    const signal = AbortSignal.abort()
    await expect(filmstrip(video, out, { signal })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  })

  it('extracts a JPEG at the canvas start time without upscaling and bounds landscape and rotated portrait posters', async () => {
    const out = join(dir, 'poster.jpg')
    expect(await poster(video, out)).toEqual({ width: 160, height: 90 })
    expect(dimensions(out)).toEqual({ width: 160, height: 90 })
    expect(readFileSync(out).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    expect(ffmpegLaunches()[0]![1]).toEqual(expect.arrayContaining(['-ss', '0.001']))
    const firstFrame = join(dir, 'first frame.jpg')
    ffmpeg(['-i', video, '-vf', 'scale=160:90,setsar=1', '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-q:v', '3', '-y', firstFrame])
    expect(readFileSync(out)).toEqual(readFileSync(firstFrame))
    const large = join(dir, 'large.mp4')
    const rotated = join(dir, 'rotated.mp4')
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=1:duration=1', '-c:v', 'mpeg4', '-y', large])
    expect(await poster(large, out)).toEqual({ width: 960, height: 540 })
    expect(dimensions(out)).toEqual({ width: 960, height: 540 })
    ffmpeg(['-display_rotation:v:0', '90', '-i', large, '-c', 'copy', '-y', rotated])
    expect(await poster(rotated, out)).toEqual({ width: 540, height: 960 })
    expect(dimensions(out)).toEqual({ width: 540, height: 960 })
  }, 20_000)

  it('creates bounded still-image thumbnails without seeking and shares their immutable cache', async () => {
    const out = join(dir, 'image thumbnail.jpg')
    expect(await poster(image, out, { stillImage: true })).toEqual({ width: 80, height: 40 })
    expect(dimensions(out)).toEqual({ width: 80, height: 40 })
    const large = join(dir, 'large panel.png')
    ffmpeg(['-f', 'lavfi', '-i', 'color=blue:size=1280x720', '-frames:v', '1', '-y', large])
    const { cache } = newCache()
    const thumbnail = await cache.thumbnail('panel', large)
    expect(thumbnail).toEqual({ width: 960, height: 540, path: expect.stringMatching(/\.jpg$/) })
    expect(await cache.thumbnail('panel', join(dir, 'missing.png'))).toEqual(thumbnail)
    expect(dimensions(thumbnail.path)).toEqual({ width: 960, height: 540 })
  })

  // Pixel (x, y) of a decoded image as RGBA bytes.
  const rgba = (path: string, width: number, x: number, y: number) => {
    const pixels = childProcess.execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 64 * 1024 * 1024 })
    const offset = 4 * (y * width + x)
    return [...pixels.subarray(offset, offset + 4)]
  }
  it('sizes the thumbnail of an EXIF orientation 6 portrait photo upright instead of squeezing it landscape', async () => {
    // Stored 1280×960 with a red left and a blue right half; orientation 6 turns it upright to 960×1280, red on top.
    const jpeg = join(dir, 'portrait phone photo.jpg')
    ffmpeg(['-f', 'lavfi', '-i', 'color=red:size=1280x960', '-vf', 'drawbox=x=640:y=0:w=640:h=960:color=blue:t=fill', '-frames:v', '1', '-y', jpeg])
    const bytes = readFileSync(jpeg)
    // A little-endian TIFF IFD with orientation=6, embedded as a JPEG APP1 segment (as in local-media.test.ts).
    const exif = Buffer.from('45786966000049492a0008000000010012010300010000000600000000000000', 'hex')
    const header = Buffer.alloc(4)
    header.writeUInt16BE(0xffe1)
    header.writeUInt16BE(exif.length + 2, 2)
    writeFileSync(jpeg, Buffer.concat([bytes.subarray(0, 2), header, exif, bytes.subarray(2)]))
    expect(await probeMedia(jpeg, 'image')).toMatchObject({ width: 960, height: 1280 })
    const { cache } = newCache()
    const thumbnail = await cache.thumbnail('portrait', jpeg)
    expect(thumbnail).toEqual({ width: 720, height: 960, path: expect.stringMatching(/-thumbnail-v\d+\.jpg$/) })
    expect(dimensions(thumbnail.path)).toEqual({ width: 720, height: 960 })
    // Upright, not squeezed: the top edge is the red band and the bottom edge the blue one, across the whole width.
    for (const x of [8, 360, 711]) {
      const [topRed, , topBlue] = rgba(thumbnail.path, 720, x, 8)
      const [bottomRed, , bottomBlue] = rgba(thumbnail.path, 720, x, 951)
      expect(topRed).toBeGreaterThan(200)
      expect(topBlue).toBeLessThan(50)
      expect(bottomBlue).toBeGreaterThan(200)
      expect(bottomRed).toBeLessThan(50)
    }
  }, 20_000)

  const encoders = available ? childProcess.execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }) : ''
  // A transparent left half and an opaque blue right half, so both the alpha and the colour must survive scaling. The source
  // has a duration because palettegen only writes its palette at the end of the stream.
  const halfTransparent = (size: string) => `color=c=blue:s=${size}:d=0.1,format=rgba,geq=r='0':g='0':b='255':a='if(lt(X,W/2),0,255)'`

  it.each([
    ['rgba.png', ['-pix_fmt', 'rgba']],
    ['gray-alpha.png', ['-pix_fmt', 'ya8']],
    ['palette.png', ['-vf', 'split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=alpha_threshold=128']],
    ['lossless.webp', ['-c:v', 'libwebp', '-lossless', '1']],
    ['lossy.webp', ['-c:v', 'libwebp', '-lossless', '0', '-quality', '90']],
  ] as const)('keeps real alpha in the thumbnail of a transparent %s', async (name, encode) => {
    if (name.endsWith('.webp') && !encoders.includes('libwebp')) return
    const source = join(dir, name)
    ffmpeg(['-f', 'lavfi', '-i', `${halfTransparent('1600x800')}`, '-frames:v', '1', ...encode, '-y', source])
    const out = join(dir, `${name}.thumbnail`)
    expect(await poster(source, out, { stillImage: true })).toEqual({ width: 960, height: 480, alpha: true })
    expect(readFileSync(out).subarray(1, 4).toString('latin1')).toBe('PNG')
    expect(rgba(out, 960, 100, 240)[3]).toBe(0)
    // The opaque half keeps the source's colour (gray for ya8), not a flattened checkerboard; lossy WebP and palettes
    // shift it a little.
    const opaque = rgba(out, 960, 860, 240)
    const original = rgba(source, 1600, 1433, 400)
    expect(opaque[3]).toBe(255)
    opaque.slice(0, 3).forEach((channel, index) => expect(Math.abs(channel - original[index]!)).toBeLessThan(24))
    const { cache } = newCache()
    const cached = await cache.thumbnail(name, source)
    expect(cached).toEqual({ width: 960, height: 480, alpha: true, path: expect.stringMatching(/\.png$/) })
    expect(rgba(cached.path, 960, 100, 240)[3]).toBe(0)
    expect(await cache.thumbnail(name, join(dir, 'missing.png'))).toEqual(cached)
  }, 20_000)

  it('keeps opaque image thumbnails and alpha video posters as JPEGs, and never serves an old poster-keyed thumbnail', async () => {
    const opaque = join(dir, 'opaque.webp')
    if (encoders.includes('libwebp')) {
      ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=320x160', '-frames:v', '1', '-c:v', 'libwebp', '-y', opaque])
      const out = join(dir, 'opaque webp thumbnail')
      expect(await poster(opaque, out, { stillImage: true })).toEqual({ width: 320, height: 160 })
      expect(readFileSync(out).readUInt16BE(0)).toBe(0xffd8)
    }
    const transparent = join(dir, 'stale.png')
    ffmpeg(['-f', 'lavfi', '-i', halfTransparent('320x160'), '-frames:v', '1', '-pix_fmt', 'rgba', '-y', transparent])
    const { cache, cacheDir } = newCache()
    // Thumbnails used to live under the poster key as checkerboard JPEGs. A valid poster entry for the same id stands in
    // for one: the thumbnail must not be read from it.
    const stale = await cache.poster('image', video)
    expect(readFileSync(stale.path).readUInt16BE(0)).toBe(0xffd8)
    const thumbnail = await cache.thumbnail('image', transparent)
    expect(thumbnail).toEqual({ width: 320, height: 160, alpha: true, path: expect.stringMatching(/-thumbnail-v\d+\.png$/) })
    expect(rgba(thumbnail.path, 320, 10, 80)[3]).toBe(0)
    expect(readdirSync(cacheDir).sort()).toHaveLength(4)
  })

  it('preserves anamorphic display dimensions before applying rotation and the poster bound', async () => {
    const source = join(dir, 'anamorphic.mp4')
    const large = join(dir, 'large anamorphic.mp4')
    const rotated = join(dir, 'rotated anamorphic.mp4')
    const narrow = join(dir, 'narrow anamorphic.mp4')
    const out = join(dir, 'anamorphic poster.jpg')
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=720x576:rate=10:duration=0.2', '-vf', 'setsar=16/15', '-c:v', 'mpeg4', '-y', source])
    expect(await poster(source, out)).toEqual({ width: 768, height: 576 })
    expect(dimensions(out)).toEqual({ width: 768, height: 576 })
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1080x720:rate=10:duration=0.2', '-vf', 'setsar=16/9', '-c:v', 'mpeg4', '-y', large])
    expect(await poster(large, out)).toEqual({ width: 960, height: 360 })
    expect(dimensions(out)).toEqual({ width: 960, height: 360 })
    ffmpeg(['-display_rotation:v:0', '90', '-i', large, '-c', 'copy', '-y', rotated])
    expect(await poster(rotated, out)).toEqual({ width: 360, height: 960 })
    expect(dimensions(out)).toEqual({ width: 360, height: 960 })
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=720x576:rate=10:duration=0.2', '-vf', 'setsar=8/9', '-c:v', 'mpeg4', '-y', narrow])
    expect(await poster(narrow, out)).toEqual({ width: 640, height: 576 })
    expect(dimensions(out)).toEqual({ width: 640, height: 576 })
  }, 20_000)

  it('generates a poster for a short video, rejects non-video sources, and honors abort and missing tools', async () => {
    const out = join(dir, 'short poster.jpg')
    expect(await poster(short, out)).toEqual({ width: 160, height: 90 })
    for (const source of [audio, image]) {
      await expect(poster(source, out)).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.kind_mismatch' } })
    }
    await expect(poster(video, out, { signal: AbortSignal.abort() })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    await expect(poster(video, out, { ffmpegPath: join(dir, 'missing ffmpeg'), ffprobePath: 'ffprobe' })).rejects.toMatchObject({ code: 'unavailable', details: { reason: 'media.tool_missing' } })
  })

  it('rejects invalid preview options without invoking ffmpeg', async () => {
    const spawn = vi.mocked(childProcess.spawn)
    for (const opts of [{ binsPerSecond: 0 }, { binsPerSecond: NaN }, { maxBins: 0 }, { maxBins: 1.5 }]) {
      await expect(audioPeaks(audio, opts)).rejects.toMatchObject({ details: { reason: 'media.invalid_params' } })
    }
    await expect(filmstrip(video, join(dir, 'invalid.jpg'), { maxFrames: 0 })).rejects.toMatchObject({ details: { reason: 'media.invalid_params' } })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('declares only the source and output directory to injected preview tools', async () => {
    const outPath = join(dir, 'preview-output')
    for (const [kind, path, variant] of [['image', image, 'thumbnail'], ['video', video, 'poster'], ['video', video, 'filmstrip'], ['audio', audio, 'peaks']] as const) {
      const calls: string[] = []
      const spawn: ToolSpawner = (tool, args, access) => {
        calls.push(tool)
        expect(access.inputs).toEqual([path])
        expect(access.timeoutMs).toBe(tool === 'ffmpeg' ? 60_000 : 20_000)
        expect(access.outputDir).toBe(tool === 'ffmpeg' && variant !== 'peaks' ? dir : undefined)
        expect(access.maxOutputBytes).toBeGreaterThan(0)
        return childProcess.spawn(tool, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      }
      expect((await probeMedia(path, kind, { spawn })).kind).toBe(kind)
      const result = await renderPreview({ path, kind }, variant, { spawn, outPath })
      if (variant === 'peaks') expect(result.peaks?.peaks.length).toBeGreaterThan(0)
      else {
        expect(result.file).toBe(outPath)
        expect(readFileSync(outPath).readUInt16BE(0)).toBe(0xffd8)
      }
      expect(calls).toEqual(['ffprobe', 'ffprobe', 'ffmpeg'])
    }
    await expect(probeMedia(video, 'audio')).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('caches peaks, shares a generation, uses the injected limiter and sanitizes IDs without collisions', async () => {
    const { cache, cacheDir, limit } = newCache()
    const [first, concurrent] = await Promise.all([cache.peaks('../a/b', audio), cache.peaks('../a/b', audio)])
    expect(first).toEqual(concurrent)
    expect(ffmpegLaunches()).toHaveLength(1)
    expect(limit).toHaveBeenCalledTimes(1)
    expect(await cache.peaks('../a/b', audio)).toEqual(first)
    expect(ffmpegLaunches()).toHaveLength(1)
    await cache.peaks('.._a_b', audio)
    expect(ffmpegLaunches()).toHaveLength(2)
    expect(readdirSync(cacheDir)).toHaveLength(2)
    expect(readdirSync(cacheDir).every(name => /^[a-zA-Z0-9_.-]+$/.test(name))).toBe(true)
  })

  it('detects a 120 BPM click track from the waveform decode and caches beats by version', async () => {
    const click = join(dir, 'click 120.wav')
    // A 10 ms 2 kHz burst every 500 ms, starting at 250 ms, decoded from 44.1 kHz like an imported file
    ffmpeg(['-f', 'lavfi', '-i', "aevalsrc=if(lt(mod(t-0.25\\,0.5)\\,0.01)*gte(t\\,0.25)\\,0.8*sin(2*PI*2000*t)\\,0):s=44100:d=8", '-y', click])
    const { cache, cacheDir, limit } = newCache()
    const spawn = vi.mocked(childProcess.spawn)
    const first = await cache.beats('click', click)
    expect(first.bpm).toBeGreaterThan(118)
    expect(first.bpm).toBeLessThan(122)
    expect(first.durationMs).toBe(8000)
    expect(first.beatsMs.length).toBeGreaterThanOrEqual(14)
    for (const beat of first.beatsMs) {
      const offset = (beat - 250 + 500) % 500
      expect(Math.min(offset, 500 - offset)).toBeLessThanOrEqual(20)
    }
    const decodes = spawn.mock.calls.length
    expect(limit).toHaveBeenCalledTimes(1)
    // Second request: served from the sha256-checked file without ffmpeg or the limiter
    expect(await cache.beats('click', click)).toEqual(first)
    expect(spawn.mock.calls.length).toBe(decodes)
    expect(limit).toHaveBeenCalledTimes(1)
    // A tampered entry is regenerated
    const cached = join(cacheDir, readdirSync(cacheDir).find(name => name.includes('-beats1-'))!)
    const tampered = JSON.parse(readFileSync(cached, 'utf8'))
    tampered.beatsMs = [1]
    writeFileSync(cached, JSON.stringify(tampered))
    expect(await cache.beats('click', click)).toEqual(first)
    expect(limit).toHaveBeenCalledTimes(2)
  })

  it('answers silent and 200 ms audio with no beats, and refuses video without sound', async () => {
    const quiet = join(dir, 'quiet.wav')
    const blip = join(dir, 'blip.wav')
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=22050:cl=mono', '-t', '4', '-y', quiet])
    ffmpeg(['-f', 'lavfi', '-i', 'aevalsrc=0.8*sin(2*PI*2000*t):s=8000:d=0.2', '-y', blip])
    const { cache, cacheDir } = newCache()
    expect(await cache.beats('quiet', quiet)).toEqual({ durationMs: 4000, beatsMs: [] })
    expect(await cache.beats('blip', blip)).toEqual({ durationMs: 200, beatsMs: [] })
    // Both empty answers were written, so repeated requests stay instant too
    expect(readdirSync(cacheDir).filter(name => name.includes('-beats1-'))).toHaveLength(2)
    await expect(cache.beats('silent-video', silent)).rejects.toMatchObject({ details: { reason: 'media.no_audio' } })
  })

  it('regenerates partial or corrupt peak entries and retries failed generation', async () => {
    const { cache, cacheDir, limit } = newCache()
    await expect(cache.peaks('missing', join(dir, 'missing.wav'))).rejects.toBeDefined()
    await cache.peaks('missing', audio)
    const cached = join(cacheDir, readdirSync(cacheDir)[0]!)
    for (const content of ['{', 'null', '{"durationMs":2000,"binsPerSecond":50,"peaks":[2]}', '{"durationMs":2000,"binsPerSecond":50,"peaks":[0]}']) {
      writeFileSync(cached, content)
      expect((await cache.peaks('missing', audio)).peaks).toHaveLength(100)
    }
    const tampered = JSON.parse(readFileSync(cached, 'utf8'))
    tampered.peaks[0] = 0
    writeFileSync(cached, JSON.stringify(tampered))
    expect((await cache.peaks('missing', audio)).peaks[0]).toBeGreaterThan(0.99)
    expect(limit).toHaveBeenCalledTimes(7)
  })

  it('caches filmstrips without running ffmpeg again and detects damaged JPEGs and metadata', async () => {
    const { cache, cacheDir, limit } = newCache()
    const [first, concurrent] = await Promise.all([cache.filmstrip('video', video), cache.filmstrip('video', video)])
    expect(first).toEqual(concurrent)
    expect(dimensions(first.path)).toEqual({ width: 384, height: 54 })
    expect(await cache.filmstrip('video', video)).toEqual(first)
    expect(ffmpegLaunches()).toHaveLength(1)
    writeFileSync(first.path, readFileSync(first.path).subarray(0, 50))
    expect(await cache.filmstrip('video', video)).toEqual(first)
    expect(ffmpegLaunches()).toHaveLength(2)
    const meta = join(cacheDir, readdirSync(cacheDir).find(name => name.endsWith('.json'))!)
    const tampered = JSON.parse(readFileSync(meta, 'utf8'))
    tampered.frameWidth = 100
    writeFileSync(meta, JSON.stringify(tampered))
    expect(await cache.filmstrip('video', video)).toEqual(first)
    writeFileSync(meta, '{}')
    expect(await cache.filmstrip('video', video)).toEqual(first)
    expect(limit).toHaveBeenCalledTimes(4)
  })

  it('caches posters by immutable version through the limiter and regenerates damaged JPEGs and metadata', async () => {
    const { cache, cacheDir, limit } = newCache()
    const [first, concurrent] = await Promise.all([cache.poster('../video', video), cache.poster('../video', video)])
    expect(first).toEqual(concurrent)
    expect(dimensions(first.path)).toEqual({ width: 160, height: 90 })
    expect(await cache.poster('../video', join(dir, 'unavailable-source.mp4'))).toEqual(first)
    expect(ffmpegLaunches()).toHaveLength(1)
    writeFileSync(first.path, readFileSync(first.path).subarray(0, 50))
    expect(await cache.poster('../video', video)).toEqual(first)
    const metadata = join(cacheDir, readdirSync(cacheDir).find(name => name.endsWith('.json'))!)
    const tampered = JSON.parse(readFileSync(metadata, 'utf8'))
    tampered.width = 80
    writeFileSync(metadata, JSON.stringify(tampered))
    expect(await cache.poster('../video', video)).toEqual(first)
    writeFileSync(metadata, '{}')
    expect(await cache.poster('../video', video)).toEqual(first)
    await cache.poster('.._video', video)
    expect(ffmpegLaunches()).toHaveLength(5)
    expect(limit).toHaveBeenCalledTimes(5)
    expect(readdirSync(cacheDir)).toHaveLength(4)
    expect(readdirSync(cacheDir).every(name => /^[a-zA-Z0-9_.-]+$/.test(name))).toBe(true)
  })

  it('waits for poster generation before clearing and retries a failed poster generation', async () => {
    const { cache, cacheDir } = newCache()
    await expect(cache.poster('video', join(dir, 'missing.mp4'))).rejects.toBeDefined()
    const generation = cache.poster('video', video)
    const clearing = cache.clear()
    await generation
    await clearing
    expect(existsSync(cacheDir)).toBe(false)
    expect(await cache.poster('video', video)).toMatchObject({ width: 160, height: 90 })
    await cache.close()
    await expect(cache.poster('video', video)).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  })

  it('aborts active poster extraction and waits for ffmpeg to exit before close resolves', async () => {
    const { cache, cacheDir } = newCache()
    let finish: (() => void) | undefined
    const kill = vi.fn(() => true)
    vi.mocked(childProcess.spawn).mockImplementationOnce((() => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill })
      finish = () => child.emit('close', null)
      return child
    }) as unknown as typeof childProcess.spawn)
    const generation = cache.poster('video', video)
    const interrupted = expect(generation).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    await expect.poll(() => finish).toBeDefined()
    let closed = false
    const closing = cache.close().then(() => { closed = true })
    expect(kill).toHaveBeenCalledWith('SIGKILL')
    expect(closed).toBe(false)
    finish!()
    await interrupted
    await closing
    await cache.clear()
    expect(existsSync(cacheDir)).toBe(false)
  })

  it('waits for active generation before clearing the cache directory', async () => {
    const { cache, cacheDir } = newCache()
    const generation = cache.peaks('audio', audio)
    const clearing = cache.clear()
    expect(cache.clear()).toBe(clearing)
    await generation
    await clearing
    expect(existsSync(cacheDir)).toBe(false)
    expect((await cache.peaks('audio', audio)).peaks).toHaveLength(100)
    await cache.clear()
    expect(existsSync(cacheDir)).toBe(false)
  })

  it('aborts active decoding on close and refuses subsequent requests without recreating files', async () => {
    const { cache, cacheDir } = newCache()
    let closing: Promise<void> | undefined
    const original = vi.mocked(childProcess.spawn).getMockImplementation()!
    mockNextDecoder(((...args: Parameters<typeof childProcess.spawn>) => {
      const child = original(...args)
      child.stdout?.once('data', () => { closing = cache.close() })
      return child
    }) as typeof childProcess.spawn)
    await expect(cache.peaks('audio', audio)).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    expect(closing).toBeDefined()
    await closing
    await cache.clear()
    expect(existsSync(cacheDir)).toBe(false)
    await expect(cache.peaks('audio', audio)).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    await expect(cache.filmstrip('video', video)).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    await expect(cache.poster('video', video)).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    expect(ffmpegLaunches()).toHaveLength(1)
    expect(existsSync(cacheDir)).toBe(false)
  })
})
