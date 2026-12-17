import type { TimelineDoc, TimelineTrack } from '@vis/protocol'
import { sameClip, sameValue } from './edit'

/**
 * Solo and lock belong to one editing session, never to the document: solo only changes what the preview plays and
 * lock only refuses edits, so neither reaches a save, another author or an export.
 */
export type TrackModes = {
  solo: ReadonlySet<string>
  locked: ReadonlySet<string>
  toggleSolo(trackId: string): void
  toggleLock(trackId: string): void
}

export const NO_TRACKS: ReadonlySet<string> = new Set()

/** Preview gain of a track: mute always wins, and while any track is soloed only soloed tracks sound. */
export function monitorGain(track: Pick<TimelineTrack, 'id' | 'muted' | 'volume'>, solo: ReadonlySet<string>): number {
  if (track.muted || (solo.size > 0 && !solo.has(track.id))) return 0
  return track.volume
}

/** Keep only IDs of tracks that still exist; returns the same set when nothing was removed, so state stays stable. */
export function pruneTrackIds(ids: ReadonlySet<string>, doc: Pick<TimelineDoc, 'tracks' | 'textTracks'>): ReadonlySet<string> {
  if (!ids.size) return ids
  const present = new Set([...doc.tracks, ...doc.textTracks ?? []].map(track => track.id))
  const kept = [...ids].filter(id => present.has(id))
  return kept.length === ids.size ? ids : new Set(kept)
}

export function toggled(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(ids)
  if (!next.delete(id)) next.add(id)
  return next
}

/** The track holding a clip, media or text; undefined when no track holds it */
export function trackOfClip(doc: Pick<TimelineDoc, 'tracks' | 'textTracks'>, clipId: string): string | undefined {
  return [...doc.tracks, ...doc.textTracks ?? []].find(track => track.clips.some(clip => clip.id === clipId))?.id
}

/**
 * True when going from before to after changes the clips of a locked track: any clip added, removed, moved, trimmed
 * or restyled, or the track removed. Track settings (name, mute, volume, visibility, order) stay editable.
 * Comparing whole documents keeps the rule independent of which control made the edit.
 */
export function changesLockedTrack(before: TimelineDoc, after: TimelineDoc, locked: ReadonlySet<string>): boolean {
  if (!locked.size) return false
  for (const id of locked) {
    const media = before.tracks.find(track => track.id === id)
    if (media) {
      const next = after.tracks.find(track => track.id === id)
      if (!next || next.clips.length !== media.clips.length || next.clips.some((clip, index) => !sameClip(clip, media.clips[index]!))) return true
      continue
    }
    const text = before.textTracks?.find(track => track.id === id)
    if (text) {
      const next = after.textTracks?.find(track => track.id === id)
      if (!next || !sameValue(next.clips, text.clips)) return true
    }
  }
  return false
}
