import { clipEndMs, isAudioTrack, isMainVideoTrack, type TimelineClip } from '@vis/protocol'
import type { EditorPartProps } from '../types'
import { subscribePlaybackFrames, type AudioClock } from '../player'
import { activeClip, nextVideoClip, upcomingClips, visualClips } from './model'
import type { AssetInfo } from '../model/resources'
import { mediaSize, paintTransform, writeStyle, type MediaSize } from './transform'
import { alignMedia, createWake, createWaits, heldSeekDeadline, LOADING_DELAY_MS, playMedia, releaseMedia, type Sound } from './playback'
import { createScrubLayer, type ScrubItem } from './scrub'

/** While paused, a spare holding another shot is repurposed for the next cut only within this distance of it */
export const SPARE_LEAD_MS = 2000

export function createMediaPlayer(
  initialVideos: readonly HTMLVideoElement[],
  initialImages: readonly HTMLImageElement[],
  get: () => EditorPartProps & { output: MediaSize },
  onChange: (state: { clipId?: string; audioIds: string[]; loading: boolean; unavailable: boolean }) => void,
  assetInfo: (id: string) => AssetInfo | undefined,
  onSize?: (id: string, size: MediaSize) => void,
  white?: HTMLElement,
) {
  const videos = [...initialVideos]
  const images = [...initialImages]
  const videoSounds = videos.map(element => ({ element }) as Sound)
  const extraElements: (HTMLVideoElement | HTMLImageElement)[] = []
  const extraContainers: HTMLDivElement[] = []
  const imageListeners: (() => void)[] = []
  const audio = new Map<string, Sound>()
  const assigned = new Map<HTMLVideoElement, string>()
  const assignedClips = new WeakMap<HTMLVideoElement | HTMLImageElement, TimelineClip>()
  const assignedImages = new Map<HTMLImageElement, string>()
  let loadingSince: number | undefined
  let lastState = ''
  let previousPosition = 0
  let disposed = false
  const waits = createWaits()
  const wake = createWake(() => tick())
  const scrub = createScrubLayer(() => tick(), element => waits.landed(element), id => assetInfo(id)?.fps)
  const isImage = (clip: TimelineClip) => {
    const kind = assetInfo(clip.source.assetVersionId)?.kind
    if (kind) return kind === 'image'
    const node = get().host.nodes.find(node => node.nodeId === clip.source.nodeId)
    return node?.kind === 'image' || node?.slots.some(slot => slot.content.type === 'asset' && slot.content.assetVersionId === clip.source.assetVersionId && slot.content.mime.startsWith('image/'))
  }
  const listen = (element: EventTarget, events: string[]) => {
    const changed = (event: Event) => {
      const media = element as HTMLVideoElement | HTMLImageElement
      const clip = assignedClips.get(media)
      const size = mediaSize(media)
      if (clip && size) onSize?.(clip.source.assetVersionId, size)
      if (event.type === 'seeked') waits.landed(element)
      tick()
    }
    events.forEach(event => element.addEventListener(event, changed))
    return () => events.forEach(event => element.removeEventListener(event, changed))
  }
  const listenMedia = (entry: Sound) => {
    entry.unlisten = listen(entry.element, ['loadedmetadata', 'loadeddata', 'seeked', 'canplay', 'error'])
  }
  const appendPicture = (element: HTMLVideoElement | HTMLImageElement, initial: HTMLElement) => {
    const container = document.createElement('div')
    container.className = 'vis-tl-picture'
    container.append(element)
    const shot = document.createElement('div')
    shot.className = 'vis-tl-shot'
    shot.append(container)
    initial.parentElement?.parentElement?.parentElement?.append(shot)
    extraElements.push(element)
    extraContainers.push(shot)
  }
  const prepareVideo = (clip: TimelineClip, preferred: number) => {
    const element = videos.find(video => assigned.get(video) === clip.id) ?? videos[preferred]!
    const entry = videoSounds.find(sound => sound.element === element)!
    const src = get().host.assetUrl(clip.source.assetVersionId)
    if (assigned.get(element) !== clip.id || element.getAttribute('src') !== src) {
      element.pause()
      assigned.set(element, clip.id)
      entry.alignment = undefined
      if (element.getAttribute('src') !== src) {
        element.src = src
        element.load()
        entry.target = undefined
      }
      entry.signature = undefined
    }
    assignedClips.set(element, clip)
    return element
  }
  /** edit-perf Phase 2: at drag begin, ask for proxies of the clip under the playhead and its neighbours (it last, most urgent) */
  const requestProxies = () => {
    const { host, draft, clock, output } = get()
    if (!host.scrub) return
    const clips = draft.doc.tracks.find(isMainVideoTrack)?.clips.filter(clip => !isImage(clip)) ?? []
    const position = clock.now()
    let at = clips.findIndex(clip => clip.startMs <= position && clipEndMs(clip) > position)
    if (at < 0) at = clips.findIndex(clip => clip.startMs > position)
    if (at < 0) return
    const shown = videos.find(video => assigned.get(video) === clips[at]!.id) ?? videos[0]!
    const box = shown.parentElement?.getBoundingClientRect?.()
    const height = Math.min(8640, Math.max(1, Math.round((box?.height || output.height) * (globalThis.devicePixelRatio || 1))))
    const pick = [clips[at - 1], clips[at + 1], clips[at]].filter((clip): clip is TimelineClip => !!clip)
    scrub.request(pick.map(clip => ({ clip, request: {
      assetVersionId: clip.source.assetVersionId, fromMs: Math.floor(clip.inMs), toMs: Math.max(Math.floor(clip.inMs) + 1, Math.ceil(clip.outMs)), height,
    } })), host.scrub)
  }
  const tick = (force = false) => {
    if (disposed) return
    const started = performance.now()
    const { draft, clock, host, output } = get()
    const position = clock.now()
    force ||= Math.abs(position - previousPosition) > 250
    previousPosition = position
    const videoTrack = draft.doc.tracks.find(isMainVideoTrack)
    const paint = (element: HTMLVideoElement | HTMLImageElement, clip: TimelineClip, at: number) => {
      return element.parentElement ? paintTransform(element.parentElement, element, clip, at, output, mediaSize(element, assetInfo(clip.source.assetVersionId))) : false
    }
    const current = activeClip(videoTrack, position)
    const next = nextVideoClip(videoTrack, position)
    const visible = visualClips(videoTrack, position)
    if (white) writeStyle(white.style, 'opacity', String(visible[0]?.white ?? 0))
    const show = (element: HTMLVideoElement | HTMLImageElement, item?: typeof visible[number]) => {
      const known = item && paint(element, item.clip, position)
      writeStyle(element.style, 'visibility', known ? 'visible' : 'hidden')
      writeStyle(element.style, 'opacity', String(item?.opacity ?? 0))
      // Move or mask the output-sized layer, including bars, independently of the crop inside it.
      const shot = element.parentElement?.parentElement
      if (shot) {
        writeStyle(shot.style, 'mixBlendMode', item?.blend ? 'plus-lighter' : 'normal')
        writeStyle(shot.style, 'transform', item?.transform ?? '')
        writeStyle(shot.style, 'clipPath', item?.clipPath ?? '')
      }
    }
    // Back-to-back overlaps occupy both original elements until the next cut starts.
    // A third spare lets that incoming shot load and seek while the current pair still plays.
    if (visible.filter(item => !isImage(item.clip)).length === videos.length && next && !isImage(next) && videos.length === initialVideos.length) {
      const element = document.createElement('video')
      element.playsInline = true
      element.preload = 'auto'
      element.style.visibility = 'hidden'
      appendPicture(element, initialVideos[0]!)
      const entry: Sound = { element }
      listenMedia(entry)
      videos.push(element)
      videoSounds.push(entry)
    }
    if (visible.filter(item => isImage(item.clip)).length === images.length && next && isImage(next) && images.length === initialImages.length) {
      const element = document.createElement('img')
      element.alt = ''
      element.style.visibility = 'hidden'
      appendPicture(element, initialImages[0]!)
      images.push(element)
      imageListeners.push(listen(element, ['load', 'error']))
    }
    const activeVideos = new Map<HTMLVideoElement, typeof visible[number]>()
    const activeImages = new Map<HTMLImageElement, typeof visible[number]>()
    for (const item of visible) {
      if (isImage(item.clip)) {
        const image = images.find(image => assignedImages.get(image) === item.clip.id) ?? images.find(image => !activeImages.has(image))!
        assignedImages.set(image, item.clip.id)
        assignedClips.set(image, item.clip)
        const src = host.assetUrl(item.clip.source.assetVersionId)
        if (image.getAttribute('src') !== src) image.src = src
        activeImages.set(image, item)
      } else {
        const free = videos.findIndex(video => !activeVideos.has(video) && !visible.some(item => assigned.get(video) === item.clip.id))
        const element = prepareVideo(item.clip, free < 0 ? videos.findIndex(video => !activeVideos.has(video)) : free)
        activeVideos.set(element, item)
      }
    }
    const free = videos.filter(video => !activeVideos.has(video))
    const spare = videos.indexOf(free.find(video => assigned.get(video) === next?.id) ?? free.find(video => !assigned.has(video)) ?? free[0]!)
    // Paused, a spare keeps the shot it holds until the next cut is near, so scrubbing back and forth across a cut
    // reuses both decoded sources instead of reloading one for every crossing. Playback always prepares the next cut.
    const keepSpare = spare >= 0 && !clock.playing() && !!next && assigned.has(videos[spare]!) && assigned.get(videos[spare]!) !== next.id && next.startMs - position > SPARE_LEAD_MS
    if (next && !isImage(next) && spare >= 0 && !keepSpare) {
      const pending = prepareVideo(next, spare)
      if (!activeVideos.has(pending)) {
        paint(pending, next, next.startMs)
        pending.pause()
        alignMedia(videoSounds.find(entry => entry.element === pending)!, next, next.startMs)
      }
    }
    const items: ScrubItem[] = [...activeVideos].map(([element, item]) => ({ clip: item.clip, element, entry: videoSounds.find(sound => sound.element === element)! }))
    // The proxy stands in only for a lone main-track video picture: overlaps, transitions and still images use originals
    const covered = scrub.plan(!!clock.scrubbing?.() && !clock.playing(), clock.playing(), position, items.length === visible.length ? items : [], requestProxies)
    for (const entry of videoSounds) {
      const item = activeVideos.get(entry.element as HTMLVideoElement)
      show(entry.element as HTMLVideoElement, item)
      // Covered by the proxy: hidden and never sought until the release latch writes its exact target
      if (entry.element === covered) entry.element.pause()
      else if (item && videoTrack) playMedia(entry, item.clip, videoTrack, position, clock as AudioClock, force)
      else entry.element.pause()
    }
    scrub.paint()
    if (next && isImage(next) && activeImages.size < images.length) {
      const image = images.find(image => !activeImages.has(image))!
      assignedImages.set(image, next.id)
      assignedClips.set(image, next)
      const src = host.assetUrl(next.source.assetVersionId)
      if (image.getAttribute('src') !== src) image.src = src
      paint(image, next, next.startMs)
    }
    for (const image of images) {
      const item = activeImages.get(image)
      show(image, item)
    }
    const sounding = upcomingClips(draft.doc, position).filter(({ track }) => isAudioTrack(track))
    const keep = new Set(sounding.map(({ clip }) => clip.id))
    for (const [id, entry] of audio) {
      if (!keep.has(id)) { releaseMedia(entry); audio.delete(id) }
    }
    for (const { track, clip } of sounding) {
      let entry = audio.get(clip.id)
      if (!entry) {
        entry = { element: document.createElement('audio') }
        entry.element.preload = 'auto'
        listenMedia(entry)
        audio.set(clip.id, entry)
      }
      const src = host.assetUrl(clip.source.assetVersionId)
      if (entry.element.getAttribute('src') !== src) {
        entry.element.src = src
        entry.element.load()
        entry.signature = undefined
        entry.alignment = undefined
        entry.target = undefined
      }
      playMedia(entry, clip, track, position, clock as AudioClock, force)
    }
    const unavailable = [...activeVideos.keys()].some(video => !!video.error) || [...activeImages.keys()].some(image => image.complete && !image.naturalWidth) ||
      sounding.some(({ clip }) => clip.startMs <= position && !!audio.get(clip.id)?.element.error)
    const pending = (element: HTMLMediaElement) => element.readyState < 2 || element.seeking
    loadingSince = waits.update(unavailable ? [] : [
      ...[...activeVideos.keys()].filter(video => video !== covered && pending(video)), ...scrub.waiting().filter(pending), ...[...activeImages.keys()].filter(image => !image.complete),
      ...sounding.filter(({ clip }) => clip.startMs <= position).map(({ clip }) => audio.get(clip.id)!.element).filter(pending),
    ])
    wake.schedule([loadingSince === undefined ? undefined : loadingSince + LOADING_DELAY_MS, ...[...videoSounds, ...audio.values()].map(heldSeekDeadline), scrub.deadline()], started)
    const state = {
      ...(current ? { clipId: current.id } : {}),
      audioIds: sounding.filter(({ clip }) => clip.startMs <= position).map(({ clip }) => clip.id),
      loading: scrub.loading() || (loadingSince !== undefined && performance.now() - loadingSince >= LOADING_DELAY_MS),
      unavailable,
    }
    const key = JSON.stringify(state)
    if (key !== lastState) { lastState = key; onChange(state) }
  }
  videoSounds.forEach(listenMedia)
  imageListeners.push(...images.map(image => listen(image, ['load', 'error'])))
  const unsubscribe = subscribePlaybackFrames(get().clock, clockEvent => tick(clockEvent))
  return {
    update: () => tick(),
    dispose() {
      disposed = true
      wake.cancel()
      scrub.dispose()
      unsubscribe()
      imageListeners.forEach(unlisten => unlisten())
      for (const entry of [...videoSounds, ...audio.values()]) releaseMedia(entry)
      images.forEach(image => image.removeAttribute('src'))
      extraElements.forEach(element => element.remove())
      extraContainers.forEach(element => element.remove())
    },
  }
}
