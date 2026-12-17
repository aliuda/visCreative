import { TimelineDoc, TIMELINE_LIMITS, DEFAULT_DUCKING_DB, clipDurationMs, clipEndMs, effectiveFades, isAudioTrack, isMainVideoTrack, isOverlayTrack, sourceTimeAt, textClipEndMs, type TimelineClip, type TimelineTrack, type TrackDucking } from '@vis/protocol'
import { canPlace, locateClip, newId, ripple } from './edit'

/**
 * Pack C: detach audio, ripple silence removal, auto-ducking and loudness. Pure document edits: each
 * returns one complete, schema-valid document, so the draft records it as a single undo step.
 */

export type PolishReason = 'missing' | 'kind' | 'noAudio' | 'alreadyMuted' | 'tracksFull' | 'noSilences' | 'allSilent' | 'limit'
export type PolishResult<T extends object = object> = ({ ok: true; doc: TimelineDoc } & T) | { ok: false; reason: PolishReason }
export type SilenceInterval = { startMs: number; endMs: number }

/** Depths offered by the editor; the contract accepts any value between 3 and 24 dB. */
export const DUCKING_DEPTHS = [6, 12, 18] as const
export const LOUDNESS_PRESETS = [-14, -16] as const
/** Silence removal defaults: quieter than -35 dB for at least 500 ms; 120 ms of the pause stays at each word edge. */
export type SilenceOptions = { thresholdDb: number; minSilenceMs: number; padMs: number; minRemoveMs: number; minKeepMs: number }
export const SILENCE_DEFAULTS: Readonly<SilenceOptions> = { thresholdDb: -35, minSilenceMs: 500, padMs: 120, minRemoveMs: 100, minKeepMs: 100 }

const finish = <T extends object>(doc: TimelineDoc, extra: T): PolishResult<T> => {
  const parsed = TimelineDoc.safeParse(doc)
  return parsed.success ? { ok: true, doc: parsed.data, ...extra } : { ok: false, reason: 'limit' }
}

// Four decimals keep stored levels readable; the difference is far below audibility
const gain = (value: number) => Number(value.toFixed(4))

function fitFades(clip: TimelineClip) {
  clip.fadeInMs = Math.min(clip.fadeInMs, clipDurationMs(clip), TIMELINE_LIMITS.maxFadeMs)
  clip.fadeOutMs = Math.min(clip.fadeOutMs, clipDurationMs(clip) - clip.fadeInMs, TIMELINE_LIMITS.maxFadeMs)
}

/** Whether the editor can offer Detach audio for this clip before the source's sound has been checked. */
export function canDetachAudio(doc: TimelineDoc, clipId: string, sourceKind: 'video' | 'audio' | 'image' | undefined): boolean {
  const entry = locateClip(doc, clipId)
  return !!entry && !isAudioTrack(entry.track) && sourceKind === 'video' && entry.clip.volume > 0 && !entry.track.muted && entry.track.volume > 0
}

/**
 * Move a video clip's sound to an audio track (J/L cuts). Audio tracks accept video sources, so the new clip
 * pins the same asset version: no extraction and nothing to upload. It keeps the clip's timing, range, speed and
 * audible fades (transition fades included); the video clip is muted. The sound lands only on an audible track
 * (not muted, not silent, not ducked) with room at that time, otherwise on a new track while fewer than the limit
 * exist; clip × track gain stays what was heard.
 */
