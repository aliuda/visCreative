import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BUILTIN_FONTS, type TextClip, type TimelineClip, type TimelineDoc, type TimelineTrack } from '@vis/protocol'
import { readAssFontFamily } from './font-name'
import type { CaptionFonts } from './timeline-captions'
import { detectAssFilter, exportWindow, frameTrim, planTimelineRender, renderTimeline, type ProbedStreams, type RenderedTimeline, type TimelineSource } from './timeline-render'
import type { VideoEncoder } from './video-encoder'
import { BUILTIN_FONT_FILES } from '../../../resources/fonts/paths'

// Issue #35: timeline.export with an optional In/Out range (I1, I3, F1, F3).

const encoder: VideoEncoder = { name: 'libx264', args: ['-preset', 'ultrafast', '-crf', '23'], hardware: false }
const streams: ProbedStreams = {
  video: { codec: 'h264', width: 320, height: 240, pixelFormat: 'yuv420p', frameRate: '30/1', timeBase: '1/15360' },
  audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
}
type Source = TimelineSource & ProbedStreams
const source = (name: string): Source => ({ kind: 'video', path: resolve('range sources', `${name}.mp4`), durationMs: 2000, ...structuredClone(streams) })
const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `clip-${id}`, source: { nodeId: `node-${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack => ({ id: 'main', kind: 'video', muted: false, volume: 1, clips, ...overrides })
const text = (overrides: Partial<TextClip> = {}): TextClip => ({ id: 'caption', startMs: 2000, durationMs: 1000, text: 'Second shot', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0, ...overrides })
const twoShots = (): TimelineDoc => ({ version: 1, tracks: [track([clip('one'), clip('two', { startMs: 2000 })])] })
const planSources = new Map([['one', source('one')], ['two', source('two')]])
const fakeFonts: CaptionFonts = new Map(BUILTIN_FONTS.map(id => [`builtin:${id}`, { path: `/fonts/${id}.ttf`, family: id }]))
const plan = (d: TimelineDoc, range?: { startMs: number; endMs: number }) => planTimelineRender(d, planSources, { encoder, fonts: fakeFonts, ...(range ? { range } : {}) })
const graphOf = (result: ReturnType<typeof plan>) => result.files.find(file => file.name === 'filter.txt')!.content
const reason = (r: string) => expect.objectContaining({ code: 'invalid_params', details: expect.objectContaining({ reason: r }) })

describe('partial-range export planning', () => {
  it('I1: no range and a range covering the whole timeline plan the same full export, stream copy included', () => {
    const full = plan(twoShots())
    expect(full.mode).toBe('copy')
    expect(full.durationMs).toBe(4000)
    expect(plan(twoShots(), { startMs: 0, endMs: 4000 })).toEqual(full)
    expect(exportWindow(undefined, 4000)).toBeUndefined()
    expect(exportWindow({ startMs: 0, endMs: 4000 }, 4000)).toBeUndefined()
  })
  it('F3: a partial range disables stream copy and cuts picture and sound to the window, starting at zero', () => {
    const result = plan(twoShots(), { startMs: 1500, endMs: 3000 })
    expect(result.mode).toBe('encode')
    expect(result.durationMs).toBe(1500)
    expect(result.args.slice(result.args.indexOf('-t'), result.args.indexOf('-t') + 2)).toEqual(['-t', '1.500'])
    const graph = graphOf(result)
    // 30 fps: frames 45..89 (1.5 s up to 3 s), bounds half a frame before each
    expect(frameTrim({ startMs: 1500, endMs: 3000 }, 30)).toBe('trim=start=1.483333:end=2.983333')
    expect(graph).toContain('trim=duration=4.000,trim=start=1.483333:end=2.983333,setpts=PTS-STARTPTS[video]')
    expect(graph).toMatch(/apad,atrim=start=1\.500:end=3\.000,asetpts=PTS-STARTPTS\[audio\]/)
    // The clips keep their full-timeline placement; only the lines producing the outputs change
    const clipLines = (content: string) => content.split('\n').filter(line => !/\[(video|audio)\];?$/.test(line))
    expect(clipLines(graph)).toEqual(clipLines(graphOf(planTimelineRender(twoShots(), planSources, { encoder, plan: 'encode-only' }))))
  })
  it('F3: transitions, overlays and keyframes are assembled on the full clock before the cut', () => {
    const d: TimelineDoc = { version: 1, tracks: [
      track([clip('one'), clip('two', { startMs: 1500, transitionIn: { kind: 'crossfade', durationMs: 500 } })]),
      track([clip('two', { id: 'clip-over', overlay: { x: { keys: [{ t: 0, value: 0.2, ease: 'linear' }, { t: 2000, value: 0.8, ease: 'linear' }] }, y: 0.5, width: 0.3, opacity: 1 } })], { id: 'over', kind: 'overlay' }),
    ] }
    const full = graphOf(plan(d))
    const cut = graphOf(plan(d, { startMs: 1000, endMs: 3000 }))
    expect(cut).toContain('xfade=transition=fade:duration=0.500:offset=1.500')
    expect(full).toContain('xfade=transition=fade:duration=0.500:offset=1.500')
    expect(cut).toMatch(/\[over\d+\]format=yuv420p,trim=start=0\.983333:end=2\.983333,setpts=PTS-STARTPTS\[video\]/)
  })
  it('F3: burns captions after the cut from a script shifted by -startMs', () => {
    const d: TimelineDoc = { ...twoShots(), textTracks: [{ id: 'text', hidden: false, clips: [text({ id: 'early', startMs: 0, durationMs: 1000 }), text()] }] }
    const result = plan(d, { startMs: 1500, endMs: 3500 })
    expect(graphOf(result)).toContain(`${frameTrim({ startMs: 1500, endMs: 3500 }, 30)},setpts=PTS-STARTPTS,ass=captions.ass:fontsdir=fonts[video]`)
    const ass = result.files.find(file => file.name === 'captions.ass')!.content
    expect(ass.split('\n').filter(line => line.startsWith('Dialogue: '))).toEqual(['Dialogue: 0,0:00:00.50,0:00:01.50,Text0,,0,0,0,,{\\fad(0,0)}Second shot'])
    // A window without text needs no caption filter
    const silent = plan(d, { startMs: 1000, endMs: 2000 })
    expect(silent.files.map(file => file.name)).toEqual(['filter.txt'])
    expect(graphOf(silent)).not.toContain('ass=')
  })
  it('F3: keeps the frame shown at startMs, so a window shorter than a frame or between frame times has a picture', () => {
    // 30 fps frames start at 0, 33.3, 66.7, 100 ms: 67–100 ms lies inside frame 2 and holds no frame start
    expect(frameTrim({ startMs: 67, endMs: 100 }, 30)).toBe('trim=start=0.050000:end=0.083333')
    expect(frameTrim({ startMs: 0, endMs: 1 }, 30)).toBe('trim=start=0.000000:end=0.016667')
    expect(frameTrim({ startMs: 100, endMs: 134 }, 30)).toBe('trim=start=0.083333:end=0.150000')
    // Frame-aligned bounds keep exactly the frames that start inside the window
    expect(frameTrim({ startMs: 1000, endMs: 2000 }, 25)).toBe('trim=start=0.980000:end=1.980000')
    for (const [startMs, endMs] of [[67, 100], [1, 2], [999, 1000], [33, 34]] as const) {
      const [, start, end] = frameTrim({ startMs, endMs }, 30).match(/start=([\d.]+):end=([\d.]+)/)!.map(Number)
      // At least one frame time (k/30) lies in [start, end)
      expect(Math.ceil(start! * 30 - 1e-9)).toBeLessThan(end! * 30)
    }
  })
  it('F3: moves a black base (text-only or overlay-only) to AVTB only for a window, so short windows keep a frame', () => {
    const overlayOnly: TimelineDoc = { version: 1, tracks: [track([clip('one', { overlay: { x: 0.5, y: 0.5, width: 0.5, opacity: 1 } })], { id: 'over', kind: 'overlay' })] }
    expect(graphOf(plan(overlayOnly, { startMs: 67, endMs: 100 }))).toMatch(/color=c=black:s=1920x1080:r=30,settb=AVTB,trim=duration=2\.000/)
    // A full export keeps its exact former graph
    expect(graphOf(plan(overlayOnly))).toMatch(/color=c=black:s=1920x1080:r=30,trim=duration=2\.000/)
    const textOnly: TimelineDoc = { version: 1, tracks: [], textTracks: [{ id: 'text', hidden: false, clips: [text({ startMs: 0, durationMs: 1000 })] }] }
    expect(graphOf(plan(textOnly, { startMs: 67, endMs: 100 }))).toContain(`settb=AVTB,trim=duration=1.000,format=yuv420p,setsar=1,${frameTrim({ startMs: 67, endMs: 100 }, 30)}`)
  })
  it('cuts an audio-only export too', () => {
    const d: TimelineDoc = { version: 1, tracks: [track([clip('one')], { id: 'music', kind: 'audio' })] }
    const result = plan(d, { startMs: 250, endMs: 1250 })
    expect(result).toMatchObject({ output: 'audio', ext: 'm4a', durationMs: 1000 })
    expect(graphOf(result)).toContain('atrim=start=0.250:end=1.250,asetpts=PTS-STARTPTS[audio]')
  })
  it('F1: rejects windows outside the timeline or malformed ones with timeline.range_outside', () => {
    for (const range of [{ startMs: 4000, endMs: 4500 }, { startMs: 1000, endMs: 4001 }, { startMs: 3000, endMs: 2000 }, { startMs: -5, endMs: 100 }, { startMs: 0.5, endMs: 100 }]) {
      expect(() => plan(twoShots(), range)).toThrow(reason('timeline.range_outside'))
    }
  })
})

const ffmpegAvailable = (() => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
})()
const fontDir = process.env['VIS_FONTS_DIR'] ?? fileURLToPath(new URL('../../../resources/fonts/files/', import.meta.url))
const fontFiles = BUILTIN_FONTS.map(id => join(fontDir, BUILTIN_FONT_FILES[id]))
const captionsAvailable = ffmpegAvailable && fontFiles.every(existsSync) && await detectAssFilter('ffmpeg')
if (ffmpegAvailable && !captionsAvailable) console.info('Skipping real range caption rendering: built-in fonts or the ASS filter are missing')

describe.skipIf(!ffmpegAvailable)('partial-range export with real ffmpeg', () => {
  let dir: string
  let red: string
  let blue: string
  const results: RenderedTimeline[] = []
  const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', ...args], { stdio: 'pipe', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  const probeDuration = (path: string) => Number(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', path], { encoding: 'utf8', windowsHide: true })).format.duration) * 1000
  // Mean RGB of one frame at an output time
  const color = (path: string, seconds: number) => {
    const pixels = ffmpeg(['-ss', String(seconds), '-i', path, '-frames:v', '1', '-vf', 'scale=8:8', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
    const sum = [0, 1, 2].map(channel => pixels.reduce((total, value, index) => index % 3 === channel ? total + value : total, 0) / (pixels.length / 3))
    return { r: sum[0]!, g: sum[1]!, b: sum[2]! }
  }
  const sources = () => new Map<string, TimelineSource>([['one', { kind: 'video', path: red, durationMs: 2000 }], ['two', { kind: 'video', path: blue, durationMs: 2000 }]])
  async function render(d: TimelineDoc, range?: { startMs: number; endMs: number }, fonts?: CaptionFonts) {
    const result = await renderTimeline(d, sources(), { encoder, ...(range ? { range } : {}), ...(fonts ? { fonts } : {}) })
    results.push(result)
    return result
  }
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-timeline-range-'))
    red = join(dir, 'red.mp4')
    blue = join(dir, 'blue.mp4')
    for (const [path, name, frequency] of [[red, 'red', 440], [blue, 'blue', 880]] as const) {
      ffmpeg(['-f', 'lavfi', '-i', `color=${name}:size=320x240:rate=30:duration=2`, '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=2`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest', '-y', path])
    }
  })
  afterAll(async () => {
    await Promise.all(results.map(result => result.dispose()))
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('I1: without a range the copy-eligible timeline still stream-copies its full length', async () => {
    const result = await render(twoShots())
    expect(result.mode).toBe('copy')
    expect(Math.abs(probeDuration(result.path) - 4000)).toBeLessThan(80)
  }, 30_000)
  it('I3/F3: a range renders exactly endMs - startMs with the picture of that window from time zero', async () => {
    const result = await render(twoShots(), { startMs: 1500, endMs: 3000 })
    expect(result.mode).toBe('encode')
    expect(Math.abs(result.durationMs - 1500)).toBeLessThan(50)
    expect(Math.abs(probeDuration(result.path) - 1500)).toBeLessThan(50)
    // Output 0.2 s is timeline 1.7 s (red); output 1.0 s is timeline 2.5 s (blue)
    const early = color(result.path, 0.2)
    const late = color(result.path, 1.0)
    expect(early.r).toBeGreaterThan(150)
    expect(early.b).toBeLessThan(80)
    expect(late.b).toBeGreaterThan(150)
    expect(late.r).toBeLessThan(80)
  }, 30_000)
  it('F3: a range across a crossfade keeps the transition and the exact length', async () => {
    const d: TimelineDoc = { version: 1, tracks: [track([clip('one'), clip('two', { startMs: 1000, transitionIn: { kind: 'crossfade', durationMs: 1000 } })])] }
    const result = await render(d, { startMs: 500, endMs: 2500 })
    expect(Math.abs(probeDuration(result.path) - 2000)).toBeLessThan(50)
    // Output 1.0 s is timeline 1.5 s, the middle of the crossfade: red and blue mixed
    const middle = color(result.path, 1.0)
    expect(middle.r).toBeGreaterThan(60)
    expect(middle.b).toBeGreaterThan(60)
  }, 30_000)
  it.skipIf(!captionsAvailable)('F3: burned-in captions follow the shifted clock', async () => {
    const fonts: CaptionFonts = new Map(BUILTIN_FONTS.map((id, index) => [`builtin:${id}`, { path: fontFiles[index]!, family: readAssFontFamily(readFileSync(fontFiles[index]!)) }]))
    const d: TimelineDoc = { ...twoShots(), textTracks: [{ id: 'text', hidden: false, clips: [text({ startMs: 2500, durationMs: 500, text: 'HELLO', style: { preset: 'title', color: '#FFFFFF', sizePct: 20 } })] }] }
    const result = await render(d, { startMs: 1500, endMs: 3500 }, fonts)
    expect(Math.abs(probeDuration(result.path) - 2000)).toBeLessThan(50)
    const whiteness = (seconds: number) => {
      const pixels = ffmpeg(['-ss', String(seconds), '-i', result.path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'])
      return pixels.filter(value => value > 200).length
    }
    // Timeline 2.5–3.0 s maps to output 1.0–1.5 s; outside it only the plain blue picture shows
    expect(whiteness(0.7)).toBe(0)
    expect(whiteness(1.25)).toBeGreaterThan(100)
    expect(whiteness(1.75)).toBe(0)
  }, 30_000)
  const videoPackets = (path: string) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', path], { encoding: 'utf8', windowsHide: true }).trim())
  it('F3: a sub-frame window between frame times still renders a picture', async () => {
    const result = await render(twoShots(), { startMs: 67, endMs: 100 })
    expect(videoPackets(result.path)).toBeGreaterThanOrEqual(1)
    expect(color(result.path, 0).r).toBeGreaterThan(150)
  }, 30_000)
  it.each(['dip', 'crossfade'] as const)('F3: short windows inside a %s transition keep their picture', async kind => {
    const d: TimelineDoc = { version: 1, tracks: [track([clip('one'), clip('two', { startMs: 1000, transitionIn: { kind, durationMs: 1000 } })])] }
    for (const range of [{ startMs: 1467, endMs: 1500 }, { startMs: 1501, endMs: 1502 }]) {
      const result = await render(d, range)
      expect(videoPackets(result.path)).toBeGreaterThanOrEqual(1)
    }
  }, 60_000)
  it('F3: an overlay-only timeline on a black base keeps a frame for a sub-frame window', async () => {
    const overlayOnly: TimelineDoc = { version: 1, output: { width: 320, height: 240, fps: 30 }, tracks: [track([clip('one', { overlay: { x: 0.5, y: 0.5, width: 0.5, opacity: 1 } })], { id: 'over', kind: 'overlay' })] }
    const result = await render(overlayOnly, { startMs: 67, endMs: 100 })
    expect(videoPackets(result.path)).toBeGreaterThanOrEqual(1)
    expect(color(result.path, 0).r).toBeGreaterThan(20)
  }, 30_000)
  it.skipIf(!captionsAvailable)('F3: a text-only timeline keeps a frame for a sub-frame window', async () => {
    const fonts: CaptionFonts = new Map(BUILTIN_FONTS.map((id, index) => [`builtin:${id}`, { path: fontFiles[index]!, family: readAssFontFamily(readFileSync(fontFiles[index]!)) }]))
    const textOnly: TimelineDoc = { version: 1, output: { width: 320, height: 240, fps: 30 }, tracks: [], textTracks: [{ id: 'text', hidden: false, clips: [text({ startMs: 0, durationMs: 1000 })] }] }
    const result = await render(textOnly, { startMs: 67, endMs: 100 }, fonts)
    expect(videoPackets(result.path)).toBeGreaterThanOrEqual(1)
  }, 30_000)
  it.skipIf(!captionsAvailable)('F3: a window starting inside a caption fade-out starts at the alpha already reached', async () => {
    const fonts: CaptionFonts = new Map(BUILTIN_FONTS.map((id, index) => [`builtin:${id}`, { path: fontFiles[index]!, family: readAssFontFamily(readFileSync(fontFiles[index]!)) }]))
    const d: TimelineDoc = { ...twoShots(), textTracks: [{ id: 'text', hidden: false, clips: [text({ startMs: 0, durationMs: 2000, fadeOutMs: 400, text: 'HELLO', style: { preset: 'title', color: '#FFFFFF', sizePct: 20 } })] }] }
    const full = await render(d, undefined, fonts)
    const cut = await render(d, { startMs: 1800, endMs: 3000 }, fonts)
    // Text is white over red, so the summed green channel of a full-size frame measures caption opacity
    const green = (path: string, seconds: number) => ffmpeg(['-ss', String(seconds), '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
      .reduce((total, value, index) => index % 3 === 1 ? total + value : total, 0)
    const opaque = green(full.path, 1.0)
    const halfway = green(full.path, 1.8)
    const start = green(cut.path, 0)
    // Halfway through the 400 ms fade-out the text is about half transparent, and the cut starts right there
    expect(halfway / opaque).toBeGreaterThan(0.3)
    expect(halfway / opaque).toBeLessThan(0.7)
    expect(Math.abs(start - halfway) / opaque).toBeLessThan(0.08)
  }, 60_000)
  it('F1: refuses a window past the end before running ffmpeg', async () => {
    await expect(render(twoShots(), { startMs: 3500, endMs: 4500 })).rejects.toThrow(reason('timeline.range_outside'))
  })
})
