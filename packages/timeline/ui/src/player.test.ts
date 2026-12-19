import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TimelineDoc } from '@vis/protocol'
import { createPlaybackClock, subscribePlaybackFrames } from './player'

const doc: TimelineDoc = { version: 1, tracks: [{ id: 'audio', kind: 'audio', muted: false, volume: 1, clips: [
  { id: 'clip', source: { nodeId: 'node', assetVersionId: 'asset' }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
] }] }

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('Audio master clock', () => {
  it('paints immediately on clock events and only requests frames during playback', () => {
    const frames = new Map<number, FrameRequestCallback>()
    let id = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id })
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => frames.delete(frame))
    class Context {
      currentTime = 0
      resume = vi.fn(async () => {})
      close = vi.fn(async () => {})
    }
    vi.stubGlobal('AudioContext', Context)
    const clock = createPlaybackClock(doc)
    const paint = vi.fn()
    const unsubscribe = subscribePlaybackFrames(clock, paint)
    expect(paint).toHaveBeenLastCalledWith(false)
    expect(frames.size).toBe(0)
    clock.seek(100)
    expect(paint).toHaveBeenLastCalledWith(true)
    expect(frames.size).toBe(0)
    clock.play()
    expect(frames.size).toBe(1)
    const callback = [...frames.values()][0]!
    frames.clear()
    callback(16)
    expect(paint).toHaveBeenLastCalledWith(false)
    expect(frames.size).toBe(1)
    clock.seek(200)
    expect(frames.size).toBe(1)
    clock.pause()
    expect(frames.size).toBe(0)
    clock.play()
    unsubscribe()
    expect(frames.size).toBe(0)
    const notifications = paint.mock.calls.length
    clock.pause()
    expect(paint).toHaveBeenCalledTimes(notifications)
    clock.dispose()
  })

  it('polls audio time without notifying on frames and freezes on pause', () => {
    class Context {
      currentTime = 0
      resume = vi.fn(async () => {})
      close = vi.fn(async () => {})
    }
    vi.stubGlobal('AudioContext', Context)
    const clock = createPlaybackClock(doc)
    const notify = vi.fn()
    const unsubscribe = clock.subscribe(notify)
    clock.play()
    const context = clock.context() as unknown as { currentTime: number }
    context.currentTime = 0.4
    expect(clock.now()).toBe(400)
    expect(notify).toHaveBeenCalledTimes(1)
    clock.pause()
    context.currentTime = 1.4
    expect(clock.now()).toBe(400)
    clock.seek(5000)
    expect(clock.now()).toBe(2000)
    clock.play()
    expect(clock.now()).toBe(0)
    context.currentTime = 1.9
    expect(clock.now()).toBe(500)
    unsubscribe()
    clock.dispose()
  })
  it('emits once at the end and clamps live document changes', () => {
    vi.useFakeTimers()
    class Context {
      currentTime = 0
      resume = vi.fn(async () => {})
      close = vi.fn(async () => {})
    }
    vi.stubGlobal('AudioContext', Context)
    const clock = createPlaybackClock(doc)
    const notify = vi.fn()
    clock.subscribe(notify)
    clock.play()
    const context = clock.context() as unknown as { currentTime: number }
    context.currentTime = 2
    vi.advanceTimersByTime(2000)
    expect(clock.playing()).toBe(false)
    expect(clock.now()).toBe(2000)
    expect(notify).toHaveBeenCalledTimes(2)
    clock.update({ version: 1, tracks: [] })
    expect(clock.now()).toBe(0)
    clock.dispose()
  })
  it('marks a paused drag as a scrub that play ends', () => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', class { currentTime = 0; resume = vi.fn(async () => {}); close = vi.fn(async () => {}) })
    const clock = createPlaybackClock(doc)
    const notify = vi.fn()
    clock.subscribe(notify)
    clock.scrub!(true)
    expect(clock.scrubbing!()).toBe(true)
    clock.scrub!(true)
    expect(notify).toHaveBeenCalledTimes(1)
    clock.play()
    expect(clock.scrubbing!()).toBe(false)
    // Dragging while playing is a seek, not a scrub
    clock.scrub!(true)
    expect(clock.scrubbing!()).toBe(false)
    clock.dispose()
  })
})