export function detachAudio(doc: TimelineDoc, clipId: string, source: { kind: 'video' | 'audio' | 'image' | undefined; hasAudio: boolean; locked?: ReadonlySet<string> | undefined }): PolishResult<{ audioClipId: string; trackId: string; trackAdded: boolean }> {
  const next = structuredClone(doc)
  const entry = locateClip(next, clipId)
  if (!entry) return { ok: false, reason: 'missing' }
  const { track, clip } = entry
  if (isAudioTrack(track) || source.kind !== 'video') return { ok: false, reason: 'kind' }
  if (!source.hasAudio) return { ok: false, reason: 'noAudio' }
  if (clip.volume === 0 || track.muted || track.volume === 0) return { ok: false, reason: 'alreadyMuted' }
  const fades = effectiveFades(track, track.clips.indexOf(clip))
  // What was heard: the clip's level times its track's level, carried over exactly
  const heard = clip.volume * track.volume
  const sound: TimelineClip = {
    id: newId(next), source: structuredClone(clip.source), startMs: clip.startMs, inMs: clip.inMs, outMs: clip.outMs,
    volume: 1, fadeInMs: fades.fadeInMs, fadeOutMs: fades.fadeOutMs,
    ...(clip.speed !== undefined ? { speed: clip.speed } : {}),
  }
  fitFades(sound)
  const length = clipDurationMs(sound)
  // A muted track would silence the voice and a ducked one would lower it under other sound; a locked one refuses edits
  let target = next.tracks.find(candidate => isAudioTrack(candidate) && !candidate.muted && candidate.volume > 0 && !candidate.ducking?.enabled && !source.locked?.has(candidate.id) &&
    heard / candidate.volume <= TIMELINE_LIMITS.maxVolume && candidate.clips.length < TIMELINE_LIMITS.clipsPerTrack && canPlace(candidate, sound.startMs, length))
  let trackAdded = false
  if (!target) {
    if (next.tracks.filter(isAudioTrack).length >= TIMELINE_LIMITS.audioTracks) return { ok: false, reason: 'tracksFull' }
    // A new track starts at unity unless the heard level needs more than one clip can carry
    target = { id: newId(next), kind: 'audio', muted: false, volume: Math.max(1, gain(heard / TIMELINE_LIMITS.maxVolume)), clips: [] }
    next.tracks.push(target)
    trackAdded = true
  }
  sound.volume = Math.min(TIMELINE_LIMITS.maxVolume, gain(heard / target.volume))
  target.clips.push(sound)
  target.clips.sort((a, b) => a.startMs - b.startMs)
  clip.volume = 0
  return finish(next, { audioClipId: sound.id, trackId: target.id, trackAdded })
}

type Cut = { from: number; to: number }

/** Source ranges to remove: silences inside the clip, shrunk by padMs wherever they touch speech. */
function plannedCuts(clip: TimelineClip, intervals: readonly SilenceInterval[], opts: SilenceOptions) {
  const speed = clip.speed ?? 1
  const cuts: Cut[] = []
  const sorted = intervals.filter(iv => Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs).sort((a, b) => a.startMs - b.startMs)
  for (const interval of sorted) {
    const start = Math.max(interval.startMs, clip.inMs)
    const end = Math.min(interval.endMs, clip.outMs)
    if (end <= start) continue
    // A pause at the clip's own edge has no word next to it, so it needs no padding on that side
    const from = Math.round(start <= clip.inMs ? clip.inMs : start + opts.padMs)
    const to = Math.round(end >= clip.outMs ? clip.outMs : end - opts.padMs)
    if ((to - from) / speed < Math.max(1, opts.minRemoveMs)) continue
    const previous = cuts.at(-1)
    if (previous && from <= previous.to) previous.to = Math.max(previous.to, to)
    else cuts.push({ from, to })
  }
  return cuts
}

function keptRanges(clip: TimelineClip, cuts: readonly Cut[], minKeepMs: number, protect?: (range: Cut) => boolean) {
  const speed = clip.speed ?? 1
  const kept: Cut[] = []
  let cursor = clip.inMs
  for (const cut of cuts) {
    if (cut.from > cursor) kept.push({ from: cursor, to: cut.from })
    cursor = Math.max(cursor, cut.to)
  }
  if (cursor < clip.outMs) kept.push({ from: cursor, to: clip.outMs })
  // A sliver left at a trimmed edge is not a word; interior ranges are at least two paddings long and always stay.
  // A protected range (#44 text cuts: it holds speech the author kept) stays whatever its length.
  return kept.filter((range, index) => {
    const length = Math.round((range.to - range.from) / speed)
    const edge = index === 0 || index === kept.length - 1
    return length >= 1 && (!edge || length >= minKeepMs || !!protect?.(range))
  })
}

/** A protected range too short to be a clip once speed is applied: the edit cannot keep it, so it must refuse */
function unplayable(clip: TimelineClip, cuts: readonly Cut[], protect: (range: Cut) => boolean) {
  const speed = clip.speed ?? 1
  let cursor = clip.inMs
  const ranges: Cut[] = []
  for (const cut of cuts) {
    if (cut.from > cursor) ranges.push({ from: cursor, to: cut.from })
    cursor = Math.max(cursor, cut.to)
  }
  if (cursor < clip.outMs) ranges.push({ from: cursor, to: clip.outMs })
  return ranges.some(range => protect(range) && Math.round((range.to - range.from) / speed) < 1)
}

/** Where an old timeline position of the edited clip lands after the cut; inside a removed pause, at the next kept word. */
function remap(clip: TimelineClip, pieces: readonly TimelineClip[], timelineMs: number) {
  const source = sourceTimeAt(clip, timelineMs)
  for (const piece of pieces) {
    if (source < piece.inMs) return piece.startMs
    if (source < piece.outMs) return piece.startMs + Math.round((source - piece.inMs) / (piece.speed ?? 1))
  }
  return clipEndMs(pieces.at(-1)!)
}

