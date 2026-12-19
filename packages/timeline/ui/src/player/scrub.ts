import { scrubProxySeconds, sourceTimeAt, type TimelineClip } from '@vis/protocol'
import type { ScrubAnswer, ScrubRequest } from '../types'
import { alignMedia, heldSeekDeadline, SEEK_PATIENCE_MS, type Sound } from './playback'
import { writeStyle } from './transform'

/** After release the proxy gives way to the original anyway; about twice the slowest measured release (185 ms) */
export const RELEASE_FALLBACK_MS = 400
/** No proxy seek completing for this long is a stall, and the file is dropped for the session */
const STALL_MS = 1000
/** A source without a known frame rate: the release frame may start up to this long before the target (one frame down to 22 fps) */
const FRAME_S = 0.045

type Proxy = NonNullable<ScrubAnswer['proxy']>
/** A main-track video picture this tick: its clip, the original element showing it, and that element's seek record */
export type ScrubItem = { clip: TimelineClip; element: HTMLVideoElement; entry: Sound }
type Release = { token: number; item: ScrubItem; src: string | null; position: number; written?: number; seeked: boolean; frame: boolean; timedOut: boolean; timer: ReturnType<typeof setTimeout> }

/**
 * edit-perf Phase 2: one proxy element per player. While the author drags the playhead (paused) over a single main-track
 * video clip whose proxy covers the target, the proxy shows and the original is hidden and never sought. At a cut the
 * incoming clip's original shows until its proxy has landed once. On release the proxy stays until the original has
 * both a seeked event and a frame callback from the final, exact seek; any input, play, source change or dispose
 * cancels that swap through a token. The proxy is never measured for layout: geometry comes from the original.
 */