describe('issue #35 monitoring rate and loop on the clock', () => {
  class Context {
    currentTime = 0
    resume = vi.fn(async () => {})
    close = vi.fn(async () => {})
  }
  const long: TimelineDoc = { version: 1, tracks: [{ id: 'audio', kind: 'audio', muted: false, volume: 1, clips: [
    { id: 'clip', source: { nodeId: 'node', assetVersionId: 'asset' }, startMs: 0, inMs: 0, outMs: 5000, volume: 1, fadeInMs: 0, fadeOutMs: 0, speed: 1 },
  ] }] }
  const setup = (d: TimelineDoc = long) => {
    vi.stubGlobal('AudioContext', Context)
    const clock = createPlaybackClock(d)
    const context = clock.context() as unknown as { currentTime: number }
    return { clock, context }
  }

  it('advances at the monitoring rate and rebases when the rate changes mid-play', () => {
    const { clock, context } = setup()
    const notify = vi.fn()
    clock.subscribe(notify)
    expect(clock.rate()).toBe(1)
    clock.play()
    clock.setRate(2)
    expect(notify).toHaveBeenCalledTimes(2)
    context.currentTime = 0.5
    expect(clock.now()).toBe(1000)
    clock.setRate(0.5)
    context.currentTime = 1.5
    expect(clock.now()).toBe(1500)
    clock.setRate(3 as never)
    expect(clock.rate()).toBe(0.5)
    clock.dispose()
  })
  it('I2: never touches the document or its clip speed', () => {
    const d = structuredClone(long)
    const before = JSON.stringify(d)
    const { clock } = setup(d)
    clock.setRate(4)
    clock.play()
    clock.update(d)
    expect(JSON.stringify(d)).toBe(before)
    clock.dispose()
  })
  it('F2: wraps at Out back to In through the end timer, once per pass, at 4x too', () => {
    vi.useFakeTimers()
    const { clock, context } = setup()
    const notify = vi.fn()
    clock.subscribe(notify)
    clock.setLoop({ startMs: 1000, endMs: 2000 })
    clock.seek(300)
    clock.setRate(4)
    clock.play()
    // Starting outside the region jumps to In first
    expect(clock.now()).toBe(1000)
    context.currentTime = 0.3
    // 0.3 s at 4x would be 2200; the clock holds at Out until the wrap
    expect(clock.now()).toBe(2000)
    const before = notify.mock.calls.length
    vi.advanceTimersByTime(300)
    expect(clock.playing()).toBe(true)
    expect(clock.now()).toBe(1000)
    expect(notify.mock.calls.length).toBe(before + 1)
    // No synchronous re-wrap: with no audio time passing, more timers do not emit again
    vi.advanceTimersByTime(1000)
    expect(notify.mock.calls.length).toBe(before + 1)
    context.currentTime = 0.4
    expect(clock.now()).toBe(1400)
    clock.dispose()
  })
  it('loops the whole timeline without a range and stops at the end with loop off', () => {
    vi.useFakeTimers()
    const { clock, context } = setup()
    clock.setLoop({ startMs: 0, endMs: 5000 })
    clock.seek(4800)
    clock.play()
    context.currentTime = 0.3
    vi.advanceTimersByTime(300)
    expect(clock.playing()).toBe(true)
    expect(clock.now()).toBe(0)
    clock.setLoop(null)
    clock.seek(4900)
    context.currentTime = 0.5
    vi.advanceTimersByTime(500)
    expect(clock.playing()).toBe(false)
    expect(clock.now()).toBe(5000)
    clock.dispose()
  })
  it('F2: marking Out at the playhead while playing wraps to In at once instead of running on', () => {
    vi.useFakeTimers()
    const { clock, context } = setup()
    const notify = vi.fn()
    clock.subscribe(notify)
    // Loop on without a span: the whole timeline
    clock.setLoop({ startMs: 0, endMs: 5000 })
    clock.seek(1000)
    clock.play()
    context.currentTime = 1
    expect(clock.now()).toBe(2000)
    const before = notify.mock.calls.length
    // I was marked at 1000 earlier; O is marked now, exactly at the playhead
    clock.setLoop({ startMs: 1000, endMs: 2000 })
    expect(clock.now()).toBe(1000)
    expect(notify.mock.calls.length).toBe(before + 1)
    context.currentTime = 1.5
    expect(clock.now()).toBe(1500)
    context.currentTime = 2.5
    // Never past Out
    expect(clock.now()).toBe(2000)
    vi.advanceTimersByTime(2000)
    expect(clock.now()).toBe(1000)
    // An Out marked behind the playhead wraps too
    context.currentTime = 2.9
    expect(clock.now()).toBe(1400)
    clock.setLoop({ startMs: 1000, endMs: 1200 })
    expect(clock.now()).toBe(1000)
    clock.dispose()
  })
  it('F2: a rate change as the wrap falls due wraps instead of escaping Out', () => {
    vi.useFakeTimers()
    const { clock, context } = setup()
    clock.setLoop({ startMs: 1000, endMs: 2000 })
    clock.seek(1500)
    clock.play()
    // The end timer is due but has not fired yet; audio time is already past Out
    context.currentTime = 0.6
    expect(clock.now()).toBe(2000)
    clock.setRate(2)
    expect(clock.now()).toBe(1000)
    context.currentTime = 1.0
    expect(clock.now()).toBe(1800)
    context.currentTime = 1.2
    expect(clock.now()).toBe(2000)
    vi.advanceTimersByTime(1000)
    expect(clock.now()).toBe(1000)
    expect(clock.playing()).toBe(true)
    clock.dispose()
  })
  it('F2: a seek inside the span after a seek past Out respects Out again', () => {
    vi.useFakeTimers()
    const { clock, context } = setup()
    clock.setLoop({ startMs: 1000, endMs: 2000 })
    clock.seek(1500)
    clock.play()
    clock.seek(4000)
    clock.seek(1800)
    context.currentTime = 0.5
    expect(clock.now()).toBe(2000)
    vi.advanceTimersByTime(500)
    expect(clock.now()).toBe(1000)
    clock.dispose()
  })
  it('a paused playhead outside the loop stays where it is, so S splits there; play then starts at In', () => {
    const ten: TimelineDoc = { ...long, tracks: [{ ...long.tracks[0]!, clips: [{ ...long.tracks[0]!.clips[0]!, outMs: 10000 }] }] }
    const { clock } = setup(ten)
    clock.seek(9000)
    clock.setLoop({ startMs: 2000, endMs: 6000 })
    expect(clock.now()).toBe(9000)
    clock.setLoop({ startMs: 0, endMs: 10000 })
    expect(clock.now()).toBe(9000)
    clock.setLoop({ startMs: 2000, endMs: 6000 })
    clock.play()
    expect(clock.now()).toBe(2000)
    clock.pause()
    expect(clock.now()).toBe(2000)
    clock.dispose()
  })
  it('a seek past Out while looping plays on to the timeline end, then wraps to In', () => {
    vi.useFakeTimers()
    const { clock, context } = setup()
    clock.setLoop({ startMs: 1000, endMs: 2000 })
    clock.seek(1500)
    clock.play()
    clock.seek(4000)
    context.currentTime = 0.5
    expect(clock.now()).toBe(4500)
    context.currentTime = 1.2
    vi.advanceTimersByTime(1200)
    expect(clock.now()).toBe(1000)
    expect(clock.playing()).toBe(true)
    clock.dispose()
  })
})

describe('issue #35 media element rate', () => {
  it('I2: plays clip speed times the monitoring rate without changing the clip', async () => {
    const { alignMedia } = await import('./player/playback')
    const element = { playbackRate: 1, preservesPitch: false, readyState: 0, currentTime: 0 } as unknown as HTMLMediaElement
    const clip = { ...doc.tracks[0]!.clips[0]!, speed: 1.5 }
    const before = JSON.stringify(clip)
    alignMedia({ element }, clip, 0, false, 2)
    expect(element.playbackRate).toBe(3)
    alignMedia({ element }, clip, 0)
    expect(element.playbackRate).toBe(1.5)
    expect(JSON.stringify(clip)).toBe(before)
  })
})
