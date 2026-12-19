import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TimelineClip, TimelineDoc } from '@vis/protocol'
import type { MediaSize } from './transform'
import type { EditorPartProps } from '../types'
import { createMediaPlayer, SPARE_LEAD_MS } from './media'
import { SEEK_PATIENCE_MS } from './playback'

class Media extends EventTarget {
  style = { visibility: '', opacity: '', mixBlendMode: '', transform: '', clipPath: '' }
  videoWidth = 1920
  videoHeight = 1080
  parentElement = { style: {}, parentElement: { style: {}, append() {} } }
  playbackRate = 1
  preservesPitch = false
  readyState = 4
  seeking = false
  paused = true
  muted = false
  error: unknown = null
  preload = ''
  private time = 0
  private attributes = new Map<string, string>()
  seeks: number[] = []
  sources: string[] = []
  /** Keep each seek in flight, as a browser does, until land() */
  holdSeeks = false
  get currentTime() { return this.time }
  set currentTime(value: number) { this.time = value; this.seeks.push(value); if (this.holdSeeks) this.seeking = true }
  get src() { return this.attributes.get('src') ?? '' }
  set src(value: string) { this.attributes.set('src', value); this.sources.push(value) }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  removeAttribute(name: string) { this.attributes.delete(name) }
  land() { this.seeking = false; this.dispatchEvent(new Event('seeked')) }
  // Loading a source aborts any seek in flight
  load() { this.seeking = false }
  remove() {}
  pause() { this.paused = true }
  async play() { this.paused = false }
}
class Image extends Media {
  autoLoad = true
  currentSrc = ''
  complete = true
  override get src() { return super.src }
  override set src(value: string) {
    super.src = value
    if (this.autoLoad) this.currentSrc = value
  }
  videoWidth = 0
  videoHeight = 0
  naturalWidth = 1920
  naturalHeight = 1080
}
const clip = (id: string, startMs: number): TimelineClip => ({ id, startMs, inMs: 100, outMs: 1100, source: { nodeId: id, assetVersionId: id }, volume: 1, fadeInMs: 0, fadeOutMs: 0 })

