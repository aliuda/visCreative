// 0024f: pure reducers behind canvas.apply timeline.patch and timeline.validate. No database access: sources and ids
// come from the context, so every op can be tested on a plain document.
import { VisError } from '@vis/domain'
import {
  clipDurationMs, clipEndMs, isAudioTrack, isMainVideoTrack, isOverlayTrack, sourceTimeAt, TIMELINE_LIMITS, textClipEndMs,
  type OverlayPlacement, type TextClip, type TextTrack, type TimelineClip, type TimelineDoc, type TimelinePatchOp, type TimelineTrack, type TimelineTrackKind,
} from '@vis/protocol'

export type PatchSource = { assetVersionId: string; kind: 'video' | 'image' | 'audio'; durationMs: number | null }
type Fail = (reason: string, message: string, params?: Record<string, string>) => never

export type PatchContext = {
  /** A new clip's source: a live node and its pinned version. Throws through fail when it cannot be used. */
  resolveSource(source: { nodeId: string; assetVersionId?: string | undefined }, fail: Fail): PatchSource
  /** Bounds of an existing clip's pinned version; undefined leaves the check to document validation */
  sourceOf(assetVersionId: string): PatchSource | undefined
  newId(): string
}

/** Where a new overlay clip sits unless the op says otherwise: the editor's default, centred at a quarter of the width */
export const DEFAULT_OVERLAY_PLACEMENT: OverlayPlacement = Object.freeze({ x: 0.5, y: 0.5, width: 0.25, opacity: 1 })
const DEFAULT_IMAGE_MS = 3000
export const DURATION_SLACK_MS = 50
export const TRACK_SOURCES: Record<TimelineTrackKind, string[]> = { video: ['video', 'image'], overlay: ['image', 'video'], audio: ['audio', 'video'] }
const RANK: Record<TimelineTrackKind, number> = { video: 0, overlay: 1, audio: 2 }

/**
 * Applies ops in order to a copy of doc. Each op checks what it needs to be applied (its targets exist, positions fit
 * the track kind, source ranges fit the source); the caller validates the final document. touched maps each clip and
 * track id to the last op that changed it, so a rule the final document breaks can name the op behind it.
 */
export function patchTimelineDoc(input: TimelineDoc, ops: readonly TimelinePatchOp[], ctx: PatchContext, opts: { linkCaptions: boolean }): { doc: TimelineDoc; touched: Map<string, number> } {
  let doc = structuredClone(input)
  const touched = new Map<string, number>()
  ops.forEach((op, index) => {
    const before = opts.linkCaptions ? structuredClone(doc) : undefined
    const fail: Fail = (reason, message, params = {}) => {
      throw VisError.of('invalid_params', `timeline.${reason}`, { opIndex: index, opKind: op.kind, ...params }, `Op ${index} (${op.kind}): ${message}. See guide "timeline".`)
    }
    const mark = (...ids: string[]) => { for (const id of ids) touched.set(id, index) }
    // A removed clip can no longer be named by a later finding
    const forget = (id: string) => { touched.delete(id) }
    applyOp(doc, op, ctx, fail, mark, forget)
    if (before) {
      const linked = linkCaptions(before, doc)
      if (!linked) fail('captions_overlap', 'Linked captions would overlap other text or run past the length limit; move them first or patch without linkCaptions')
      doc = linked
    }
  })
  return { doc, touched }
}

