import { ChildProcess, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TimelineClip, TimelineDoc } from '@vis/protocol'
import { analyzeTimelineMix, type TimelineMixOptions } from './timeline-inspect-mix'
import type { ToolSpawner } from './tool-spawner'

const clip = (startMs = 0, outMs = 4000, volume = 1): TimelineClip => ({
  id: 'clip-' + startMs, source: { nodeId: 'node', assetVersionId: 'tone' }, startMs, inMs: 0, outMs, volume, fadeInMs: 0, fadeOutMs: 0,
})
const doc = (clips = [clip()], volume = 1): TimelineDoc => ({
  version: 1, tracks: [{ id: 'track', kind: 'audio', muted: volume === 0, volume, clips }],
})
const sources = (path: string) => new Map([['tone', { path, kind: 'audio' as const, durationMs: 4000 }]])
const options = (): TimelineMixOptions => ({
  signal: new AbortController().signal, timeoutMs: 15_000, windowMs: 1000, silence: { thresholdDb: -35, minSilenceMs: 500 },
})

const version = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).stdout
const available = !/^ffmpeg version n?[1-6]\./.test(version ?? '') && spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=d=0.1', '-af',
  'alimiter,loudnorm,ebur128=peak=true:metadata=1,ametadata=mode=print', '-f', 'null', '-']).status === 0
  && spawnSync('ffprobe', ['-version']).status === 0

describe.skipIf(!available)('export mix with real ffmpeg', () => {
  let dir: string
  const tone = (amplitude: number) => sources(join(dir, amplitude + '.wav'))
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-mix-test-'))
    for (const amplitude of [0.00054, 0.1, 0.5]) {
      const wave = amplitude + '*sin(2*PI*1000*t)'
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=' + wave + '|-' + wave + ':s=48000:d=4',
        '-c:a', 'pcm_f32le', tone(amplitude).get('tone')!.path])
    }
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('preserves quiet sine peaks rounded up by block metadata', async () => {
    const mix = await analyzeTimelineMix(doc(), tone(0.00054), options())
    expect(mix.truePeakDbtp).toBeCloseTo(-65.4, 0)
  })

  it('measures inverse-phase stereo without downmixing and waits for complete short-term blocks', async () => {
    const mix = await analyzeTimelineMix(doc(), tone(0.1), options())
    expect(mix.samplePeakDbfs).toBeCloseTo(-20, 1)
    expect(mix.truePeakDbtp).toBeCloseTo(-20, 0)
    expect(mix.integratedLufs).toBeCloseTo(-20, 0)
    expect(mix.loudnessRangeLu).toBeCloseTo(0)
    expect(mix.unavailable).toBeUndefined()
    expect(mix.windows.map(w => w.shortTermLufs)).toEqual([null, null, expect.closeTo(-20, 0), expect.closeTo(-20, 0)])
    expect(mix.silences).toEqual([])
  })

  it('measures a silent bed and returns null levels on the sequence clock', async () => {
    const range = { startMs: 501, endMs: 3889 }
    const mix = await analyzeTimelineMix(doc([clip()], 0), tone(0.1), { ...options(), range })
    expect(mix).toEqual({
      samplePeakDbfs: null, truePeakDbtp: null, integratedLufs: null, loudnessRangeLu: null, fullScaleSamples: 0,
      silences: [range], windows: [501, 1501, 2501, 3501].map(startMs => ({ startMs, peakDbfs: null, shortTermLufs: null })),
    })
  })

  it('locates a gap between clips in a sub-three-second range', async () => {
    const mix = await analyzeTimelineMix(doc([clip(0, 1000), clip(2000, 1500)]), tone(0.1),
      { ...options(), range: { startMs: 500, endMs: 3250 } })
    expect(mix.silences).toEqual([{ startMs: 1000, endMs: 2000 }])
    expect(mix.windows.map(w => w.shortTermLufs)).toEqual([null, null, null])
    expect(mix.windows.map(w => w.startMs)).toEqual([500, 1500, 2500])
  })

  it('applies the configured silence floor and minimum duration to both channels', async () => {
    const sequence = doc([clip(0, 1000, 0.2), clip(1000, 1500), clip(2500, 500, 0.2)])
    const mix = await analyzeTimelineMix(sequence, tone(0.1), {
      ...options(), silence: { thresholdDb: -30, minSilenceMs: 750 },
    })
    expect(mix.silences).toEqual([{ startMs: 0, endMs: 1000 }])
  })

  it('measures after loudness normalization', async () => {
    const mix = await analyzeTimelineMix({ ...doc(), loudnessTargetLufs: -16 }, tone(0.1), options())
    expect(mix.integratedLufs).toBeCloseTo(-16, 0)
  })

  it('includes a louder final partial meter block in the true peak', async () => {
    const mix = await analyzeTimelineMix(doc([clip(0, 1000), clip(1000, 1000, 2)]), tone(0.1),
      { ...options(), range: { startMs: 0, endMs: 1050 } })
    expect(mix.truePeakDbtp).toBeCloseTo(-14, 0)
  })

  it('counts per-channel samples at the limiter ceiling with fourfold gain', async () => {
    const mix = await analyzeTimelineMix(doc([clip(0, 4000, 2)], 2), tone(0.5), options())
    expect(mix.samplePeakDbfs).toBeCloseTo(0, 2)
    expect(mix.samplePeakDbfs).toBeLessThanOrEqual(0)
    expect(mix.fullScaleSamples).toBeGreaterThan(0)
  })
})

