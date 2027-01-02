import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { classifyUploadName, MEDIA_TOOL_REQUIREMENTS } from '@vis/protocol'
import { createFfmpegMedia, mimeOf, probeMedia, runMedia, type ProcessedMedia } from './media'
import { captureTool, type ToolSpawner } from './tool-spawner'
import extensions from '../../protocol/fixtures/upload-kinds.json'

// A two-level shim: the direct child starts the "real tool", which inherits the media pipes and prints its pid.
const shimScript = "const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:['ignore','inherit','inherit']}); console.log(c.pid); setTimeout(()=>{},30000)"
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const killQuietly = (pid: number) => { if (pid > 0) try { process.kill(pid, 'SIGKILL') } catch {} }

/** Collect stdout until the first full line, which may arrive split across chunks. */
function onFirstLine(stream: NodeJS.ReadableStream, handle: (line: string) => void) {
  let buffered = ''
  const read = (chunk: string | Buffer) => {
    buffered += chunk.toString()
    const end = buffered.indexOf('\n')
    if (end < 0) return
    stream.off('data', read)
    handle(buffered.slice(0, end).trim())
  }
  stream.on('data', read)
}

describe.skipIf(process.platform !== 'win32')('Windows shim process trees', () => {
  it('runMedia kills a shim grandchild that inherits media pipes on abort', async () => {
    const controller = new AbortController()
    const started = Date.now()
    let grandchild = 0
    try {
      const run = runMedia(process.execPath, ['-e', shimScript], { signal: controller.signal, onSpawn: child => {
        child.stdout!.setEncoding('utf8')
        onFirstLine(child.stdout!, line => { grandchild = Number(line); controller.abort() })
      } })
      await expect(run).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
      expect(Date.now() - started).toBeLessThan(5000)
      expect(grandchild).toBeGreaterThan(0)
      await expect.poll(() => alive(grandchild)).toBe(false)
    } finally {
      killQuietly(grandchild)
    }
  })

  it('captureTool kills a shim grandchild that inherits media pipes on abort', async () => {
    const controller = new AbortController()
    const started = Date.now()
    let grandchild = 0
    // captureTool buffers stdout, so the pid comes back through a file the grandchild-spawning shim writes.
    const dir = mkdtempSync(join(tmpdir(), 'vis-shim-'))
    const pidFile = join(dir, 'pid')
    const script = shimScript.replace('console.log(c.pid)', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))`)
    try {
      const run = captureTool('ffprobe', process.execPath, ['-e', script], { inputs: [], timeoutMs: 30_000, maxOutputBytes: 1024 ** 2 }, undefined, controller.signal)
      const settled = run.then(() => undefined, error => error)
      await expect.poll(() => { try { return Number(readFileSync(pidFile, 'utf8')) } catch { return 0 } }).toBeGreaterThan(0)
      grandchild = Number(readFileSync(pidFile, 'utf8'))
      controller.abort(new Error('stop'))
      expect(await settled).toMatchObject({ message: 'stop' })
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(grandchild).toBeGreaterThan(0)
      await expect.poll(() => alive(grandchild)).toBe(false)
    } finally {
      killQuietly(grandchild)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('captureTool kills a shim grandchild on timeout', async () => {
    const started = Date.now()
    let grandchild = 0
    const dir = mkdtempSync(join(tmpdir(), 'vis-shim-'))
    const pidFile = join(dir, 'pid')
    const script = shimScript.replace('console.log(c.pid)', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))`)
    try {
      const error = await captureTool('ffprobe', process.execPath, ['-e', script], { inputs: [], timeoutMs: 1500, maxOutputBytes: 1024 ** 2 }).catch(caught => caught)
      expect(error).toMatchObject({ killed: true, message: 'Media tool timed out after 1500 ms' })
      expect(Date.now() - started).toBeLessThan(10_000)
      grandchild = Number(readFileSync(pidFile, 'utf8'))
      expect(grandchild).toBeGreaterThan(0)
      await expect.poll(() => alive(grandchild)).toBe(false)
    } finally {
      killQuietly(grandchild)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

it('matches the shared upload fixture for every Desktop media MIME', () => {
  for (const [extension, kind] of Object.entries(extensions)) {
    if (['image', 'video', 'audio'].includes(kind)) expect(mimeOf('file' + extension)?.split('/')[0]).toBe(kind)
  }
})

it.each([
  ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['m4a', 'audio/mp4'],
  ['aac', 'audio/aac'], ['ogg', 'audio/ogg'], ['flac', 'audio/flac'],
] as const)('recognizes the %s audio extension', (ext, mime) => {
  expect(mimeOf(`/素材/声音.${ext.toUpperCase()}`)).toBe(mime)
})

it('missing ffprobe returns an English error with a translatable reason and tool name', async () => {
  const tool = '/not-installed/vis-ffprobe'
  await expect(createFfmpegMedia({ ffprobePath: tool }).probe('/not-read.png')).rejects.toMatchObject({
    code: 'invalid_params',
    message: `Cannot read media file: ${tool} not found; install ffmpeg first`,
    details: { reason: 'asset.media_probe_tool_missing', params: { tool } },
  })
})

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch { return false }
})()

describe.skipIf(!hasFfmpeg)('Media stream probing', () => {
  const media = createFfmpegMedia()
  let dir: string
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'vis-media-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function audio(ext: string) {
    const path = join(dir, `audio.${ext}`)
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', path])
    return path
  }

  it.each([
    ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['m4a', 'audio/mp4'],
    ['aac', 'audio/aac'], ['ogg', 'audio/ogg'], ['flac', 'audio/flac'],
    ['mp4', 'audio/mp4'], ['webm', 'audio/webm'],
  ] as const)('registers audio-only %s as audio without visual dimensions', async (ext, mime) => {
    const info = await media.probe(audio(ext))
    expect(info).toMatchObject({ kind: 'audio', mime, durationMs: expect.any(Number) })
    expect(info.durationMs).toBeGreaterThanOrEqual(1000)
    expect(info.durationMs).toBeLessThan(1100)
    expect(info).not.toHaveProperty('width')
    expect(info).not.toHaveProperty('height')
    expect(info).not.toHaveProperty('fps')
  })

  it('preserves the QuickTime MIME for a verified audio-only MOV transferred by hash', async () => {
    const path = audio('mov')
    const hash = join(dir, 'audio-blob')
    copyFileSync(path, hash)
    const brand = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=major_brand', '-of', 'default=nw=1:nk=1', hash], { encoding: 'utf8' })
    expect(brand.trim()).toBe('qt')
    const desktop = await media.probe(path)
    expect(desktop).toMatchObject({ kind: 'audio', mime: 'audio/quicktime' })
    expect(await probeMedia(hash, 'audio')).toEqual(desktop)
  })

  it.each(['mp4', 'webm'])('requires a video stream for a hosted .%s upload', async ext => {
    const path = audio(ext)
    expect(classifyUploadName(path)).toBe('video')
    await expect(probeMedia(path, 'video')).rejects.toMatchObject({ details: { reason: 'asset.extension_mismatch' } })
    if (ext === 'webm') await expect(probeMedia(path, 'audio')).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('MP3 with ID3 album art remains audio', async () => {
    const cover = join(dir, 'cover.png')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32', '-frames:v', '1', '-y', cover])
    const path = join(dir, 'covered.mp3')
    execFileSync('ffmpeg', ['-v', 'error', '-i', audio('mp3'), '-i', cover, '-map', '0:a', '-map', '1:v', '-c', 'copy', '-id3v2_version', '3', '-disposition:v', 'attached_pic', '-y', path])
    expect(await media.probe(path)).toMatchObject({ kind: 'audio', mime: 'audio/mpeg', durationMs: expect.any(Number) })
    expect(await media.probe(path)).not.toHaveProperty('width')
    await expect(media.extractFrames(path, 1)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('rejects media kind mismatches between content and extension', async () => {
    const disguisedImage = join(dir, 'disguised.png')
    copyFileSync(audio('wav'), disguisedImage)
    await expect(media.probe(disguisedImage)).rejects.toMatchObject({ code: 'invalid_params', message: 'File content does not match its extension' })
    const disguisedAudio = join(dir, 'disguised.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32', '-frames:v', '1', '-f', 'image2', '-vcodec', 'png', '-y', disguisedAudio])
    await expect(media.probe(disguisedAudio)).rejects.toMatchObject({ code: 'invalid_params', message: 'File content does not match its extension' })
  })

  it('audio cannot provide extracted frames; reading extensionless blobs also returns invalid_params', async () => {
    const path = join(dir, 'blob')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-f', 'wav', '-y', path])
    await expect(media.extractFrames(path, 3)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  // This case starts fourteen ffmpeg/ffprobe processes; Windows full-suite validation exceeded its 5 s budget.
  it('files with video and audio tracks remain video and frame extraction preserves visual dimensions', async () => {
    const path = join(dir, 'video.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=duration=1', '-pix_fmt', 'yuv420p', '-y', path])
    expect(await media.probe(path)).toEqual({ kind: 'video', mime: 'video/mp4', width: 160, height: 90, durationMs: 1000, fps: 10, hasAlpha: false })
    const blob = join(dir, 'video-blob')
    copyFileSync(path, blob)
    expect(await media.probe(blob, 'video/mp4')).toEqual({ kind: 'video', mime: 'video/mp4', width: 160, height: 90, durationMs: 1000, fps: 10, hasAlpha: false })
    const frames = await media.extractFrames(path, 1)
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ mime: 'image/jpeg', width: 160, height: 90, atMs: 500 })
    expect(frames[0]!.data.byteLength).toBeGreaterThan(0)
    const explicit = await media.extractFrames(path, [0, 700, 200])
    expect(explicit.map(frame => frame.atMs)).toEqual([0, 700, 200])
    expect(explicit.map(frame => [frame.width, frame.height])).toEqual([[160, 90], [160, 90], [160, 90]])
    expect(Buffer.compare(explicit[0]!.data, explicit[1]!.data)).not.toBe(0)
    await expect(media.extractFrames(path, [1000])).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'asset.frame_time_invalid' } })
  }, process.platform === 'win32' ? 20_000 : undefined)

  // The hosted image allowlist also has to work on extensionless, content-addressed blobs.
  const imageDemuxers = ['image2', 'png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif']
  const hostedImageProbe: ToolSpawner = (tool, args) => spawn(tool, [
    '-protocol_whitelist', 'file,pipe', '-format_whitelist', imageDemuxers.join(','),
    ...args,
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

  it('accepts APNG on Desktop and rejects it during hosted byte validation', async () => {
    const path = join(dir, 'animated.png')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=32x32:rate=2', '-f', 'apng', '-y', path])
    expect(await media.probe(path)).toEqual({ kind: 'image', mime: 'image/png', width: 32, height: 32 })
    expect(MEDIA_TOOL_REQUIREMENTS.demuxers).toEqual(expect.arrayContaining(imageDemuxers))
    expect(MEDIA_TOOL_REQUIREMENTS.demuxers).not.toContain('apng')
    const hash = join(dir, 'animated-blob')
    copyFileSync(path, hash)
    await expect(probeMedia(hash, 'image')).rejects.toMatchObject({ details: { reason: 'asset.extension_mismatch' } })
    await expect(probeMedia(hash, 'image', { spawn: hostedImageProbe })).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('images retain original dimensions without duration', async () => {
    const path = join(dir, 'image.png')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x32', '-frames:v', '1', '-y', path])
    const expected = { kind: 'image', mime: 'image/png', width: 64, height: 32 }
    expect(await media.probe(path)).toEqual(expected)
    const hash = join(dir, 'image-blob')
    copyFileSync(path, hash)
    expect(await probeMedia(hash, 'image', { spawn: hostedImageProbe })).toEqual(expected)
  })

  it('files without media streams, unreadable files and unsupported extensions return invalid_params', async () => {
    const empty = join(dir, 'empty.mp4')
    writeFileSync(empty, ';FFMETADATA1\ntitle=empty\n')
    await expect(media.probe(empty)).rejects.toMatchObject({ code: 'invalid_params', message: 'File contains no image, video or audio streams' })
    const path = join(dir, 'invalid.wav')
    writeFileSync(path, '没有媒体流')
    await expect(media.probe(path)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(media.probe(join(dir, 'file.txt'))).rejects.toMatchObject({ code: 'invalid_params' })
  })
})

describe.skipIf(!hasFfmpeg)('Single-clip audio local operations (RFC 0024 D3)', () => {
  const media = createFfmpegMedia()
  let dir: string
  let tone: string
  let quiet: string
  let shortSilent: string
  let uneven: string
  let image: string
  const results: ProcessedMedia[] = []
  const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { stdio: 'pipe' })
  const meanDb = (path: string, extraFilter?: string) => {
    const filter = extraFilter ? `${extraFilter},volumedetect` : 'volumedetect'
    const stderr = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-vn', '-af', filter, '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true }).stderr
    return Number(/mean_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr)![1])
  }
  const integratedLufs = (path: string) => {
    const stderr = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true }).stderr
    return Number([...stderr.matchAll(/I:\s+(-?[\d.]+)\s*LUFS/g)].at(-1)![1])
  }
  const sampleRate = (path: string) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' }).trim())

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-audio-d3-'))
    tone = join(dir, 'tone.wav')
    quiet = join(dir, 'quiet.wav')
    shortSilent = join(dir, 'short-silent.wav')
    uneven = join(dir, 'uneven.wav')
    image = join(dir, 'image.png')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-af', 'volume=-12dB', '-c:a', 'pcm_s16le', '-y', tone])
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5', '-af', 'volume=-34dB', '-c:a', 'pcm_s16le', '-y', quiet])
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2', '-c:a', 'pcm_s16le', '-y', shortSilent])
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.333', '-af', 'volume=-28dB', '-c:a', 'pcm_s16le', '-y', uneven])
    ffmpeg(['-f', 'lavfi', '-i', 'color=size=32x32', '-frames:v', '1', '-y', image])
  }, 20_000)

  afterAll(async () => {
    await Promise.all(results.map(result => result.dispose()))
    rmSync(dir, { recursive: true, force: true })
  })

  async function process(...args: Parameters<typeof media.process>) {
    const result = await media.process(...args)
    results.push(result)
    return result.outputs
  }

  it('applies fade-in, fade-out and combined fades while preserving duration and validating bounds', async () => {
    const [fadeIn] = await process(tone, 'audio.fade', { fadeInMs: 600 })
    expect(fadeIn).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 2000 })
    expect(meanDb(fadeIn!.path, 'atrim=start=0:end=0.2')).toBeLessThan(meanDb(fadeIn!.path, 'atrim=start=0.8:end=1.4') - 10)

    const [fadeOut] = await process(tone, 'audio.fade', { fadeOutMs: 600 })
    expect(fadeOut).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 2000 })
    expect(meanDb(fadeOut!.path, 'atrim=start=1.8:end=2.0')).toBeLessThan(meanDb(fadeOut!.path, 'atrim=start=0.4:end=1.0') - 10)

    const [both] = await process(tone, 'audio.fade', { fadeInMs: 1000, fadeOutMs: 1000 })
    expect(both).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 2000 })
    expect(meanDb(both!.path, 'atrim=start=0:end=0.2')).toBeLessThan(meanDb(both!.path, 'atrim=start=0.8:end=1.2') - 10)
    expect(meanDb(both!.path, 'atrim=start=1.8:end=2.0')).toBeLessThan(meanDb(both!.path, 'atrim=start=0.8:end=1.2') - 10)

    await expect(process(tone, 'audio.fade', { fadeInMs: 1200, fadeOutMs: 900 })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.time_out_of_bounds' } })
    await expect(process(tone, 'audio.fade', { fadeInMs: 0, fadeOutMs: 0 })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.invalid_params' } })
  }, 20_000)

  it('applies positive and negative dB gain while preserving duration and rejecting invalid values', async () => {
    const baseDb = meanDb(tone)
    const [boosted] = await process(tone, 'audio.gain', { gainDb: 6 })
    expect(boosted).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 2000 })
    expect(meanDb(boosted!.path) - baseDb).toBeCloseTo(6, 0)

    const [lowered] = await process(tone, 'audio.gain', { gainDb: -12 })
    expect(lowered).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 2000 })
    expect(meanDb(lowered!.path) - baseDb).toBeCloseTo(-12, 0)

    await expect(process(tone, 'audio.gain', { gainDb: 0 })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.invalid_params' } })
    await expect(process(tone, 'audio.gain', { gainDb: -40 })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.invalid_params' } })
    await expect(process(tone, 'audio.gain', { gainDb: 30 })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.invalid_params' } })
  }, 20_000)

  it('normalizes integrated loudness near the target LUFS, keeps 48 kHz output and handles short or uneven clips', async () => {
    const [defaultNorm] = await process(quiet, 'audio.normalize', {})
    expect(defaultNorm).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 5000 })
    expect(sampleRate(defaultNorm!.path)).toBe(48_000)
    expect(Math.abs(integratedLufs(defaultNorm!.path) - (-16))).toBeLessThan(1.5)

    const [streamingNorm] = await process(quiet, 'audio.normalize', { targetLufs: -14 })
    expect(streamingNorm).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 5000 })
    expect(sampleRate(streamingNorm!.path)).toBe(48_000)
    expect(Math.abs(integratedLufs(streamingNorm!.path) - (-14))).toBeLessThan(1.5)

    // Under 3 s silent clips and non-100ms lengths must not fail with NaN or drop the final block
    const [silentOut] = await process(shortSilent, 'audio.normalize', { targetLufs: -16 })
    expect(silentOut).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 2000 })
    expect(sampleRate(silentOut!.path)).toBe(48_000)

    const [unevenOut] = await process(uneven, 'audio.normalize', { targetLufs: -16 })
    expect(unevenOut).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 3333 })
    expect(sampleRate(unevenOut!.path)).toBe(48_000)

    await expect(process(quiet, 'audio.normalize', { targetLufs: -31 })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.invalid_params' } })
    await expect(process(quiet, 'audio.normalize', { targetLufs: -4 })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'media.invalid_params' } })
  }, 20_000)

  it('honors AbortSignal cancellation and refuses non-audio sources', async () => {
    await expect(process(image, 'audio.fade', { fadeInMs: 200 })).rejects.toMatchObject({ details: { reason: 'media.kind_mismatch' } })
    await expect(process(image, 'audio.gain', { gainDb: 3 })).rejects.toMatchObject({ details: { reason: 'media.kind_mismatch' } })
    await expect(process(image, 'audio.normalize', {})).rejects.toMatchObject({ details: { reason: 'media.kind_mismatch' } })

    const controller = new AbortController()
    controller.abort()
    await expect(process(tone, 'audio.fade', { fadeInMs: 200 }, { signal: controller.signal })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    await expect(process(tone, 'audio.gain', { gainDb: 3 }, { signal: controller.signal })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
    await expect(process(quiet, 'audio.normalize', {}, { signal: controller.signal })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  })
})
