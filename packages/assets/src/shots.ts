import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { VisError } from '@vis/domain'
import type { ShotAnalysis, ShotMetric } from '@vis/protocol'
import { abortError, runMedia } from './media'
import { blackOverlapMs, createShotLogParser, cutsToShotSpans, medianBlur, type ShotBlackSpan, type ShotBlurSample } from './shot-log'
import { createShotMotionTracker, shotShakePercent, type FrameShift } from './shot-motion'
import { SHAKE_SAMPLE, SHOT_ANALYSIS_SIZE } from './shot-vectors'
import { killMediaProcess, type ToolAccess, type ToolSpawner } from './tool-spawner'

// RFC 0058 2.2: local shot detection. The file is only read, and a metric this FFmpeg cannot measure is reported as
// unavailable instead of failing the analysis. Expected values are in shot-vectors.ts.

export type ShotAnalyzeOptions = {
  durationMs: number
  signal: AbortSignal
  /** One deadline for every pass together */
  timeoutMs: number
  ffmpegPath?: string
  spawn?: ToolSpawner
}

const SCALE = `scale=${SHOT_ANALYSIS_SIZE.width}:${SHOT_ANALYSIS_SIZE.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`
const SCDET = 'scdet=threshold=10'
const BLUR = 'blurdetect'
const BLACK = 'blackdetect=d=0.1:pix_th=0.10'
const META = 'metadata=mode=print'
const GRAY = `fps=${1000 / SHAKE_SAMPLE.stepMs},scale=${SHAKE_SAMPLE.width}:${SHAKE_SAMPLE.height},format=gray`

const timedOut = () => VisError.of('unavailable', 'media.timeout', {}, 'Shot analysis timed out')
const inspectFailed = (message: string) => VisError.of('unavailable', 'media.inspect_failed', {}, message)

function stopError(signal: AbortSignal, deadline: AbortSignal): Error | null {
  if (signal.aborted) return abortError(signal)
  if (deadline.aborted) return timedOut()
  return null
}

async function runBinaryPass(
  ffmpeg: string,
  buildArgs: (inputPath: string) => string[],
  opts: {
    file: string
    signal: AbortSignal
    timeoutMs: number
    maxOutputBytes: number
    spawn?: ToolSpawner | undefined
    onStdout?: (chunk: Buffer) => void
    onLine?: (line: string) => void
  },
): Promise<boolean> {
  if (opts.signal.aborted) return false
  const access: ToolAccess = { inputs: [opts.file], timeoutMs: opts.timeoutMs, maxOutputBytes: opts.maxOutputBytes }
  const inputPath = opts.spawn?.mapInputPath ? opts.spawn.mapInputPath(opts.file, access) : opts.file
  const args = buildArgs(inputPath)
  const child = opts.spawn
    ? opts.spawn('ffmpeg', args, access)
    : spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

  let pending = ''
  const kill = () => killMediaProcess(child)
  try {
    const code = await new Promise<number | null>((resolveCode, reject) => {
      if (opts.onStdout) child.stdout?.on('data', opts.onStdout)
      else child.stdout?.resume()
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        if (!opts.onLine) return
        const lines = (pending + chunk).split(/\r?\n/)
        pending = lines.pop()!.slice(-2048)
        for (const line of lines) opts.onLine(line)
      })
      child.once('error', reject)
      child.once('close', resolveCode)
      opts.signal.addEventListener('abort', kill, { once: true })
      if (opts.signal.aborted) kill()
    })
    if (opts.signal.aborted || code !== 0) return false
    if (pending && opts.onLine) opts.onLine(pending)
    return true
  } catch {
    return false
  } finally {
    opts.signal.removeEventListener('abort', kill)
  }
}

