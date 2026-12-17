import { TimelineDoc, TIMELINE_LIMITS, clipDurationMs, isAudioTrack, isMainVideoTrack, isOverlayTrack, textClipEndMs, type TextClip, type TimelineClip, type TimelineTrack } from '@vis/protocol'
import { insertVideo, newId, nextFreeTime, type EditReason } from './edit'
import { linkCaptions } from './linkage'

/**
 * Copied clips with everything they carry (source range, speed, volume, fades, crop, overlay placement and keys, text
 * style) and their start relative to the earliest copied clip. It lives in the editor session only, never the system
 * clipboard: a clip is a reference into this project's assets, not something another application can use.
 */
export type ClipboardItem =
  | { kind: 'media'; trackId: string; trackKind: TimelineTrack['kind']; offsetMs: number; clip: TimelineClip }
  | { kind: 'text'; trackId: string; offsetMs: number; clip: TextClip }
export type TimelineClipboard = readonly ClipboardItem[]

export type PasteResult = { ok: true; doc: TimelineDoc; ids: string[] } | { ok: false; reason: EditReason }

/** Selected clips in document order (main video in sequence, then other tracks by start); empty when none are found. */
export function copyClips(doc: TimelineDoc, selection: readonly string[]): TimelineClipboard {
  const chosen = new Set(selection)
  const media = doc.tracks.flatMap(track => track.clips.filter(clip => chosen.has(clip.id)).map(clip => ({ track, clip })))
  const text = (doc.textTracks ?? []).flatMap(track => track.clips.filter(clip => chosen.has(clip.id)).map(clip => ({ track, clip })))
  if (!media.length && !text.length) return []
  const origin = Math.min(...media.map(({ clip }) => clip.startMs), ...text.map(({ clip }) => clip.startMs))
  return [
    ...media.map(({ track, clip }) => ({ kind: 'media' as const, trackId: track.id, trackKind: track.kind, offsetMs: clip.startMs - origin, clip: structuredClone(clip) })),
    ...text.map(({ track, clip }) => ({ kind: 'text' as const, trackId: track.id, offsetMs: clip.startMs - origin, clip: structuredClone(clip) })),
  ]
}

/**
 * Paste at a timeline position as one edit. Clips return to their own track when it still exists, otherwise the first
 * track of their kind (created when there is none). Main video clips are inserted at the cut nearest the position and
 * ripple later clips; overlay, audio and text clips keep their offsets from the pasted video (or from the position when
 * no video was copied), each clamped to 0 on its own, and a caption that started inside a copied shot keeps its offset
 * into that shot's copy. Clips sharing a target track are placed as an ordered group: each starts no earlier than the
 * end of the one placed before it and moves on past occupied time, so the copied order never reverses. A locked target
 * refuses the whole paste.
 *
 * With `linkCaptions` on, the ripple of existing captions (RFC 0024 d.4) happens here, before pasted text is placed,
 * so pasted captions are placed against where existing ones end up; the result is already linked and the caller passes
 * `captionsLinked` to the draft so the ripple is not applied twice.
 */
