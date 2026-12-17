import { clipEndMs, isAudioTrack, isMainVideoTrack, isOverlayTrack, textClipEndMs, type TimelineDoc, type TimelineTrack } from '@vis/protocol'

/**
 * A clip is under the playhead from its first frame up to, not including, its end: [startMs, endMs). This is what the
 * preview shows, so mismatch, the inspector banner and follow all use it. Only splitting needs the strict interior.
 */
export const covers = (span: { startMs: number; endMs: number }, at: number) => span.startMs <= at && at < span.endMs
const interior = (span: { startMs: number; endMs: number }, at: number) => span.startMs < at && at < span.endMs

// What the author sees first wins: the main picture, then overlays top-first, then captions, then sound.
// Hidden overlays and hidden caption tracks come last because nothing of them is on screen.
function trackRank(doc: TimelineDoc, track: TimelineTrack) {
  if (isMainVideoTrack(track)) return 0
  if (isOverlayTrack(track)) {
    const overlays = doc.tracks.filter(isOverlayTrack)
    return (track.hidden ? 4000 : 1000) + (overlays.length - overlays.indexOf(track))
  }
  return 3000 + doc.tracks.filter(isAudioTrack).indexOf(track)
}

type Candidate = { id: string; rank: number; media: boolean; startMs: number; endMs: number }

function candidates(doc: TimelineDoc): Candidate[] {
  const media = doc.tracks.flatMap(track => track.clips.map(clip => ({ id: clip.id, rank: trackRank(doc, track), media: true, startMs: clip.startMs, endMs: clipEndMs(clip) })))
  const text = (doc.textTracks ?? []).flatMap((track, index) => track.clips.map(clip => ({ id: clip.id, rank: (track.hidden ? 5000 : 2000) + index, media: false, startMs: clip.startMs, endMs: textClipEndMs(clip) })))
  // Stable sort keeps document order inside a rank
  return [...media, ...text].sort((a, b) => a.rank - b.rank)
}

/**
 * Clip IDs under the playhead in a deterministic priority order: main video, visible overlays top-first, captions,
 * audio, then hidden overlays and captions. `media` limits it to media clips, the only ones that split.
 */
export function clipsUnderPlayhead(doc: TimelineDoc, at: number, options: { media?: boolean } = {}): string[] {
  return candidates(doc).filter(clip => covers(clip, at) && (!options.media || clip.media)).map(clip => clip.id)
}

/** A split notice describes the playhead position it was raised at; any move, including playback frames, makes it stale. */
export const playheadMoved = (noticeAt: number, now: number) => now !== noticeAt

/** Start and end of a media or text clip, or undefined when the ID is not in the document. */
export function clipSpan(doc: TimelineDoc, id: string): { startMs: number; endMs: number } | undefined {
  for (const track of doc.tracks) {
    const clip = track.clips.find(candidate => candidate.id === id)
    if (clip) return { startMs: clip.startMs, endMs: clipEndMs(clip) }
  }
  for (const track of doc.textTracks ?? []) {
    const clip = track.clips.find(candidate => candidate.id === id)
    if (clip) return { startMs: clip.startMs, endMs: textClipEndMs(clip) }
  }
  return undefined
}

/** True when any selected media or text clip is under the playhead. */
export function selectionCovers(doc: TimelineDoc, selection: readonly string[], at: number) {
  return selection.some(id => { const span = clipSpan(doc, id); return !!span && covers(span, at) })
}

/**
 * 'other': something is selected, none of it is under the playhead, but another clip is (watching A while editing B).
 * 'outside': something is selected and the playhead is in a gap, over none of it nor any other clip.
 */
export type PlayheadMismatch = 'none' | 'other' | 'outside'

export function playheadMismatch(doc: TimelineDoc, selection: readonly string[], at: number): { mismatch: PlayheadMismatch; clipId: string | undefined } {
  if (!selection.length || selectionCovers(doc, selection, at)) return { mismatch: 'none', clipId: undefined }
  const clipId = clipsUnderPlayhead(doc, at).find(id => !selection.includes(id))
  return { mismatch: clipId ? 'other' : 'outside', clipId }
}

/**
 * What S (and the Split button) does. With nothing selected it cuts every media clip the playhead is inside; with a
 * selection it cuts only selected media clips the playhead is inside. A selection the playhead misses never falls
 * through to unselected clips: the caller explains why nothing happened and offers the clip under the playhead instead.
 * `clipId` is the clip to offer for selection (media or caption); `splitId` the media clip that could be split.
 */
export type SplitPlan =
  | { kind: 'split'; targets: string[] }
  | { kind: 'other'; clipId: string; splitId: string | undefined }
  | { kind: 'outside' }

export function planSplit(doc: TimelineDoc, selection: readonly string[], at: number): SplitPlan {
  const all = candidates(doc)
  const inside = (clip: Candidate) => clip.media && interior(clip, at)
  if (!selection.length) return { kind: 'split', targets: all.filter(inside).map(clip => clip.id) }
  const selected = all.filter(clip => selection.includes(clip.id))
  // A selected clip under the playhead means the author is where they think they are. On its first frame or on a
  // caption there is nothing to cut, so S stays a quiet no-op rather than a mismatch warning.
  if (selected.some(clip => covers(clip, at))) return { kind: 'split', targets: selected.filter(inside).map(clip => clip.id) }
  const others = all.filter(clip => !selection.includes(clip.id))
  const clipId = others.find(clip => covers(clip, at))?.id
  return clipId ? { kind: 'other', clipId, splitId: others.find(inside)?.id } : { kind: 'outside' }
}

/**
 * Follow playhead: select the clip the playhead has just entered. Returns the new selection, or null to leave it alone.
 * It acts only when the clip under the playhead changes, so a clip the author picks by hand stays selected until the
 * playhead moves on. It never replaces a multi-selection or a selected clip that is still under the playhead (a
 * caption over the picture), and it waits while a pointer gesture or a text field edit is in progress.
 */
export function followSelection(options: {
  enabled: boolean; interacting: boolean; selection: readonly string[]; previous: string | undefined; current: string | undefined; covered: boolean
}): readonly string[] | null {
  const { enabled, interacting, selection, previous, current, covered } = options
  if (!enabled || interacting || !current || current === previous) return null
  if (selection.length > 1 || covered) return null
  if (selection[0] === current) return null
  return [current]
}

/**
 * One step of follow over time. `hold` consumes an explicit seek (Jump to selected): the clip it lands on becomes the
 * previous one without being selected. Returns the selection to apply and the next previous clip.
 */
export function followStep(doc: TimelineDoc, at: number, state: {
  enabled: boolean; interacting: boolean; hold: boolean; selection: readonly string[]; previous: string | undefined
}): { select: readonly string[] | null; previous: string | undefined } {
  const current = clipsUnderPlayhead(doc, at)[0]
  if (state.hold) return { select: null, previous: current }
  const select = followSelection({ ...state, current, covered: selectionCovers(doc, state.selection, at) })
  // While interacting the previous clip stays put, so the release looks again at where the playhead ended up
  return { select, previous: state.interacting ? state.previous : current }
}
