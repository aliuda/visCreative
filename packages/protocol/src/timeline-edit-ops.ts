import {
  clipDurationMs, clipEndMs, imageMaxMs, isAudioTrack, isMainVideoTrack, isOverlayTrack, sourceTimeAt, textClipEndMs,
  TIMELINE_LIMITS, TimelineDoc, type OverlayPlacement, type TimelineClip, type TimelineTrack,
} from './timeline'
import type { TimelineEdit, TimelineEditOptions, TimelineEditReason, TimelineEditResult } from './timeline-edit'

// RFC 0058 2.1: the one implementation of the edits in timeline-edit.ts, and of the helpers the editor and
// timeline.patch used to keep separately.

/** Where a new overlay clip sits: centred at a quarter of the output width */
export const DEFAULT_OVERLAY_PLACEMENT: OverlayPlacement = Object.freeze({ x: 0.5, y: 0.5, width: 0.25, opacity: 1 })

/**
 * Places main-track clips end to end from zero, overlapping only by their transitions, and drops the first clip's
 * transition. Never shortens a transition: the editor's ripple does that first, a patch refuses instead.
 */
export function layoutMainTrack(track: Pick<TimelineTrack, 'clips'>): void {
  delete track.clips[0]?.transitionIn
  let start = 0
  for (const clip of track.clips) {
    clip.startMs = start - (clip.transitionIn?.durationMs ?? 0)
    start = clipEndMs(clip)
  }
}

/** Shortens the fades of a clip to its length, the fade in first */
export function fitClipFades(clip: TimelineClip): void {
  const length = clipDurationMs(clip)
  clip.fadeInMs = Math.min(clip.fadeInMs, length, TIMELINE_LIMITS.maxFadeMs)
  clip.fadeOutMs = Math.min(clip.fadeOutMs, length - clip.fadeInMs, TIMELINE_LIMITS.maxFadeMs)
}

/**
 * Caption linkage (RFC 0024 d.4) for edits that move whole main-track clips: text that starts inside a clip moves with
 * it and is deleted with it. undefined when moved text would overlap or pass the length limit. editTimeline applies
 * its own rules, because a roll or slide moves a clip's start without moving what is on screen there.
 */
export function linkMainCaptions(before: TimelineDoc, after: TimelineDoc): TimelineDoc | undefined {
  const videos = before.tracks.filter(isMainVideoTrack).flatMap(track => track.clips)
  const remaining = new Map(after.tracks.filter(isMainVideoTrack).flatMap(track => track.clips).map(clip => [clip.id, clip]))
  if (!videos.some(clip => !remaining.has(clip.id) || remaining.get(clip.id)!.startMs !== clip.startMs)) return after
  const previousText = new Map((before.textTracks ?? []).flatMap(track => track.clips).map(clip => [clip.id, clip]))
  const textTracks = (after.textTracks ?? []).map(track => ({
    ...track,
    clips: track.clips.flatMap(clip => {
      const previous = previousText.get(clip.id)
      if (!previous) return [clip]
      // Reverse order makes the incoming shot own captions in a transition overlap
      const owner = videos.findLast(video => previous.startMs >= video.startMs && previous.startMs < clipEndMs(video))
      if (!owner) return [clip]
      const next = remaining.get(owner.id)
      if (!next) return []
      const delta = next.startMs - owner.startMs
      return [delta ? { ...clip, startMs: clip.startMs + delta } : clip]
    }).sort((a, b) => a.startMs - b.startMs),
  }))
  for (const track of textTracks) {
    for (let i = 0; i < track.clips.length; i++) {
      const clip = track.clips[i]!
      if (clip.startMs < 0 || textClipEndMs(clip) > TIMELINE_LIMITS.maxDurationMs || (i > 0 && clip.startMs < textClipEndMs(track.clips[i - 1]!))) {
        return undefined
      }
    }
  }
  return { ...after, ...(after.textTracks ? { textTracks } : {}) }
}

class Refuse extends Error {
  constructor(readonly reason: TimelineEditReason) { super(reason) }
}
const refuse = (reason: TimelineEditReason): never => { throw new Refuse(reason) }

/**
 * Applies one edit to a copy of doc; the input is never changed. The result has passed TimelineDoc. A gesture calls it
 * with the document it started from and its total delta, not once per pointer move on the previous result.
 */