function applyOp(doc: TimelineDoc, op: TimelinePatchOp, ctx: PatchContext, fail: Fail, mark: (...ids: string[]) => void, forget: (id: string) => void): void {
  const used = () => new Set([...doc.tracks, ...doc.textTracks ?? []].flatMap(track => [track.id, ...track.clips.map(clip => clip.id)]))
  const freshId = (requested: string | undefined) => {
    const ids = used()
    if (requested !== undefined) {
      if (ids.has(requested)) fail('patch_id_taken', 'The id is already used by a track or clip of this timeline', { id: requested })
      return requested
    }
    let id = ctx.newId()
    while (ids.has(id)) id = ctx.newId()
    return id
  }
  const clipAt = (clipId: string) => {
    for (const track of doc.tracks) {
      const index = track.clips.findIndex(clip => clip.id === clipId)
      if (index >= 0) return { track, index, clip: track.clips[index]! }
    }
    if ((doc.textTracks ?? []).some(track => track.clips.some(clip => clip.id === clipId))) fail('patch_clip_kind', 'This is a text clip; use text.update or text.delete', { clipId })
    return fail('patch_clip_missing', 'No media clip has this id', { clipId })
  }
  const textAt = (clipId: string) => {
    for (const track of doc.textTracks ?? []) {
      const index = track.clips.findIndex(clip => clip.id === clipId)
      if (index >= 0) return { track, index, clip: track.clips[index]! }
    }
    if (doc.tracks.some(track => track.clips.some(clip => clip.id === clipId))) fail('patch_clip_kind', 'This is a media clip; use the clip ops', { clipId })
    return fail('patch_clip_missing', 'No text clip has this id', { clipId })
  }
  const mediaTrack = (trackId: string) => doc.tracks.find(track => track.id === trackId)
    ?? ((doc.textTracks ?? []).some(track => track.id === trackId) ? fail('patch_track_kind', 'This is a text track; media clips need a video, overlay or audio track', { trackId })
      : fail('patch_track_missing', 'No track has this id', { trackId }))
  const textTrack = (trackId: string) => doc.textTracks?.find(track => track.id === trackId)
    ?? (doc.tracks.some(track => track.id === trackId) ? fail('patch_track_kind', 'Text clips need a text track', { trackId })
      : fail('patch_track_missing', 'No text track has this id', { trackId }))
  const checkRange = (clip: Pick<TimelineClip, 'id' | 'inMs' | 'outMs'>, source: PatchSource | undefined) => {
    if (clip.outMs <= clip.inMs) fail('patch_trim_range', 'outMs must be greater than inMs', { clipId: clip.id })
    if (!source || source.kind === 'image' || source.durationMs === null) return
    if (clip.outMs > source.durationMs + DURATION_SLACK_MS || clip.inMs >= source.durationMs) {
      fail('source_range', `The source range ${clip.inMs}–${clip.outMs} ms does not fit the source duration of ${source.durationMs} ms`, { clipId: clip.id })
    }
  }
  const sortFree = (track: TimelineTrack | TextTrack) => { (track.clips as { startMs: number }[]).sort((a, b) => a.startMs - b.startMs) }

  switch (op.kind) {
    case 'clip.insert': {
      const source = ctx.resolveSource(op.source, fail)
      const track = op.trackId !== undefined ? mediaTrack(op.trackId)
        : doc.tracks.find(source.kind === 'audio' ? isAudioTrack : isMainVideoTrack)
          ?? fail('patch_track_missing', `The timeline has no ${source.kind === 'audio' ? 'audio' : 'main video'} track; add one with track.add or pass trackId`)
      if (!TRACK_SOURCES[track.kind].includes(source.kind)) fail('source_kind', `A ${source.kind} source cannot go on a ${track.kind} track`, { trackId: track.id })
      const image = source.kind === 'image'
      if (!image && (source.durationMs === null || source.durationMs <= 0)) fail('duration_missing', 'The source asset has no registered duration', { assetVersionId: source.assetVersionId })
      const id = freshId(op.id)
      const clip: TimelineClip = {
        id, source: { nodeId: op.source.nodeId, assetVersionId: source.assetVersionId }, startMs: 0,
        inMs: op.inMs ?? 0, outMs: op.outMs ?? (image ? DEFAULT_IMAGE_MS : source.durationMs!),
        volume: op.volume ?? 1, fadeInMs: op.fadeInMs ?? 0, fadeOutMs: op.fadeOutMs ?? 0,
        ...(op.speed !== undefined ? { speed: op.speed } : {}),
        ...(op.transitionIn !== undefined ? { transitionIn: op.transitionIn } : {}),
        ...(op.overlay !== undefined ? { overlay: op.overlay } : isOverlayTrack(track) ? { overlay: { ...DEFAULT_OVERLAY_PLACEMENT } } : {}),
        ...(op.crop !== undefined ? { crop: op.crop } : {}),
        ...(op.color !== undefined ? { color: op.color } : {}),
        ...(op.transform !== undefined ? { transform: op.transform } : {}),
        ...(op.opacity !== undefined ? { opacity: op.opacity } : {}),
      }
      checkRange(clip, source)
      if (isMainVideoTrack(track)) {
        if (op.startMs !== undefined) fail('patch_position', 'Main video clips start where the previous clip ends; place them with index')
        const at = op.index ?? track.clips.length
        if (at > track.clips.length) fail('patch_position', `index must be between 0 and ${track.clips.length}`)
        if (at === 0 && clip.transitionIn) fail('patch_transition_first', 'The first clip cannot have a transition')
        track.clips.splice(at, 0, clip)
        ripple(track)
      } else {
        if (op.index !== undefined) fail('patch_position', 'Overlay and audio clips are placed with startMs, not index')
        clip.startMs = op.startMs ?? (track.clips.length ? clipEndMs(track.clips.at(-1)!) : 0)
        track.clips.push(clip)
        sortFree(track)
      }
      mark(id, track.id)
      return
    }
    case 'clip.split': {
      const { track, index, clip } = clipAt(op.clipId)
      if ((op.atMs === undefined) === (op.offsetMs === undefined)) fail('patch_split_point', 'Pass exactly one of atMs or offsetMs')
      const atMs = op.atMs ?? clip.startMs + op.offsetMs!
      const length = clipDurationMs(clip)
      const left = atMs - clip.startMs
      if (left < 1 || left > length - 1) fail('patch_split_point', `The split point must lie inside the clip (${clip.startMs}–${clip.startMs + length} ms)`, { clipId: clip.id })
      const image = ctx.sourceOf(clip.source.assetVersionId)?.kind === 'image'
      const sourceAt = image ? left : Math.round(sourceTimeAt(clip, atMs))
      if (sourceAt <= clip.inMs || sourceAt >= clip.outMs) fail('patch_split_point', 'The split point rounds to an edge of the clip', { clipId: clip.id })
      const second: TimelineClip = { ...structuredClone(clip), id: freshId(op.newClipId), startMs: clip.startMs + left, inMs: sourceAt, fadeInMs: 0 }
      delete second.transitionIn
      const end = clipEndMs(clip)
      clip.outMs = sourceAt
      clip.fadeOutMs = 0
      if (image) {
        second.inMs = 0
        second.outMs = length - left
      } else if (!isMainVideoTrack(track)) {
        // Integer source ranges can round to an extra millisecond at fractional speeds: keep the outer edges and round inward
        second.startMs = end - clipDurationMs(second)
        while (clipEndMs(clip) > second.startMs && clip.outMs > clip.inMs + 1) clip.outMs--
      }
      fitFades(clip)
      fitFades(second)
      track.clips.splice(index + 1, 0, second)
      if (isMainVideoTrack(track)) ripple(track)
      mark(clip.id, second.id)
      return
    }
    case 'clip.trim': {
      const { track, clip } = clipAt(op.clipId)
      if (op.inMs === undefined && op.outMs === undefined && op.durationMs === undefined && op.startMs === undefined) fail('patch_trim_args', 'Pass inMs, outMs, durationMs or startMs')
      if (op.outMs !== undefined && op.durationMs !== undefined) fail('patch_trim_args', 'Pass outMs or durationMs, not both')
      const source = ctx.sourceOf(clip.source.assetVersionId)
      clip.inMs = op.inMs ?? clip.inMs
      if (op.outMs !== undefined) clip.outMs = op.outMs
      else if (op.durationMs !== undefined) clip.outMs = clip.inMs + Math.round(op.durationMs * (clip.speed ?? 1))
      checkRange(clip, source)
      if (op.startMs !== undefined) {
        if (isMainVideoTrack(track)) fail('patch_position', 'Main video clips start where the previous clip ends; trim them by inMs and outMs')
        clip.startMs = op.startMs
      }
      if (isMainVideoTrack(track)) ripple(track)
      else sortFree(track)
      mark(clip.id)
      return
    }
    case 'clip.delete': {
      const { track, index, clip } = clipAt(op.clipId)
      track.clips.splice(index, 1)
      if (isMainVideoTrack(track)) ripple(track)
      forget(clip.id)
      mark(track.id)
      return
    }
    case 'clip.update': {
      const { track, clip } = clipAt(op.clipId)
      const f = op.fields
      if (f.volume !== undefined) clip.volume = f.volume
      if (f.fadeInMs !== undefined) clip.fadeInMs = f.fadeInMs
      if (f.fadeOutMs !== undefined) clip.fadeOutMs = f.fadeOutMs
      if (f.overlay !== undefined) clip.overlay = f.overlay
      if (f.crop === null) delete clip.crop
      else if (f.crop !== undefined) clip.crop = f.crop
      if (f.color === null) delete clip.color
      else if (f.color !== undefined) clip.color = f.color
      if (f.transform === null) delete clip.transform
      else if (f.transform !== undefined) clip.transform = f.transform
      if (f.opacity === null) delete clip.opacity
      else if (f.opacity !== undefined) clip.opacity = f.opacity
      if (f.speed === null) delete clip.speed
      else if (f.speed !== undefined) clip.speed = f.speed
      if (f.assetVersionId !== undefined) {
        const source = ctx.resolveSource({ nodeId: clip.source.nodeId, assetVersionId: f.assetVersionId }, fail)
        if (!TRACK_SOURCES[track.kind].includes(source.kind)) fail('source_kind', `A ${source.kind} source cannot go on a ${track.kind} track`, { trackId: track.id })
        clip.source = { nodeId: clip.source.nodeId, assetVersionId: source.assetVersionId }
        checkRange(clip, source)
      }
      if (isMainVideoTrack(track)) ripple(track)
      mark(clip.id)
      return
    }
    case 'clip.move': {
      const { track, index, clip } = clipAt(op.clipId)
      if (isMainVideoTrack(track)) {
        if (op.trackId !== undefined && op.trackId !== track.id) fail('patch_track_kind', 'Main video clips stay on the main video track')
        if (op.startMs !== undefined || op.index === undefined) fail('patch_position', 'Main video clips move by index')
        if (op.index > track.clips.length - 1) fail('patch_position', `index must be between 0 and ${track.clips.length - 1}`)
        track.clips.splice(index, 1)
        track.clips.splice(op.index, 0, clip)
        // Whichever clip ends up first loses its transition (see ripple)
        ripple(track)
        mark(clip.id)
        return
      }
      if (op.index !== undefined) fail('patch_position', 'Overlay and audio clips move with startMs, not index')
      const target = op.trackId !== undefined ? mediaTrack(op.trackId) : track
      if (target.kind !== track.kind) fail('patch_track_kind', `A clip on a ${track.kind} track can only move to another ${track.kind} track`, { trackId: target.id })
      track.clips.splice(index, 1)
      if (op.startMs !== undefined) clip.startMs = op.startMs
      target.clips.push(clip)
      sortFree(target)
      mark(clip.id, target.id)
      return
    }
    case 'transition.set': {
      const { track, index, clip } = clipAt(op.clipId)
      if (!isMainVideoTrack(track)) fail('patch_track_kind', 'Transitions are only for main video clips', { trackId: track.id })
      if (op.transition && index === 0) fail('patch_transition_first', 'The first clip cannot have a transition', { clipId: clip.id })
      if (op.transition) clip.transitionIn = op.transition
      else delete clip.transitionIn
      ripple(track)
      mark(clip.id)
      return
    }
    case 'track.add': {
      const id = freshId(op.id)
      if (op.trackKind === 'text') {
        if (op.muted !== undefined || op.volume !== undefined || op.ducking !== undefined) fail('patch_track_field', 'Text tracks have no sound settings')
        const tracks = doc.textTracks ??= []
        const at = op.index ?? tracks.length
        if (at > tracks.length) fail('patch_position', `index must be between 0 and ${tracks.length}`)
        tracks.splice(at, 0, { id, ...(op.name !== undefined ? { name: op.name } : {}), hidden: op.hidden ?? false, clips: [] })
        mark(id)
        return
      }
      const kind = op.trackKind
      const group = doc.tracks.filter(track => track.kind === kind).length
      const at = op.index ?? group
      if (at > group) fail('patch_position', `index must be between 0 and ${group}`)
      const offset = doc.tracks.filter(track => RANK[track.kind] < RANK[kind]).length
      doc.tracks.splice(offset + at, 0, {
        id, kind, ...(op.name !== undefined ? { name: op.name } : {}), muted: op.muted ?? false, volume: op.volume ?? 1,
        ...(op.hidden !== undefined ? { hidden: op.hidden } : kind === 'overlay' ? { hidden: false } : {}),
        ...(op.ducking !== undefined ? { ducking: op.ducking } : {}),
        clips: [],
      })
      mark(id)
      return
    }
    case 'track.update': {
      const f = op.fields
      const text = doc.textTracks?.find(track => track.id === op.trackId)
      if (text) {
        if (f.muted !== undefined || f.volume !== undefined || f.ducking !== undefined) fail('patch_track_field', 'Text tracks have no sound settings', { trackId: text.id })
        if (f.name === null) delete text.name
        else if (f.name !== undefined) text.name = f.name
        if (f.hidden !== undefined) text.hidden = f.hidden
        mark(text.id)
        return
      }
      const track = mediaTrack(op.trackId)
      if (f.name === null) delete track.name
      else if (f.name !== undefined) track.name = f.name
      if (f.muted !== undefined) track.muted = f.muted
      if (f.volume !== undefined) track.volume = f.volume
      if (f.hidden !== undefined) track.hidden = f.hidden
      if (f.ducking === null) delete track.ducking
      else if (f.ducking !== undefined) track.ducking = f.ducking
      mark(track.id)
      return
    }
    case 'track.delete': {
      const text = doc.textTracks?.findIndex(track => track.id === op.trackId) ?? -1
      if (text >= 0) {
        doc.textTracks!.splice(text, 1)
        return
      }
      const index = doc.tracks.findIndex(track => track.id === op.trackId)
      if (index < 0) fail('patch_track_missing', 'No track has this id', { trackId: op.trackId })
      doc.tracks.splice(index, 1)
      return
    }
    case 'text.add': {
      let track: TextTrack
      if (op.trackId !== undefined) track = textTrack(op.trackId)
      else {
        const tracks = doc.textTracks ??= []
        track = tracks[0] ?? (tracks[0] = { id: freshId(undefined), hidden: false, clips: [] })
      }
      const id = freshId(op.id)
      const clip: TextClip = { id, startMs: op.startMs, durationMs: op.durationMs, text: op.text, style: op.style ?? { preset: 'subtitle' }, fadeInMs: op.fadeInMs ?? 0, fadeOutMs: op.fadeOutMs ?? 0 }
      track.clips.push(clip)
      sortFree(track)
      mark(id, track.id)
      return
    }
    case 'text.update': {
      const { track, index, clip } = textAt(op.clipId)
      const f = op.fields
      if (f.startMs !== undefined) clip.startMs = f.startMs
      if (f.durationMs !== undefined) clip.durationMs = f.durationMs
      if (f.text !== undefined) clip.text = f.text
      if (f.style !== undefined) clip.style = f.style
      if (f.fadeInMs !== undefined) clip.fadeInMs = f.fadeInMs
      if (f.fadeOutMs !== undefined) clip.fadeOutMs = f.fadeOutMs
      const target = f.trackId !== undefined ? textTrack(f.trackId) : track
      if (target !== track) {
        track.clips.splice(index, 1)
        target.clips.push(clip)
      }
      sortFree(target)
      mark(clip.id, target.id)
      return
    }
    case 'text.delete': {
      const { track, index, clip } = textAt(op.clipId)
      track.clips.splice(index, 1)
      forget(clip.id)
      return
    }
    case 'output.set': {
      if (op.output === undefined && op.loudnessTargetLufs === undefined) fail('patch_output_args', 'Pass output, loudnessTargetLufs or both')
      if (op.output === null) delete doc.output
      else if (op.output !== undefined) doc.output = op.output
      if (op.loudnessTargetLufs === null) delete doc.loudnessTargetLufs
      else if (op.loudnessTargetLufs !== undefined) doc.loudnessTargetLufs = op.loudnessTargetLufs
      return
    }
  }

}