/**
 * One-click ripple silence removal. intervals are silences in source milliseconds (media.analyze audio.silence).
 * The clip becomes its kept speech ranges, butted together where it started: later main-track clips ripple
 * left, and on other tracks the freed time stays as a gap so nothing else moves. Speed, volume, crop, overlay
 * placement and keys carry over; the first piece keeps the incoming fade and transition, the last the outgoing fade.
 * With caption linkage on, captions inside the clip follow their words.
 */
export function removeClipSilences(doc: TimelineDoc, clipId: string, intervals: readonly SilenceInterval[], options: Partial<SilenceOptions> & { sourceKind?: 'video' | 'audio' | 'image' | undefined; captionLinkage?: boolean } = {}): PolishResult<{ removedCount: number; removedMs: number; limited: boolean }> {
  const opts = { ...SILENCE_DEFAULTS, ...options }
  const entry = locateClip(doc, clipId)
  if (!entry) return { ok: false, reason: 'missing' }
  if (options.sourceKind === 'image') return { ok: false, reason: 'kind' }
  const cuts = plannedCuts(entry.clip, intervals, opts)
  if (!cuts.length) return { ok: false, reason: 'noSilences' }
  const result = rippleCutClip(doc, clipId, cuts, { minKeepMs: opts.minKeepMs, captionLinkage: options.captionLinkage, overLimit: 'keepShortest' })
  // Silence removal never protects ranges, so 'unplayable' cannot occur here
  if (!result.ok) return { ok: false, reason: result.reason === 'unplayable' ? 'limit' : result.reason }
  if (result.removedClip) return { ok: false, reason: 'allSilent' }
  return { ok: true, doc: result.doc, removedCount: result.removedCount, removedMs: result.removedMs, limited: result.limited }
}

export type SourceCut = Cut
export type RippleCutOptions = {
  minKeepMs: number
  captionLinkage?: boolean | undefined
  /** keepShortest drops the shortest interior cuts until the pieces fit the clip limit; refuse fails with 'limit' */
  overLimit: 'keepShortest' | 'refuse'
  /** Remove the clip when nothing is kept; otherwise that is reported as removedClip without a document */
  removeEmpty?: boolean
  /**
   * #44 text cuts: a kept range for which this returns true holds speech the author kept. It is never dropped as an
   * edge sliver, and when it is too short to play at the clip's speed the cut refuses with 'unplayable'.
   */
  protect?: (range: Cut) => boolean
  /** #44 text cuts: captions the caller rebuilds itself, so caption linkage leaves them where they were */
  skipCaptions?: ReadonlySet<string>
  /** #44 text cuts: final changes to the cut document (rebuilt captions) before it is validated */
  afterCut?: (before: TimelineDoc, after: TimelineDoc) => TimelineDoc
}

/**
 * Ripple out source ranges of one clip (shared by silence removal and #44 text-based editing). cuts are ascending,
 * non-overlapping source milliseconds inside the clip. The clip becomes its kept ranges butted together where it
 * started: later main-track clips ripple left, and on other tracks the freed time stays as a gap so nothing else moves.
 * Speed, volume, crop, overlay placement and keys carry over; the first piece keeps the incoming fade and transition,
 * the last the outgoing fade. With caption linkage on, captions inside the clip follow their words.
 */
