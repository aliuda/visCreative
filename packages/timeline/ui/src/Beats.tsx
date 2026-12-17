import { useEffect, useRef } from 'react'
import type { TimelineClip } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import type { TimelineDraft, TimelineEditorHost } from './types'
import { markerMessages } from './marker-messages'
import { timelineEditorMessages } from './messages'
import { locateClip } from './model/edit'
import { timeToPx } from './model/geometry'
import { applyBeatMarkers, clipBeatTimes, visibleClipBeats } from './model/markers'
import { useMediaResources } from './model/resources'

const reasonOf = (error: unknown) => {
  if (!error || typeof error !== 'object') return undefined
  const failure = error as { data?: { reason?: unknown }; details?: { reason?: unknown } }
  const reason = failure.data?.reason ?? failure.details?.reason
  return typeof reason === 'string' ? reason : undefined
}

/**
 * Issue #28 Inspector tools for one audio or video clip: Detect beats (cached by the host per pinned version) and Apply
 * beats to markers. Read-only until Apply, which edits markers only, so a locked track keeps its clips. Apply reads the
 * live draft at the click, so a trim or move since detection is honoured.
 */
export function ClipBeatTools({ host, draft, clipId, sourceKind, notify, clearNotice }: {
  host: TimelineEditorHost; draft: TimelineDraft; clipId: string; sourceKind: 'video' | 'audio' | 'image' | undefined; notify(text: string): void
  /** Withdraws a notice only if it is still the one these tools showed */
  clearNotice?(text: string): void
}) {
  const shown = useRef('')
  const say = (text: string) => { shown.current = text; notify(text) }
  const clear = useRef(clearNotice)
  clear.current = clearNotice
  // The Apply result belongs to the clip it was applied from; moving to another clip withdraws it
  useEffect(() => () => { if (shown.current) clear.current?.(shown.current) }, [])
  const m = useMessages(markerMessages)
  const e = useMessages(timelineEditorMessages)
  const f = useFormat()
  const cache = useMediaResources(host)
  const entry = locateClip(draft.doc, clipId)
  if (!host.detectBeats || !entry || (sourceKind !== 'audio' && sourceKind !== 'video')) return null
  const id = entry.clip.source.assetVersionId
  const key = `beats:${id}`
  const result = cache.previews.get(key)
  const beats = result?.kind === 'beats' ? result : undefined
  const busy = cache.pendingKey(key)
  const error = cache.errors.get(key)
  const inRange = beats ? clipBeatTimes(entry.clip, beats.beatsMs) : []
  const status = busy ? m.detectingBeats
    : error !== undefined ? reasonOf(error) === 'media.no_audio' ? m.noAudioBeats : m.beatsFailed
    : !beats ? ''
    : !beats.beatsMs.length || beats.bpm === undefined ? m.noBeats
    : !inRange.length ? m.noBeatsInRange
    : `${m.beatsFound(f.number(beats.bpm), f.number(inRange.length))}${beats.confidence !== undefined ? ` · ${m.beatsConfidence(f.number(Math.round(beats.confidence * 100)))}` : ''}`
  const apply = () => {
    const live = locateClip(draft.doc, clipId)
    if (!live || !beats) return
    const result = applyBeatMarkers(draft.doc, clipBeatTimes(live.clip, beats.beatsMs))
    if (!result.ok) { say(result.reason === 'limit' ? m.markerLimit : result.reason === 'noBeats' ? m.noBeatsInRange : m.invalidMarker); return }
    const refused = draft.edit(result.doc, { immediate: true })
    if (refused) { say(e[refused]); return }
    const done = m.beatsApplied(f.number(result.added))
    say(result.limited ? `${done} ${m.beatsLimited}` : done)
  }
  return <div className="vis-tl-beat-tools">
    <button type="button" disabled={busy} aria-busy={busy} onClick={() => void cache.beats(id)}>{busy ? m.detectingBeats : m.detectBeats}</button>
    {beats && inRange.length > 0 && <button type="button" disabled={!!draft.conflict} onClick={apply}>{m.applyBeats}</button>}
    {status && <small className="vis-tl-dim" role="status">{status}</small>}
  </div>
}

/** Thin ticks over a clip's waveform at its detected beats, only for the part on screen and only when they stay apart. */
export function BeatTicks({ clip, beatsMs, zoom, fromMs, toMs }: { clip: TimelineClip; beatsMs: readonly number[]; zoom: number; fromMs: number; toMs: number }) {
  const m = useMessages(markerMessages)
  const times = visibleClipBeats(clip, beatsMs, fromMs, toMs)
  // Closer than 3 px the ticks would read as a solid band, so the overlay waits for the author to zoom in
  if (!times.length || (times.length > 1 && timeToPx((times.at(-1)! - times[0]!) / (times.length - 1), zoom) < 3)) return null
  return <div className="vis-tl-beat-ticks" role="img" aria-label={m.beatsOverlay}>
    {times.map(at => <span key={at} style={{ left: timeToPx(at - clip.startMs, zoom) }} />)}
  </div>
}
