import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { VisError } from '@vis/domain'
import type { TimelineDoc, TimelineExportRange } from '@vis/protocol'
import { abortError } from './media'
import { makeTempDir } from './temp-dir'
import { planTimelineInspect, prepareTimelineRender, stageTimelinePlan, type probeTimelineSource, type TimelineSource } from './timeline-render'
import { killMediaProcess, type ToolSpawner } from './tool-spawner'

// RFC 0058 1.1 mix overview. The plan comes from planTimelineInspect (sink kind 'mix'): 48 kHz stereo f32le on the
// output and ebur128 metadata printed to the info log. The runner reads stdout as binary PCM, so it cannot use
// runMedia, which decodes stdout as UTF-8 progress lines.

export type TimelineMixOptions = {
  range?: TimelineExportRange
  windowMs: number
  silence: { thresholdDb: number; minSilenceMs: number }
  signal: AbortSignal
  timeoutMs: number
  ffmpegPath?: string
  ffprobePath?: string
  spawn?: ToolSpawner
  probe?: typeof probeTimelineSource
  onProgress?: (progress: number) => void
}

/** Measured at the export mix output, before encoding. Unmeasurable values are null, never NaN or Infinity. */
export type TimelineMixOverview = {
  integratedLufs: number | null
  loudnessRangeLu: number | null
  truePeakDbtp: number | null
  samplePeakDbfs: number | null
  /** Per-channel samples held at full scale (|x| >= 0.9999), where the export limiter works; not clipping detection */
  fullScaleSamples: number
  windows: { startMs: number; peakDbfs: number | null; shortTermLufs: number | null }[]
  silences: { startMs: number; endMs: number }[]
  unavailable?: ('truePeak' | 'integrated' | 'loudnessRange')[]
}

const db = (amplitude: number) => amplitude > 0 ? 20 * Math.log10(amplitude) : null
const failed = () => VisError.of('unavailable', 'media.inspect_failed', {}, 'Could not measure the timeline mix')

function measurements(durationMs: number, opts: TimelineMixOptions) {
  const { windowMs, silence } = opts
  const start = opts.range?.startMs ?? 0
  const threshold = 10 ** (silence.thresholdDb / 20)
  const windows: TimelineMixOverview['windows'] = Array.from({ length: Math.ceil(durationMs / windowMs) },
    (_, i) => ({ startMs: start + i * windowMs, peakDbfs: null, shortTermLufs: null }))
  const peaks = new Float64Array(windows.length)
  const silences: TimelineMixOverview['silences'] = []
  let quietFrom: number | undefined
  let frames = 0
  let fullScaleSamples = 0
  let carry = Buffer.alloc(0)

  function endQuiet() {
    if (quietFrom !== undefined && frames - quietFrom >= silence.minSilenceMs * 48) {
      silences.push({ startMs: start + Math.round(quietFrom / 48), endMs: start + Math.round(frames / 48) })
    }
    quietFrom = undefined
  }

  function pcm(chunk: Buffer) {
    // Pipe chunks can split even a single float. Retain only the unfinished stereo frame.
    const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk
    const end = bytes.length - bytes.length % 8
    carry = Buffer.from(bytes.subarray(end))
    for (let i = 0; i < end; i += 8) {
      const left = Math.abs(bytes.readFloatLE(i))
      const right = Math.abs(bytes.readFloatLE(i + 4))
      if (left >= 0.9999) fullScaleSamples++
      if (right >= 0.9999) fullScaleSamples++
      const peak = Math.max(left, right)
      const index = Math.floor(frames / (48 * windowMs))
      if (peak > peaks[index]!) peaks[index] = peak
      if (peak < threshold) quietFrom ??= frames
      else if (quietFrom !== undefined) endQuiet()
      frames++
    }
    opts.onProgress?.(Math.min(1, frames / (durationMs * 48)))
  }

  let integrated: number | undefined
  let lra: number | undefined
  let truePeak: number | undefined
  let blockEnd = 0
  function meter(line: string) {
    const match = /lavfi\.r128\.(M|S|I|LRA|true_peaks_ch[01])=(\S+)/.exec(line)
    if (!match) return
    const key = match[1]
    const value = Number(match[2])
    // ebur128 emits one metadata block every 100 ms, starting with M. S needs a full three seconds.
    if (key === 'M') blockEnd += 100
    if (!Number.isFinite(value)) return
    if (key === 'S') {
      const window = windows[Math.ceil(blockEnd / windowMs) - 1]
      if (window && blockEnd >= 3000 && blockEnd <= durationMs && value > -120) {
        window.shortTermLufs = Math.max(window.shortTermLufs ?? value, value)
      }
    } else if (key === 'I') integrated = value
    else if (key === 'LRA') lra = value
    else if (key?.startsWith('true_peaks')) truePeak = Math.max(truePeak ?? 0, value)
  }

  function finish(tail: string): TimelineMixOverview {
    if (carry.length || frames !== durationMs * 48) throw failed()
    endQuiet()
    windows.forEach((window, i) => { window.peakDbfs = db(peaks[i]!) })
    const samplePeakDbfs = db(Math.max(...peaks))
    const summary = tail.slice(tail.lastIndexOf('Summary:'))
    const level = (pattern: RegExp) => {
      const match = pattern.exec(summary)
      return match && Number.isFinite(Number(match[1])) ? Number(match[1]) : undefined
    }
    integrated ??= level(/\bI:\s+(\S+) LUFS/)
    lra ??= level(/\bLRA:\s+(\S+) LU/)
    // The summary includes the trailing partial block and avoids metadata's three-decimal linear rounding.
    const summaryPeak = level(/Peak:\s+(\S+) dBFS/)
    const truePeakDbtp = summaryPeak ?? db(truePeak ?? 0)
    const unavailable: NonNullable<TimelineMixOverview['unavailable']> = []
    if (truePeak === undefined && summaryPeak === undefined && !/Peak:\s+-inf dBFS/.test(summary)) unavailable.push('truePeak')
    if (integrated === undefined) unavailable.push('integrated')
    if (lra === undefined) unavailable.push('loudnessRange')
    // The absolute R128 gate is also FFmpeg's initial integrated value, even on a silent bed.
    return {
      integratedLufs: integrated !== undefined && integrated > -70 ? integrated : null,
      loudnessRangeLu: samplePeakDbfs === null ? null : lra ?? null,
      truePeakDbtp, samplePeakDbfs, fullScaleSamples, windows, silences,
      ...(unavailable.length ? { unavailable } : {}),
    }
  }
  return { pcm, meter, finish }
}

