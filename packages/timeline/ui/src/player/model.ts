import { clipDurationMs, clipEndMs, transitionOpacity, type TimelineClip, type TimelineDoc, type TimelineTrack, type TimelineTransition } from '@vis/protocol'

export function activeClips(track: TimelineTrack | undefined, ms: number): TimelineClip[] {
  return track?.clips.filter(clip => clip.startMs <= ms && clipEndMs(clip) > ms) ?? []
}

export function activeClip(track: TimelineTrack | undefined, ms: number): TimelineClip | undefined {
  return activeClips(track, ms).at(-1)
}

export { transitionOpacity }

function transitionMask(kind: TimelineTransition['kind'], p: number, incoming: boolean) {
  const distance = 100 * (incoming ? p - 1 : p)
  const hidden = 100 * (incoming ? 1 - p : p)
  switch (kind) {
    case 'slideleft': return { transform: `translateX(${-distance}%)` }
    case 'slideright': return { transform: `translateX(${distance}%)` }
    case 'wipeleft': case 'wiperight':
      return { clipPath: (kind === 'wipeleft') === incoming ? `inset(0 0 0 ${hidden}%)` : `inset(0 ${hidden}% 0 0)` }
    case 'wipeup': case 'wipedown':
      return { clipPath: (kind === 'wipeup') === incoming ? `inset(${hidden}% 0 0 0)` : `inset(0 0 ${hidden}% 0)` }
    default: return {}
  }
}

type Picture = { clip: TimelineClip; opacity: number; blend: boolean; transform?: string; clipPath?: string; white?: number }

export function visualClips(track: TimelineTrack | undefined, ms: number): Picture[] {
  const clips = activeClips(track, ms)
  const incoming = clips.at(-1)
  const transition = incoming?.transitionIn
  if (clips.length < 2 || !transition) return clips.map(clip => ({ clip, opacity: clip.opacity ?? 1, blend: false }))
  const p = (ms - incoming.startMs) / transition.durationMs
  const { kind } = transition
  const { outgoing: a, incoming: b } = transitionOpacity(kind, p)
  return clips.map((clip, index) => ({
    clip, opacity: (index ? b : a) * (clip.opacity ?? 1), blend: kind === 'crossfade' || kind === 'fadewhite',
    white: kind === 'fadewhite' ? 1 - a - b : 0, ...transitionMask(kind, p, index > 0),
  }))
}

export function upcomingClips(doc: TimelineDoc, ms: number, lookaheadMs = 500) {
  return doc.tracks.flatMap(track => track.clips
    .filter(clip => clipEndMs(clip) > ms && clip.startMs <= ms + lookaheadMs)
    .map(clip => ({ track, clip })))
}

export function nextVideoClip(track: TimelineTrack | undefined, ms: number) {
  return track?.clips.find(clip => clip.startMs > ms)
}

type Fades = Pick<TimelineClip, 'fadeInMs' | 'fadeOutMs'>

export function clipGain(clip: TimelineClip, ms: number, fades: Fades = clip): number {
  const local = ms - clip.startMs
  const duration = clipDurationMs(clip)
  if (local < 0 || local >= duration) return 0
  const fadeIn = fades.fadeInMs ? Math.min(1, local / fades.fadeInMs) : 1
  const fadeOut = fades.fadeOutMs ? Math.min(1, (duration - local) / fades.fadeOutMs) : 1
  return clip.volume * fadeIn * fadeOut
}

export function gainRamp(clip: TimelineClip, ms: number, fades: Fades = clip) {
  const end = clipEndMs(clip)
  if (fades.fadeInMs + fades.fadeOutMs > clipDurationMs(clip)) {
    // Effective fades can intersect; their product is curved, unlike each individual linear fade.
    const start = Math.max(ms, clip.startMs)
    const points = [start, clip.startMs + fades.fadeInMs, end - fades.fadeOutMs, end]
    for (let at = Math.max(start, end - fades.fadeOutMs); at < Math.min(end, clip.startMs + fades.fadeInMs); at += 10) points.push(at)
    return [...new Set(points.filter(at => at >= start && at <= end))].sort((a, b) => a - b).map(at => ({ ms: at, gain: clipGain(clip, at, fades) }))
  }
  return [
    { ms: Math.max(ms, clip.startMs), gain: clipGain(clip, Math.max(ms, clip.startMs), fades) },
    ...(fades.fadeInMs && clip.startMs + fades.fadeInMs > ms ? [{ ms: clip.startMs + fades.fadeInMs, gain: clip.volume }] : []),
    ...(fades.fadeOutMs && end - fades.fadeOutMs > ms ? [{ ms: end - fades.fadeOutMs, gain: clip.volume }] : []),
    { ms: end, gain: 0 },
  ]
}

/** Frame-time jitter covers more source time at a faster monitoring rate, so the tolerance scales with it */
export function shouldRealign(actualSeconds: number, expectedMs: number, monitorRate = 1): boolean {
  return Math.abs(actualSeconds * 1000 - expectedMs) > 80 * Math.max(1, monitorRate)
}
