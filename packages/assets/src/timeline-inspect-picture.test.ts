import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TimelineClip, TimelineDoc, TimelineTrack } from '@vis/protocol'
import { resolveBuiltinFontFile } from '../../../resources/fonts/paths'
import { readAssFontFamily } from './font-name'
import { composeTimelineSheet, renderTimelineFrames } from './timeline-inspect-picture'
import { detectAssFilter, planTimelineRender, prepareTimelineRender, renderTimeline, type TimelineSource } from './timeline-render'
import type { ToolSpawner } from './tool-spawner'

const version = spawnSync('ffmpeg', ['-version'], { windowsHide: true, encoding: 'utf8' })
const available = version.status === 0 && !/^ffmpeg version n?[1-6]\./.test(version.stdout) && spawnSync('ffprobe', ['-version'], { windowsHide: true }).status === 0
const font = resolveBuiltinFontFile('noto-sans-sc', import.meta.url)
const ass = available && await detectAssFilter('ffmpeg')
const captions = ass && existsSync(font)
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
const x264 = available && /\blibx264\b/.test(ffmpeg('-encoders').toString())
const pixels = (file: string) => ffmpeg('-i', file, '-an', '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1')
const reason = (reason: string) => expect.objectContaining({ details: expect.objectContaining({ reason }) })
const shot = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, source: { nodeId: 'source', assetVersionId: 'source' }, startMs: 0, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (clips: TimelineClip[], kind: TimelineTrack['kind'] = 'video'): TimelineTrack => ({ id: kind, kind, muted: false, volume: 1, clips })
const doc: TimelineDoc = { version: 1, tracks: [track([shot('one')])] }
const encoder = { name: 'mpeg4', args: ['-q:v', '1'], hardware: false }
const sources = (path: string) => new Map<string, TimelineSource>([['source', { path, kind: 'video' }]])
const fonts = () => new Map([['builtin:noto-sans-sc', { path: font, family: readAssFontFamily(readFileSync(font)) }]])
const signal = new AbortController().signal
const timeoutMs = 20_000
let dir: string

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-picture-test-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const frameOpts = (nominalIndices: number[]) => ({ nominalIndices, outDir: join(dir, 'frames'), maxSide: 960, signal, timeoutMs })
const sheetOpts = () => ({ columns: 2, tileMaxSide: 320, uiFontPath: font, out: join(dir, 'sheet.jpg'), signal, timeoutMs })
const still = (color: string) => {
  const file = join(dir, `${color}.jpg`)
  ffmpeg('-f', 'lavfi', '-i', `color=${color}:s=640x360`, '-frames:v', '1', file)
  return file
}

