import { FALLBACK_OUTPUT, overlayTracks, visibleTextTracks, type TimelineDoc } from '@vis/protocol'

// RFC 0058 1.4: the render's frame arithmetic, extracted so the interchange mapper replays exactly the cuts the
// reference render makes. The render imports these; its snapshots prove the extraction changed nothing.

/** Main-track boundaries: the frame nearest an absolute timeline time */
export const frameAt = (ms: number, fps: number) => Math.round(ms * fps / 1000)
/** Each main clip keeps at least one frame */
export const frameSpan = (startMs: number, endMs: number, fps: number) => Math.max(1, frameAt(endMs, fps) - frameAt(startMs, fps))
// Millisecond-exact times print like seconds(); fractional frame rates keep microseconds
export const frameSeconds = (frames: number, fps: number) => (frames / fps).toFixed(6).replace(/0{1,3}$/, '')
/** Overlays start on the first output frame at or after their start */
export const overlayFirstFrame = (ms: number, fps: number) => Math.ceil(ms * fps / 1000)
/** Frames a program of this length yields */
export const programFrames = (durationMs: number, fps: number) => Math.ceil(durationMs * fps / 1000 - 1e-6)

export function fpsValue(rate: string) {
  const [n, d = '1'] = rate.split('/')
  return Number(n) / Number(d)
}

export type Rational = { num: number; den: number }

const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a

/** The exact rational of a probe or output rate string, reduced; undefined when it is not a positive ratio of integers */
export function parseRate(rate: string | undefined): Rational | undefined {
  const match = /^(\d+)(?:\/(\d+))?$/.exec(rate ?? '')
  if (!match) return undefined
  const num = Number(match[1])
  const den = Number(match[2] ?? '1')
  if (!num || !den || !Number.isSafeInteger(num) || !Number.isSafeInteger(den)) return undefined
  const divisor = gcd(num, den)
  return { num: num / divisor, den: den / divisor }
}

export type GridSource = { kind: 'video' | 'image' | 'audio'; video?: { frameRate: string; width: number; height: number } | undefined }

export type OutputGrid = {
  /** The render draws a picture; false for an audio-only timeline */
  visual: boolean
  fps: number | undefined
  /** The rate string fps came from, which frame indexing uses as its time base */
  rate: string | undefined
  width: number | undefined
  height: number | undefined
  origin: 'output' | 'fallback' | 'image' | 'auto' | undefined
}

/**
 * The output picture grid compileTimeline uses: explicit output, the black-base fallback, 30 fps for a first image,
 * otherwise the first main clip's own rate and even size.
 */
export function resolveOutputGrid(doc: TimelineDoc, sources: ReadonlyMap<string, GridSource>, opts: { audioOnly?: boolean | undefined } = {}): OutputGrid {
  const videoTrack = opts.audioOnly ? undefined : doc.tracks.find(track => track.kind === 'video' && track.clips.length)
  const first = videoTrack ? sources.get(videoTrack.clips[0]!.source.assetVersionId) : undefined
  const visual = first?.video
  const blackBase = !opts.audioOnly && !videoTrack && (overlayTracks(doc).length > 0 || visibleTextTracks(doc).length > 0)
  const fallback = blackBase ? FALLBACK_OUTPUT : undefined
  const rate = doc.output ? String(doc.output.fps) : fallback ? String(fallback.fps) : first?.kind === 'image' ? '30' : visual?.frameRate
  return {
    visual: !!videoTrack || blackBase,
    fps: rate === undefined ? undefined : fpsValue(rate),
    rate,
    width: doc.output?.width ?? fallback?.width ?? (visual ? Math.floor(visual.width / 2) * 2 : undefined),
    height: doc.output?.height ?? fallback?.height ?? (visual ? Math.floor(visual.height / 2) * 2 : undefined),
    origin: doc.output ? 'output' : fallback ? 'fallback' : first?.kind === 'image' ? 'image' : visual ? 'auto' : undefined,
  }
}
