// RFC 0058 2.1: what the editor remembers around the shared edits: source marks, track targets and the trim in progress.
// None of it is in the document. The edits themselves exist only in protocol (editTimeline).
import { editTimeline, isAudioTrack, resolveTrackTargets, TrackTargets, type EditMarks, type TimelineDoc, type TimelineEdit, type TimelineEditOptions, type TimelineEditReason, type TimelineEditResult, type TimelineTrack } from '@vis/protocol'
import { locateClip, sameClip, sameDocument } from './edit'
import type { TrimTool } from './shortcuts'

/** What the source monitor shows: one asset version, pinned when it was opened */
export type EditSource = { nodeId: string; assetVersionId: string; kind: 'video' | 'audio' | 'image' }

/** Marks by asset version, kept until the editor closes */
export type SourceMarks = ReadonlyMap<string, EditMarks>
export const NO_MARKS: EditMarks = { inMs: null, outMs: null }
export const marksOf = (marks: SourceMarks, assetVersionId: string | undefined): EditMarks => (assetVersionId && marks.get(assetVersionId)) || NO_MARKS
export const withMarks = (marks: SourceMarks, assetVersionId: string, next: EditMarks): SourceMarks => new Map(marks).set(assetVersionId, next)

// Per timeline node and local to this browser, like caption linkage
const targetsKey = (nodeId: string) => `vis.timeline.trackTargets.${nodeId}`
// Names no track, so resolveTrackTargets falls back. Saving one choice must not also record the other target as off.
const UNSET_TARGET = 'default'

export function readTrackTargets(nodeId: string): TrackTargets | undefined {
  try { return TrackTargets.safeParse(JSON.parse(localStorage.getItem(targetsKey(nodeId)) ?? 'null')).data } catch { return undefined }
}
export function writeTrackTargets(nodeId: string, targets: TrackTargets): void {
  try { localStorage.setItem(targetsKey(nodeId), JSON.stringify(targets)) } catch {}
}

type TargetSlot = keyof TrackTargets
const slotOf = (track: Pick<TimelineTrack, 'kind'>): TargetSlot => isAudioTrack(track) ? 'sound' : 'picture'
export const isTarget = (targets: TrackTargets, track: Pick<TimelineTrack, 'id' | 'kind'>) => targets[slotOf(track)] === track.id

/** Targets this track, in place of the other one of its kind, or turns its target off */
export function toggleTrackTarget(doc: Pick<TimelineDoc, 'tracks'>, saved: TrackTargets | undefined, track: Pick<TimelineTrack, 'id' | 'kind'>): TrackTargets {
  return { ...(saved ?? { picture: UNSET_TARGET, sound: UNSET_TARGET }), [slotOf(track)]: isTarget(resolveTrackTargets(doc, saved), track) ? null : track.id }
}

/** Where a new clip goes; trackId null asks editTimeline to create the missing track. 'off' is the author's choice. */
export function placeTarget(doc: Pick<TimelineDoc, 'tracks'>, saved: TrackTargets | undefined, media: EditSource['kind']): { trackId: string | null } | 'off' {
  const slot = media === 'audio' ? 'sound' : 'picture'
  return saved?.[slot] === null ? 'off' : { trackId: resolveTrackTargets(doc, saved)[slot] }
}

export type ActiveTrimTool = Exclude<TrimTool, 'select'>

/**
 * The edit a pointer or nudge distance asks for. The picture follows the pointer in a slip: moving right brings earlier
 * source into view, and a double-speed clip passes two source milliseconds per timeline millisecond.
 */
export function trimEdit(tool: ActiveTrimTool, clipId: string, timelineMs: number, speed = 1): TimelineEdit {
  // Adding zero turns -0 into 0
  return { kind: tool, clipId, deltaMs: Math.round(tool === 'slip' ? -timelineMs * speed : timelineMs) + 0 }
}