/**
 * Main-track clips butt end to end from zero, overlapping only by their transitions. Unlike the editor, transitions are
 * never shortened here: one that no longer fits fails validation, so a patch never changes a value it did not name.
 * The one exception is a clip that becomes first, which cannot have a transition at all.
 */
export function ripple(track: TimelineTrack): void {
  delete track.clips[0]?.transitionIn
  let start = 0
  for (const clip of track.clips) {
    clip.startMs = start - (clip.transitionIn?.durationMs ?? 0)
    start = clipEndMs(clip)
  }
}

/** Fades of a clip a split shortened: the editor keeps them inside the new length the same way */
function fitFades(clip: TimelineClip) {
  const length = clipDurationMs(clip)
  clip.fadeInMs = Math.min(clip.fadeInMs, length, TIMELINE_LIMITS.maxFadeMs)
  clip.fadeOutMs = Math.min(clip.fadeOutMs, length - clip.fadeInMs, TIMELINE_LIMITS.maxFadeMs)
}

/**
 * Caption linkage (RFC 0024 d.4), as the editor applies it to each edit: text that starts inside a main video clip moves
 * with that clip and is deleted with it. Returns undefined when moved text would overlap or exceed the length limit.
 */
export function linkCaptions(before: TimelineDoc, after: TimelineDoc): TimelineDoc | undefined {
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
  for (const track of textTracks) for (let i = 0; i < track.clips.length; i++) {
    const clip = track.clips[i]!
    if (clip.startMs < 0 || textClipEndMs(clip) > TIMELINE_LIMITS.maxDurationMs || (i > 0 && clip.startMs < textClipEndMs(track.clips[i - 1]!))) return undefined
  }
  return { ...after, ...(after.textTracks ? { textTracks } : {}) }
}