/** Rejects with the signal's reason when aborted, media.timeout past the deadline, media.inspect_failed when no pass can decode. */
export async function analyzeShots(path: string, opts: ShotAnalyzeOptions): Promise<ShotAnalysis> {
  const { signal } = opts
  if (signal.aborted) throw abortError(signal)
  const deadline = AbortSignal.timeout(Math.max(0, opts.timeoutMs))
  const either = AbortSignal.any([signal, deadline])
  const file = resolve(path)
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg'
  const durationMs = Math.max(0, Math.round(opts.durationMs))
  const grayBytes = Math.max(
    1024 ** 2,
    Math.ceil(Math.max(1, durationMs) / SHAKE_SAMPLE.stepMs + 16) * SHAKE_SAMPLE.width * SHAKE_SAMPLE.height,
  )

  const checkStopped = () => {
    const err = stopError(signal, deadline)
    if (err) throw err
  }

  let cutsMs: number[] = []
  let black: ShotBlackSpan[] | null = null
  let blur: ShotBlurSample[] | null = null
  let shifts: FrameShift[] | null = null
  let anySucceeded = false

  // Single decode with metrics on stderr and 160x90 gray frames on stdout.
  const combinedGraph = `[0:v:0]${SCALE},split=2[v0][v1];[v0]${SCDET},${BLUR},${BLACK},${META}[m];[v1]${GRAY}[g]`
  const combinedParser = createShotLogParser(durationMs)
  const combinedMotion = createShotMotionTracker()
  const combinedOk = await runBinaryPass(
    ffmpeg,
    input => [
      '-hide_banner', '-nostdin', '-nostats', '-v', 'info', '-i', input,
      '-filter_complex', combinedGraph,
      '-map', '[m]', '-f', 'null', '-',
      '-map', '[g]', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
    ],
    {
      file,
      signal: either,
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: grayBytes,
      spawn: opts.spawn,
      onStdout: chunk => combinedMotion.push(chunk),
      onLine: line => combinedParser.line(line),
    },
  )
  checkStopped()

  if (combinedOk) {
    const parsed = combinedParser.finish()
    cutsMs = parsed.cutsMs
    black = parsed.black
    blur = parsed.blur
    shifts = combinedMotion.finish()
    anySucceeded = true
  } else {
    // One missing filter fails the combined filtergraph, so retry each detector on its own.
    const runLogFilter = async (filters: string) => {
      checkStopped()
      const parser = createShotLogParser(durationMs)
      try {
        await runMedia(
          ffmpeg,
          ['-hide_banner', '-nostdin', '-nostats', '-v', 'info', '-i', file, '-map', '0:v:0', '-vf', filters, '-f', 'null', '-'],
          {
            signal: either,
            ...(opts.spawn ? { launch: { spawn: opts.spawn, access: { inputs: [file], timeoutMs: opts.timeoutMs, maxOutputBytes: 1024 ** 2 } } } : {}),
            onLine: line => parser.line(line),
          },
        )
        return parser.finish()
      } catch {
        return null
      }
    }

    const scdetRes = await runLogFilter(`${SCALE},${SCDET}`)
    checkStopped()
    if (scdetRes) {
      cutsMs = scdetRes.cutsMs
      anySucceeded = true
    }

    const blurRes = await runLogFilter(`${SCALE},${BLUR},${META}`)
    checkStopped()
    if (blurRes) {
      blur = blurRes.blur
      anySucceeded = true
    }

    const blackRes = await runLogFilter(`${SCALE},${BLACK}`)
    checkStopped()
    if (blackRes) {
      black = blackRes.black
      anySucceeded = true
    }

    const motion = createShotMotionTracker()
    const motionOk = await runBinaryPass(
      ffmpeg,
      input => ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-i', input, '-map', '0:v:0', '-vf', GRAY, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
      {
        file,
        signal: either,
        timeoutMs: opts.timeoutMs,
        maxOutputBytes: grayBytes,
        spawn: opts.spawn,
        onStdout: chunk => motion.push(chunk),
      },
    )
    checkStopped()
    if (motionOk) {
      shifts = motion.finish()
      anySucceeded = true
    }
  }

  checkStopped()
  if (!anySucceeded) throw inspectFailed('Could not analyze video shots')

  const unavailable: ShotMetric[] = []
  if (black === null) unavailable.push('black')
  if (blur === null) unavailable.push('blur')
  if (shifts === null) unavailable.push('shake')

  const { spans, truncated } = cutsToShotSpans(durationMs, cutsMs)
  const shots = spans.map((span, index) => {
    const isLast = index === spans.length - 1
    return {
      startMs: span.startMs,
      endMs: span.endMs,
      keyframeMs: span.keyframeMs,
      blackMs: black === null ? null : blackOverlapMs(black, span.startMs, span.endMs),
      blur: blur === null ? null : medianBlur(blur, span.startMs, span.endMs, isLast),
      shakePercent: shifts === null ? null : shotShakePercent(shifts, span.startMs, span.endMs, isLast),
    }
  })

  return { durationMs, shots, unavailable, truncated }
}

export type ShotKeyframeOptions = Omit<ShotAnalyzeOptions, 'durationMs'> & {
  /** Existing empty directory that receives the images */
  dir: string
  /** Longest side of an image in pixels */
  maxSize: number
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** One JPEG file name inside dir per requested source time, in the caller's order. */
export async function extractShotKeyframes(path: string, atMs: readonly number[], opts: ShotKeyframeOptions): Promise<string[]> {
  const { signal } = opts
  if (signal.aborted) throw abortError(signal)
  if (atMs.length === 0) return []

  const deadline = AbortSignal.timeout(Math.max(0, opts.timeoutMs))
  const either = AbortSignal.any([signal, deadline])
  const file = resolve(path)
  const outDir = resolve(opts.dir)
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg'
  const maxSize = Math.max(2, Math.round(opts.maxSize))
  const scale = `scale='min(${maxSize},iw)':'min(${maxSize},ih)':force_original_aspect_ratio=decrease`

  const checkStopped = () => {
    const err = stopError(signal, deadline)
    if (err) throw err
  }

  const runExtract = async (args: string[], outPath: string): Promise<boolean> => {
    try {
      await runMedia(ffmpeg, args, {
        signal: either,
        ...(opts.spawn ? { launch: { spawn: opts.spawn, access: { inputs: [file], outputDir: outDir, timeoutMs: opts.timeoutMs, maxOutputBytes: 1024 ** 2 } } } : {}),
      })
      return await fileExists(outPath)
    } catch {
      return false
    }
  }

  const names: string[] = []
  for (let i = 0; i < atMs.length; i++) {
    checkStopped()
    const name = `frame-${String(i).padStart(4, '0')}.jpg`
    const outPath = join(outDir, name)
    const sec = (Math.max(0, atMs[i]!) / 1000).toFixed(3)

    let ok = await runExtract(
      ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-ss', sec, '-i', file, '-map', '0:v:0', '-frames:v', '1', '-vf', scale, '-q:v', '3', '-y', outPath],
      outPath,
    )
    checkStopped()
    if (!ok) {
      // Fast input seek can step past the last frame near EOF; retry with an output seek.
      ok = await runExtract(
        ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-i', file, '-ss', sec, '-map', '0:v:0', '-frames:v', '1', '-vf', scale, '-q:v', '3', '-y', outPath],
        outPath,
      )
      checkStopped()
    }
    if (!ok) throw inspectFailed('Could not extract shot keyframe')
    names.push(name)
  }

  return names
}