export function createScrubLayer(tick: () => void, landed: (element: HTMLVideoElement) => void, fps: (assetVersionId: string) => number | undefined) {
  let token = 0
  let session = 0
  let writes = 0
  let active = false
  let disposed = false
  const answers = new Map<string, { assetVersionId: string; proxy: Proxy }>()
  const failed = new Set<string>()
  let element: HTMLVideoElement | undefined
  let entry: Sound | undefined
  /** The clip the proxy's last written seek was for, and the clip of the last seek that landed: a handoff between two
   * clips (even two copies of one shot, with one URL) shows the incoming original until the proxy lands for it */
  let writtenFor: string | undefined
  let landedFor: string | undefined
  /** Since when no proxy seek has completed; reset when one lands and at each drag start */
  let seekingSince: number | undefined
  let showing: ScrubItem | undefined
  let release: Release | undefined

  const fail = () => { if (element?.getAttribute('src')) failed.add(element.getAttribute('src')!) }
  function create(container: HTMLElement) {
    if (!element) {
      element = document.createElement('video')
      element.muted = true
      element.playsInline = true
      element.preload = 'auto'
      element.style.visibility = 'hidden'
      entry = { element }
      const changed = (event: Event) => {
        if (event.type === 'error') fail()
        // Landed means at a written target: a fresh source's loadeddata shows its first frame, not the drag position
        else if (writtenFor !== undefined && element!.readyState >= 2 && !element!.seeking) { landedFor = writtenFor; seekingSince = undefined }
        // A healthy chain of proxy seeks is not a wait: each landing restarts it, as for the originals
        if (event.type === 'seeked') landed(element!)
        tick()
      }
      for (const type of ['loadeddata', 'seeked', 'canplay', 'error']) element.addEventListener(type, changed)
    }
    if (element.parentElement !== container) container.append(element)
    return element
  }
  function finish() {
    if (release) clearTimeout(release.timer)
    release = undefined
    showing = undefined
  }
  /** Also invalidates the callbacks of a swap in progress */
  function stop() {
    token++
    finish()
  }

  /** The release latch: the original's final seek must deliver both seeked and a frame before the proxy goes */
  function settle(item: ScrubItem | undefined, position: number): HTMLVideoElement | undefined {
    const r = release!
    const { element: original, entry: record, clip } = r.item
    if (!item || item.clip !== r.item.clip || item.element !== original || position !== r.position || original.getAttribute('src') !== r.src) {
      stop()
      return undefined
    }
    if (r.timedOut) {
      // Out of patience: Loading rather than the original's stale picture, until its seek lands
      if (original.seeking) return original
      finish()
      return undefined
    }
    const expected = sourceTimeAt(clip, position)
    const target = `${clip.source.assetVersionId}@${expected}`
    if (r.written === undefined) {
      if (original.readyState < 1) return original
      const write = ++writes
      const armed = r.token
      // Only the frame holding the target counts: a callback for an earlier seek's frame can still be queued, so re-arm.
      // The probed (average) rate gives the frame length; a variable rate can still wait for the fallback
      const rate = fps(clip.source.assetVersionId)
      const frameS = rate ? 1 / rate : FRAME_S
      // The frame ending exactly at the target is the previous one, so the lower bound only absorbs float error (0.1 ms);
      // a full millisecond would also refuse the right frame for a target in the last millisecond before a boundary
      const ours = (time: number) => time <= expected / 1000 + 0.001 && time > expected / 1000 - frameS + 0.0001
      const frame = (_: number, meta?: VideoFrameCallbackMetadata) => {
        if (release?.token !== armed || release.written !== write) return
        if (meta && !ours(meta.mediaTime)) { original.requestVideoFrameCallback(frame); return }
        release.frame = true
        tick()
      }
      if (!original.seeking && original.currentTime === expected / 1000) {
        // Already exactly there: swap on the next frame callback or animation frame
        r.written = write
        r.seeked = true
        original.requestVideoFrameCallback?.(frame)
        requestAnimationFrame(frame)
      } else if (original.seeking && record.target === target) {
        r.written = write
        if (original.requestVideoFrameCallback) original.requestVideoFrameCallback(frame)
        else r.frame = true
      } else if (original.seeking && performance.now() - (record.issuedAt ?? 0) < SEEK_PATIENCE_MS) {
        // The Phase 1 gate holds the final target behind the seek in flight; its seeked event ticks again
        record.pending = true
        return original
      } else {
        // Armed before the write: frame callbacks can arrive before seeked
        if (original.requestVideoFrameCallback) original.requestVideoFrameCallback(frame)
        // The original was not sought during the drag, so the exact target is written even inside the drift tolerance
        if (!alignMedia(record, clip, position, true)) return original
        r.written = write
        if (!original.requestVideoFrameCallback) r.frame = true
      }
    }
    if (!original.seeking) r.seeked = true
    if (r.seeked && r.frame) { finish(); return undefined }
    return original
  }

  return {
    /** Ask for proxies of these clips when a drag begins; answers apply only to the same clip and version */
    request(clips: { clip: TimelineClip; request: ScrubRequest }[], scrub: (clips: ScrubRequest[]) => Promise<ScrubAnswer[]>) {
      const current = ++session
      void scrub(clips.map(({ request }) => request)).then(result => {
        if (current !== session || disposed) return
        result.forEach((answer, i) => {
          const { clip } = clips[i]!
          if (answer.proxy) answers.set(clip.id, { assetVersionId: clip.source.assetVersionId, proxy: answer.proxy })
          else answers.delete(clip.id)
        })
        tick()
      }, () => {})
    },
    /**
     * Each tick, before media are aligned. Returns the original the proxy stands in for: the player must neither seek
     * nor show it. `begin` runs when a drag starts.
     */
    plan(scrubbing: boolean, playing: boolean, position: number, items: readonly ScrubItem[], begin: () => void): HTMLVideoElement | undefined {
      if (scrubbing && !active) { active = true; seekingSince = undefined; stop(); begin() }
      if (!scrubbing && active) {
        active = false
        if (showing && !playing) {
          const armed = ++token
          release = { token: armed, item: showing, src: showing.element.getAttribute('src'), position, seeked: false, frame: false, timedOut: false,
            timer: setTimeout(() => { if (release?.token === armed) { release.timedOut = true; tick() } }, RELEASE_FALLBACK_MS) }
        } else stop()
      }
      if (playing) { stop(); return undefined }
      const item = items.length === 1 ? items[0] : undefined
      if (release) return settle(item, position)
      if (!active || !item) { showing = undefined; return undefined }
      const known = answers.get(item.clip.id)
      const source = sourceTimeAt(item.clip, position)
      const proxy = known && known.assetVersionId === item.clip.source.assetVersionId && !failed.has(known.proxy.url) &&
        source >= known.proxy.firstMs && source < known.proxy.rangeEndMs ? known.proxy : undefined
      const container = item.element.parentElement
      if (!proxy || !container) { showing = undefined; return undefined }
      const video = create(container)
      if (video.getAttribute('src') !== proxy.url) {
        video.src = proxy.url
        video.load()
        writtenFor = landedFor = undefined
        entry = { element: video }
      }
      // Every new position is written exactly (held behind a seek in flight), not within the 80 ms playback drift tolerance
      const toProxyMs = (ms: number) => scrubProxySeconds(proxy, ms) * 1000
      const at = `${item.clip.source.assetVersionId}@${toProxyMs(source)}`
      if (alignMedia(entry!, item.clip, position, entry!.target !== at, 1, toProxyMs)) writtenFor = item.clip.id
      // A copy of the same shot entered at the very frame the proxy has landed on needs no seek: it has landed for it too
      else if (entry!.target === at && landedFor === writtenFor && !video.seeking) writtenFor = landedFor = item.clip.id
      if (!video.seeking) seekingSince = undefined
      else if (performance.now() - (seekingSince ??= performance.now()) >= STALL_MS) { fail(); showing = undefined; return undefined }
      // Until the proxy has landed for this clip, its original keeps the picture (a new src blanks the element, and
      // another clip's last frame is the wrong shot). After that the proxy keeps its last frame through each seek, while
      // Chrome reports only HAVE_METADATA.
      showing = landedFor === item.clip.id ? item : undefined
      return showing?.element
    },
    /** After the originals are painted: the proxy copies the hidden original's placement, which comes from the original's size */
    paint() {
      if (!element) return
      const original = showing?.element
      const visible = !!original && !release?.timedOut && element.parentElement === original.parentElement
      if (visible) {
        for (const key of ['transform', 'filter', 'objectFit', 'opacity'] as const) writeStyle(element.style, key, original.style[key])
        writeStyle(original.style, 'visibility', 'hidden')
      }
      // Out of patience and still seeking: Loading over no picture, never the original's frame from before the drag
      if (release?.timedOut && release.item.element.seeking) writeStyle(release.item.element.style, 'visibility', 'hidden')
      writeStyle(element.style, 'visibility', visible ? 'visible' : 'hidden')
    },
    /** Elements whose wait counts toward Loading, replacing the original the proxy covers */
    waiting(): HTMLVideoElement[] {
      return element && showing && !release ? [element] : []
    },
    /** True after the fallback while the original is still seeking */
    loading: () => !!release?.timedOut && release.item.element.seeking,
    /** A held proxy seek's patience, and the stall check, which must run even when no further input arrives */
    deadline: () => {
      const stall = showing && !release && seekingSince !== undefined ? seekingSince + STALL_MS : undefined
      const held = entry ? heldSeekDeadline(entry) : undefined
      return held === undefined ? stall : stall === undefined ? held : Math.min(held, stall)
    },
    dispose() {
      disposed = true
      stop()
      if (element) { element.removeAttribute('src'); element.load(); element.remove() }
    },
  }
}