export function rippleCutClip(doc: TimelineDoc, clipId: string, plan: readonly Cut[], opts: RippleCutOptions): PolishResult<{ removedCount: number; removedMs: number; limited: boolean; removedClip: boolean }> | { ok: false; reason: 'unplayable' } {
  const next = structuredClone(doc)
  const entry = locateClip(next, clipId)
  if (!entry) return { ok: false, reason: 'missing' }
  const { track, clip } = entry
  let cuts = [...plan]
  if (opts.protect && unplayable(clip, cuts, opts.protect)) return { ok: false, reason: 'unplayable' }
  let kept = keptRanges(clip, cuts, opts.minKeepMs, opts.protect)
  if (!kept.length) {
    if (!opts.removeEmpty) return { ok: true, doc, removedCount: 0, removedMs: 0, limited: false, removedClip: true }
    const removedMs = clipDurationMs(clip)
    track.clips.splice(track.clips.indexOf(clip), 1)
    if (isMainVideoTrack(track)) ripple(track)
    return finish(opts.afterCut ? opts.afterCut(doc, next) : next, { removedCount: cuts.length, removedMs, limited: false, removedClip: true })
  }
  const limit = (isOverlayTrack(track) ? TIMELINE_LIMITS.overlayClipsPerTrack : TIMELINE_LIMITS.clipsPerTrack) - (track.clips.length - 1)
  let limited = false
  while (kept.length > limit) {
    if (opts.overLimit === 'refuse') return { ok: false, reason: 'limit' }
    // Stay within the clip limit by keeping the shortest pauses
    limited = true
    const interior = cuts.map((cut, index) => ({ cut, index })).filter(({ cut }) => cut.from > clip.inMs && cut.to < clip.outMs)
    if (!interior.length) return { ok: false, reason: 'limit' }
    const shortest = interior.reduce((a, b) => (b.cut.to - b.cut.from < a.cut.to - a.cut.from ? b : a))
    cuts = cuts.filter((_, index) => index !== shortest.index)
    kept = keptRanges(clip, cuts, opts.minKeepMs, opts.protect)
  }
  const original = structuredClone(clip)
  const pieces = kept.map((range, index): TimelineClip => {
    const piece: TimelineClip = { ...structuredClone(original), id: index === 0 ? original.id : newId(next), inMs: range.from, outMs: range.to,
      fadeInMs: index === 0 ? original.fadeInMs : 0, fadeOutMs: index === kept.length - 1 ? original.fadeOutMs : 0 }
    if (index > 0) delete piece.transitionIn
    fitFades(piece)
    return piece
  })
  let start = original.startMs
  for (const piece of pieces) {
    piece.startMs = start
    start = clipEndMs(piece)
  }
  track.clips.splice(track.clips.indexOf(clip), 1, ...pieces)
  if (isMainVideoTrack(track)) ripple(track)
  const removedMs = clipDurationMs(original) - pieces.reduce((sum, piece) => sum + clipDurationMs(piece), 0)
  if (opts.captionLinkage && isMainVideoTrack(track) && next.textTracks) relinkCaptions(doc, next, original, track, opts.skipCaptions)
  return finish(opts.afterCut ? opts.afterCut(doc, next) : next, { removedCount: cuts.length, removedMs, limited, removedClip: false })
}

/**
 * Captions owned by the edited clip (the same ownership rule as caption linkage) move with their words. The draft's
 * linkage then shifts every caption by its owner's displacement, ours included: when ripple shrinks the clip's
 * incoming transition, its first piece starts later. That displacement is left out here so it applies once.
 */
function relinkCaptions(before: TimelineDoc, after: TimelineDoc, original: TimelineClip, track: TimelineTrack, skip?: ReadonlySet<string>) {
  const videos = before.tracks.filter(isMainVideoTrack).flatMap(t => t.clips)
  const pieces = track.clips.filter(piece => piece.id === original.id || !videos.some(video => video.id === piece.id))
  const end = clipEndMs(original)
  const shift = pieces[0]!.startMs - original.startMs
  for (const text of after.textTracks ?? []) {
    text.clips = text.clips.map(caption => {
      const owner = videos.findLast(video => caption.startMs >= video.startMs && caption.startMs < clipEndMs(video))
      if (owner?.id !== original.id || skip?.has(caption.id)) return caption
      const startMs = remap(original, pieces, caption.startMs)
      const captionEnd = textClipEndMs(caption)
      const endMs = captionEnd <= end ? remap(original, pieces, captionEnd) : clipEndMs(pieces.at(-1)!) + (captionEnd - end)
      return { ...caption, startMs: startMs - shift, durationMs: Math.max(TIMELINE_LIMITS.textMinMs, endMs - startMs) }
    }).sort((a, b) => a.startMs - b.startMs)
  }
}

export function setTrackDucking(doc: TimelineDoc, trackId: string, ducking: TrackDucking | null): PolishResult {
  const next = structuredClone(doc)
  const track = next.tracks.find(candidate => candidate.id === trackId)
  if (!track) return { ok: false, reason: 'missing' }
  if (!isAudioTrack(track)) return { ok: false, reason: 'kind' }
  if (ducking) track.ducking = { enabled: ducking.enabled, amountDb: ducking.amountDb ?? DEFAULT_DUCKING_DB }
  else delete track.ducking
  return finish(next, {})
}

export function setLoudnessTarget(doc: TimelineDoc, lufs: number | null): PolishResult {
  const next = structuredClone(doc)
  if (lufs === null) delete next.loudnessTargetLufs
  else next.loudnessTargetLufs = lufs
  return finish(next, {})
}
