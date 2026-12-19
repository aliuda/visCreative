import { useEffect, useMemo, useState } from 'react'
import { timelineDurationMs, type TimelineDoc, type TimelineTrack } from '@vis/protocol'
import { monitorGain, NO_TRACKS } from './model/tracks'
import type { PlaybackClock } from './types'
import { playheadMismatch, type PlayheadMismatch } from './model/playhead'
import { isMonitorRate, type MonitorRate } from './model/monitor-rate'
import { loopBounds, loopStart, type TimeSpan } from './model/review-range'

export type AudioClock = PlaybackClock & {
  context(): AudioContext
  update(doc: TimelineDoc): void
  dispose(): void
  rate(): MonitorRate
  /** Issue #35: monitoring rate; the clock advances at rate x real time. Notifies, so media re-rate at once. */
  setRate(rate: MonitorRate): void
  /** Issue #35: the region loop playback repeats, or null when loop is off */
  setLoop(region: TimeSpan | null): void
  /**
   * Preview-only solo: the gain a track plays at, given its mute and volume; the document is never changed. Optional,
   * so a clock from another host or harness without solo plays every track at its own mute and volume.
   */
  trackGain?(track: Pick<TimelineTrack, 'id' | 'muted' | 'volume'>): number
  setSolo?(trackIds: ReadonlySet<string>): void
}

export function subscribePlaybackFrames(clock: PlaybackClock, paint: (clockEvent: boolean) => void) {
  let frame = 0
  const update = (clockEvent = false) => {
    cancelAnimationFrame(frame)
    frame = 0
    paint(clockEvent)
    if (clock.playing()) frame = requestAnimationFrame(() => update())
  }
  const unsubscribe = clock.subscribe(() => update(true))
  update()
  return () => { unsubscribe(); cancelAnimationFrame(frame) }
}

export function createPlaybackClock(doc: TimelineDoc): AudioClock {
  let duration = timelineDurationMs(doc)
  let audio: AudioContext | undefined
  let position = 0
  let startedAt = 0
  let running = false
  let rate: MonitorRate = 1
  let loop: TimeSpan | null = null
  // Set only by a seek that lands at or past the loop end while playing; the one case allowed to play past Out
  let seekedPastEnd = false
  let endTimer: ReturnType<typeof setTimeout> | undefined
  let solo = NO_TRACKS
  let scrubbing = false
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of listeners) listener() }
  // position is the anchor of the current run (play, seek or wrap); the loop bounds depend on it, not on now()
  const bounds = () => loopBounds(loop, position, duration, seekedPastEnd)
  // Paused, the playhead is exactly where it stands: loop bounds only shape playback, never a paused position
  const now = () => running ? Math.min(bounds().endMs, position + (audio!.currentTime - startedAt) * 1000 * rate) : Math.min(duration, position)
  const context = () => audio ??= new AudioContext()
  const rebase = () => {
    if (!running) return
    position = now()
    startedAt = context().currentTime
  }
  // After a rebase at or past the loop end (Out marked at the playhead, a rate change as the wrap falls due), wrap
  // now: deferring to the timer would let a stale anchor run on past Out
  const wrapIfDue = () => {
    if (!running) return false
    const { endMs, wrapMs } = bounds()
    if (wrapMs === undefined || wrapMs >= endMs || position < endMs) return false
    position = wrapMs
    startedAt = context().currentTime
    return true
  }
  const armEnd = () => {
    clearTimeout(endTimer)
    if (!running) return
    endTimer = setTimeout(() => {
      const { endMs, wrapMs } = bounds()
      if (now() < endMs) { armEnd(); return }
      // F2: a wrap is one seek per pass, always through this timer, so a loop can never spin synchronously
      if (wrapMs !== undefined && wrapMs < endMs) {
        position = wrapMs
        seekedPastEnd = false
        startedAt = context().currentTime
        armEnd()
        emit()
        return
      }
      running = false
      position = endMs
      emit()
    }, Math.max(16, (bounds().endMs - now()) / rate))
  }
  return {
    now, context,
    playing: () => running,
    rate: () => rate,
    setRate(next) {
      if (!isMonitorRate(next) || next === rate) return
      rebase()
      wrapIfDue()
      rate = next
      armEnd()
      emit()
    },
    setLoop(region) {
      if (region?.startMs === loop?.startMs && region?.endMs === loop?.endMs) return
      rebase()
      loop = region
      // A new Out is a boundary to respect, even if an earlier seek had passed the old one
      seekedPastEnd = false
      const wrapped = wrapIfDue()
      armEnd()
      if (wrapped) emit()
    },
    play() {
      if (running || !duration) return
      scrubbing = false
      const ctx = context()
      position = loopStart(loop, position, duration)
      seekedPastEnd = false
      startedAt = ctx.currentTime
      running = true
      void ctx.resume().catch(() => { running = false; emit() })
      armEnd()
      emit()
    },
    pause() {
      if (!running) return
      position = now()
      running = false
      clearTimeout(endTimer)
      emit()
    },
    seek(ms) {
      position = Math.max(0, Math.min(duration, Number.isFinite(ms) ? ms : 0))
      // An explicit seek past Out plays on to the timeline end before wrapping; any other seek respects Out
      seekedPastEnd = !!loop && position >= Math.min(loop.endMs, duration)
      if (running) startedAt = context().currentTime
      armEnd()
      emit()
    },
    scrub(active) {
      if (active === scrubbing || (active && running)) return
      scrubbing = active
      emit()
    },
    scrubbing: () => scrubbing,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    update(next) {
      const previous = duration
      duration = timelineDurationMs(next)
      if (position > duration || (running && now() >= duration)) {
        position = duration
        running = false
        emit()
      }
      if (previous !== duration) armEnd()
    },
    dispose() { clearTimeout(endTimer); listeners.clear(); void audio?.close() },
    // Players read the gain on every frame they sound, so a solo change is heard at the next frame without a seek.
    trackGain: track => monitorGain(track, solo),
    setSolo(trackIds) { solo = trackIds },
  }
}

export function usePlaybackClock(doc: TimelineDoc): AudioClock {
  const clock = useMemo(() => createPlaybackClock(doc), [])
  useEffect(() => clock.update(doc), [clock, doc])
  useEffect(() => () => clock.dispose(), [clock])
  return clock
}

export type PlayheadState = { mismatch: PlayheadMismatch; /** Top-priority unselected clip under the playhead, media or caption */ clipId: string | undefined }

/**
 * Whether the selection is away from the playhead. Reads the clock every frame during playback but re-renders only when
 * the answer changes, so crossing frames inside one clip costs no React work.
 */
export function usePlayheadState(clock: PlaybackClock, doc: TimelineDoc, selection: readonly string[]): PlayheadState {
  const compute = (): PlayheadState => playheadMismatch(doc, selection, clock.now())
  const [state, setState] = useState(compute)
  useEffect(() => subscribePlaybackFrames(clock, () => {
    const next = compute()
    setState(previous => previous.mismatch === next.mismatch && previous.clipId === next.clipId ? previous : next)
  }), [clock, doc, selection])
  return state
}
