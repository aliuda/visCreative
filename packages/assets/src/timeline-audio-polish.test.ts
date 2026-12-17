import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TimelineDoc as TimelineDocSchema, type TimelineClip, type TimelineDoc, type TimelineTrack } from '@vis/protocol'
import { planTimelineRender, renderTimeline, type ProbedStreams, type RenderedTimeline, type TimelineRenderOptions, type TimelineSource } from './timeline-render'
import { audioPolishActive, planAudioMix } from './timeline-audio-polish'
import type { VideoEncoder } from './video-encoder'
import { detectVideoEncoder, SOFTWARE_FIRST_H264_ENCODERS } from './encoders'

const encoder: VideoEncoder = { name: 'libx264', args: ['-preset', 'ultrafast', '-crf', '23'], hardware: false }
const streams: ProbedStreams = {
  video: { codec: 'h264', width: 320, height: 240, pixelFormat: 'yuv420p', frameRate: '30/1', timeBase: '1/15360' },
  audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
}
type Source = TimelineSource & ProbedStreams
const video = (name: string, overrides: Partial<Source> = {}): Source => ({ kind: 'video', path: resolve('timeline sources', `${name}.mp4`), durationMs: 4000, ...structuredClone(streams), ...overrides })
const silentVideo = (): Source => {
  const { audio: _sound, ...rest } = video('mute')
  return rest
}
const audio = (name: string): Source => ({ kind: 'audio', path: resolve('timeline sources', `${name}.wav`), durationMs: 4000, audio: streams.audio! })
const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `clip-${id}`, source: { nodeId: `node-${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 4000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (id: string, kind: TimelineTrack['kind'], clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack => ({ id, kind, muted: false, volume: 1, clips, ...overrides })
const sources = new Map<string, Source>([['speech', video('speech')], ['mute', silentVideo()], ['bgm', audio('bgm')], ['sfx', audio('sfx')], ['card', { kind: 'image', path: resolve('card.png'), video: { ...streams.video!, codec: 'png' } }]])
const graph = (doc: TimelineDoc) => planTimelineRender(doc, sources, { encoder }).files[0]!.content
const duck = (amountDb?: number) => ({ enabled: true, ...(amountDb === undefined ? {} : { amountDb }) })

describe('Audio polish contract (Pack C)', () => {
  it('accepts ducking only on audio tracks and loudness only inside the supported range', () => {
    const base: TimelineDoc = { version: 1, tracks: [track('v', 'video', []), track('a', 'audio', [], { ducking: duck(12) })], loudnessTargetLufs: -14 }
    expect(TimelineDocSchema.safeParse(base).success).toBe(true)
    expect(TimelineDocSchema.safeParse({ ...base, tracks: [track('v', 'video', [], { ducking: duck() })] }).success).toBe(false)
    expect(TimelineDocSchema.safeParse({ ...base, tracks: [track('a', 'audio', [], { ducking: { enabled: true, amountDb: 30 } })] }).success).toBe(false)
    expect(TimelineDocSchema.safeParse({ ...base, tracks: [track('a', 'audio', [], { ducking: { enabled: true, extra: 1 } as never })] }).success).toBe(false)
    expect(TimelineDocSchema.safeParse({ ...base, loudnessTargetLufs: -40 }).success).toBe(false)
    expect(TimelineDocSchema.safeParse({ ...base, loudnessTargetLufs: -4 }).success).toBe(false)
  })
})

describe('Audio polish render planning (Pack C)', () => {
  it('keeps the plain mix byte for byte without ducking or loudness, including a disabled ducking entry', () => {
    const plain: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('speech')]), track('a', 'audio', [clip('bgm')])] }
    const disabled: TimelineDoc = { ...plain, tracks: [plain.tracks[0]!, { ...plain.tracks[1]!, ducking: { enabled: false, amountDb: 18 } }] }
    expect(graph(disabled)).toBe(graph(plain))
    expect(graph(plain)).toContain('[silence][a0][a1]amix=inputs=3:normalize=0,alimiter=level=0:latency=1,apad,atrim=duration=4.000[audio]')
    expect(graph(plain)).not.toMatch(/sidechaincompress|loudnorm/)
  })

  it('keys each ducked track from the foreground bus and blends to the chosen depth', () => {
    const doc: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('speech')]), track('music', 'audio', [clip('bgm')], { ducking: duck(12) }), track('fx', 'audio', [clip('sfx')])] }
    const lines = graph(doc).trim().split(';\n')
    // Foreground: main video sound plus the un-ducked effects track
    expect(lines).toContain('[silence][a0][a2]amix=inputs=3:normalize=0,asplit=2[fgmix][duckkey]')
    // Gated at -50 dBFS, raised and capped so quiet and loud speech key alike
    expect(lines).toContain('[duckkey]agate=threshold=0.003:ratio=9000:range=0:attack=5:release=100:knee=1,volume=30dB,asoftclip=type=hard:threshold=0.1,asplit=1[duckkey0]')
    expect(lines).toContain('[a1]apad,atrim=duration=4.000,asplit=2[bgm0dry][bgm0in]')
    expect(lines).toContain('[bgm0in][duckkey0]sidechaincompress=threshold=0.001:ratio=20:attack=20:release=300:knee=1[bgm0wet]')
    expect(lines).toContain('[bgm0dry]volume=0.251189[bgm0d]')
    expect(lines).toContain('[bgm0wet]volume=0.748811[bgm0w]')
    expect(lines.at(-1)).toBe('[fgmix][ducked0]amix=inputs=2:normalize=0,alimiter=level=0:latency=1,apad,atrim=duration=4.000[audio]')
  })

  it('ducks several tracks with their own depths and merges clips of one track into one bus', () => {
    const doc: TimelineDoc = { version: 1, tracks: [
      track('v', 'video', [clip('speech')]),
      track('music', 'audio', [clip('bgm', { outMs: 2000 }), clip('bgm2', { source: { nodeId: 'n', assetVersionId: 'bgm' }, startMs: 2000, inMs: 2000 })], { ducking: duck() }),
      track('room', 'audio', [clip('sfx')], { ducking: duck(6) }),
    ] }
    const text = graph(doc)
    expect(text).toContain('asplit=2[fgmix][duckkey]')
    expect(text).toContain('asoftclip=type=hard:threshold=0.1,asplit=2[duckkey0][duckkey1]')
    expect(text).toContain('[a1][a2]amix=inputs=2:normalize=0,apad,atrim=duration=4.000,asplit=2[bgm0dry][bgm0in]')
    // Omitted depth is the 12 dB default
    expect(text).toContain('[bgm0dry]volume=0.251189[bgm0d]')
    expect(text).toContain('[bgm1dry]volume=0.501187[bgm1d]')
    expect(text).toContain('[fgmix][ducked0][ducked1]amix=inputs=3')
  })

  it.each([
    ['no foreground track', [track('music', 'audio', [clip('bgm')], { ducking: duck() })]],
    ['a muted main track', [track('v', 'video', [clip('speech')], { muted: true }), track('music', 'audio', [clip('bgm')], { ducking: duck() })]],
    ['silent clips on the main track', [track('v', 'video', [clip('speech', { volume: 0 })]), track('music', 'audio', [clip('bgm')], { ducking: duck() })]],
    ['main video without an audio stream', [track('v', 'video', [clip('mute')]), track('music', 'audio', [clip('bgm')], { ducking: duck() })]],
    ['an image-only main track', [track('v', 'video', [clip('card', { outMs: 4000 })]), track('music', 'audio', [clip('bgm')], { ducking: duck() })]],
    ['a muted foreground audio track', [track('fx', 'audio', [clip('sfx')], { muted: true }), track('music', 'audio', [clip('bgm')], { ducking: duck() })]],
  ] as const)('bypasses the sidechain with %s (F1)', (_name, tracks) => {
    const text = graph({ version: 1, tracks: [...tracks] })
    expect(text).not.toContain('sidechaincompress')
    expect(text).toMatch(/\[silence\]\[a\d\]amix=inputs=2:normalize=0,alimiter/)
  })

  it('normalizes loudness after the limiter on whole blocks, resamples to 48 kHz and trims back, for video and audio-only exports', () => {
    const withVideo = graph({ version: 1, tracks: [track('v', 'video', [clip('speech', { outMs: 3333 })])], loudnessTargetLufs: -16 })
    // 3333 ms is padded to the next 100 ms block before loudnorm and trimmed back to the timeline afterwards
    expect(withVideo).toContain('alimiter=level=0:latency=1,apad=whole_dur=3.400,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad,atrim=duration=3.333[audio]')
    const audioOnly = planTimelineRender({ version: 1, tracks: [track('a', 'audio', [clip('bgm')])], loudnessTargetLufs: -14 }, sources, { encoder })
    expect(audioOnly.output).toBe('audio')
    expect(audioOnly.files[0]!.content).toContain('loudnorm=I=-14:TP=-1.5:LRA=11')
  })

  it('never stream-copies when ducking or loudness is set', () => {
    const plain: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('speech')])] }
    const copySources = new Map([['speech', video('speech', { durationMs: 4000, probedDurationMs: 4000 })]])
    expect(planTimelineRender(plain, copySources, { encoder }).mode).toBe('copy')
    expect(planTimelineRender({ ...plain, loudnessTargetLufs: -14 }, copySources, { encoder }).mode).toBe('encode')
    expect(planTimelineRender({ ...plain, tracks: [...plain.tracks, track('a', 'audio', [], { ducking: duck() })] }, copySources, { encoder }).mode).toBe('encode')
    expect(audioPolishActive(plain)).toBe(false)
  })

  it('cuts an In/Out window after ducking and loudness ran on the full timeline (issue #35)', () => {
    const base: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('speech')]), track('music', 'audio', [clip('bgm')], { ducking: duck(12) })], loudnessTargetLufs: -16 }
    const range = { startMs: 1000, endMs: 3000 }
    const lines = planTimelineRender(base, sources, { encoder, range }).files[0]!.content.trim().split(';\n')
    // Bed, key and music bus keep the full 4 s clock, so the excerpt hears the same ducking as the full export
    expect(lines).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=4.000[silence]')
    expect(lines).toContain('[a1]apad,atrim=duration=4.000,asplit=2[bgm0dry][bgm0in]')
    // loudnorm measures the whole programme, then only the window is kept and restarted at zero
    expect(lines.at(-1)).toBe('[fgmix][ducked0]amix=inputs=2:normalize=0,alimiter=level=0:latency=1,apad=whole_dur=4.000,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad,atrim=start=1.000:end=3.000,asetpts=PTS-STARTPTS[audio]')
    expect(lines.find(line => line.endsWith('[video]'))).toContain(',trim=start=0.983333:end=2.983333,setpts=PTS-STARTPTS')
    // A full-span range is the whole timeline: the same plan as no range
    expect(planTimelineRender(base, sources, { encoder, range: { startMs: 0, endMs: 4000 } }).files[0]!.content).toBe(graph(base))
    expect(graph(base)).toContain('aresample=48000,apad,atrim=duration=4.000[audio]')
  })

  it('plans audio only with quality, range, ducking and loudness as the same bus without picture', () => {
    const doc: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('speech')]), track('m', 'audio', [clip('bgm')], { ducking: duck(12) })], loudnessTargetLufs: -16 }
    const range = { startMs: 1000, endMs: 3000 }
    const video = planTimelineRender(doc, sources, { encoder, range })
    const audio = planTimelineRender(doc, sources, { encoder, range, audioOnly: true, quality: 'high' })
    expect(audio).toMatchObject({ mode: 'encode', output: 'audio', ext: 'm4a', durationMs: 2000 })
    expect(audio.args).toContain('-vn')
    expect(audio.args).not.toContain('-c:v')
    const lines = audio.files[0]!.content.trim().split(';\n')
    expect(lines.some(line => line.includes('[video]') || /\[\d+:v:0\]/.test(line))).toBe(false)
    // Every audio line of the video export, sidechain and loudnorm included, is in the audio-only plan unchanged
    const audioLines = (text: string) => text.trim().split(';\n').filter(line => !line.includes('v:0') && !/\[v\d+\]|\[video\]|\[fold/.test(line))
    expect(audioLines(audio.files[0]!.content)).toEqual(audioLines(video.files[0]!.content))
    expect(lines.some(line => line.includes('sidechaincompress'))).toBe(true)
    expect(lines.at(-1)).toContain('loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad,atrim=start=1.000:end=3.000,asetpts=PTS-STARTPTS[audio]')
  })

  it('keeps the legacy range cut byte for byte without ducking or loudness (issue #35)', () => {
    const plain: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('speech')]), track('a', 'audio', [clip('bgm')])] }
    const text = planTimelineRender(plain, sources, { encoder, range: { startMs: 500, endMs: 1500 } }).files[0]!.content
    expect(text).toContain('[silence][a0][a1]amix=inputs=3:normalize=0,alimiter=level=0:latency=1,apad,atrim=start=0.500:end=1.500,asetpts=PTS-STARTPTS[audio]')
    expect(text).not.toMatch(/sidechaincompress|loudnorm/)
  })

  it('plans a silent bed alone when every stream is gone', () => {
    expect(planAudioMix([], { durationMs: 1000, loudnessTargetLufs: -14 })).toEqual([
      'anullsrc=r=48000:cl=stereo,atrim=duration=1.000[silence]',
      // Under three seconds loudnorm has no measurement window; padding gives it one
      '[silence]amix=inputs=1:normalize=0,alimiter=level=0:latency=1,apad=whole_dur=3.000,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,apad,atrim=duration=1.000[audio]',
    ])
  })
})

const available = (() => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
})()

// Real FFmpeg: speech-like bursts (1 kHz) on the picture track and constant music (220 Hz) on an audio track.
describe.skipIf(!available)('Audio polish real ffmpeg exports (Pack C)', () => {
  let dir: string
  let speech: string
  let bgm: string
  let program: string
  let silence: string
  let quiet: string
  let shortSilence: string
  let tone3333: string
  let red: string
  let blue: string
  let flip10: string
  let flip30: string
  let real: VideoEncoder
  const results: RenderedTimeline[] = []
  const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', ...args], { stdio: 'pipe', windowsHide: true })
  const realSources = () => new Map<string, TimelineSource>([
    ['speech', { kind: 'video', path: speech, durationMs: 6000 }],
    ['bgm', { kind: 'audio', path: bgm, durationMs: 6000 }],
    ['program', { kind: 'audio', path: program, durationMs: 12000 }],
    ['silence', { kind: 'audio', path: silence, durationMs: 6000 }],
    ['quiet', { kind: 'video', path: quiet, durationMs: 6000 }],
    ['short-silence', { kind: 'audio', path: shortSilence, durationMs: 2000 }],
    ['tone3333', { kind: 'audio', path: tone3333, durationMs: 3333 }],
    ['red', { kind: 'video', path: red, durationMs: 2000 }],
    ['blue', { kind: 'video', path: blue, durationMs: 2000 }],
    ['flip10', { kind: 'video', path: flip10, durationMs: 102_000 }],
    ['flip30', { kind: 'video', path: flip30, durationMs: 102_000 }],
  ])
  async function render(doc: TimelineDoc, range?: { startMs: number; endMs: number }, options: TimelineRenderOptions = {}) {
    const result = await renderTimeline(doc, realSources(), { encoder: real, ...(range ? { range } : {}), ...options })
    results.push(result)
    return result
  }
  /** Mean and peak level in dBFS of a time window, after an optional isolating filter. */
  function measure(path: string, fromMs: number, toMs: number, filter = 'anull') {
    const result = spawnStderr(['-hide_banner', '-nostdin', '-i', path, '-vn', '-af', `atrim=start=${fromMs / 1000}:end=${toMs / 1000},${filter},volumedetect`, '-f', 'null', '-'])
    const mean = /mean_volume: (-?[\d.]+|-inf) dB/.exec(result)
    const max = /max_volume: (-?[\d.]+|-inf) dB/.exec(result)
    return { mean: Number(mean?.[1] ?? Number.NEGATIVE_INFINITY), max: max?.[1] === '-inf' ? Number.NEGATIVE_INFINITY : Number(max?.[1]) }
  }
  function integrated(path: string) {
    const result = spawnStderr(['-hide_banner', '-nostdin', '-i', path, '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'])
    const matches = [...result.matchAll(/I:\s+(-?[\d.]+|-inf) LUFS/g)]
    const value = matches.at(-1)?.[1]
    return value === undefined || value === '-inf' ? Number.NEGATIVE_INFINITY : Number(value)
  }
  // Music band: 220 Hz survives twice-applied band-pass filtering while 1 kHz speech is rejected by about 40 dB
  const MUSIC = 'bandpass=f=220:width_type=q:w=3,bandpass=f=220:width_type=q:w=3'

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-audio-polish-'))
    speech = join(dir, 'speech.mp4')
    bgm = join(dir, 'bgm.wav')
    program = join(dir, 'program.wav')
    silence = join(dir, 'silence.wav')
    // Speech on 0–2 s and 4–6 s, a pause between: the music should dip only while someone talks.
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10:duration=6', '-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,4)\\,2)\\,0.5*sin(2*PI*1000*t)\\,0)|if(lt(mod(t\\,4)\\,2)\\,0.5*sin(2*PI*1000*t)\\,0):s=48000:d=6',
      '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-y', speech])
    ffmpeg(['-f', 'lavfi', '-i', 'aevalsrc=0.2*sin(2*PI*220*t)|0.2*sin(2*PI*220*t):s=48000:d=6', '-y', bgm])
    // A quiet, varied programme (pink noise under a tone) far below the targets
    ffmpeg(['-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.02:duration=12:seed=7', '-f', 'lavfi', '-i', 'aevalsrc=0.03*sin(2*PI*330*t)*(0.6+0.4*sin(2*PI*0.5*t)):s=48000:d=12',
      '-filter_complex', '[0:a]aresample=48000[n];[n][1:a]amix=inputs=2:normalize=0,pan=stereo|c0=c0|c1=c0', '-y', program])
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '6', '-y', silence])
    quiet = join(dir, 'quiet.mp4')
    shortSilence = join(dir, 'short-silence.m4a')
    tone3333 = join(dir, 'tone3333.wav')
    red = join(dir, 'red.mp4')
    blue = join(dir, 'blue.mp4')
    // Quiet speech: 1 kHz at -34 dBFS RMS in the same 0–2 s / 4–6 s pattern, with a -60 dBFS noise floor throughout
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10:duration=6', '-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,4)\\,2)\\,0.02818*sin(2*PI*1000*t)\\,0)+0.001*(random(0)-0.5)*2:s=48000:d=6',
      '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-shortest', '-y', quiet])
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '2', '-c:a', 'aac', '-y', shortSilence])
    ffmpeg(['-f', 'lavfi', '-i', 'aevalsrc=0.1*sin(2*PI*440*t)|0.1*sin(2*PI*440*t):s=48000:d=3.333', '-y', tone3333])
    flip10 = join(dir, 'flip10.mp4')
    flip30 = join(dir, 'flip30.mp4')
    // Black for 2 s, then white for 2 s, repeated: every kept piece below shows one colour
    for (const [path, rate] of [[flip10, 10], [flip30, 30]] as const) {
      ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=64x36:r=${rate}:d=102,format=gray,geq=lum='if(lt(mod(T\\,4)\\,2)\\,16\\,235)'`, '-c:v', 'mpeg4', '-q:v', '2', '-y', path])
    }
    for (const [path, color] of [[red, 'red'], [blue, 'blue']] as const) {
      ffmpeg(['-f', 'lavfi', '-i', `color=${color}:size=64x36:rate=30:duration=2`, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', '-shortest', '-y', path])
    }
    real = await detectVideoEncoder({ priority: SOFTWARE_FIRST_H264_ENCODERS })
  }, 60_000)
  afterAll(async () => {
    await Promise.all(results.map(result => result.dispose()))
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  const ducked = (amountDb: number | undefined, foreground = true): TimelineDoc => ({ version: 1, tracks: [
    ...(foreground ? [track('v', 'video', [clip('speech', { outMs: 6000 })])] : []),
    track('music', 'audio', [clip('bgm', { outMs: 6000 })], amountDb === undefined ? {} : { ducking: duck(amountDb) }),
  ] })

  it('lowers the music by the chosen depth while speech plays and restores it in the pause (I3)', async () => {
    const reference = await render(ducked(undefined))
    const plainSpeech = measure(reference.path, 500, 1500, MUSIC).mean
    const plainPause = measure(reference.path, 2500, 3500, MUSIC).mean
    const measured: Record<number, { speech: number; pause: number }> = {}
    for (const amountDb of [6, 12, 18]) {
      const result = await render(ducked(amountDb))
      expect(result.kind).toBe('video')
      measured[amountDb] = { speech: measure(result.path, 500, 1500, MUSIC).mean, pause: measure(result.path, 2500, 3500, MUSIC).mean }
    }
    console.info(`[pack-c] music band dBFS plain speech=${plainSpeech} pause=${plainPause}; ducked ${JSON.stringify(measured)}`)
    for (const amountDb of [6, 12, 18]) {
      const drop = plainSpeech - measured[amountDb]!.speech
      // Within 1.5 dB of the requested depth under speech, and no lasting dip in the pause
      expect(Math.abs(drop - amountDb)).toBeLessThan(1.5)
      expect(Math.abs(plainPause - measured[amountDb]!.pause)).toBeLessThan(1)
    }
    expect(plainSpeech - measured[12]!.speech).toBeGreaterThanOrEqual(6)
  }, 120_000)

  it('mixes ducked music unchanged when nothing can key it (F1)', async () => {
    const plain = await render(ducked(undefined, false))
    const bypass = await render(ducked(12, false))
    expect(bypass.kind).toBe('audio')
    const a = measure(plain.path, 500, 5500)
    const b = measure(bypass.path, 500, 5500)
    console.info(`[pack-c] no-foreground bypass dBFS plain=${a.mean} ducked=${b.mean}`)
    expect(Math.abs(a.mean - b.mean)).toBeLessThan(0.2)
  }, 60_000)

  it.each([-14, -16])('normalizes integrated loudness near %s LUFS (I3)', async target => {
    const doc: TimelineDoc = { version: 1, tracks: [track('a', 'audio', [clip('program', { outMs: 12000 })])], loudnessTargetLufs: target }
    const before = await render({ ...doc, loudnessTargetLufs: undefined } as TimelineDoc)
    const result = await render(doc)
    const measured = integrated(result.path)
    console.info(`[pack-c] loudness source=${integrated(before.path)} LUFS target=${target} measured=${measured} LUFS`)
    expect(Math.abs(measured - target)).toBeLessThanOrEqual(1.5)
    expect(measure(result.path, 0, 12000).max).toBeLessThanOrEqual(-1)
  }, 60_000)

  it('normalizes a ducked video mix and keeps the video track', async () => {
    const result = await render({ ...ducked(12), loudnessTargetLufs: -16 })
    expect(result.kind).toBe('video')
    const measured = integrated(result.path)
    console.info(`[pack-c] ducked video mix at -16 LUFS measured=${measured} LUFS`)
    expect(Math.abs(measured - -16)).toBeLessThanOrEqual(1.5)
  }, 60_000)

  it('exports a completely silent timeline with a loudness target cleanly (F1)', async () => {
    const result = await render({ version: 1, tracks: [track('a', 'audio', [clip('silence', { outMs: 6000 })])], loudnessTargetLufs: -14 })
    const levels = measure(result.path, 0, 6000)
    console.info(`[pack-c] silent timeline at -14 LUFS max=${levels.max} dB integrated=${integrated(result.path)}`)
    expect(result.durationMs).toBeGreaterThan(5900)
    expect(levels.max).toBeLessThan(-80)
  }, 60_000)

  // Review follow-ups (Codex Track 2 on 7766dd8f)
  it('ducks quiet -34 dBFS speech to the full depth and ignores a -60 dBFS noise floor', async () => {
    const doc = (amountDb?: number): TimelineDoc => ({ version: 1, tracks: [
      track('v', 'video', [clip('quiet', { outMs: 6000 })]),
      track('music', 'audio', [clip('bgm', { outMs: 6000 })], amountDb === undefined ? {} : { ducking: duck(amountDb) }),
    ] })
    const plain = await render(doc())
    const result = await render(doc(18))
    const drop = measure(plain.path, 500, 1500, MUSIC).mean - measure(result.path, 500, 1500, MUSIC).mean
    const pause = measure(plain.path, 2500, 3500, MUSIC).mean - measure(result.path, 2500, 3500, MUSIC).mean
    console.info(`[pack-c review] quiet speech: drop=${drop.toFixed(1)} dB pause=${pause.toFixed(1)} dB`)
    expect(Math.abs(drop - 18)).toBeLessThan(1.5)
    expect(Math.abs(pause)).toBeLessThan(1)
  }, 60_000)

  it('normalizes a 2 s silent AAC clip without NaN and keeps a 3333 ms export whole', async () => {
    const silent = await render({ version: 1, tracks: [track('a', 'audio', [clip('short-silence', { outMs: 2000 })])], loudnessTargetLufs: -14 })
    const levels = measure(silent.path, 0, 2000)
    expect(Number.isFinite(levels.max) ? levels.max : -Infinity).toBeLessThan(-80)
    // Before padding, loudnorm fed NaN into the AAC encoder and the export failed; the decoded result has none
    expect(spawnStderr(['-hide_banner', '-nostdin', '-i', silent.path, '-af', 'astats=measure_overall=Number_of_NaNs:measure_perchannel=none', '-f', 'null', '-'])).toMatch(/Number of NaNs: 0/)
    const tone = await render({ version: 1, tracks: [track('a', 'audio', [clip('tone3333', { outMs: 3333 })])], loudnessTargetLufs: -14 })
    // The final 100 ms block still carries the tone; the export is the timeline's length within one AAC frame
    const tail = measure(tone.path, 3250, 3320)
    const samples = Number(/duration_ts=(\d+)/.exec(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration_ts', '-of', 'default=nw=1', tone.path], { encoding: 'utf8' }))![1])
    console.info(`[pack-c review] 3333 ms: tail mean=${tail.mean} dB, samples=${samples} (${(samples / 48).toFixed(1)} ms)`)
    expect(tail.mean).toBeGreaterThan(-40)
    expect(Math.abs(samples / 48 - 3333)).toBeLessThan(22)
  }, 60_000)

  /** Frame indices where the exported picture changes between black and white */
  function lumaChanges(path: string) {
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-vf', 'scale=4:4,format=gray', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 })
    const bright: boolean[] = []
    for (let offset = 0; offset + 16 <= raw.length; offset += 16) bright.push(raw[offset + 5]! > 128)
    return bright.flatMap((value, index) => index && value !== bright[index - 1] ? [index] : [])
  }
  /** Ideal change frames at each piece boundary on the timeline */
  const idealChanges = (clips: TimelineClip[], fps: number) => clips.slice(1).map(c => c.startMs * fps / 1000)

  it('keeps 10 fps sources on the 30 fps frame grid across 50 cuts of 1090 ms (round 2, per-clip pad)', async () => {
    // Kept ranges of 1090 ms starting at 1, 2001, 4001 ms... alternate black and white, as silence removal produced
    const clips: TimelineClip[] = []
    for (let i = 0; i < 51; i++) clips.push(clip('flip10', { id: `k${i}`, startMs: i * 1090, inMs: 1 + i * 2000, outMs: 1091 + i * 2000 }))
    const result = await render({ version: 1, output: { width: 64, height: 64, fps: 30 }, tracks: [track('v', 'video', clips)] })
    const changes = lumaChanges(result.path)
    const ideal = idealChanges(clips, 30)
    const worst = Math.max(...changes.map((frame, i) => Math.abs(frame - ideal[i]!)))
    console.info(`[pack-c round2] 10→30 fps: ${changes.length} changes, last ${changes.at(-1)} (ideal ${ideal.at(-1)}), worst ${worst.toFixed(2)} frames`)
    expect(changes).toHaveLength(50)
    expect(worst).toBeLessThanOrEqual(0.6)
  }, 120_000)

  it('keeps concat joins inside a transition fold on the frame grid', async () => {
    // The same 1090 ms pieces with a 200 ms crossfade into piece 25: the whole track folds through xfade and concat
    const clips: TimelineClip[] = []
    let start = 0
    for (let i = 0; i < 51; i++) {
      const fade = i === 25 ? { transitionIn: { kind: 'crossfade' as const, durationMs: 200 } } : {}
      start -= i === 25 ? 200 : 0
      clips.push(clip('flip10', { id: `f${i}`, startMs: start, inMs: 1 + i * 2000, outMs: 1091 + i * 2000, ...fade }))
      start += 1090
    }
    const result = await render({ version: 1, output: { width: 64, height: 64, fps: 30 }, tracks: [track('v', 'video', clips)] })
    const changes = lumaChanges(result.path)
    const ideal = idealChanges(clips, 30)
    // Every concat join stays on the frame grid; the crossfade turns white somewhere inside its 200 ms window
    const fade = 24
    const joins = changes.map((frame, i) => i === fade ? 0 : Math.abs(frame - ideal[i]!))
    const worst = Math.max(...joins)
    console.info(`[pack-c round2] fold with crossfade: ${changes.length} changes, last ${changes.at(-1)} (ideal ${ideal.at(-1)}), worst join ${worst.toFixed(2)} frames, fade change ${changes[fade]} in ${ideal[fade]}–${ideal[fade]! + 6}`)
    expect(changes).toHaveLength(50)
    expect(worst).toBeLessThanOrEqual(0.6)
    expect(changes[fade]).toBeGreaterThanOrEqual(Math.floor(ideal[fade]!))
    expect(changes[fade]).toBeLessThanOrEqual(Math.ceil(ideal[fade]! + 6))
  }, 120_000)

  it('keeps single-frame pieces in place after concat: alternating 500 and 60 ms at 2× (round 2, concat timestamps)', async () => {
    const clips: TimelineClip[] = []
    let start = 0
    for (let i = 0; i < 51; i++) {
      const period = Math.floor(i / 2) * 4000
      const range = i % 2 ? { inMs: period + 2000, outMs: period + 2120 } : { inMs: period, outMs: period + 1000 }
      clips.push(clip('flip30', { id: `p${i}`, startMs: start, speed: 2, ...range }))
      start += (range.outMs - range.inMs) / 2
    }
    const result = await render({ version: 1, output: { width: 64, height: 64, fps: 30 }, tracks: [track('v', 'video', clips)] })
    const changes = lumaChanges(result.path)
    const ideal = idealChanges(clips, 30)
    const worst = Math.max(...changes.map((frame, i) => Math.abs(frame - ideal[i]!)))
    console.info(`[pack-c round2] 500/60 ms at 2×: ${changes.length} changes, last ${changes.at(-1)} (ideal ${ideal.at(-1)}), worst ${worst.toFixed(2)} frames`)
    expect(changes).toHaveLength(50)
    expect(worst).toBeLessThanOrEqual(0.6)
  }, 120_000)

  // Issue #35 coexistence: a partial export is cut from the same full-timeline bus and frame grid
  it('exports an In/Out excerpt of a ducked, normalized mix that matches the same seconds of the full export', async () => {
    const doc: TimelineDoc = { ...ducked(12), loudnessTargetLufs: -16 }
    const full = await render(doc)
    const excerpt = await render(doc, { startMs: 1000, endMs: 5000 })
    expect(excerpt.kind).toBe('video')
    expect(excerpt.durationMs).toBeGreaterThan(3950)
    expect(excerpt.durationMs).toBeLessThan(4050)
    const samples = Number(/duration_ts=(\d+)/.exec(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration_ts', '-of', 'default=nw=1', excerpt.path], { encoding: 'utf8' }))![1])
    // Excerpt 0–1 s is speech (timeline 1–2 s), 1.5–2.5 s the pause (timeline 2.5–3.5 s), 3.5–4 s speech again
    const windows = [[0, 1000], [1500, 2500], [3200, 3900]] as const
    const cut = windows.map(([from, to]) => measure(excerpt.path, from, to, MUSIC).mean)
    const same = windows.map(([from, to]) => measure(full.path, from + 1000, to + 1000, MUSIC).mean)
    console.info(`[pack-c range] excerpt ${excerpt.durationMs} ms, ${samples} samples; music band excerpt=${JSON.stringify(cut)} full=${JSON.stringify(same)} dBFS`)
    expect(Math.abs(samples / 48 - 4000)).toBeLessThan(22)
    for (const [index, level] of cut.entries()) expect(Math.abs(level - same[index]!)).toBeLessThan(0.5)
    // Still ducked by about 12 dB under speech in the excerpt
    expect(Math.abs(cut[1]! - cut[0]! - 12)).toBeLessThan(2)
  }, 120_000)

  // Export options (timeline.export { range?, audioOnly?, quality? }) compose with the Pack C bus: an audio-only M4A
  // carries the same ducked, normalized sound as the video export, whole or as an excerpt
  it('exports audio only with ducking and a loudness target, matching the video export sound', async () => {
    const doc: TimelineDoc = { ...ducked(12), loudnessTargetLufs: -16 }
    const video = await render(doc)
    const audio = await render(doc, undefined, { audioOnly: true, quality: 'draft' })
    expect(audio.kind).toBe('audio')
    expect(audio.path.endsWith('.m4a')).toBe(true)
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', audio.path], { encoding: 'utf8' }).trim().split('\n')
    expect(streams).toEqual(['audio'])
    expect(audio.durationMs).toBeGreaterThan(5950)
    expect(audio.durationMs).toBeLessThan(6050)
    const measured = integrated(audio.path)
    const windows = [[500, 1500], [2500, 3500], [4500, 5500]] as const
    const music = windows.map(([from, to]) => measure(audio.path, from, to, MUSIC).mean)
    const same = windows.map(([from, to]) => measure(video.path, from, to, MUSIC).mean)
    console.info(`[pack-a x pack-c] audio-only ducked at -16 LUFS measured=${measured} LUFS; music band audio=${JSON.stringify(music)} video=${JSON.stringify(same)} dBFS`)
    expect(Math.abs(measured - -16)).toBeLessThanOrEqual(1.5)
    expect(measure(audio.path, 0, 6000).max).toBeLessThanOrEqual(-1)
    for (const [index, level] of music.entries()) expect(Math.abs(level - same[index]!)).toBeLessThan(0.5)
    // Ducked by about 12 dB under speech, restored in the pause
    expect(Math.abs(music[1]! - music[0]! - 12)).toBeLessThan(2)
    // An audio-only excerpt is cut from the same full-timeline bus
    const excerpt = await render(doc, { startMs: 1000, endMs: 5000 }, { audioOnly: true })
    expect(excerpt.kind).toBe('audio')
    const cut = [[0, 1000], [1500, 2500]].map(([from, to]) => measure(excerpt.path, from!, to!, MUSIC).mean)
    const full = [[1000, 2000], [2500, 3500]].map(([from, to]) => measure(audio.path, from!, to!, MUSIC).mean)
    console.info(`[pack-a x pack-c] audio-only excerpt ${excerpt.durationMs} ms; music band excerpt=${JSON.stringify(cut)} full=${JSON.stringify(full)} dBFS`)
    expect(Math.abs(excerpt.durationMs - 4000)).toBeLessThan(50)
    for (const [index, level] of cut.entries()) expect(Math.abs(level - full[index]!)).toBeLessThan(0.5)
  }, 120_000)

  it('keeps an In/Out excerpt on the frame grid after low-rate sources and concat', async () => {
    const clips: TimelineClip[] = []
    for (let i = 0; i < 51; i++) clips.push(clip('flip10', { id: `r${i}`, startMs: i * 1090, inMs: 1 + i * 2000, outMs: 1091 + i * 2000 }))
    const doc: TimelineDoc = { version: 1, output: { width: 64, height: 64, fps: 30 }, tracks: [track('v', 'video', clips)], loudnessTargetLufs: -14 }
    const result = await render(doc, { startMs: 20_005, endMs: 30_000 })
    const changes = lumaChanges(result.path)
    // The window keeps frame 600 (shown at 20.005 s) as its first frame
    const ideal = idealChanges(clips, 30).map(frame => frame - 600).filter(frame => frame > 0 && frame < 300)
    const worst = Math.max(...changes.map((frame, i) => Math.abs(frame - ideal[i]!)))
    console.info(`[pack-c range] excerpt frame grid: ${changes.length} changes, worst ${worst.toFixed(2)} frames`)
    expect(changes).toHaveLength(ideal.length)
    expect(worst).toBeLessThanOrEqual(0.6)
  }, 120_000)

  it('keeps picture and sound within one frame across 50 cuts that are not frame-aligned', async () => {
    const clips = Array.from({ length: 50 }, (_, i) => clip(i % 2 ? 'blue' : 'red', { id: `cut${i}`, startMs: i * 1010, outMs: 1010 }))
    const result = await render({ version: 1, tracks: [track('v', 'video', clips)] })
    // Classify every frame red or blue and compare each change with the cut's ideal frame
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', result.path, '-vf', 'scale=4:4', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 })
    const colors: string[] = []
    for (let offset = 0; offset + 48 <= raw.length; offset += 48) colors.push(raw[offset]! > raw[offset + 2]! ? 'r' : 'b')
    const changes = colors.flatMap((color, index) => index && color !== colors[index - 1] ? [index] : [])
    const ideal = Array.from({ length: 49 }, (_, i) => (i + 1) * 1010 * 30 / 1000)
    const worst = Math.max(...changes.map((frame, i) => Math.abs(frame - ideal[i]!)))
    console.info(`[pack-c review] 50 cuts: ${changes.length} changes, ${colors.length} frames, worst offset ${worst.toFixed(2)} frames`)
    expect(changes).toHaveLength(49)
    expect(worst).toBeLessThanOrEqual(1)
  }, 120_000)
})

function spawnStderr(args: string[]): string {
  // volumedetect and ebur128 report on stderr, which execFileSync does not return on success
  const result = spawnSync('ffmpeg', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`ffmpeg measurement failed: ${result.stderr}`)
  return result.stderr
}