function launcher(render: (child: ReturnType<typeof processStub>, graph: string) => void): ToolSpawner {
  return (tool, args, access) => {
    const child = processStub()
    if (args.includes('-version')) queueMicrotask(() => child.emit('close', 0))
    else {
      expect(tool).toBe('ffmpeg')
      expect(args.at(-1)).toBe('pipe:1')
      expect(args[args.indexOf('-v') + 1]).toBe('info')
      const script = args[args.indexOf('-/filter_complex') + 1]!
      expect(access.inputs).toContain(script)
      const graph = readFileSync(script, 'utf8')
      queueMicrotask(() => render(child, graph))
    }
    return child
  }
}

function processStub() {
  return Object.assign(new ChildProcess(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn(function (this: ChildProcess) { return this.emit('close', null) }),
  })
}

const stubMix = (spawn: ToolSpawner, overrides: Partial<TimelineMixOptions> = {}) =>
  analyzeTimelineMix(doc(), sources(resolve('tone.wav')), {
    ...options(), spawn, probe: async () => ({ audio: { codec: 'pcm_f32le', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' } }),
    ...overrides,
  })

it('folds split stereo frames and meter lines incrementally, preserving oversampled peaks above zero', async () => {
  const progress = vi.fn()
  const mix = await stubMix(launcher(child => {
    const chunk = Buffer.alloc(48000 * 8)
    chunk.writeFloatLE(-1)
    chunk.writeFloatLE(1, 4)
    chunk.writeFloatLE(0.9998, 8)
    child.stdout.write(chunk.subarray(0, 5))
    child.stdout.write(chunk.subarray(5))
    expect(progress).toHaveBeenLastCalledWith(0.25)
    chunk.fill(0)
    for (let i = 0; i < 3; i++) child.stdout.write(chunk)
    child.stderr.write('lavfi.r128.true_peaks_ch0=0.5\nlavfi.r128.true_pe')
    child.stderr.write('aks_ch1=1.25\n')
    for (let i = 1; i <= 40; i++) child.stderr.write('lavfi.r128.M=-18\nlavfi.r128.S=' + (i === 35 ? -10 : -20) + '\n')
    child.emit('close', 0)
  }), { onProgress: progress })
  expect(mix.fullScaleSamples).toBe(2)
  expect(mix.windows.map(w => w.peakDbfs)).toEqual([0, null, null, null])
  expect(mix.windows.map(w => w.shortTermLufs)).toEqual([null, null, -20, -10])
  expect(mix.truePeakDbtp).toBeCloseTo(1.938)
  expect(mix.unavailable).toEqual(['integrated', 'loudnessRange'])
})

it('keeps the other measurements when the launcher rejects true peak support', async () => {
  const graphs: string[] = []
  const mix = await stubMix(launcher((child, graph) => {
    graphs.push(graph)
    if (graph.includes('peak=true')) {
      child.stderr.write('Error setting option peak to value true')
      child.emit('close', 1)
      return
    }
    const chunk = Buffer.alloc(4000 * 48 * 8)
    chunk.writeFloatLE(0.5)
    child.stdout.write(chunk)
    child.stderr.write('Summary:\nIntegrated loudness:\n I: -21.0 LUFS\n Loudness range:\n LRA: 2.0 LU\n')
    child.emit('close', 0)
  }))
  expect(graphs).toHaveLength(2)
  expect(mix).toMatchObject({ integratedLufs: -21, loudnessRangeLu: 2, truePeakDbtp: null, unavailable: ['truePeak'] })
})

it.each(['abort', 'timeout'])('kills the active process on %s and cleans up after close', async mode => {
  const controller = new AbortController()
  let child: ReturnType<typeof processStub> | undefined
  let dir: string | undefined
  const launch = launcher(process => {
    child = process
    if (mode === 'abort') controller.abort()
  })
  await expect(stubMix((tool, args, access) => {
    dir = access.outputDir
    return launch(tool, args, access)
  }, { signal: controller.signal, timeoutMs: mode === 'timeout' ? 200 : 5000 }))
    .rejects.toMatchObject({ details: { reason: mode === 'abort' ? 'media.interrupted' : 'media.timeout' } })
  expect(child?.kill).toHaveBeenCalledWith('SIGKILL')
  expect(existsSync(dir!)).toBe(false)
})

it('rejects a truncated PCM stream even on successful exit', async () => {
  await expect(stubMix(launcher(child => {
    child.stdout.write(Buffer.alloc(7))
    child.emit('close', 0)
  }))).rejects.toMatchObject({ details: { reason: 'media.inspect_failed' } })
})

it('folds thirty minutes into 240 windows without retaining the input chunks', async () => {
  const durationMs = 30 * 60_000
  const path = resolve('long.wav')
  const mix = await analyzeTimelineMix(doc([clip(0, durationMs)]), new Map([['tone', { kind: 'audio', path, durationMs }]]), {
    ...options(), windowMs: 7500,
    probe: async () => ({ audio: { codec: 'pcm_f32le', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' } }),
    spawn: launcher(child => {
      const second = Buffer.alloc(48000 * 8)
      for (let i = 0; i < durationMs / 1000; i++) {
        second.writeFloatLE(i === 0 ? 1 : 0)
        child.stdout.write(second)
      }
      child.emit('close', 0)
    }),
  })
  expect(mix.windows).toHaveLength(240)
  expect(mix.windows[0]?.peakDbfs).toBe(0)
  expect(mix.windows.at(-1)).toMatchObject({ startMs: 1792500, peakDbfs: null })
  expect(mix.fullScaleSamples).toBe(1)
}, 15_000)
