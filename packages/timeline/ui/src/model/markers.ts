import { TIMELINE_LIMITS, TimelineDoc, clipEndMs, sourceTimeAt, type TimelineClip, type TimelineMarker, type TimelineMarkerKind } from '@vis/protocol'

/**
 * Issues #27/#28: cue and beat markers on the timeline clock. Every function returns a whole new document, so each
 * change reaches the draft as one edit and one undo step. Markers never touch tracks, so a locked track is never
 * changed by them. An empty list is removed from the document, keeping marker-free documents exactly as before.
 */

export type MarkerReason = 'limit' | 'missing' | 'invalid'
export type MarkerResult = { ok: true; doc: TimelineDoc; id?: string } | { ok: false; reason: MarkerReason }
export type BeatImport = { ok: true; doc: TimelineDoc; added: number; limited: boolean } | { ok: false; reason: MarkerReason | 'noBeats' }

const clampTime = (ms: number) => Math.min(TIMELINE_LIMITS.maxDurationMs, Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0)))
const byTime = (a: TimelineMarker, b: TimelineMarker) => a.timeMs - b.timeMs || (a.kind === b.kind ? 0 : a.kind === 'cue' ? -1 : 1) || a.id.localeCompare(b.id)

export function markersOf(doc: Pick<TimelineDoc, 'markers'>): readonly TimelineMarker[] {
  return doc.markers ?? []
}

/** The document with these markers, sorted; no markers removes the field. */
export function withMarkers(doc: TimelineDoc, markers: readonly TimelineMarker[]): TimelineDoc {
  const { markers: _previous, ...rest } = doc
  if (!markers.length) return rest
  return { ...rest, markers: [...markers].sort(byTime) }
}

function finish(doc: TimelineDoc, id?: string): MarkerResult {
  const parsed = TimelineDoc.safeParse(doc)
  return parsed.success ? { ok: true, doc: parsed.data, ...(id ? { id } : {}) } : { ok: false, reason: 'invalid' }
}

export function newMarkerId(doc: Pick<TimelineDoc, 'markers'>): string {
  const used = new Set(markersOf(doc).map(marker => marker.id))
  let id: string
  do { id = `mk_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}` } while (used.has(id))
  return id
}

/**
 * Add a marker at timeMs, clamped to the timeline clock and rounded to a millisecond. A cue on the exact time of an
 * existing cue adds nothing and returns that cue, so pressing M twice never stacks invisible duplicates.
 */
export function addMarker(doc: TimelineDoc, timeMs: number, kind: TimelineMarkerKind = 'cue', extra: Pick<TimelineMarker, 'label' | 'color'> = {}): MarkerResult {
  const at = clampTime(timeMs)
  const markers = markersOf(doc)
  const existing = markers.find(marker => marker.kind === kind && marker.timeMs === at)
  if (existing) return { ok: true, doc, id: existing.id }
  if (markers.length >= TIMELINE_LIMITS.markers) return { ok: false, reason: 'limit' }
  const id = newMarkerId(doc)
  const marker: TimelineMarker = { id, timeMs: at, kind, ...(extra.label?.trim() ? { label: extra.label.trim() } : {}), ...(extra.color ? { color: extra.color } : {}) }
  return finish(withMarkers(doc, [...markers, marker]), id)
}

/** Change a marker's time, label or color; an empty label removes it. */
export function updateMarker(doc: TimelineDoc, id: string, patch: { timeMs?: number; label?: string | null; color?: string | null }): MarkerResult {
  const markers = markersOf(doc)
  const current = markers.find(marker => marker.id === id)
  if (!current) return { ok: false, reason: 'missing' }
  const next: TimelineMarker = { ...current }
  if (patch.timeMs !== undefined) next.timeMs = clampTime(patch.timeMs)
  if (patch.label !== undefined) {
    const label = patch.label?.replace(/\s+/g, ' ').trim()
    if (label) next.label = label.slice(0, TIMELINE_LIMITS.markerLabelChars)
    else delete next.label
  }
  if (patch.color !== undefined) {
    if (patch.color) next.color = patch.color
    else delete next.color
  }
  return finish(withMarkers(doc, markers.map(marker => marker.id === id ? next : marker)), id)
}