export function editTimeline(input: TimelineDoc, edit: TimelineEdit, options: TimelineEditOptions): TimelineEditResult {
  const doc = structuredClone(input)
  try {
    const extra = applyEdit(doc, edit, options)
    const parsed = TimelineDoc.safeParse(doc)
    return parsed.success ? { ok: true, doc: parsed.data, ...extra } : { ok: false, reason: 'limit' }
  } catch (error) {
    if (error instanceof Refuse) return { ok: false, reason: error.reason }
    throw error
  }
}

function applyEdit(doc: TimelineDoc, edit: TimelineEdit, opts: TimelineEditOptions): { clipId?: string; valueMs?: number; boundHit: boolean } {
  const isImage = (clip: TimelineClip) => opts.boundsOf(clip.source)?.kind === 'image'
  const freshId = () => {
    const used = new Set([...doc.tracks, ...doc.textTracks ?? []].flatMap(track => [track.id, ...track.clips.map(clip => clip.id)]))
    let candidate = opts.newId()
    while (used.has(candidate)) candidate = opts.newId()
    return candidate
  }
  const leftOf = (clip: TimelineClip, at: number): TimelineClip | null => {
    if (clipEndMs(clip) <= at) return clip
    const part = structuredClone(clip)
    part.fadeOutMs = 0
    if (isImage(clip)) {
      part.outMs = at - clip.startMs
      if (part.outMs < TIMELINE_LIMITS.imageMinMs) refuse('duration')
    } else {
      part.outMs = Math.round(sourceTimeAt(clip, at))
      while (part.outMs > part.inMs && clipEndMs(part) > at) part.outMs--
      if (clipDurationMs(part) < 1) return null
    }
    fitClipFades(part)
    return part
  }
  const rightOf = (clip: TimelineClip, at: number): TimelineClip | null => {
    if (clip.startMs >= at) return clip
    const part = structuredClone(clip)
    const end = clipEndMs(clip)
    part.fadeInMs = 0
    delete part.transitionIn
    if (isImage(clip)) {
      part.outMs = end - at
      part.startMs = at
      if (part.outMs < TIMELINE_LIMITS.imageMinMs) refuse('duration')
    } else {
      part.inMs = Math.round(sourceTimeAt(clip, at))
      while (part.inMs < part.outMs && end - clipDurationMs(part) < at) part.inMs++
      if (clipDurationMs(part) < 1) return null
      part.startMs = end - clipDurationMs(part)
    }
    fitClipFades(part)
    return part
  }
  const shiftCaptions = (move: (at: number) => number | null) => {
    if (!opts.linkCaptions) return
    for (const track of doc.textTracks ?? []) {
      track.clips = track.clips
        .flatMap(clip => {
          const to = move(clip.startMs)
          return to === null ? [] : [{ ...clip, startMs: to }]
        })
        .sort((a, b) => a.startMs - b.startMs)
      track.clips.forEach((clip, i) => {
        if (clip.startMs < 0 || textClipEndMs(clip) > TIMELINE_LIMITS.maxDurationMs || (i > 0 && clip.startMs < textClipEndMs(track.clips[i - 1]!))) {
          refuse('captions')
        }
      })
    }
  }
  const spliceMain = (track: TimelineTrack, a: number, b: number, middle: TimelineClip[]) => {
    const total = track.clips.length ? clipEndMs(track.clips.at(-1)!) : 0
    const leftIndex = track.clips.findIndex(clip => clipEndMs(clip) >= a)
    const left = leftIndex < 0 ? [...track.clips] : track.clips.slice(0, leftIndex)
    if (leftIndex >= 0 && track.clips[leftIndex]!.startMs < a) {
      const part = leftOf(track.clips[leftIndex]!, a)
      if (part) left.push(part)
    }
    const rightIndex = track.clips.findLastIndex(clip => clip.startMs <= b)
    const right = track.clips.slice(rightIndex + 1).map(clip => structuredClone(clip))
    if (rightIndex >= 0 && clipEndMs(track.clips[rightIndex]!) > b) {
      const part = rightOf(track.clips[rightIndex]!, b)
      if (part) right.unshift(structuredClone(part))
    }
    if (right[0]) {
      delete right[0].transitionIn
      if (left.some(clip => clip.id === right[0]!.id)) right[0].id = freshId()
    }
    track.clips = [...left, ...middle, ...right]
    layoutMainTrack(track)
    const shift = right[0] ? right[0].startMs - b : 0
    shiftCaptions(at => (at < a || at >= total ? at : at < b ? null : at + shift))
  }
  const clearLane = (track: TimelineTrack, a: number, b: number) => {
    track.clips = track.clips.flatMap(clip => {
      if (clipEndMs(clip) <= a || clip.startMs >= b) return [clip]
      const left = clip.startMs < a ? leftOf(clip, a) : null
      const right = clipEndMs(clip) > b ? rightOf(clip, b) : null
      if (left && right) right.id = freshId()
      return [left, right].filter(part => part !== null)
    })
  }

  const main = doc.tracks.find(isMainVideoTrack)
  if ('range' in edit && !(Number.isInteger(edit.range.startMs) && Number.isInteger(edit.range.endMs) && edit.range.startMs >= 0 && edit.range.endMs > edit.range.startMs)) {
    refuse('range')
  }

  if (edit.kind === 'extract') {
    if (!main?.clips.length || edit.range.startMs >= clipEndMs(main.clips.at(-1)!)) return refuse('range')
    spliceMain(main, edit.range.startMs, edit.range.endMs, [])
    return { boundHit: false }
  }

  if (edit.kind === 'lift') {
    if (!edit.trackIds.length) refuse('missing')
    let hit = false
    const tracks = edit.trackIds.map(tid =>
      doc.tracks.find(track => track.id === tid)
      ?? refuse(doc.textTracks?.some(track => track.id === tid) ? 'kind' : 'missing'),
    )
    for (const track of tracks) {
      if (isMainVideoTrack(track)) refuse('kind')
      hit ||= track.clips.some(clip => clip.startMs < edit.range.endMs && clipEndMs(clip) > edit.range.startMs)
      clearLane(track, edit.range.startMs, edit.range.endMs)
    }
    if (!hit) refuse('range')
    return { boundHit: false }
  }

  if (edit.kind === 'place') {
    const { clip: spec } = edit
    if (!Number.isFinite(edit.startMs) || !Number.isInteger(spec.inMs) || !Number.isInteger(spec.outMs) || spec.inMs < 0 || spec.outMs <= spec.inMs) {
      refuse('invalid')
    }
    let track = edit.trackId === null
      ? undefined
      : doc.tracks.find(candidate => candidate.id === edit.trackId)
        ?? refuse(doc.textTracks?.some(candidate => candidate.id === edit.trackId) ? 'kind' : 'missing')
    if (!track) {
      const kind = spec.media === 'audio' ? 'audio' as const : 'video' as const
      if (doc.tracks.some(candidate => candidate.kind === kind)) refuse('missing')
      track = { id: freshId(), kind, muted: false, volume: 1, clips: [] }
      if (kind === 'video') doc.tracks.unshift(track)
      else doc.tracks.push(track)
    }
    if (isAudioTrack(track) ? spec.media === 'image' : spec.media === 'audio') refuse('kind')
    const length = spec.outMs - spec.inMs
    if (spec.media === 'image'
      ? spec.inMs !== 0 || length < TIMELINE_LIMITS.imageMinMs || length > imageMaxMs(track)
      : spec.outMs > (opts.boundsOf(spec.source)?.durationMs ?? Infinity)) {
      refuse('duration')
    }
    const placed: TimelineClip = {
      id: freshId(), source: { ...spec.source }, startMs: 0, inMs: spec.inMs, outMs: spec.outMs,
      volume: 1, fadeInMs: 0, fadeOutMs: 0,
      ...(isOverlayTrack(track) ? { overlay: { ...DEFAULT_OVERLAY_PLACEMENT } } : {}),
    }
    let at = Math.max(0, Math.round(edit.startMs))
    if (isMainVideoTrack(track)) {
      at = Math.min(at, track.clips.length ? clipEndMs(track.clips.at(-1)!) : 0)
      spliceMain(track, at, edit.mode === 'insert' ? at : at + length, [placed])
      at = placed.startMs
    } else {
      clearLane(track, at, edit.mode === 'insert' ? at : at + length)
      if (edit.mode === 'insert') {
        for (const other of track.clips) if (other.startMs >= at) other.startMs += length
      }
      placed.startMs = at
      track.clips = [...track.clips, placed].sort((a, b) => a.startMs - b.startMs)
    }
    return { clipId: placed.id, valueMs: at, boundHit: at !== edit.startMs }
  }

  if (!Number.isFinite(edit.deltaMs)) refuse('invalid')
  const track = doc.tracks.find(candidate => candidate.clips.some(clip => clip.id === edit.clipId)) ?? refuse('missing')
  const index = track.clips.findIndex(clip => clip.id === edit.clipId)
  const clip = track.clips[index]!
  const wanted = Math.round(edit.deltaMs)
  const done = (value: number) => ({ clipId: clip.id, valueMs: value, boundHit: value !== wanted })

  if (edit.kind === 'slip') {
    if (isImage(clip)) refuse('kind')
    const maxLater = Math.max(0, Math.floor(opts.boundsOf(clip.source)?.durationMs ?? 0) - clip.outMs)
    const applied = Math.max(-clip.inMs, Math.min(maxLater, wanted)) + 0
    clip.inMs += applied
    clip.outMs += applied
    return done(applied)
  }

  const isMain = isMainVideoTrack(track)
  const left = track.clips[index - 1]
  const right = edit.kind === 'roll' ? clip : track.clips[index + 1]
  if (!left || !right) return refuse('missing')
  if (!isMain && (clipEndMs(left) !== clip.startMs || (right !== clip && clipEndMs(clip) !== right.startMs))) {
    refuse('missing')
  }
  const minLength = (target: TimelineClip) => Math.max(
    isImage(target) ? TIMELINE_LIMITS.imageMinMs : 1,
    (target.transitionIn?.durationMs ?? 0) + (track.clips[track.clips.indexOf(target) + 1]?.transitionIn?.durationMs ?? 0),
  )
  const maxGrow = (target: TimelineClip, head: boolean) => Math.max(
    0,
    isImage(target)
      ? imageMaxMs(track) - clipDurationMs(target)
      : Math.floor((head ? target.inMs : Math.floor(opts.boundsOf(target.source)?.durationMs ?? target.outMs) - target.outMs) / (target.speed ?? 1)),
  )
  const spare = (target: TimelineClip) => Math.max(0, clipDurationMs(target) - minLength(target))
  const hi = Math.min(maxGrow(left, false), spare(right))
  const lo = -Math.min(spare(left), maxGrow(right, true))
  let applied = Math.max(lo, Math.min(hi, wanted)) + 0
  const projectedLength = (target: TimelineClip, delta: number) => (
    isImage(target)
      ? clipDurationMs(target) + delta
      : Math.round((target.outMs - target.inMs + Math.round(Math.abs(delta) * (target.speed ?? 1)) * Math.sign(delta)) / (target.speed ?? 1))
  )
  while (applied && ((applied < 0 && projectedLength(left, applied) < minLength(left)) || (applied > 0 && projectedLength(right, -applied) < minLength(right)))) {
    applied -= Math.sign(applied)
  }

  const end = clipEndMs(right)
  const from = clip.startMs
  const until = right.startMs
  if (isImage(left)) left.outMs += applied
  else left.outMs += Math.round(applied * (left.speed ?? 1))
  if (isImage(right)) right.outMs -= applied
  else right.inMs += Math.round(applied * (right.speed ?? 1))
  fitClipFades(left)
  fitClipFades(right)

  if (isMain) {
    layoutMainTrack(track)
  } else {
    // Whole source milliseconds at uneven speeds can overshoot by a few timeline ms: give them up at the cut
    const middle = clip === right ? 0 : clipDurationMs(clip)
    right.startMs = end - clipDurationMs(right)
    while (left.outMs > left.inMs + 1 && clipEndMs(left) + middle > right.startMs) left.outMs--
    while (right.outMs > right.inMs + 1 && clipEndMs(left) + middle > right.startMs) {
      right.inMs++
      right.startMs = end - clipDurationMs(right)
    }
    fitClipFades(left)
    fitClipFades(right)
    if (clip !== right) clip.startMs = clipEndMs(left)
  }

  if (isMain && edit.kind === 'slide') {
    shiftCaptions(at => (at >= from && at < until ? at + clip.startMs - from : at))
  }
  return done(applied)
}
