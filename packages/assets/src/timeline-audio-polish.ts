import { DEFAULT_DUCKING_DB, type TimelineDoc } from '@vis/protocol'

/**
 * Pack C: the audio bus of a timeline export. Without ducking or a loudness target this produces exactly the
 * graph the renderer always had, so existing documents export identically.
 */

/** One prepared clip stream; ducked streams name the audio track whose ducking applies to them. */
export type MixStream = { label: string; duck?: { trackId: string; amountDb: number } }

// The foreground key is gated at -50 dBFS (below quiet speech, above room tone and encoder noise) and then
// raised by 30 dB, so -34 dBFS speech drives the compressor as hard as loud speech and the blend reaches its depth.
const KEY_GATE = 'agate=threshold=0.003:ratio=9000:range=0:attack=5:release=100:knee=1,volume=30dB,asoftclip=type=hard:threshold=0.1'
const KEY_THRESHOLD = 0.001
const KEY_RATIO = 20
const ATTACK_MS = 20
const RELEASE_MS = 300
// loudnorm measures 100 ms blocks over a 3 s window: shorter input yields NaN and a partial last block is dropped
const LOUDNORM_MIN_MS = 3000
const LOUDNORM_BLOCK_MS = 100

const seconds = (ms: number) => (ms / 1000).toFixed(3)
const gain = (db: number) => Number((10 ** (-db / 20)).toFixed(6))

/** Ducking of the audio track a stream comes from, or undefined when it mixes as foreground. */
export function trackDucking(track: TimelineDoc['tracks'][number]): MixStream['duck'] {
  if (track.kind !== 'audio' || !track.ducking?.enabled) return undefined
  return { trackId: track.id, amountDb: track.ducking.amountDb ?? DEFAULT_DUCKING_DB }
}

/** Whether a document asks for any processing beyond the plain mix, which rules out stream copy. */
export function audioPolishActive(doc: Pick<TimelineDoc, 'tracks' | 'loudnessTargetLufs'>): boolean {
  return doc.loudnessTargetLufs !== undefined || doc.tracks.some(track => track.kind === 'audio' && !!track.ducking?.enabled)
}

/** A partial export's window on the timeline clock (issue #35); absent keeps the whole timeline */
export type MixWindow = { startMs: number; endMs: number }
type MixOptions = { durationMs: number; loudnessTargetLufs?: number | undefined; range?: MixWindow | undefined }

// The bus is mixed, ducked and normalized on the full timeline clock and only then cut, so an excerpt sounds
// exactly like the same seconds of the full export.
const ending = (opts: MixOptions) => opts.range
  ? `atrim=start=${seconds(opts.range.startMs)}:end=${seconds(opts.range.endMs)},asetpts=PTS-STARTPTS`
  : `atrim=duration=${seconds(opts.durationMs)}`

function tail(opts: MixOptions) {
  const { durationMs, loudnessTargetLufs } = opts
  if (loudnessTargetLufs === undefined) return `alimiter=level=0:latency=1,apad,${ending(opts)}`
  // Pad with silence to at least 3 s and a whole block, normalize, return to 48 kHz (loudnorm runs at 192 kHz),
  // then trim back to the exact timeline length or export window.
  const padded = Math.max(LOUDNORM_MIN_MS, Math.ceil(durationMs / LOUDNORM_BLOCK_MS) * LOUDNORM_BLOCK_MS)
  return `alimiter=level=0:latency=1,apad=whole_dur=${seconds(padded)},loudnorm=I=${loudnessTargetLufs}:TP=-1.5:LRA=11,aresample=48000,apad,${ending(opts)}`
}

/**
 * Filter lines from prepared clip streams to the final [audio] label, starting from a finite silent bed.
 *
 * A ducked track is lowered by exactly its depth while the foreground plays: a fully compressed copy
 * (high ratio, keyed by the foreground) is blended with the dry signal at 1 - g and g. With a silent key
 * the compressed copy equals the dry signal and the blend is unity, so music is never lowered without a reason.
 * When no foreground stream exists there is nothing to key from, so ducked tracks mix plainly (no sidechain).
 */
export function planAudioMix(streams: readonly MixStream[], opts: MixOptions): string[] {
  const duration = seconds(opts.durationMs)
  const lines = [`anullsrc=r=48000:cl=stereo,atrim=duration=${duration}[silence]`]
  const foreground = streams.filter(stream => !stream.duck)
  const groups = new Map<string, { amountDb: number; labels: string[] }>()
  for (const stream of streams) {
    if (!stream.duck) continue
    const group = groups.get(stream.duck.trackId) ?? { amountDb: stream.duck.amountDb, labels: [] }
    group.labels.push(stream.label)
    groups.set(stream.duck.trackId, group)
  }
  if (!groups.size || !foreground.length) {
    lines.push(`[silence]${streams.map(stream => `[${stream.label}]`).join('')}amix=inputs=${streams.length + 1}:normalize=0,${tail(opts)}[audio]`)
    return lines
  }
  const ducked = [...groups.values()]
  // The silent bed keeps the key as long as the export, so the compressor never runs out of key frames.
  lines.push(`[silence]${foreground.map(stream => `[${stream.label}]`).join('')}amix=inputs=${foreground.length + 1}:normalize=0,asplit=2[fgmix][duckkey]`)
  lines.push(`[duckkey]${KEY_GATE},asplit=${ducked.length}${ducked.map((_, index) => `[duckkey${index}]`).join('')}`)
  ducked.forEach((group, index) => {
    const bus = group.labels.length > 1 ? `${group.labels.map(label => `[${label}]`).join('')}amix=inputs=${group.labels.length}:normalize=0,` : `[${group.labels[0]}]`
    const g = gain(group.amountDb)
    lines.push(
      `${bus}apad,atrim=duration=${duration},asplit=2[bgm${index}dry][bgm${index}in]`,
      `[bgm${index}in][duckkey${index}]sidechaincompress=threshold=${KEY_THRESHOLD}:ratio=${KEY_RATIO}:attack=${ATTACK_MS}:release=${RELEASE_MS}:knee=1[bgm${index}wet]`,
      `[bgm${index}dry]volume=${g}[bgm${index}d]`,
      `[bgm${index}wet]volume=${Number((1 - g).toFixed(6))}[bgm${index}w]`,
      `[bgm${index}d][bgm${index}w]amix=inputs=2:normalize=0[ducked${index}]`,
    )
  })
  lines.push(`[fgmix]${ducked.map((_, index) => `[ducked${index}]`).join('')}amix=inputs=${ducked.length + 1}:normalize=0,${tail(opts)}[audio]`)
  return lines
}
