import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BUILTIN_FONTS, type TextClip, type TimelineClip, type TimelineDoc, type TimelineTrack } from '@vis/protocol'
import type { CaptionFonts } from './timeline-captions'
import { planTimelineInspect, planTimelineRender, prepareTimelineRender, stageTimelinePlan, type ProbedStreams, type TimelineInspectSink, type TimelinePlan, type TimelineSource } from './timeline-render'
import type { VideoEncoder } from './video-encoder'

// RFC 0058 1.1: inspection compiles the export graph, so the export plans themselves must not move.

const encoder: VideoEncoder = { name: 'libx264', args: ['-preset', 'ultrafast', '-crf', '23'], hardware: false }
const hardware: VideoEncoder = { name: 'h264_vaapi', args: ['-qp', '24'], inputArgs: ['-vaapi_device', '/dev/dri/renderD128'], filter: 'format=nv12,hwupload', hardware: true }
const root = resolve('inspect sources')
const streams: ProbedStreams = {
  video: { codec: 'h264', width: 320, height: 240, pixelFormat: 'yuv420p', frameRate: '30/1', timeBase: '1/15360' },
  audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
}
type Source = TimelineSource & ProbedStreams
const source = (name: string, overrides: Partial<Source> = {}): Source => ({ kind: 'video', path: resolve(root, `${name}.mp4`), durationMs: 2000, ...structuredClone(streams), ...overrides })
const sources = new Map<string, Source>([
  ['one', source('one')],
  ['two', source('two')],
  ['music', { kind: 'audio', path: resolve(root, 'music.mp4'), durationMs: 6000, audio: { ...streams.audio! } }],
  ['card', { kind: 'image', path: resolve(root, 'card.png'), video: { ...streams.video!, codec: 'png', frameRate: '25/1' } }],
])
const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `clip-${id}`, source: { nodeId: `node-${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack => ({ id: 'main', kind: 'video', muted: false, volume: 1, clips, ...overrides })
const text = (overrides: Partial<TextClip> = {}): TextClip => ({ id: 'caption', startMs: 1000, durationMs: 1500, text: 'TITLE A', style: { preset: 'subtitle' }, fadeInMs: 200, fadeOutMs: 200, ...overrides })
const fonts: CaptionFonts = new Map(BUILTIN_FONTS.map(id => [`builtin:${id}`, { path: `/fonts/${id}.ttf`, family: id }]))
const twoShots = (): TimelineDoc => ({ version: 1, tracks: [track([clip('one'), clip('two', { startMs: 2000 })])] })
const music = (): TimelineTrack => track([clip('music', { outMs: 4000, fadeOutMs: 500 })], { id: 'music', kind: 'audio', volume: 0.5, ducking: { enabled: true } })
const overlay = (): TimelineTrack => track([clip('card', { startMs: 500, outMs: 1500, overlay: { x: 0.25, y: 0.25, width: 0.4, opacity: 0.8 } })], { id: 'overlay', kind: 'overlay' })
const captions = (doc: TimelineDoc): TimelineDoc => ({ ...doc, textTracks: [{ id: 'subtitles', hidden: false, clips: [text()] }] })

/** Absolute fixture paths differ per checkout; everything else is compared byte for byte. */
function portable(plan: TimelinePlan) {
  const json = JSON.stringify({ ...plan, cwd: '<cwd>' })
  return JSON.parse(json.split(JSON.stringify(root).slice(1, -1)).join('<root>').split(root.replaceAll('\\', '/')).join('<root>'))
}

describe('normal export plans stay unchanged', () => {
  const cases: [string, TimelineDoc, Parameters<typeof planTimelineRender>[2]][] = [
    ['stream copy of a default whole export', twoShots(), { encoder }],
    ['encode with gain', { version: 1, tracks: [track([clip('one', { volume: 0.8 })])] }, { encoder }],
    ['forced encode-only', twoShots(), { encoder, plan: 'encode-only' }],
    ['high quality', twoShots(), { encoder, quality: 'high' }],
    ['audio only', { version: 1, tracks: [...twoShots().tracks, music()] }, { encoder, audioOnly: true }],
    ['partial range', twoShots(), { encoder, range: { startMs: 500, endMs: 3100 } }],
    ['captions, whole', captions(twoShots()), { encoder, fonts }],
    ['captions, partial range', captions(twoShots()), { encoder, fonts, range: { startMs: 1100, endMs: 2900 } }],
    ['transition, overlay, ducked music and loudness target', { version: 1, loudnessTargetLufs: -16, tracks: [track([clip('one'), clip('two', { startMs: 1500, transitionIn: { kind: 'crossfade', durationMs: 500 } })]), overlay(), music()] }, { encoder }],
    ['overlay and text on the black base', captions({ version: 1, tracks: [overlay()] }), { encoder, fonts }],
    ['hardware encoder input arguments and filter', captions(twoShots()), { encoder: hardware, fonts, quality: 'draft' }],
  ]
  for (const [name, doc, opts] of cases) {
    it(name, () => {
      expect(portable(planTimelineRender(doc, sources, opts))).toMatchSnapshot()
    })
  }
})

const graphOf = (plan: { files: { name: string; content: string }[] }) => plan.files.find(file => file.name === 'filter.txt')!.content
const assOf = (plan: { files: { name: string; content: string }[] }) => plan.files.find(file => file.name === 'captions.ass')?.content
const reason = (r: string) => expect.objectContaining({ code: 'invalid_params', details: expect.objectContaining({ reason: r }) })
const frames = (doc: TimelineDoc, list: number[], extra: { sources?: Map<string, Source>; maxSide?: number } = {}) =>
  planTimelineInspect(doc, extra.sources ?? sources, { fonts, sink: { kind: 'frames', frames: list, maxSide: extra.maxSide ?? 960 } })

describe('inspection plans', () => {
  it('selects frames from the full-clock composite: never copy, no audio, no encoder filter', () => {
    const doc = captions(twoShots())
    const plan = frames(doc, [45, 15, 15])
    expect(plan).toMatchObject({ output: 'frames', width: 320, height: 240, fps: 30, frameRate: '30/1', durationMs: 4000 })
    expect(plan.tailFrom).toBeUndefined()
    const graph = graphOf(plan)
    expect(graph).toContain(`ass=captions.ass:fontsdir=fonts,settb=1/30,setpts=N,trim=end_frame=46,select='eq(n\\,15)+eq(n\\,45)',scale=w='min(iw\\,960)':h='min(ih\\,960)':force_original_aspect_ratio=decrease[frames]`)
    expect(graph).not.toMatch(/amix|\[audio\]|\[i\d+a\d+\]|setpts=PTS-STARTPTS\[frames\]/)
    expect(plan.args).toEqual(['-i', 'one.mp4', '-i', 'two.mp4', '-/filter_complex', 'filter.txt', '-map', '[frames]', '-an', '-fps_mode', 'passthrough', '-q:v', '3', '-f', 'image2', '-frame_pts', 'true'])
    // The copy-eligible export of the same document takes stream copy; inspection must not.
    expect(planTimelineRender(twoShots(), sources, { encoder }).mode).toBe('copy')
    expect(graphOf(frames(twoShots(), [0]))).toContain('concat=n=2')
    // Captions are compiled on the full timeline clock: the same script as a whole export, not a window's.
    expect(assOf(plan)).toBe(assOf(planTimelineRender(doc, sources, { encoder, fonts })))
    expect(assOf(plan)).not.toBe(assOf(planTimelineRender(doc, sources, { encoder, fonts, range: { startMs: 1500, endMs: 4000 } })))
  })

  it('indexes fractional rates with their exact time base', () => {
    const ntsc = new Map([...sources, ['one', source('one', { video: { ...streams.video!, frameRate: '30000/1001' } })], ['two', source('two', { video: { ...streams.video!, frameRate: '30000/1001' } })]])
    const plan = frames(twoShots(), [10], { sources: ntsc })
    expect(plan.frameRate).toBe('30000/1001')
    expect(graphOf(plan)).toContain('settb=1001/30000,setpts=N,trim=end_frame=11,')
    expect(frames({ ...twoShots(), output: { width: 640, height: 360, fps: 24 } }, [10], { sources: ntsc }).frameRate).toBe('24')
  })

  it('writes the whole last second when a frame lies near the end', () => {
    // 4000 ms at 30 fps is 120 frames; frame 100 is within the last second, frame 80 is not.
    const plan = frames(twoShots(), [10, 100])
    expect(plan.tailFrom).toBe(70)
    expect(graphOf(plan)).toContain(`trim=end_frame=101,select='eq(n\\,10)+gte(n\\,70)'`)
    expect(frames(twoShots(), [10, 80]).tailFrom).toBeUndefined()
  })

  it('refuses inspections that cannot produce frames', () => {
    const audioOnly: TimelineDoc = { version: 1, tracks: [music()] }
    expect(() => frames(audioOnly, [0])).toThrow(reason('timeline.no_picture'))
    expect(() => frames(twoShots(), [120])).toThrow(reason('timeline.range_outside'))
    expect(() => frames(twoShots(), [-1])).toThrow(reason('timeline.range_outside'))
    expect(() => frames(twoShots(), [])).toThrow(reason('timeline.inspect_frames'))
    expect(() => frames(twoShots(), Array.from({ length: 65 }, (_, i) => i))).toThrow(reason('timeline.inspect_frames'))
    expect(() => frames(twoShots(), [0], { maxSide: 1 })).toThrow(reason('timeline.inspect_frames'))
  })

  it('frames a text-only timeline on the black base', () => {
    const plan = frames(captions({ version: 1, tracks: [] }), [30])
    expect(plan).toMatchObject({ width: 1920, height: 1080, fps: 30, frameRate: '30' })
    expect(graphOf(plan)).toMatch(/^color=c=black:s=1920x1080:r=30,trim=duration=2\.500,.*,settb=1\/30,setpts=N,/m)
  })

  it('stages a plan for a launcher that may write outside the staging directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-stage-'))
    try {
      const spawn = (() => { throw new Error('staging never launches') }) as never
      const plan = frames(twoShots(), [0])
      const staged = await stageTimelinePlan(plan, dir, { sourcePaths: [resolve(root, 'one.mp4')], spawn, timeoutMs: 1000, maxOutputBytes: 1024 })
      expect(staged.launch?.access.outputDir).toBe(dir)
      expect(staged.args.slice(0, 6)).toEqual(['-i', resolve(root, 'one.mp4'), '-i', resolve(root, 'two.mp4'), '-/filter_complex', join(dir, 'filter.txt')])
      const elsewhere = join(dir, 'frames')
      expect((await stageTimelinePlan(plan, dir, { sourcePaths: [], spawn, timeoutMs: 1000, maxOutputBytes: 1024, outputDir: elsewhere })).launch?.access.outputDir).toBe(elsewhere)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('measures the audio-only export mix beside a PCM output', () => {
    const doc: TimelineDoc = { version: 1, loudnessTargetLufs: -16, tracks: [...twoShots().tracks, music()] }
    const meter = '[audio]asplit=2[pcm][meter];\n[meter]asetnsamples=n=4800:p=0,ebur128=peak=true:metadata=1,ametadata=mode=print,anullsink\n'
    const whole = planTimelineInspect(doc, sources, { sink: { kind: 'mix' } })
    expect(whole).toMatchObject({ output: 'pcm', durationMs: 4000 })
    expect(whole.width).toBeUndefined()
    // The same graph as an audio-only export up to [audio], then a meter branch that ends in a sink.
    expect(graphOf(whole)).toBe(`${graphOf(planTimelineRender(doc, sources, { encoder, audioOnly: true })).trimEnd()};\n${meter}`)
    expect(whole.args.slice(-15)).toEqual(['-/filter_complex', 'filter.txt', '-map', '[pcm]', '-vn', '-c:a', 'pcm_f32le', '-ar', '48000', '-ac', '2', '-t', '4.000', '-f', 'f32le'].slice(-15))
    const range = { startMs: 1000, endMs: 2500 }
    const window = planTimelineInspect(doc, sources, { sink: { kind: 'mix', range } })
    expect(window.durationMs).toBe(1500)
    expect(graphOf(window)).toBe(`${graphOf(planTimelineRender(doc, sources, { encoder, audioOnly: true, range })).trimEnd()};\n${meter}`)
    expect(window.args).toContain('1.500')
  })
})

const ffmpegAvailable = (() => {
  try { return execFileSync('ffmpeg', ['-hide_banner', '-version']).length > 0 } catch { return false }
})()

describe.skipIf(!ffmpegAvailable)('inspection with real ffmpeg', () => {
  let dir: string
  const media = (name: string, args: string[]) => {
    const path = join(dir, name)
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args, path])
    return path
  }
  // Each frame's luma encodes its own index, so a picture proves which frame it is.
  const indexed = (name: string, rate: string) => media(name, ['-f', 'lavfi', '-i', `color=c=black:s=64x64:r=${rate},format=gray,geq=lum='16+N*6'`, '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', '-q:v', '1'])
  const luma = (path: string) => execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', path, '-vf', 'scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])[0]!
  const files = (work: string) => readdirSync(work).filter(name => name.endsWith('.jpg')).map(name => Number(name.slice(0, -4))).sort((a, b) => a - b)

  async function run(doc: TimelineDoc, local: Map<string, TimelineSource>, sink: TimelineInspectSink, output: string, logLevel = 'error') {
    const { parsed, probed, paths } = await prepareTimelineRender(doc, local, { audioOnly: sink.kind === 'mix', signal: new AbortController().signal })
    const plan = planTimelineInspect(parsed.data, probed, { sink })
    const work = mkdtempSync(join(dir, 'run-'))
    const { args, cwd } = await stageTimelinePlan(plan, work, { sourcePaths: paths, timeoutMs: 60_000, maxOutputBytes: 2 ** 31 })
    const result = spawnSync('ffmpeg', ['-hide_banner', '-v', logLevel, '-nostdin', ...args, output === 'pipe:1' ? output : join(work, output)], { ...(cwd ? { cwd } : {}), maxBuffer: 64 * 1024 ** 2 })
    expect(result.status, result.stderr.toString()).toBe(0)
    return { plan, work, stdout: result.stdout, stderr: result.stderr.toString() }
  }

  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'vis-inspect-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('names frames 0, 15 and 29 by their real index', async () => {
    const local = new Map([['one', { kind: 'video' as const, path: indexed('thirty.mp4', '30'), durationMs: 1000 }]])
    const { work } = await run({ version: 1, tracks: [track([clip('one', { outMs: 1000 })])] }, local, { kind: 'frames', frames: [29, 0, 15], maxSide: 960 }, '%d.jpg')
    expect(files(work)).toEqual(expect.arrayContaining([0, 15, 29]))
    const [a, b, c] = [0, 15, 29].map(index => luma(join(work, `${index}.jpg`)))
    expect(b! - a!).toBeGreaterThan(60)
    expect(c! - b!).toBeGreaterThan(60)
  })

  it('names frames by index at a fractional rate, bounded in size', async () => {
    const local = new Map([['one', { kind: 'video' as const, path: indexed('ntsc.mp4', '30000/1001'), durationMs: 1000 }]])
    const doc: TimelineDoc = { version: 1, tracks: [track([clip('one', { outMs: 1000 }), clip('one', { id: 'two', startMs: 1000, outMs: 1000 }), clip('one', { id: 'three', startMs: 2000, outMs: 1000 })])] }
    const { plan, work } = await run(doc, local, { kind: 'frames', frames: [3, 20], maxSide: 32 }, '%d.jpg')
    expect(plan.frameRate).toBe('30000/1001')
    expect(plan.tailFrom).toBeUndefined()
    expect(files(work)).toEqual([3, 20])
    expect(luma(join(work, '20.jpg')) - luma(join(work, '3.jpg'))).toBeGreaterThan(60)
    expect(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', join(work, '3.jpg')]).toString().trim()).toBe('32,32')
  })

  it('writes the frames that exist when a short black base ends early', async () => {
    const local = new Map([['one', { kind: 'video' as const, path: indexed('short.mp4', '30'), durationMs: 1000 }]])
    const doc: TimelineDoc = { version: 1, tracks: [track([clip('one', { outMs: 210, overlay: { x: 0.5, y: 0.5, width: 0.5, opacity: 1 } })], { id: 'overlay', kind: 'overlay' })] }
    const { plan, work } = await run(doc, local, { kind: 'frames', frames: [6], maxSide: 960 }, '%d.jpg')
    expect(plan.tailFrom).toBe(0)
    const written = files(work)
    // Whatever the program's last frame is, it is on disk, and nothing past the request is.
    expect(written[0]).toBe(0)
    expect(written.at(-1)!).toBeLessThanOrEqual(6)
    expect(written.at(-1)!).toBeGreaterThanOrEqual(5)
  })

  it('streams the mix as PCM and logs the loudness meter', async () => {
    const path = media('tone.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2', '-ac', '2', '-c:a', 'aac'])
    const local = new Map([['tone', { kind: 'audio' as const, path, durationMs: 2000 }]])
    const doc: TimelineDoc = { version: 1, tracks: [track([clip('tone')], { id: 'tone', kind: 'audio' })] }
    const { stdout, stderr } = await run(doc, local, { kind: 'mix' }, 'pipe:1', 'info')
    expect(stdout.length).toBe(2 * 48000 * 2 * 4)
    const samples = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length))
    expect(Math.max(...samples.subarray(48000, 50000))).toBeGreaterThan(0.05)
    for (const key of ['lavfi.r128.M=', 'lavfi.r128.S=', 'lavfi.r128.I=', 'lavfi.r128.LRA=', 'lavfi.r128.true_peaks_ch0=', 'lavfi.r128.true_peaks_ch1=']) expect(stderr).toContain(key)
    expect(stderr).toMatch(/Integrated loudness:\s+I:\s+-?\d/)
  })
})