export function pasteClips(doc: TimelineDoc, items: TimelineClipboard, atMs: number, opts: { locked?: ReadonlySet<string>; linkCaptions?: boolean } = {}): PasteResult {
  const locked = opts.locked ?? new Set<string>()
  if (!items.length) return { ok: false, reason: 'missing' }
  if (!Number.isFinite(atMs)) return { ok: false, reason: 'invalid' }
  const at = Math.max(0, Math.round(atMs))
  // Where the earliest copied clip lands. Signed: when it came before the copied video, the video's cut decides, and
  // anything that would start before 0 is clamped on its own rather than shifting the whole group.
  let anchor = at
  // Start of each pasted caption that began inside a copied shot: the same offset into that shot's pasted copy
  const owned = new Map<ClipboardItem, number>()
  let next = structuredClone(doc)
  const ids: string[] = []
  const fresh = () => {
    let id: string
    do { id = newId(next) } while (ids.includes(id))
    ids.push(id)
    return id
  }
  const mediaTrack = (item: Extract<ClipboardItem, { kind: 'media' }>): TimelineTrack | EditReason => {
    const own = next.tracks.find(track => track.id === item.trackId && track.kind === item.trackKind)
    const existing = own ?? next.tracks.find(track => track.kind === item.trackKind)
    if (existing) return existing
    // Without a track of its kind (removed since the copy) the clip gets a new one, within the track limits.
    const overlay = item.trackKind === 'overlay'
    if (next.tracks.filter(track => track.kind === item.trackKind).length >= (overlay ? TIMELINE_LIMITS.overlayTracks : TIMELINE_LIMITS.audioTracks)) return 'limit'
    const created: TimelineTrack = { id: newId(next), kind: item.trackKind, muted: false, volume: 1, ...(overlay ? { hidden: false } : {}), clips: [] }
    // Tracks stay ordered main video, overlays, audio.
    next.tracks.splice(overlay ? next.tracks.filter(track => !isAudioTrack(track)).length : next.tracks.length, 0, created)
    return created
  }

  const video = items.filter((item): item is Extract<ClipboardItem, { kind: 'media' }> => item.kind === 'media' && item.trackKind === 'video')
  if (video.length) {
    const main = next.tracks.find(isMainVideoTrack)
    if (main && locked.has(main.id)) return { ok: false, reason: 'locked' }
    // The same cut a drop at this position would choose
    const index = main ? main.clips.findIndex(clip => at < clip.startMs + clipDurationMs(clip) / 2) : -1
    // A copied transition belonged to its old neighbour; pasted clips start with a plain cut.
    const clips = video.map(item => { const clip = { ...structuredClone(item.clip), id: fresh() }; delete clip.transitionIn; return clip })
    const inserted = insertVideo(next, clips, index < 0 ? main?.clips.length ?? 0 : index)
    if (!inserted.ok) return inserted
    if (opts.linkCaptions) {
      const linked = linkCaptions(next, inserted.doc)
      if (!linked.ok) return linked
      next = structuredClone(linked.doc)
    } else next = inserted.doc
    // The rest of the group keeps its offsets from the pasted video, which may start at the cut rather than the position.
    const linkedMain = next.tracks.find(isMainVideoTrack)
    const placed = clips.map(clip => linkedMain?.clips.find(candidate => candidate.id === clip.id))
    if (placed[0]) anchor = placed[0].startMs - video[0]!.offsetMs
    // Copied shots are pasted side by side even when they were apart, so a caption follows its own shot (the same
    // owner rule as caption linkage: the last shot it starts inside), not the group's first clip.
    for (const item of items) {
      if (item.kind !== 'text') continue
      const index = video.findLastIndex(shot => item.offsetMs >= shot.offsetMs && item.offsetMs < shot.offsetMs + clipDurationMs(shot.clip))
      const shot = index < 0 ? undefined : placed[index]
      if (shot) owned.set(item, shot.startMs + item.offsetMs - video[index]!.offsetMs)
    }
  }

  // Earliest end of the group already placed on each track, so a later copied clip never lands before an earlier one
  const placedEnd = new Map<string, number>()
  const desired = (item: ClipboardItem) => Math.max(0, owned.get(item) ?? anchor + item.offsetMs)
  const ordered = items.filter(item => !(item.kind === 'media' && item.trackKind === 'video'))
    .sort((a, b) => desired(a) - desired(b) || a.offsetMs - b.offsetMs)
  for (const item of ordered) {
    if (item.kind === 'media') {
      const track = mediaTrack(item)
      if (typeof track === 'string') return { ok: false, reason: track }
      if (locked.has(track.id)) return { ok: false, reason: 'locked' }
      if (isOverlayTrack(track) && track.clips.length >= TIMELINE_LIMITS.overlayClipsPerTrack) return { ok: false, reason: 'limit' }
      const duration = clipDurationMs(item.clip)
      const startMs = nextFreeTime(track, Math.max(desired(item), placedEnd.get(track.id) ?? 0), duration)
      if (startMs + duration > TIMELINE_LIMITS.maxDurationMs) return { ok: false, reason: 'limit' }
      track.clips.push({ ...structuredClone(item.clip), id: fresh(), startMs })
      track.clips.sort((a, b) => a.startMs - b.startMs)
      placedEnd.set(track.id, startMs + duration)
      continue
    }
    next.textTracks ??= []
    let track = next.textTracks.find(track => track.id === item.trackId) ?? next.textTracks[0]
    if (!track) {
      track = { id: newId(next), hidden: false, clips: [] }
      next.textTracks.push(track)
    }
    if (locked.has(track.id)) return { ok: false, reason: 'locked' }
    let startMs = Math.max(desired(item), placedEnd.get(track.id) ?? 0)
    for (const clip of track.clips) {
      if (startMs + item.clip.durationMs <= clip.startMs) break
      if (startMs < textClipEndMs(clip)) startMs = textClipEndMs(clip)
    }
    if (startMs + item.clip.durationMs > TIMELINE_LIMITS.maxDurationMs) return { ok: false, reason: 'limit' }
    track.clips.push({ ...structuredClone(item.clip), id: fresh(), startMs })
    track.clips.sort((a, b) => a.startMs - b.startMs)
    placedEnd.set(track.id, startMs + item.clip.durationMs)
  }
  const parsed = TimelineDoc.safeParse(next)
  return parsed.success ? { ok: true, doc: parsed.data, ids } : { ok: false, reason: 'limit' }
}
