import { z } from 'zod'
import { Id } from './common'
import { isAudioTrack, isMainVideoTrack, isOverlayTrack, TIMELINE_LIMITS, type TimelineClip, type TimelineDoc, type TimelineExportRange } from './timeline'

// RFC 0058 2.1: the contract of three-point edits, range edits and coordinated trims. The edits are pure functions of
// a document (timeline-edit-ops.ts), shared by the editor and canvas-core, so the two cannot drift apart. The stored
// TimelineDoc does not change: every result is an ordinary document.

/** Length of a still placed without a source or sequence length, as when it is dropped on a track */
export const EDIT_IMAGE_MS = 5000

/** In and Out as the author marked them; null is an unset mark */
export type EditMarks = { inMs: number | null; outMs: number | null }

/** durationMs undefined: unknown, for example while metadata loads. A clip then cannot grow past its current range. */
export type EditSourceBounds = { kind: 'video' | 'audio' | 'image'; durationMs?: number | undefined }

/**
 * Which track takes new clips, by source: picture for video and image sources, sound for audio sources. null means the
 * author turned that target off. Lift works on the targeted overlay and audio tracks. Editor state kept per timeline in
 * the browser, never in the document.
 */
export const TrackTargets = z.strictObject({ picture: Id.nullable(), sound: Id.nullable() })
export type TrackTargets = z.infer<typeof TrackTargets>

/** Saved targets that still name a track of the right kind; anything else falls back to the main and first audio track. */
export function resolveTrackTargets(doc: Pick<TimelineDoc, 'tracks'>, saved?: TrackTargets): TrackTargets {
  const pick = (id: string | null | undefined, fits: (track: TimelineDoc['tracks'][number]) => boolean, fallback: (track: TimelineDoc['tracks'][number]) => boolean) =>
    id === null || (id !== undefined && doc.tracks.some(track => track.id === id && fits(track))) ? id : doc.tracks.find(fallback)?.id ?? null
  return {
    picture: pick(saved?.picture, track => isMainVideoTrack(track) || isOverlayTrack(track), isMainVideoTrack),
    sound: pick(saved?.sound, isAudioTrack, isAudioTrack),
  }
}

export type ThreePointInput = {
  source: EditMarks & EditSourceBounds
  sequence: EditMarks
  playheadMs: number
}
/** ignored: four marks disagreed, so the source Out was dropped; the UI says so. Speed is never changed to fit. */
export type ThreePoint = { ok: true; startMs: number; inMs: number; outMs: number; ignored?: 'sourceOut' } | { ok: false; reason: 'duration' | 'invalid' }

/**
 * Where a source range lands. The sequence range decides the length when both its marks are set; otherwise the source
 * range does, and a lone sequence Out is the end of the clip. Without sequence marks the clip starts at the playhead.
 */
export function resolveThreePoint({ source, sequence, playheadMs }: ThreePointInput): ThreePoint {
  const whole = (value: number | null) => value === null || (Number.isInteger(value) && value >= 0)
  if (![source.inMs, source.outMs, sequence.inMs, sequence.outMs].every(whole) || !Number.isFinite(playheadMs)) return { ok: false, reason: 'invalid' }
  const ranged = sequence.inMs !== null && sequence.outMs !== null
  const span = ranged ? sequence.outMs! - sequence.inMs! : null
  if (span !== null && span <= 0) return { ok: false, reason: 'invalid' }
  const place = (inMs: number, outMs: number, ignored = false): ThreePoint => {
    const startMs = sequence.inMs ?? (sequence.outMs !== null ? sequence.outMs - (outMs - inMs) : Math.max(0, Math.round(playheadMs)))
    // A lone sequence Out leaves less room than the source range needs
    if (startMs < 0) return { ok: false, reason: 'duration' }
    return { ok: true, startMs, inMs, outMs, ...(ignored ? { ignored: 'sourceOut' as const } : {}) }
  }
  if (source.kind === 'image') {
    const length = span ?? EDIT_IMAGE_MS
    return length < TIMELINE_LIMITS.imageMinMs ? { ok: false, reason: 'duration' } : place(0, length)
  }
  const end = source.durationMs === undefined ? undefined : Math.floor(source.durationMs)
  if (end === undefined || end < 1) return { ok: false, reason: 'duration' }
  if (source.inMs !== null && source.outMs !== null && source.outMs <= source.inMs) return { ok: false, reason: 'invalid' }
  if (span === null) {
    const inMs = source.inMs ?? 0
    const outMs = Math.min(source.outMs ?? end, end)
    return outMs <= inMs ? { ok: false, reason: 'duration' } : place(inMs, outMs)
  }
  // Only a source Out: it stays the end of the clip and the In is counted back from it
  const inMs = source.inMs ?? (source.outMs !== null ? source.outMs - span : 0)
  const outMs = inMs + span
  if (inMs < 0 || outMs > end) return { ok: false, reason: 'duration' }
  return place(inMs, outMs, source.inMs !== null && source.outMs !== null && source.outMs !== outMs)
}

export type TimelineEdit =
  /**
   * A new clip at startMs. trackId null creates the missing main or first audio track. insert: later clips of that
   * track move by the clip's length, and a clip under startMs is split. overwrite: what lay under the clip goes and
   * nothing else moves. Past the end of the main track, where a hole is not allowed, the clip joins the end.
   */
  | { kind: 'place'; mode: 'insert' | 'overwrite'; trackId: string | null; startMs: number
      clip: { source: TimelineClip['source']; media: EditSourceBounds['kind']; inMs: number; outMs: number } }
  /** Clears a range on overlay and audio tracks and leaves the gap. The main track cannot have one. */
  | { kind: 'lift'; trackIds: readonly string[]; range: TimelineExportRange }
  /** Removes a range from the main track and closes it. Other tracks stay, except linked captions. */
  | { kind: 'extract'; range: TimelineExportRange }
  /** Moves the cut before clipId; both neighbours change and nothing else moves. deltaMs is timeline time. */
  | { kind: 'roll'; clipId: string; deltaMs: number }
  /** Shows a later (positive) or earlier part of the source in the same place. deltaMs is source time. */
  | { kind: 'slip'; clipId: string; deltaMs: number }
  /** Moves a clip between two touching neighbours, which give and take the time. deltaMs is timeline time. */
  | { kind: 'slide'; clipId: string; deltaMs: number }

export type TimelineEditOptions = {
  boundsOf(source: TimelineClip['source']): EditSourceBounds | undefined
  newId(): string
  /** Captions follow the main track by the rules of each edit; the result must not be linked a second time */
  linkCaptions: boolean
}

/**
 * missing: no such track or clip, or no touching neighbour. kind: the edit does not apply to this track or source.
 * range: the range is empty or holds nothing to remove. duration: a remaining piece would be too short. captions: a
 * linked caption would overlap another. limit: a document limit. invalid: a number that is not a usable time.
 */
export type TimelineEditReason = 'missing' | 'kind' | 'range' | 'duration' | 'captions' | 'limit' | 'invalid'
export type TimelineEditResult =
  /** clipId: the placed or trimmed clip. valueMs: the applied start or delta; boundHit when that is not the requested one. */
  | { ok: true; doc: TimelineDoc; clipId?: string; valueMs?: number; boundHit: boolean }
  | { ok: false; reason: TimelineEditReason }
