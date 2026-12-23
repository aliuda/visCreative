import { resolve } from 'node:path'
import { QC_LIMITS, type QcSpan, type TimelineExportQcReport } from '@vis/protocol'
import { abortError, runMedia } from './media'
import { createQcLogParser, type QcLogResult } from './timeline-qc-log'
import type { ToolSpawner } from './tool-spawner'

// RFC 0058 2.3: measure a finished export with FFmpeg. The file is only read, and whatever cannot be measured is
// reported as unavailable, so a missing filter or a slow machine never costs the author the export itself.

export type ExportMeasurement = {
  /** null without an audio stream (nothing is unavailable then) or when loudness could not be measured */
  audio: TimelineExportQcReport['audio']
  /** Full lists on the file's clock; null when the detector did not run, and always null for audio files */
  black: QcSpan[] | null
  frozen: QcSpan[] | null
  unavailable: Exclude<TimelineExportQcReport['unavailable'][number], 'captionMetrics'>[]
}

export type ExportMeasureOptions = {
  kind: 'video' | 'audio'
  durationMs: number
  signal: AbortSignal
  /** One deadline for every pass together; what is unfinished then is unavailable */
  timeoutMs: number
  ffmpegPath?: string
  spawn?: ToolSpawner
}

const BLACK = `blackdetect=d=${QC_LIMITS.blackMinMs / 1000}:pix_th=0.10`
const FREEZE = `freezedetect=n=-60dB:d=${QC_LIMITS.freezeMinMs / 1000}`
// 4800 samples are one 100 ms block at the 48 kHz every export uses, which is what the log parser counts
const loudness = (peak: boolean) => ['-map', '0:a:0', '-af', `asetnsamples=n=4800:p=0,ebur128=${peak ? 'peak=true:' : ''}metadata=1,ametadata=mode=print`]
const picture = (filters: string) => ['-map', '0:v:0', '-vf', filters]

/** Rejects only when the signal is aborted. */
export async function measureExportedFile(path: string, opts: ExportMeasureOptions): Promise<ExportMeasurement> {
  const { signal, kind } = opts
  const deadline = AbortSignal.timeout(opts.timeoutMs)
  const either = AbortSignal.any([signal, deadline])
  const file = resolve(path)
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg'

  /** The parsed log of one pass, or why there is none. Partial output of a stopped pass is never used. */
  async function pass(maps: string[]): Promise<QcLogResult | 'failed' | 'no-stream'> {
    if (either.aborted) return 'failed'
    const parser = createQcLogParser(opts.durationMs)
    let noStream = false
    try {
      await runMedia(ffmpeg, ['-hide_banner', '-nostdin', '-nostats', '-v', 'info', '-i', file, ...maps, '-f', 'null', '-'], {
        signal: either,
        ...(opts.spawn ? { launch: { spawn: opts.spawn, access: { inputs: [file], timeoutMs: opts.timeoutMs, maxOutputBytes: 1024 ** 2 } } } : {}),
        onLine(line) {
          if (/matches no streams/i.test(line)) noStream = true
          parser.line(line)
        },
      })
      return parser.finish()
    } catch {
      return noStream ? 'no-stream' : 'failed'
    }
  }

  let sound: QcLogResult | 'failed' | 'no-stream' = 'failed'
  let black: QcSpan[] | null = null
  let frozen: QcSpan[] | null = null
  const together = kind === 'video' ? await pass([...picture(`${BLACK},${FREEZE}`), ...loudness(true)]) : 'failed'
  if (typeof together === 'object') {
    sound = together
    black = together.black
    frozen = together.frozen
  } else {
    // One missing filter or stream fails the whole command, so each part gets its own try
    sound = await pass(loudness(true))
    // Some builds measure R128 but reject oversampling: keep the other values
    if (sound === 'failed') sound = await pass(loudness(false))
    if (kind === 'video') {
      const blackPass = await pass(picture(BLACK))
      if (typeof blackPass === 'object') black = blackPass.black
      const freezePass = await pass(picture(FREEZE))
      if (typeof freezePass === 'object') frozen = freezePass.frozen
    }
  }
  if (signal.aborted) throw abortError(signal)

  const unavailable: ExportMeasurement['unavailable'] = []
  let audio: ExportMeasurement['audio'] = null
  if (typeof sound === 'object' && sound.sawSummary) {
    const { integratedLufs, loudnessRangeLu, maxShortTermLufs, truePeakDbtp } = sound
    audio = { integratedLufs, loudnessRangeLu, maxShortTermLufs, truePeakDbtp }
    if (!sound.sawPeak) unavailable.push('truePeak')
  } else if (sound !== 'no-stream') unavailable.push('audio')
  if (kind === 'video' && !black) unavailable.push('black')
  if (kind === 'video' && !frozen) unavailable.push('frozen')
  return { audio, black, frozen, unavailable }
}