export type TrimGesture = {
  tool: ActiveTrimTool
  clipId: string
  trackId: string
  speed: number
  /** The document at pointer down; every preview starts from it, so rounding never adds up over a drag */
  doc: TimelineDoc
  /** Timeline time under the pointer at pointer down, and where the moving cut or clip started */
  originMs: number
  anchorMs: number
  moved: boolean
  guide: number | null
  result: TimelineEditResult | null
}

/** A roll holds the cut before clipId, so the Out edge of a clip rolls the clip after it; null without one */
export function beginTrim(doc: TimelineDoc, tool: ActiveTrimTool, clipId: string, edge: 'in' | 'out', originMs: number): TrimGesture | null {
  const entry = locateClip(doc, clipId)
  if (!entry) return null
  const clip = tool === 'roll' && edge === 'out' ? entry.track.clips[entry.track.clips.indexOf(entry.clip) + 1] : entry.clip
  if (!clip) return null
  return { tool, clipId: clip.id, trackId: entry.track.id, speed: clip.speed ?? 1, doc, originMs, anchorMs: clip.startMs, moved: false, guide: null, result: null }
}

/** One preview step; deltaMs is the whole distance since pointer down, in timeline time */
export function moveTrim(gesture: TrimGesture, deltaMs: number, options: TimelineEditOptions, guide: number | null = null, edit = editTimeline): TrimGesture {
  return { ...gesture, moved: true, guide, result: edit(gesture.doc, trimEdit(gesture.tool, gesture.clipId, deltaMs, gesture.speed), options) }
}

export type TrimOutcome =
  | { kind: 'none' }
  /** Another revision or edit arrived since pointer down; a clean draft adopts one silently, so it is checked here */
  | { kind: 'changed' }
  | { kind: 'refused'; reason: TimelineEditReason }
  | { kind: 'commit'; doc: TimelineDoc; boundHit: boolean }

export function endTrim(gesture: TrimGesture, current: TimelineDoc): TrimOutcome {
  if (!gesture.moved || !gesture.result) return { kind: 'none' }
  if (trimStale(gesture, current)) return { kind: 'changed' }
  return gesture.result.ok ? { kind: 'commit', doc: gesture.result.doc, boundHit: gesture.result.boundHit } : { kind: 'refused', reason: gesture.result.reason }
}
export const trimStale = (gesture: TrimGesture, current: TimelineDoc) => gesture.doc !== current && !sameDocument(gesture.doc, current)

/** Clips of a track while a trim is previewed; unchanged clips keep their identity, so only the moving ones redraw */
export function previewClips(track: TimelineTrack, preview: TimelineDoc | null): TimelineTrack['clips'] {
  const next = preview?.tracks.find(candidate => candidate.id === track.id)
  if (!next) return track.clips
  return next.clips.map(clip => track.clips.find(before => sameClip(before, clip)) ?? clip)
}

export type RefusalKey = 'targetOff' | 'placeKind' | 'placeDuration' | 'liftMain' | 'nothingInRange' | 'pieceTooShort' | 'captionsCollide' | 'editLimit' | 'editInvalid' | 'noNeighbour' | 'slipStill' | 'clipGone'

/** Which sentence explains a refusal; the raw reason means different things in different edits */
export function refusalKey(kind: TimelineEdit['kind'], reason: TimelineEditReason): RefusalKey {
  switch (reason) {
    case 'missing': return kind === 'place' ? 'targetOff' : kind === 'roll' || kind === 'slide' ? 'noNeighbour' : 'clipGone'
    case 'kind': return kind === 'lift' ? 'liftMain' : kind === 'slip' ? 'slipStill' : 'placeKind'
    case 'range': return 'nothingInRange'
    case 'duration': return kind === 'place' ? 'placeDuration' : 'pieceTooShort'
    case 'captions': return 'captionsCollide'
    case 'limit': return 'editLimit'
    case 'invalid': return 'editInvalid'
  }
}