function setup(kind: 'video' | 'audio' | 'image' = 'video', readyState = 4, stored: Partial<MediaSize> & { fps?: number } = { width: 1920, height: 1080 }) {
  vi.useFakeTimers()
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const audios: Media[] = []
  vi.stubGlobal('document', { createElement: (kind: string) => {
    if (kind === 'div') return { className: '', append(element: Media) { element.parentElement = this as unknown as Media['parentElement'] }, style: {}, remove() {} }
    const media = new Media(); audios.push(media); return media
  } })
  let position = 0
  let playing = false
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach(listener => listener())
  const gain = () => ({ gain: { setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn().mockReturnThis(), disconnect: vi.fn() })
  const context = { currentTime: 0, destination: {}, createGain: gain, createMediaElementSource: gain }
  const clock = {
    now: () => position, playing: () => playing, context: () => context,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    play: () => { playing = true; emit() }, pause: () => { playing = false; emit() }, seek: (ms: number) => { position = ms; emit() },
  }
  const doc: TimelineDoc = { version: 1, tracks: [{ id: 'track', kind: kind === 'audio' ? 'audio' : 'video', muted: false, volume: 1, clips: [clip('a', 0), clip('b', 1000)] }] }
  const parts = { output: { width: 1920, height: 1080 }, draft: { doc }, clock, host: { nodes: [], assetUrl: (id: string) => `/assets/${id}` } } as unknown as EditorPartProps & { output: MediaSize }
  const videos = [new Media(), new Media()]
  videos.forEach(video => { video.readyState = readyState; if (!readyState) { video.videoWidth = 0; video.videoHeight = 0 } })
  const image = new Image()
  const changed = vi.fn()
  const imageB = new Image()
  const sized = vi.fn()
  const player = createMediaPlayer(videos as unknown as HTMLVideoElement[], [image, imageB] as unknown as HTMLImageElement[], () => parts, changed, () => ({ kind, ...stored }), sized)
  const step = (ms: number) => {
    position = ms
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach(callback => callback(ms))
  }
  return { sized, frames, clock, videos, audios, image, imageB, changed, parts, player, step }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('Timeline media player', () => {
  it('hides a reused image with stale natural dimensions through preload and promotion until its assigned source loads', () => {
    const { parts, image, imageB, clock, player, sized } = setup('image')
    image.autoLoad = false
    parts.draft.doc.tracks[0]!.clips.push(clip('c', 2000))
    clock.seek(1000)
    expect(imageB.style.visibility).toBe('visible')
    expect(image.src).toBe('/assets/c')
    expect(image.currentSrc).toBe('/assets/a')
    expect(image.naturalWidth).toBe(1920)
    expect(image.style.visibility).toBe('hidden')
    clock.seek(2000)
    expect(image.style.visibility).toBe('hidden')
    image.currentSrc = image.src
    image.naturalWidth = 1080
    image.naturalHeight = 1920
    image.dispatchEvent(new Event('load'))
    expect(sized).toHaveBeenCalledWith('c', { width: 1080, height: 1920 })
    expect(image.style.visibility).toBe('visible')
    expect(image.parentElement.style).toMatchObject({ width: '31.640625%', height: '100%' })
    player.dispose()
  })

  it('hides unknown dimensions and prepares a decoded portrait spare before promotion', () => {
    const { videos, clock, player, sized } = setup('video', 0, {})
    expect(videos.map(video => video.style.visibility)).toEqual(['hidden', 'hidden'])
    expect(videos[0]!.style.transform).toBe('')
    const spare = videos[1]!
    spare.readyState = 4
    spare.videoWidth = 1080
    spare.videoHeight = 1920
    spare.dispatchEvent(new Event('loadedmetadata'))
    expect(sized).toHaveBeenCalledWith('b', { width: 1080, height: 1920 })
    expect(spare.style.visibility).toBe('hidden')
    expect(spare.parentElement.style).toMatchObject({ width: '31.640625%', height: '100%' })
    expect(spare.style.transform).toBe('translate(0%, 0%) scale(1, 1)')
    clock.seek(1000)
    expect(spare.style.visibility).toBe('visible')
    expect(spare.parentElement.style).toMatchObject({ width: '31.640625%', height: '100%' })
    player.dispose()
  })

  it.each(['video', 'image'] as const)('paints %s crops on paused seeks and rAF before promoting a transformed spare', kind => {
    const { parts, clock, videos, image, imageB, step, player, changed } = setup(kind)
    const clips = parts.draft.doc.tracks[0]!.clips
    clips[0] = { ...clips[0]!, crop: { keys: [
      { t: 100, value: { x: 0, y: 0, width: 1, height: 1 }, ease: 'linear' },
      { t: 1100, value: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, ease: 'hold' },
    ] } }
    clips[1] = { ...clips[1]!, crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } }
    player.update()
    const [current, spare] = kind === 'video' ? videos : [image, imageB]
    expect(spare!.style.visibility).toBe('hidden')
    expect(spare!.style.transform).toBe('translate(-50%, -50%) scale(2, 2)')
    clock.seek(500)
    expect(current!.style.transform).toContain('scale(1.3333333333333333, 1.3333333333333333)')
    clock.play()
    const notifications = changed.mock.calls.length
    step(700)
    expect(current!.style.transform).toContain('scale(1.5384615384615385, 1.5384615384615385)')
    expect(changed).toHaveBeenCalledTimes(notifications)
    const promotion = vi.fn()
    Object.defineProperty(spare!.style, 'visibility', { set(value: string) {
      if (value === 'visible') promotion(spare!.style.transform)
    } })
    step(1000)
    expect(promotion).toHaveBeenCalledWith('translate(-50%, -50%) scale(2, 2)')
    player.dispose()
  })

  it('never treats overlay pictures as main video or audio, including after the main track ends', () => {
    const { parts, videos, audios, clock, player, changed } = setup()
    parts.draft.doc.tracks.push({ id: 'overlay', kind: 'overlay', muted: false, volume: 1, clips: [{
      ...clip('logo', 0), inMs: 0, outMs: 5000, overlay: { x: 0.5, y: 0.5, width: 0.25, opacity: 1 },
    }] })
    player.update()
    clock.seek(2500)
    expect(videos.every(video => video.style.visibility === 'hidden')).toBe(true)
    expect(audios).toHaveLength(0)
    expect(changed.mock.lastCall?.[0]).toMatchObject({ audioIds: [], loading: false, unavailable: false })
    expect(changed.mock.lastCall?.[0]).not.toHaveProperty('clipId')
    player.dispose()
  })
  it.each(['video', 'audio'] as const)('maps %s seeks at speed while preserving pitch', kind => {
    const { parts, videos, audios, clock, player } = setup(kind)
    parts.draft.doc.tracks[0]!.clips[0]!.speed = 2
    player.update()
    clock.seek(200)
    const element = kind === 'video' ? videos[0]! : audios[0]!
    expect(element.currentTime).toBe(0.5)
    expect(element.playbackRate).toBe(2)
    expect(element.preservesPitch).toBe(true)
    player.dispose()
  })
  it.each(['video', 'image'] as const)('shows both %s elements in a transition and plays both videos', kind => {
    const { parts, videos, image, imageB, clock, player } = setup(kind)
    const incoming = parts.draft.doc.tracks[0]!.clips[1]!
    incoming.startMs = 500
    incoming.transitionIn = { kind: 'crossfade', durationMs: 500 }
    player.update()
    clock.seek(750)
    clock.play()
    const elements = kind === 'video' ? videos : [image, imageB]
    expect(elements.map(element => element.style.visibility)).toEqual(['visible', 'visible'])
    expect(elements.map(element => Number(element.style.opacity))).toEqual([0.5, 0.5])
    if (kind === 'video') expect(videos.map(video => video.paused)).toEqual([false, false])
    clock.seek(1000)
    expect(elements.filter(element => element.style.visibility === 'visible')).toHaveLength(1)
    player.dispose()
  })
  it('prepares a third video before a back-to-back overlap without disturbing the playing pair', () => {
    const { parts, videos, audios, clock, player, step } = setup()
    const clips = parts.draft.doc.tracks[0]!.clips
    clips[1]!.startMs = 500
    clips[1]!.transitionIn = { kind: 'crossfade', durationMs: 500 }
    clips.push({ ...clip('c', 1000), transitionIn: { kind: 'dip', durationMs: 500 } })
    player.update()
    clock.seek(750)
    clock.play()
    expect(videos.map(video => video.paused)).toEqual([false, false])
    const spare = audios[0]!
    expect(spare.src).toBe('/assets/c')
    expect(spare.currentTime).toBe(0.1)
    expect(spare.paused).toBe(true)
    const seeks = spare.seeks.length
    step(1000)
    expect(spare.style.visibility).toBe('visible')
    expect(spare.paused).toBe(false)
    expect(spare.seeks).toHaveLength(seeks)
    player.dispose()
  })
  it('switches to a prepared spare without seeking it again', () => {
    const { clock, videos, step, player } = setup()
    clock.play()
    for (let ms = 200; ms < 1000; ms += 200) step(ms)
    const spare = videos[1]!
    expect(spare.currentTime).toBe(0.1)
    const seeks = spare.seeks.length
    step(1000)
    expect(spare.style.visibility).toBe('visible')
    expect(spare.seeks).toHaveLength(seeks)
    player.dispose()
  })

  it('schedules no frames while paused, including after a seek', () => {
    const { frames, clock, player } = setup()
    expect(frames.size).toBe(0)
    clock.play()
    expect(frames.size).toBe(1)
    clock.pause()
    expect(frames.size).toBe(0)
    clock.seek(500)
    expect(frames.size).toBe(0)
    player.dispose()
  })

  it.each(['trim', 'source'] as const)('realigns a prepared spare after a %s edit while paused', change => {
    const { parts, videos, player } = setup()
    const spare = videos[1]!
    const seeks = spare.seeks.length
    const next = structuredClone(parts.draft.doc)
    const pending = next.tracks[0]!.clips[1]!
    if (change === 'trim') pending.inMs += 10
    if (change === 'source') pending.source.assetVersionId = 'replacement'
    parts.draft.doc = next
    player.update()
    expect(spare.seeks).toHaveLength(seeks + 1)
    expect(spare.currentTime).toBe(pending.inMs / 1000)
    if (change === 'source') expect(spare.src).toBe('/assets/replacement')
    player.dispose()
  })

  it('keeps the shown frame without seeking after edits that do not change it while paused', () => {
    const { parts, videos, clock, player } = setup()
    clock.seek(500)
    const [current, spare] = videos
    const seeks = [current!.seeks.length, spare!.seeks.length]
    const next = structuredClone(parts.draft.doc)
    // An out-only trim of the shown clip and a move of the prepared one map to the same source frames
    next.tracks[0]!.clips[0]!.outMs -= 200
    next.tracks[0]!.clips[1]!.startMs += 10
    parts.draft.doc = next
    player.update()
    expect([current!.seeks.length, spare!.seeks.length]).toEqual(seeks)
    expect(current!.currentTime).toBe(0.6)
    expect(spare!.currentTime).toBe(next.tracks[0]!.clips[1]!.inMs / 1000)
    player.dispose()
  })

  it.each([false, true])('realigns even a sub-tolerance seek when playing is %s', playing => {
    const { videos, clock, player } = setup()
    if (playing) clock.play()
    const current = videos[0]!
    const seeks = current.seeks.length
    clock.seek(20)
    expect(current.seeks).toHaveLength(seeks + 1)
    expect(current.currentTime).toBe(0.12)
    player.dispose()
  })

  it.each([false, true])('realigns a same-position seek when playing is %s', playing => {
    const { videos, clock, player } = setup()
    if (playing) clock.play()
    const current = videos[0]!
    current.currentTime = 0.15
    const seeks = current.seeks.length
    clock.seek(clock.now())
    expect(current.seeks).toHaveLength(seeks + 1)
    expect(current.currentTime).toBe(0.1)
    player.dispose()
  })

  it('aligns metadata against the latest trim and recovers a paused seek through readiness events', () => {
    const { videos, parts, player, changed, frames } = setup('video', 0)
    const next = structuredClone(parts.draft.doc)
    next.tracks[0]!.clips[0]!.inMs = 200
    parts.draft.doc = next
    player.update()
    const current = videos[0]!
    current.readyState = 1
    current.dispatchEvent(new Event('loadedmetadata'))
    expect(current.currentTime).toBe(0.2)
    vi.advanceTimersByTime(299)
    expect(changed.mock.lastCall?.[0].loading).toBe(false)
    vi.advanceTimersByTime(1)
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    current.readyState = 4
    current.seeking = true
    current.dispatchEvent(new Event('loadeddata'))
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    current.seeking = false
    current.dispatchEvent(new Event('seeked'))
    expect(changed.mock.lastCall?.[0].loading).toBe(false)
    current.error = new Error('Unavailable fixture')
    current.dispatchEvent(new Event('error'))
    expect(changed.mock.lastCall?.[0].unavailable).toBe(true)
    current.error = null
    current.dispatchEvent(new Event('canplay'))
    expect(changed.mock.lastCall?.[0].unavailable).toBe(false)
    expect(frames.size).toBe(0)
    player.dispose()
  })

  it.each(['audio', 'image'] as const)('updates paused %s readiness without polling', kind => {
    const { audios, image, player, changed, frames } = setup(kind)
    const element = kind === 'audio' ? audios[0]! : image
    if (kind === 'audio') element.readyState = 1
    else image.complete = false
    player.update()
    vi.advanceTimersByTime(300)
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    if (kind === 'audio') element.readyState = 4
    else image.complete = true
    element.dispatchEvent(new Event(kind === 'audio' ? 'canplay' : 'load'))
    expect(changed.mock.lastCall?.[0].loading).toBe(false)
    if (kind === 'audio') element.error = new Error('Unavailable fixture')
    else image.naturalWidth = 0
    element.dispatchEvent(new Event('error'))
    expect(changed.mock.lastCall?.[0].unavailable).toBe(true)
    expect(frames.size).toBe(0)
    player.dispose()
  })

  it('releases pending frames, loading timers and readiness listeners on disposal', () => {
    const { videos, clock, player, changed, frames } = setup('video', 0)
    clock.play()
    expect(frames.size).toBe(1)
    player.dispose()
    const notifications = changed.mock.calls.length
    videos[0]!.dispatchEvent(new Event('loadeddata'))
    clock.seek(500)
    vi.advanceTimersByTime(1000)
    expect(changed).toHaveBeenCalledTimes(notifications)
    expect(frames.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rearms an early loading timeout until the paused frame has waited 300 ms', () => {
    const { player, changed, frames } = setup('video', 0)
    const now = vi.spyOn(performance, 'now').mockReturnValue(299)
    vi.advanceTimersByTime(300)
    expect(changed.mock.lastCall?.[0].loading).toBe(false)
    now.mockReturnValue(300)
    vi.advanceTimersByTime(1)
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    expect(frames.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    player.dispose()
  })
})

describe('Timeline media seek gate', () => {
  it('holds seeks while one is in flight and lands on the latest position', () => {
    const { videos, clock, player } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(100)
    const seeks = current.seeks.length
    for (let ms = 200; ms <= 900; ms += 100) clock.seek(ms)
    expect(current.seeks).toHaveLength(seeks)
    current.land()
    expect(current.seeks).toHaveLength(seeks + 1)
    expect(current.currentTime).toBe(1)
    current.land()
    expect(current.seeks).toHaveLength(seeks + 1)
    player.dispose()
  })

  it('does not repeat the target already in flight', () => {
    const { videos, clock, player } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(500)
    const seeks = current.seeks.length
    clock.seek(500)
    current.land()
    expect(current.seeks).toHaveLength(seeks)
    player.dispose()
  })

  it('settles exactly on a final position within the drift tolerance of the one in flight', () => {
    const { videos, clock, player } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(400)
    clock.seek(420)
    current.land()
    expect(current.currentTime).toBe(0.52)
    expect(current.seeking).toBe(true)
    player.dispose()
  })

  it('seeks a replaced source at once instead of waiting for the old seek', () => {
    const { parts, videos, clock, player } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(400)
    clock.seek(600)
    const seeks = current.seeks.length
    const next = structuredClone(parts.draft.doc)
    next.tracks[0]!.clips[0]!.source.assetVersionId = 'replacement'
    parts.draft.doc = next
    player.update()
    expect(current.src).toBe('/assets/replacement')
    expect(current.seeks).toHaveLength(seeks + 1)
    expect(current.currentTime).toBe(0.7)
    current.land()
    expect(current.seeks).toHaveLength(seeks + 1)
    player.dispose()
  })

  it('shows Loading for a seek that never lands, until a source change clears it', () => {
    const { parts, videos, clock, player, changed } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(500)
    clock.seek(700)
    vi.advanceTimersByTime(299)
    expect(changed.mock.lastCall?.[0].loading).toBe(false)
    vi.advanceTimersByTime(1)
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    current.holdSeeks = false
    const seeks = current.seeks.length
    const next = structuredClone(parts.draft.doc)
    next.tracks[0]!.clips[0]!.source.assetVersionId = 'replacement'
    parts.draft.doc = next
    player.update()
    expect(current.seeks).toHaveLength(seeks + 1)
    expect(current.currentTime).toBe(0.8)
    expect(changed.mock.lastCall?.[0].loading).toBe(false)
    player.dispose()
  })

  it('drops a held seek and its timers on disposal', () => {
    const { videos, clock, player } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(500)
    clock.seek(700)
    const seeks = current.seeks.length
    player.dispose()
    current.land()
    vi.advanceTimersByTime(1000)
    expect(current.seeks).toHaveLength(seeks)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('counts each landed seek as progress, so back-to-back scrub seeks never show Loading', () => {
    const { videos, clock, player, changed } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(0)
    for (let ms = 50; ms <= 950; ms += 50) {
      vi.advanceTimersByTime(200)
      clock.seek(ms)
      current.land()
      expect(current.seeking).toBe(true)
    }
    expect(changed.mock.calls.every(([state]) => !state.loading)).toBe(true)
    player.dispose()
  })

  it('replaces a seek stuck past the patience limit, from its deadline or the next position', () => {
    const { videos, clock, player } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(500)
    clock.seek(700)
    const seeks = current.seeks.length
    vi.advanceTimersByTime(SEEK_PATIENCE_MS - 1)
    expect(current.seeks).toHaveLength(seeks)
    vi.advanceTimersByTime(1)
    expect(current.seeks).toHaveLength(seeks + 1)
    expect(current.currentTime).toBe(0.8)
    clock.seek(900)
    expect(current.seeks).toHaveLength(seeks + 1)
    vi.advanceTimersByTime(SEEK_PATIENCE_MS)
    expect(current.currentTime).toBe(1)
    // That one stalls too with nothing held; a new position replaces it at once
    vi.advanceTimersByTime(SEEK_PATIENCE_MS)
    clock.seek(950)
    expect(current.currentTime).toBe(1.05)
    player.dispose()
  })

  it('sends a held final target when its patience runs out, with no further input', () => {
    const { videos, clock, player, changed } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(500)
    clock.seek(700)
    vi.advanceTimersByTime(SEEK_PATIENCE_MS)
    expect(current.currentTime).toBe(0.8)
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    // The replacement stalls too; the released position must still reach the element while Loading is shown
    clock.seek(900)
    vi.advanceTimersByTime(SEEK_PATIENCE_MS - 1)
    expect(current.currentTime).toBe(0.8)
    vi.advanceTimersByTime(1)
    expect(current.currentTime).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    player.dispose()
  })

  it('still sends a held target when its deadline passes while the tick that held it runs', () => {
    const { videos, clock, player } = setup()
    const current = videos[0]!
    current.holdSeeks = true
    clock.seek(500)
    clock.seek(700)
    const seeks = current.seeks.length
    vi.advanceTimersByTime(SEEK_PATIENCE_MS - 2)
    // The clock stays 2 ms short of the deadline until the gate has read it to hold the seek, then moves past the
    // deadline before the tick schedules its wake.
    const now = performance.now.bind(performance)
    let late = false
    let gate = false
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => {
      const at = now() + (late ? 5 : 0)
      if (gate) late = true
      return at
    })
    let seeking = current.seeking
    Object.defineProperty(current, 'seeking', { configurable: true, get: () => { if (seeking) gate = true; return seeking }, set: value => { seeking = value } })
    current.dispatchEvent(new Event('canplay'))
    spy.mockRestore()
    expect(late).toBe(true)
    expect(current.seeks).toHaveLength(seeks)
    vi.advanceTimersByTime(10)
    expect(current.seeks).toHaveLength(seeks + 1)
    expect(current.currentTime).toBe(0.8)
    player.dispose()
  })

  it('sends a target held behind a seek that started late, after slow metadata', () => {
    const { videos, clock, player, changed } = setup('video', 0)
    const current = videos[0]!
    current.holdSeeks = true
    vi.advanceTimersByTime(200)
    current.readyState = 1
    current.dispatchEvent(new Event('loadedmetadata'))
    expect(current.currentTime).toBe(0.1)
    vi.advanceTimersByTime(50)
    clock.seek(700)
    vi.advanceTimersByTime(50)
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    expect(current.currentTime).toBe(0.1)
    vi.advanceTimersByTime(SEEK_PATIENCE_MS - 100)
    expect(current.currentTime).toBe(0.8)
    player.dispose()
  })

  it('shows Loading for one stuck video while the other in a transition keeps landing seeks', () => {
    const { parts, videos, clock, player, changed } = setup()
    const incoming = parts.draft.doc.tracks[0]!.clips[1]!
    incoming.startMs = 500
    incoming.transitionIn = { kind: 'crossfade', durationMs: 500 }
    player.update()
    const [stuck, landing] = videos
    stuck!.holdSeeks = true
    clock.seek(750)
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(100)
      landing!.land()
    }
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    player.dispose()
  })

  it('does not count a landed spare seek as progress of the shown clip', () => {
    const { videos, clock, player, changed } = setup()
    const [current, spare] = videos
    current!.holdSeeks = true
    clock.seek(500)
    vi.advanceTimersByTime(250)
    spare!.land()
    vi.advanceTimersByTime(50)
    expect(changed.mock.lastCall?.[0].loading).toBe(true)
    player.dispose()
  })
})

describe('Timeline media spare retention', () => {
  const long = (id: string, startMs: number): TimelineClip => ({ ...clip(id, startMs), inMs: 0, outMs: 5000 })
  const fixture = () => {
    const context = setup()
    context.parts.draft.doc.tracks[0]!.clips = [long('a', 0), long('b', 5000), long('c', 10000)]
    context.player.update()
    return context
  }

  it('keeps both shots of a paused back-and-forth scrub across a cut loaded', () => {
    const { videos, clock, player } = fixture()
    clock.seek(1000)
    clock.seek(6000)
    const sources = videos.map(video => video.sources.length)
    for (let i = 0; i < 5; i++) { clock.seek(1000 + i); clock.seek(6000 + i) }
    expect(videos.map(video => video.sources.length)).toEqual(sources)
    expect(videos.map(video => video.src).sort()).toEqual(['/assets/a', '/assets/b'])
    player.dispose()
  })

  it('prepares the next shot when paused near its cut', () => {
    const { videos, clock, player } = fixture()
    clock.seek(1000)
    clock.seek(6000)
    clock.seek(10000 - SPARE_LEAD_MS)
    const spare = videos.find(video => video.style.visibility === 'hidden')!
    expect(spare.src).toBe('/assets/c')
    expect(spare.currentTime).toBe(0)
    player.dispose()
  })

  it('prepares the next shot as soon as playback starts far from the cut', () => {
    const { videos, clock, player } = fixture()
    clock.seek(1000)
    clock.seek(6000)
    expect(videos.map(video => video.src).sort()).toEqual(['/assets/a', '/assets/b'])
    clock.play()
    const spare = videos.find(video => video.style.visibility === 'hidden')!
    expect(spare.src).toBe('/assets/c')
    expect(spare.paused).toBe(true)
    player.dispose()
  })
})

describe('Timeline scrub proxies', () => {
  const proxy = { file: 'p.mp4', rangeStartMs: 0, rangeEndMs: 3000, firstMs: 0, offsetMs: 0, height: 1080, url: '/scrub/p.mp4' }
  function scrubbing(answer: { state: 'slow' | 'fast'; proxy?: typeof proxy } = { state: 'slow', proxy }, fps?: number) {
    const t = setup('video', 4, { width: 1920, height: 1080, ...fps ? { fps } : {} })
    let active = false
    const clock = t.clock as typeof t.clock & { scrub(active: boolean): void; scrubbing(): boolean }
    // pause() only emits a clock change here
    clock.scrub = (value: boolean) => { active = value; t.clock.pause() }
    clock.scrubbing = () => active
    const scrub = vi.fn(async (clips: unknown[]) => clips.map(() => answer))
    ;(t.parts.host as unknown as { scrub: typeof scrub }).scrub = scrub
    const frames: VideoFrameRequestCallback[] = []
    for (const video of t.videos) {
      ;(video.parentElement as unknown as { append(element: Media): void }).append = element => { element.parentElement = video.parentElement }
      ;(video as unknown as { requestVideoFrameCallback(callback: VideoFrameRequestCallback): number }).requestVideoFrameCallback = callback => frames.push(callback)
    }
    const original = t.videos[0]!
    const proxyElement = () => t.audios.find(media => media.getAttribute('src') === proxy.url)
    const settled = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }
    return { ...t, clock, scrub, frames, original, proxyElement, settled }
  }

  it('asks for proxies only when a drag begins, not on a click seek', async () => {
    const { clock, scrub, player, settled } = scrubbing()
    clock.seek(500)
    await settled()
    expect(scrub).not.toHaveBeenCalled()
    clock.scrub(true)
    // The neighbour first, the clip under the playhead last: it is the most urgent
    expect(scrub).toHaveBeenCalledWith([{ assetVersionId: 'b', fromMs: 100, toMs: 1100, height: 1080 }, { assetVersionId: 'a', fromMs: 100, toMs: 1100, height: 1080 }])
    clock.scrub(false)
    clock.scrub(true)
    expect(scrub).toHaveBeenCalledTimes(2)
    player.dispose()
  })

  it('keeps the original until the proxy lands, then shows the proxy and never seeks the hidden original', async () => {
    const { clock, original, proxyElement, player, settled } = scrubbing()
    clock.scrub(true)
    await settled()
    clock.seek(300)
    const element = proxyElement()!
    expect(element.parentElement).toBe(original.parentElement)
    // Proxy time maps from the source position: clip a starts at in 100 ms, so 300 ms on the timeline is 400 ms
    expect(element.seeks.at(-1)).toBeCloseTo(0.4)
    expect(element.style.visibility).toBe('hidden')
    expect(original.style.visibility).toBe('visible')
    element.dispatchEvent(new Event('seeked'))
    expect(element.style.visibility).toBe('visible')
    expect(original.style.visibility).toBe('hidden')
    const seeks = original.seeks.length
    clock.seek(320)
    clock.seek(700)
    expect(original.seeks).toHaveLength(seeks)
    expect(element.seeks.slice(-2)).toEqual([0.42, 0.8])
    // Chrome reports HAVE_METADATA while a seek is in flight; the proxy keeps its last frame meanwhile
    element.holdSeeks = true
    element.readyState = 1
    clock.seek(900)
    expect(element.seeking).toBe(true)
    expect(element.style.visibility).toBe('visible')
    expect(original.style.visibility).toBe('hidden')
    expect(original.seeks).toHaveLength(seeks)
    // The proxy copies the original's placement, computed from the original's size
    expect(element.style.transform).toBe(original.style.transform)
    player.dispose()
  })

  it.each(['seeked first', 'frame first'])('swaps back on release only after both seeked and a frame from the exact final seek (%s)', async order => {
    const { clock, original, proxyElement, frames, player, settled } = scrubbing()
    clock.scrub(true)
    await settled()
    clock.seek(300)
    const element = proxyElement()!
    element.dispatchEvent(new Event('seeked'))
    // Dragged on the proxy alone: the hidden original still holds 400 ms
    clock.seek(600)
    expect(original.currentTime).toBeCloseTo(0.4)
    original.holdSeeks = true
    frames.length = 0
    clock.scrub(false)
    expect(original.seeks.at(-1)).toBeCloseTo(0.7)
    expect(original.seeking).toBe(true)
    expect(element.style.visibility).toBe('visible')
    if (order === 'seeked first') {
      original.land()
      expect(element.style.visibility).toBe('visible')
      frames.forEach(frame => frame(0, { mediaTime: 0.7 } as VideoFrameCallbackMetadata))
    } else {
      frames.forEach(frame => frame(0, { mediaTime: 0.7 } as VideoFrameCallbackMetadata))
      expect(element.style.visibility).toBe('visible')
      original.land()
    }
    expect(element.style.visibility).toBe('hidden')
    expect(original.style.visibility).toBe('visible')
    player.dispose()
  })

  it('cancels a pending release on new input, and falls back after 400 ms with Loading while the original still seeks', async () => {
    const { clock, original, proxyElement, frames, changed, player, settled } = scrubbing()
    clock.scrub(true)
    await settled()
    clock.seek(600)
    const element = proxyElement()!
    element.dispatchEvent(new Event('seeked'))
    original.holdSeeks = true
    clock.scrub(false)
    // New input before the swap: the stale frame callback must not end the next release
    clock.seek(650)
    frames.forEach(frame => frame(0, { mediaTime: 0.75 } as VideoFrameCallbackMetadata))
    original.land()
    expect(element.style.visibility).toBe('hidden')
    clock.scrub(true)
    clock.seek(800)
    element.dispatchEvent(new Event('seeked'))
    expect(element.style.visibility).toBe('visible')
    clock.scrub(false)
    vi.advanceTimersByTime(400)
    expect(element.style.visibility).toBe('hidden')
    // Loading over no picture: the original still holds its frame from before the drag
    expect(original.style.visibility).toBe('hidden')
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ loading: true }))
    original.land()
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false }))
    expect(original.style.visibility).toBe('visible')
    player.dispose()
  })

  it('shows a fresh proxy only after a seek to the drag position lands, not at its first decoded frame', async () => {
    const t = scrubbing()
    const created: Media[] = []
    vi.stubGlobal('document', { createElement: () => { const media = new Media(); media.readyState = 0; media.holdSeeks = true; created.push(media); return media } })
    t.clock.scrub(true)
    await t.settled()
    t.clock.seek(300)
    const element = created[0]!
    expect(element.seeks).toEqual([])
    element.readyState = 4
    element.dispatchEvent(new Event('loadeddata'))
    expect(element.seeks.at(-1)).toBeCloseTo(0.4)
    expect(element.style.visibility).toBe('hidden')
    expect(t.original.style.visibility).toBe('visible')
    element.land()
    expect(element.style.visibility).toBe('visible')
    t.player.dispose()
  })

  /** Delivers the queued frame callbacks once, as a frame of this media time */
  const deliver = (frames: VideoFrameRequestCallback[], mediaTime: number) => frames.splice(0).forEach(frame => frame(0, { mediaTime } as VideoFrameCallbackMetadata))
  /** Drags onto the proxy at 300 ms; the hidden original keeps the 400 ms source frame it was bridged to */
  async function onProxy(t: ReturnType<typeof scrubbing>) {
    t.clock.scrub(true)
    await t.settled()
    t.clock.seek(300)
    t.proxyElement()!.dispatchEvent(new Event('seeked'))
    expect(t.proxyElement()!.style.visibility).toBe('visible')
    return t.proxyElement()!
  }

  it('ignores a queued frame of an earlier seek: only the landing and frame of the final target end the release', async () => {
    const t = scrubbing()
    const { clock, original, frames } = t
    t.clock.scrub(true)
    await t.settled()
    // The bridged 400 ms seek is still in flight when the drag ends at 600 (700 ms source)
    original.holdSeeks = true
    clock.seek(300)
    const element = t.proxyElement()!
    element.dispatchEvent(new Event('seeked'))
    clock.seek(600)
    expect(original.seeking).toBe(true)
    frames.length = 0
    clock.scrub(false)
    expect(original.seeks.at(-1)).toBeCloseTo(0.4)
    original.land()
    expect(original.seeks.at(-1)).toBeCloseTo(0.7)
    deliver(frames, 0.4)
    original.land()
    expect(element.style.visibility).toBe('visible')
    deliver(frames, 0.7)
    expect(element.style.visibility).toBe('hidden')
    expect(original.style.visibility).toBe('visible')
    t.player.dispose()
  })

  it('writes the exact target on release even 30 ms from where the hidden original sits', async () => {
    const t = scrubbing()
    await onProxy(t)
    expect(t.original.currentTime).toBeCloseTo(0.4)
    t.clock.seek(330)
    const seeks = t.original.seeks.length
    t.clock.scrub(false)
    expect(t.original.seeks).toHaveLength(seeks + 1)
    expect(t.original.seeks.at(-1)).toBeCloseTo(0.43)
    t.player.dispose()
  })

  it('drops a proxy whose seek stalls while the playhead stands still, without further input', async () => {
    const t = scrubbing()
    const element = await onProxy(t)
    element.holdSeeks = true
    t.clock.seek(500)
    expect(element.seeking).toBe(true)
    vi.advanceTimersByTime(999)
    expect(element.style.visibility).toBe('visible')
    vi.advanceTimersByTime(1)
    expect(element.style.visibility).toBe('hidden')
    expect(t.original.style.visibility).toBe('visible')
    expect(t.original.seeks.at(-1)).toBeCloseTo(0.6)
    t.player.dispose()
  })

  it('shows no Loading during a healthy chain of proxy seeks that land every 20 ms', async () => {
    const t = scrubbing()
    const element = await onProxy(t)
    element.holdSeeks = true
    t.clock.seek(310)
    for (let i = 0; i < 25; i++) {
      // A newer target is always held behind the seek in flight, so each landing issues the next seek at once
      t.clock.seek(320 + i * 10)
      vi.advanceTimersByTime(20)
      element.land()
      expect(element.seeking).toBe(true)
    }
    expect(t.changed).not.toHaveBeenCalledWith(expect.objectContaining({ loading: true }))
    t.player.dispose()
  })

  it('bridges a cut between two copies of one proxy through the incoming original until the proxy lands for it', async () => {
    const t = scrubbing()
    const element = await onProxy(t)
    t.clock.seek(900)
    element.holdSeeks = true
    // Clip b shares the proxy URL; its original has been kept ready as the spare
    t.clock.seek(1100)
    expect(element.seeking).toBe(true)
    expect(element.style.visibility).toBe('hidden')
    expect(t.videos[1]!.style.visibility).toBe('visible')
    element.land()
    expect(element.style.visibility).toBe('visible')
    expect(t.videos[1]!.style.visibility).toBe('hidden')
    t.player.dispose()
  })

  it('at 30 fps ignores a queued frame from 33 ms before the target that the frame holding it replaces', async () => {
    const t = scrubbing(undefined, 30)
    const element = await onProxy(t)
    t.clock.seek(340)
    t.original.holdSeeks = true
    t.frames.length = 0
    t.clock.scrub(false)
    expect(t.original.seeks.at(-1)).toBeCloseTo(0.44)
    // The 400 ms frame the original held is within 45 ms of 440, but 440 lies in the frame from 433 ms
    deliver(t.frames, 0.4)
    t.original.land()
    expect(element.style.visibility).toBe('visible')
    deliver(t.frames, 0.4333)
    expect(element.style.visibility).toBe('hidden')
    expect(t.original.style.visibility).toBe('visible')
    t.player.dispose()
  })

  it('at 30 fps on a frame boundary waits for the frame starting at the target, not the one ending there', async () => {
    const t = scrubbing(undefined, 30)
    const element = await onProxy(t)
    t.clock.seek(400)
    t.original.holdSeeks = true
    t.frames.length = 0
    t.clock.scrub(false)
    expect(t.original.seeks.at(-1)).toBeCloseTo(0.5)
    // 500 ms is where the frame from 466.667 ms ends and the next one starts
    deliver(t.frames, 1 / 30 * 14)
    t.original.land()
    expect(element.style.visibility).toBe('visible')
    deliver(t.frames, 0.5)
    expect(element.style.visibility).toBe('hidden')
    t.player.dispose()
  })

  it('at 30 fps accepts the frame holding a target 1 ms before the next frame boundary', async () => {
    const t = scrubbing(undefined, 30)
    const element = await onProxy(t)
    t.clock.seek(399)
    t.original.holdSeeks = true
    t.frames.length = 0
    t.clock.scrub(false)
    expect(t.original.seeks.at(-1)).toBeCloseTo(0.499)
    t.original.land()
    deliver(t.frames, 1 / 30 * 14)
    expect(element.style.visibility).toBe('hidden')
    t.player.dispose()
  })

  it('at 16 fps ends the release on the frame holding the target, though it starts 55 ms before it', async () => {
    const t = scrubbing(undefined, 16)
    t.clock.scrub(true)
    await t.settled()
    // The drag starts at 510 ms, so the hidden original was bridged to 610 ms
    t.clock.seek(510)
    const element = t.proxyElement()!
    element.dispatchEvent(new Event('seeked'))
    expect(t.original.currentTime).toBeCloseTo(0.61)
    t.clock.seek(580)
    t.original.holdSeeks = true
    t.frames.length = 0
    t.clock.scrub(false)
    expect(t.original.seeks.at(-1)).toBeCloseTo(0.68)
    t.original.land()
    // The frame from 625 ms holds 680 ms; it is 15 ms from the 610 ms the original held before
    deliver(t.frames, 0.625)
    expect(element.style.visibility).toBe('hidden')
    expect(t.original.style.visibility).toBe('visible')
    t.player.dispose()
  })

  it('keeps the proxy at a cut into a copy of the same shot that starts at the frame the proxy shows', async () => {
    const t = scrubbing()
    // Clip b becomes a second copy of a; at 1000 ms it shows source 100 ms, where a is at 0 ms
    const b = t.parts.draft.doc.tracks[0]!.clips[1]!
    ;(b.source as { assetVersionId: string }).assetVersionId = 'a'
    t.clock.scrub(true)
    await t.settled()
    t.clock.seek(0)
    const element = t.proxyElement()!
    element.dispatchEvent(new Event('seeked'))
    expect(element.style.visibility).toBe('visible')
    const seeks = element.seeks.length
    t.clock.seek(1000)
    expect(element.seeks).toHaveLength(seeks)
    expect(element.style.visibility).toBe('visible')
    expect(t.videos[1]!.style.visibility).toBe('hidden')
    t.player.dispose()
  })

  it('drops a proxy that errors for the session and shows the original', async () => {
    const { clock, original, proxyElement, player, settled } = scrubbing()
    clock.scrub(true)
    await settled()
    clock.seek(300)
    const element = proxyElement()!
    element.dispatchEvent(new Event('seeked'))
    expect(element.style.visibility).toBe('visible')
    element.dispatchEvent(new Event('error'))
    expect(element.style.visibility).toBe('hidden')
    expect(original.style.visibility).toBe('visible')
    clock.seek(500)
    expect(original.seeks.at(-1)).toBeCloseTo(0.6)
    player.dispose()
  })

  it('times a proxy stall from its seek in flight, not from a seek left over from the previous drag', async () => {
    const { clock, proxyElement, player, settled } = scrubbing()
    clock.scrub(true)
    await settled()
    clock.seek(300)
    const element = proxyElement()!
    element.dispatchEvent(new Event('seeked'))
    element.holdSeeks = true
    clock.seek(400)
    expect(element.seeking).toBe(true)
    clock.scrub(false)
    vi.advanceTimersByTime(2000)
    element.land()
    clock.scrub(true)
    clock.seek(500)
    expect(element.seeking).toBe(true)
    expect(element.style.visibility).toBe('visible')
    vi.advanceTimersByTime(1100)
    clock.seek(600)
    // A seek in flight for over a second is a stall: the file is dropped for the session
    expect(element.style.visibility).toBe('hidden')
    player.dispose()
  })

  it('ends at once on play, and uses originals for fast media and outside the proxy range', async () => {
    const { clock, original, proxyElement, player, settled } = scrubbing()
    clock.scrub(true)
    await settled()
    clock.seek(600)
    proxyElement()!.dispatchEvent(new Event('seeked'))
    clock.play()
    expect(proxyElement()!.style.visibility).toBe('hidden')
    expect(original.style.visibility).toBe('visible')
    player.dispose()
    const fast = scrubbing({ state: 'fast' })
    fast.clock.scrub(true)
    await fast.settled()
    fast.clock.seek(600)
    expect(fast.proxyElement()).toBeUndefined()
    expect(fast.original.seeks.at(-1)).toBeCloseTo(0.7)
    fast.player.dispose()
  })
})
