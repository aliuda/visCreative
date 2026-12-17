import { clipEndMs, effectiveFades, sourceTimeAt, type TimelineClip, type TimelineTrack } from '@vis/protocol'
import type { AudioClock } from '../player'
import { gainRamp, shouldRealign } from './model'
import { mediaPlaybackRate } from '../model/monitor-rate'
import { monitorGain, NO_TRACKS } from '../model/tracks'

export type Sound = { element: HTMLMediaElement; source?: MediaElementAudioSourceNode; gain?: GainNode; track?: GainNode; signature?: string | undefined; alignment?: string | undefined; unlisten?: () => void }

export function releaseMedia(sound: Sound) {
  sound.unlisten?.()
  sound.element.pause()
  sound.element.removeAttribute('src')
  sound.element.load()
  sound.source?.disconnect()
  sound.gain?.disconnect()
  sound.track?.disconnect()
}

/** monitorRate (issue #35) composes with the clip's own speed; it is never written back to the clip (I2) */
export function alignMedia(entry: Sound, clip: TimelineClip, position: number, force = false, monitorRate = 1) {
  const { element } = entry
  const alignment = JSON.stringify([clip.source.assetVersionId, clip.startMs, clip.inMs, clip.outMs, clip.speed])
  force ||= entry.alignment !== alignment
  element.playbackRate = mediaPlaybackRate(clip.speed, monitorRate)
  element.preservesPitch = true
  const expected = sourceTimeAt(clip, Math.max(clip.startMs, position))
  if (element.readyState >= 1 && (force || shouldRealign(element.currentTime, expected, monitorRate))) {
    try { element.currentTime = expected / 1000 } catch { return }
  }
  // Spare and sounding media share this record so promotion preserves the decoded frame.
  if (element.readyState >= 1) entry.alignment = alignment
}

export function playMedia(entry: Sound, clip: TimelineClip, track: TimelineTrack, position: number, clock: AudioClock, force = false) {
  const fades = effectiveFades(track, track.clips.indexOf(clip))
  const alignment = JSON.stringify([clip.source.assetVersionId, clip.startMs, clip.inMs, clip.outMs, clip.speed])
  force ||= entry.alignment !== alignment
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