export function removeMarker(doc: TimelineDoc, id: string): MarkerResult {
  const markers = markersOf(doc)
  if (!markers.some(marker => marker.id === id)) return { ok: false, reason: 'missing' }
  return finish(withMarkers(doc, markers.filter(marker => marker.id !== id)))
}

export function removeBeatMarkers(doc: TimelineDoc): MarkerResult {
  const markers = markersOf(doc)
  if (!markers.some(marker => marker.kind === 'beat')) return { ok: false, reason: 'missing' }
  return finish(withMarkers(doc, markers.filter(marker => marker.kind === 'cue')))
}

/**
 * Timeline times of a clip's detected beats: beats inside the clip's source range, through its speed. Beats are
 * source milliseconds of the clip's pinned version, so trimming or moving the clip moves them with it.
 */
export function clipBeatTimes(clip: Pick<TimelineClip, 'startMs' | 'inMs' | 'outMs' | 'speed'>, beatsMs: readonly number[]): number[] {
  const speed = clip.speed ?? 1
  const end = clipEndMs(clip)
  const times: number[] = []
  for (const beat of beatsMs) {
    if (beat < clip.inMs || beat >= clip.outMs) continue
    const at = Math.round(clip.startMs + (beat - clip.inMs) / speed)
    if (at < end && (!times.length || at > times.at(-1)!)) times.push(at)
  }
  return times
}

/**
 * Apply beats to markers: replace every beat marker with these times in one edit, keeping all cues. When cues and
 * beats together would pass the marker limit, the earliest beats are kept and `limited` says so.
 */
export function applyBeatMarkers(doc: TimelineDoc, timesMs: readonly number[]): BeatImport {
  const cues = markersOf(doc).filter(marker => marker.kind === 'cue')
  const times = [...new Set(timesMs.map(clampTime))].sort((a, b) => a - b)
  if (!times.length) return { ok: false, reason: 'noBeats' }
  const room = TIMELINE_LIMITS.markers - cues.length
  if (room <= 0) return { ok: false, reason: 'limit' }
  const kept = times.slice(0, room)
  const used = new Set(cues.map(marker => marker.id))
  const beats = kept.map((timeMs, index) => {
    let id = `bt_${index.toString(36)}_${timeMs.toString(36)}`
    while (used.has(id)) id = `${id}_`
    used.add(id)
    return { id, timeMs, kind: 'beat' as const }
  })
  const result = finish(withMarkers(doc, [...cues, ...beats]))
  return result.ok ? { ok: true, doc: result.doc, added: beats.length, limited: kept.length < times.length } : result
}

/** Marker times for 8 px snapping; snapCandidates adds them beside clip edges and the playhead. */
export function markerTimes(doc: Pick<TimelineDoc, 'markers'>): number[] {
  return markersOf(doc).map(marker => marker.timeMs)
}

/** Markers inside [fromMs, toMs], so a long beat grid renders only what is on screen. */
export function visibleMarkers(doc: Pick<TimelineDoc, 'markers'>, fromMs: number, toMs: number): readonly TimelineMarker[] {
  return markersOf(doc).filter(marker => marker.timeMs >= fromMs && marker.timeMs <= toMs)
}

/** Beats of a clip in timeline time within a window, for the waveform overlay. */
export function visibleClipBeats(clip: Pick<TimelineClip, 'startMs' | 'inMs' | 'outMs' | 'speed'>, beatsMs: readonly number[], fromMs: number, toMs: number): number[] {
  const lo = Math.max(clip.inMs, sourceTimeAt(clip, fromMs))
  const hi = Math.min(clip.outMs, sourceTimeAt(clip, toMs))
  return clipBeatTimes(clip, beatsMs.filter(beat => beat >= lo && beat <= hi))
}