async function streamMix(ffmpeg: string, staged: Awaited<ReturnType<typeof stageTimelinePlan>>, durationMs: number, opts: TimelineMixOptions) {
  const { signal } = opts
  if (signal.aborted) throw abortError(signal)
  const { launch, cwd } = staged
  const args = ['-hide_banner', '-nostdin', '-nostats', '-v', 'info', ...staged.args, 'pipe:1']
  const result = measurements(durationMs, opts)
  const child = launch ? launch.spawn('ffmpeg', args, launch.access)
    : spawn(ffmpeg, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let tail = ''
  let pending = ''
  const kill = () => killMediaProcess(child)
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.stdout?.on('data', result.pcm)
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        tail = (tail + chunk).slice(-65536)
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()!.slice(-1024)
        for (const line of lines) result.meter(line)
      })
      child.once('error', () => reject(failed()))
      child.once('close', resolve)
      signal.addEventListener('abort', kill, { once: true })
      if (signal.aborted) kill()
    })
    if (signal.aborted) throw abortError(signal)
    if (code !== 0) {
      if (/true peak.*(?:not supported|requires)|(?:option|setting).*peak.*(?:not found|true)/i.test(tail)) return undefined
      throw failed()
    }
    result.meter(pending)
    return result.finish(tail)
  } finally {
    signal.removeEventListener('abort', kill)
  }
}

/** Measure the export mix of a timeline document (or a window of it) without writing an audio file. */
export async function analyzeTimelineMix(doc: TimelineDoc, sources: ReadonlyMap<string, TimelineSource>, opts: TimelineMixOptions): Promise<TimelineMixOverview> {
  const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)])
  const { parsed, probed, paths, ffmpeg } = await prepareTimelineRender(doc, sources, { ...opts, signal, audioOnly: true })
  const plan = planTimelineInspect(parsed.data, probed, { sink: { kind: 'mix', range: opts.range } })
  const dir = await makeTempDir('vis-inspect-mix-')
  const run = async () => {
    const staged = await stageTimelinePlan(plan, dir, {
      sourcePaths: paths, timeoutMs: opts.timeoutMs, maxOutputBytes: plan.durationMs * 48 * 8,
      ...(opts.spawn ? { spawn: opts.spawn } : {}),
    })
    return streamMix(ffmpeg, staged, plan.durationMs, { ...opts, signal })
  }
  try {
    const measured = await run()
    if (measured) return measured
    // Some builds support R128 but reject oversampling. Keep the same mix and the other measurements.
    const graph = plan.files.find(file => file.name === 'filter.txt')!
    graph.content = graph.content.replace('ebur128=peak=true:', 'ebur128=')
    const fallback = await run()
    if (!fallback) throw failed()
    return fallback
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