describe.skipIf(!available)('timeline inspection pictures with real ffmpeg', () => {
  it('gives frames 0, 15 and 29 their true names and pixels in one pass without upscaling', async () => {
    const source = join(dir, 'indexed.mp4')
    ffmpeg('-f', 'lavfi', '-i', "color=s=64x64:r=30:d=1,format=gray,geq=lum='16+N*6'", '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', '-q:v', '1', source)
    const calls: string[][] = []
    const launch: ToolSpawner = (tool, args, access) => {
      if (args.includes('-/filter_complex')) {
        calls.push(args)
        expect(access.outputDir).toBe(join(dir, 'frames'))
        expect(access.inputs).toContain(source)
      }
      return spawn(tool, args, { windowsHide: true })
    }
    const progress: number[] = []
    const result = await renderTimelineFrames(doc, sources(source), { ...frameOpts([29, 0, 15, 15]), spawn: launch, onProgress: p => progress.push(p) })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('-frame_pts')
    expect(result).toMatchObject({ fps: 30, width: 64, height: 64, lastEmitted: 29 })
    for (const index of [0, 15, 29]) {
      const file = result.emitted.get(index)!
      expect(basename(file)).toBe(`${index}.jpg`)
      const luma = pixels(file)
      expect(luma).toHaveLength(64 * 64)
      expect(Math.abs(luma[0]! - (16 + index * 6))).toBeLessThan(4)
    }
    expect(progress[0]).toBe(0)
    expect(progress.at(-1)).toBe(1)
  }, timeoutMs)

  it.skipIf(!x264)('renders even a copy-eligible H.264 and AAC source through the picture graph', async () => {
    const path = join(dir, 'copy.mp4')
    ffmpeg('-f', 'lavfi', '-i', 'color=white:s=160x90:r=30:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1', '-c:v', 'libx264', '-c:a', 'aac', path)
    const local = sources(path)
    const { probed } = await prepareTimelineRender(doc, local, { signal })
    expect(planTimelineRender(doc, probed, { encoder }).mode).toBe('copy')
    const { emitted } = await renderTimelineFrames(doc, local, frameOpts([4]))
    expect(pixels(emitted.get(4)!)[0]).toBeGreaterThan(240)
  }, timeoutMs)

  it.skipIf(!captions)('matches full encode-only frames around a cut, crossfade, caption fade and overlay edges at 30000/1001 fps', async () => {
    // Each column holds one bit of the frame number. Even a one-frame slip changes a whole stripe.
    const path = join(dir, 'binary clock.mp4')
    ffmpeg('-f', 'lavfi', '-i', "color=s=320x180:r=30000/1001:d=4,geq=lum='32+180*mod(floor(N/pow(2,floor(X/40))),2)':cb=128:cr=128", '-c:v', 'mpeg4', '-q:v', '1', path)
    const local = sources(path)
    const edit: TimelineDoc = {
      version: 1,
      tracks: [
        track([
          shot('a', { outMs: 1001 }),
          shot('b', { startMs: 1001, inMs: 2002, outMs: 3003 }),
          shot('c', { startMs: 1702, inMs: 1001, outMs: 2002, transitionIn: { kind: 'crossfade', durationMs: 300 } }),
        ]),
        track([shot('inset', { startMs: 401, outMs: 405, overlay: { x: 0.75, y: 0.25, width: 0.5, opacity: 1 } })], 'overlay'),
      ],
      textTracks: [{ id: 'text', hidden: false, clips: [{
        id: 'caption', startMs: 1103, durationMs: 550, fadeInMs: 200, fadeOutMs: 150, text: 'CAPTION', style: { preset: 'subtitle', sizePct: 18 },
      }] }],
    }
    const instants = [391, 412, 451, 798, 843, 998, 1005, 1111, 1215, 1309, 1577, 1699, 1711, 1854, 1995, 2019]
    const indices = instants.map(t => Math.floor(t * 30 / 1001))
    const reference = await renderTimeline(edit, local, { plan: 'encode-only', encoder, fonts: fonts() })
    try {
      const full = pixels(reference.path)
      const result = await renderTimelineFrames(edit, local, { ...frameOpts(indices), fonts: fonts() })
      expect(result.fps).toBe(30000 / 1001)
      for (const index of indices) {
        const actual = pixels(result.emitted.get(index)!)
        const expected = full.subarray(index * 320 * 180, (index + 1) * 320 * 180)
        expect(actual).toHaveLength(320 * 180)
        expect(expected).toHaveLength(actual.length)
        const error = actual.reduce((sum, v, i) => sum + Math.abs(v - expected[i]!), 0) / actual.length
        expect(error, `frame ${index} vs full export`).toBeLessThan(2)
      }
    } finally { await reference.dispose() }
  }, 30_000)

  it.skipIf(!captions)('renders bounded text on a black base and reports the last frame the short program really emitted', async () => {
    const title: TimelineDoc = { version: 1, tracks: [], textTracks: [{ id: 'text', hidden: false, clips: [
      { id: 'caption', startMs: 0, durationMs: 210, text: 'Title', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
    ] }] }
    const rendered = await renderTimelineFrames(title, new Map(), { ...frameOpts([6]), fonts: fonts() })
    expect(rendered).toMatchObject({ width: 960, height: 540, fps: 30, lastEmitted: 5 })
    expect(rendered.emitted.has(6)).toBe(false)
    const last = pixels(rendered.emitted.get(5)!)
    expect(last).toHaveLength(960 * 540)
    expect(last[0]).toBeLessThan(5)
    expect(last.some(v => v > 200)).toBe(true)
  }, timeoutMs)

  it('refuses an audio-only timeline before rendering', async () => {
    const audio = { version: 1 as const, tracks: [track([shot('sound')], 'audio')] }
    await expect(renderTimelineFrames(audio, new Map([['source', { kind: 'audio', path: 'sound.m4a', durationMs: 1000 }]]), {
      ...frameOpts([0]), probe: async () => ({ audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' } }),
    })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'timeline.no_picture' } })
  })

  it.skipIf(!ass)('reports a missing bundled font when the layout needs labels', async () => {
    const file = still('gray')
    await expect(composeTimelineSheet(Array(2).fill({ file, label: '00:00:00.000' }), {
      ...sheetOpts(), uiFontPath: join(dir, 'missing.otf'),
    })).rejects.toEqual(reason('media.font_missing'))
  })

  it.skipIf(!captions)('keeps the bottom caption pixels identical with and without a timecode', async () => {
    const title: TimelineDoc = { version: 1, tracks: [], textTracks: [{ id: 'text', hidden: false, clips: [
      { id: 'caption', startMs: 0, durationMs: 1000, text: 'Opening title', style: { preset: 'subtitle', sizePct: 10 }, fadeInMs: 0, fadeOutMs: 0 },
    ] }] }
    const rendered = await renderTimelineFrames(title, new Map(), { ...frameOpts([0]), fonts: fonts() })
    const file = rendered.emitted.get(0)!
    const opts = sheetOpts()
    await composeTimelineSheet([{ file, label: '00:00:00.000' }, { file, label: '' }], opts)
    const sheet = pixels(opts.out)
    const region = (x: number, y: number, rows: number) => Buffer.concat(Array.from({ length: rows }, (_, i) => {
      const start = (y + i) * 640 + x
      return sheet.subarray(start, start + 160)
    }))
    const caption = region(400, 144, 36)
    expect(caption.some(v => v > 160)).toBe(true)
    expect(region(80, 144, 36).equals(caption)).toBe(true)
    expect(region(80, 180, 24).some(v => v > 160)).toBe(true)
    expect(region(400, 180, 24).every(v => v < 40)).toBe(true)
  }, timeoutMs)

  it.skipIf(!captions)('fits portrait images and their strips within the tile limit', async () => {
    const file = join(dir, 'portrait.jpg')
    ffmpeg('-f', 'lavfi', '-i', 'color=white:s=360x640', '-frames:v', '1', file)
    const opts = sheetOpts()
    const size = await composeTimelineSheet(Array(2).fill({ file, label: '00:00:00.000' }), opts)
    expect(size).toEqual({ width: 334, height: 320 })
    expect(pixels(opts.out)).toHaveLength(size.width * size.height)
  }, timeoutMs)

  it.skipIf(!captions)('draws every repeat in row-major order, with 320px tiles and one positioned ASS label apiece', async () => {
    const white = still('white')
    const gray = still('gray')
    const frames = [white, gray, white].map((file, i) => ({ file, label: i === 1 ? '00:00:05.033' : '00:00:00.000' }))
    const opts = sheetOpts()
    let ass = ''
    const launch: ToolSpawner = (tool, args, access) => {
      if (!access.fontsDir) return spawn(tool, args, { windowsHide: true })
      const cwd = dirname(access.fontsDir)
      expect(args.filter(arg => arg === '-i')).toHaveLength(2)
      expect(access.outputDir).toBe(dir)
      expect(readFileSync(join(cwd, 'filter.txt'), 'utf8')).toContain('split=2[tile0][tile2]')
      ass = readFileSync(join(cwd, 'captions.ass'), 'utf8')
      return spawn(tool, args, { cwd, windowsHide: true })
    }
    expect(await composeTimelineSheet(frames, { ...opts, spawn: launch })).toEqual({ width: 640, height: 408 })
    expect(ass.match(/\{\\pos.*$/gm)).toEqual(['{\\pos(160,192)}00:00:00.000', '{\\pos(480,192)}00:00:05.033', '{\\pos(160,396)}00:00:00.000'])
    const sheet = pixels(opts.out)
    expect(sheet).toHaveLength(640 * 408)
    expect(sheet[90 * 640 + 160]).toBeGreaterThan(240)
    expect(sheet[90 * 640 + 480]).toBeCloseTo(128, -1)
    expect(sheet[270 * 640 + 160]).toBeGreaterThan(240)
    expect(sheet[270 * 640 + 480]).toBeLessThan(8)
    expect(sheet.subarray(180 * 640, 204 * 640).some((v, i) => i % 640 < 320 && v > 160)).toBe(true)
  }, timeoutMs)

  for (const mode of ['frames', 'sheet'] as const) {
    for (const stop of ['abort', 'timeout'] as const) {
      it.skipIf(mode === 'sheet' && !captions)(`kills the ${mode} process on ${stop} and removes its staging directory after close`, async () => {
        const controller = new AbortController()
        let child: ChildProcess | undefined
        let stage: string | undefined
        let closed = false
        const launch: ToolSpawner = (tool, args) => {
          const graph = args.indexOf('-/filter_complex')
          if (graph === -1) return spawn(tool, args, { windowsHide: true })
          stage = dirname(args[graph + 1]!)
          child = spawn(tool, ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'color=s=64x64:d=15', '-f', 'null', '-'], { windowsHide: true })
          child.once('close', () => { closed = true })
          if (stop === 'abort') child.once('spawn', () => controller.abort())
          return child
        }
        const file = still('white')
        const opts = { signal: controller.signal, timeoutMs: stop === 'abort' ? 15_000 : 1500, spawn: launch }
        const request = mode === 'frames'
          ? renderTimelineFrames(doc, new Map([['source', { kind: 'image', path: file }]]), { ...frameOpts([0]), ...opts })
          : composeTimelineSheet(Array(2).fill({ file, label: '00:00:00.000' }), { ...sheetOpts(), ...opts })
        await expect(request).rejects.toEqual(reason(stop === 'abort' ? 'media.interrupted' : 'media.timeout'))
        expect(closed).toBe(true)
        // On Windows taskkill stops the tree, so the handle never records a kill; the 15 s source exits 0 only when left to finish
        if (process.platform === 'win32') expect(child?.exitCode).not.toBe(0)
        else expect(child?.killed).toBe(true)
        expect(existsSync(stage!)).toBe(false)
      }, timeoutMs)
    }
  }
})
