import { clipEndMs, effectiveFades, sourceTimeAt, type TimelineClip, type TimelineTrack } from '@vis/protocol'
import type { AudioClock } from '../player'
import { gainRamp, shouldRealign } from './model'
import { mediaPlaybackRate } from '../model/monitor-rate'
import { monitorGain, NO_TRACKS } from '../model/tracks'

/**
 * `target` is the last source position written (asset and ms); `pending` marks a seek held back while another was in
 * flight, to be issued from the clock's position when that one lands.
 */
export type Sound = {
  element: HTMLMediaElement; source?: MediaElementAudioSourceNode; gain?: GainNode; track?: GainNode; signature?: string | undefined; alignment?: string | undefined
  target?: string | undefined; pending?: boolean; issuedAt?: number; unlisten?: () => void
}

/** A seek in flight this long is presumed stuck (a stalled fetch, say), and a newer target replaces it */
export const SEEK_PATIENCE_MS = 300

/**
 * Loading means one media element has waited 300 ms for its frame. Each element's wait restarts when one of its seeks
 * lands, so back-to-back scrub seeks that each deliver a frame never read as a stall, and an element that delivers
 * nothing still shows Loading whatever the others deliver.
 */
export function createWaits() {
  const since = new Map<EventTarget, number>()
  return {
    landed(element: EventTarget) { since.delete(element) },
    /** Records the elements waiting now and returns when the longest of their waits began */
    update(waiting: readonly EventTarget[]) {
      const now = performance.now()
      for (const element of since.keys()) if (!waiting.includes(element)) since.delete(element)
      for (const element of waiting) if (!since.has(element)) since.set(element, now)
      return since.size ? Math.min(...since.values()) : undefined
    },
  }
}

/** Loading shows once an element has waited this long for its frame */
export const LOADING_DELAY_MS = 300

/** When a held seek may replace the one in flight, if it is still held then */
export function heldSeekDeadline(entry: Sound) {
  return entry.pending && entry.element.seeking ? (entry.issuedAt ?? 0) + SEEK_PATIENCE_MS : undefined
}

/**
 * A player's one timer, armed for the next moment a tick could change something while nothing else ticks: the Loading
 * threshold or a held seek's patience running out. Paused media has no animation frames and releasing the pointer emits
 * nothing, so without it a held final target could wait forever behind a stalled seek. Each tick re-arms it from the
 * live clock; it never polls.
 *
 * `since` is when the tick began. A deadline that passes while the tick runs was still ahead when the tick held its
 * seek, so it must stay armed (firing at once); filtering against a later reading would drop it and strand the seek.
 */
export function createWake(tick: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let due: number | undefined
  const cancel = () => { clearTimeout(timer); timer = undefined; due = undefined }
  return {
    schedule(deadlines: readonly (number | undefined)[], since: number) {
      const next = Math.min(...deadlines.filter((at): at is number => at !== undefined && at > since))
      if (next === due) return
      cancel()
      if (!Number.isFinite(next)) return
      due = next
      timer = setTimeout(() => { timer = undefined; due = undefined; tick() }, Math.max(0, Math.ceil(next - performance.now())))
    },
    cancel,
  }
}

export function releaseMedia(sound: Sound) {
  sound.unlisten?.()
  sound.element.pause()
  sound.target = undefined
  sound.element.removeAttribute('src')
  sound.element.load()
  sound.source?.disconnect()
  sound.gain?.disconnect()
  sound.track?.disconnect()
}

/**
 * monitorRate (issue #35) composes with the clip's own speed; it is never written back to the clip (I2). `toMediaMs`
 * maps a source time onto another element's timeline, a scrub proxy's.
 */
/** Returns true when it wrote a seek */
export function alignMedia(entry: Sound, clip: TimelineClip, position: number, force = false, monitorRate = 1, toMediaMs?: (sourceMs: number) => number): boolean {
  const { element } = entry
  const alignment = JSON.stringify([clip.source.assetVersionId, clip.startMs, clip.inMs, clip.outMs, clip.speed])
  element.playbackRate = mediaPlaybackRate(clip.speed, monitorRate)
  element.preservesPitch = true
  const source = sourceTimeAt(clip, Math.max(clip.startMs, position))
  const expected = toMediaMs ? toMediaMs(source) : source
  const target = `${clip.source.assetVersionId}@${expected}`
  // An edit that keeps the frame (an out-only trim, a move of a paused spare) needs no seek
  force ||= entry.alignment !== alignment && entry.target !== target
  if (element.readyState >= 1 && (force || entry.pending || shouldRealign(element.currentTime, expected, monitorRate))) {
    // A seek issued while another is in flight makes the browser drop the earlier one's frame, so rapid scrubbing would
    // show nothing until it stops. Hold it back instead: the seeked event ticks again and seeks to the clock's latest
    // position, so at most one seek runs and the last one always lands exactly.
    if (element.seeking && performance.now() - (entry.issuedAt ?? 0) < SEEK_PATIENCE_MS) entry.pending = entry.target !== target
    else {
      entry.pending = false
      try { element.currentTime = expected / 1000 } catch { return false }
      entry.target = target
      entry.issuedAt = performance.now()
      if (element.readyState >= 1) entry.alignment = alignment
      return true
    }
  }
  // Spare and sounding media share this record so promotion preserves the decoded frame.
  if (element.readyState >= 1) entry.alignment = alignment
  return false
}

export function playMedia(entry: Sound, clip: TimelineClip, track: TimelineTrack, position: number, clock: AudioClock, force = false) {
  const fades = effectiveFades(track, track.clips.indexOf(clip))
  const playing = clock.playing() && position >= clip.startMs && position < clipEndMs(clip)
  const rate = clock.rate?.() ?? 1
  if (playing) {
    const context = clock.context()
    if (!entry.source) {
      entry.source = context.createMediaElementSource(entry.element)
      entry.gain = context.createGain()
      entry.track = context.createGain()
      entry.source.connect(entry.gain).connect(entry.track).connect(context.destination)
    }
    entry.element.muted = false
    entry.track!.gain.setValueAtTime(clock.trackGain?.(track) ?? monitorGain(track, NO_TRACKS), context.currentTime)
    // Ramps are scheduled in audio-context seconds, so a rate change reschedules them
    const signature = JSON.stringify([clip, track.id, fades, rate])
    if (force || entry.signature !== signature || entry.element.paused) {
      entry.signature = signature
      const gain = entry.gain!.gain
      gain.cancelScheduledValues(context.currentTime)
      const ramp = gainRamp(clip, position, fades)
      ramp.forEach((point, index) => {
        const at = context.currentTime + Math.max(0, point.ms - position) / 1000 / rate
        if (!index || (point.ms === clipEndMs(clip) && !fades.fadeOutMs)) gain.setValueAtTime(point.gain, at)
        else gain.linearRampToValueAtTime(point.gain, at)
      })
    }
    alignMedia(entry, clip, position, force, rate)
    if (entry.element.paused) void entry.element.play().catch(() => {})
  } else {
    entry.element.pause()
    if (entry.gain) entry.gain.gain.setValueAtTime(0, clock.context().currentTime)
    entry.signature = undefined
    alignMedia(entry, clip, position, force, rate)
  }
}
