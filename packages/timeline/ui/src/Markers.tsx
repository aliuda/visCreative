import { useEffect, useState, type CSSProperties } from 'react'
import type { TimelineMarker } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import type { PlaybackClock, TimelineDraft } from './types'
import { markerMessages } from './marker-messages'
import { timelineEditorMessages } from './messages'
import { HEADER_WIDTH, parseTimecode, timecode, timeToPx } from './model/geometry'
import { markersOf, removeBeatMarkers, removeMarker, updateMarker, visibleMarkers, type MarkerReason } from './model/markers'

export type MarkerEdit = { id: string; x: number; y: number }

/** Issue #27: marker label for screen readers and tooltips */
type MarkerCopy = { beatMarker(time: string): string; cueMarker(time: string): string; namedMarker(label: string, time: string): string }

export function markerName(m: MarkerCopy, marker: TimelineMarker, time: string): string {
  return marker.kind === 'beat' ? m.beatMarker(time) : marker.label ? m.namedMarker(marker.label, time) : m.cueMarker(time)
}

/**
 * Pins on the ruler for the markers in view. A pin is a button: clicking it moves the playhead there and opens its
 * editor. Pointer down stops at the pin, so the ruler's scrub never starts from one.
 */
export function MarkerPins({ doc, zoom, fromMs, toMs, fps, open, onOpen }: {
  doc: TimelineDraft['doc']; zoom: number; fromMs: number; toMs: number; fps: number; open: string | null
  onOpen(marker: TimelineMarker, anchor: DOMRect): void
}) {
  const m = useMessages(markerMessages)
  const f = useFormat()
  return <>{visibleMarkers(doc, fromMs, toMs).map(marker => {
    const name = markerName(m, marker, timecode(marker.timeMs, fps, f.number))
    return <button key={marker.id} type="button" className={`vis-tl-marker is-${marker.kind}`} aria-label={name} title={name} aria-haspopup="dialog" aria-expanded={open === marker.id}
      // Beat grids can hold hundreds of pins; only cues join the Tab order
      tabIndex={marker.kind === 'beat' ? -1 : 0}
      style={{ left: HEADER_WIDTH + timeToPx(marker.timeMs, zoom), ...(marker.color ? { '--vis-tl-marker-color': marker.color } : {}) } as CSSProperties}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => onOpen(marker, event.currentTarget.getBoundingClientRect())} />
  })}</>
}

/** Editor for one marker: name, time, go to, delete, and for beats removing the whole imported grid. Each change is one undo step. */
export function MarkerPopover({ draft, clock, edit, fps, onClose, notify }: {
  draft: TimelineDraft; clock: PlaybackClock; edit: MarkerEdit; fps: number; onClose(): void; notify(text: string): void
}) {
  const m = useMessages(markerMessages)
  const e = useMessages(timelineEditorMessages)
  const f = useFormat()
  const marker = markersOf(draft.doc).find(candidate => candidate.id === edit.id)
  const [label, setLabel] = useState(marker?.label ?? '')
  const [time, setTime] = useState(marker ? timecode(marker.timeMs, fps, f.number) : '')
  // The field shows whole frames; parsing it back would move an off-frame marker (3250 ms at 30 fps reads 3233 ms),
  // so only text the author actually changed is committed
  const [timeEdited, setTimeEdited] = useState(false)
  useEffect(() => { setLabel(marker?.label ?? '') }, [marker?.label])
  useEffect(() => { if (marker) { setTime(timecode(marker.timeMs, fps, f.number)); setTimeEdited(false) } }, [marker?.timeMs, fps, f.number])
  useEffect(() => { if (!marker) onClose() }, [marker, onClose])
  if (!marker) return null
  const reason = (value: MarkerReason) => value === 'missing' ? m.markerMissing : value === 'limit' ? m.markerLimit : m.invalidMarker
  const run = (result: ReturnType<typeof updateMarker>) => {
    if (!result.ok) { notify(reason(result.reason)); return false }
    if (result.doc === draft.doc) return true
    const refused = draft.edit(result.doc, { immediate: true })
    notify(refused ? e[refused] : '')
    return !refused
  }
  const commitLabel = () => { if (label.trim() !== (marker.label ?? '')) run(updateMarker(draft.doc, marker.id, { label })) }
  const commitTime = () => {
    if (!timeEdited) return
    setTimeEdited(false)
    if (time === timecode(marker.timeMs, fps, f.number)) return
    const ms = parseTimecode(time, fps)
    if (ms === null) { notify(m.invalidTime); setTime(timecode(marker.timeMs, fps, f.number)); return }
    if (ms !== marker.timeMs) run(updateMarker(draft.doc, marker.id, { timeMs: ms }))
  }
  const disabled = !!draft.conflict
  return <><div className="vis-tl-menu-backdrop" onPointerDown={onClose} />
    <div className="vis-tl-marker-popover" role="dialog" aria-label={m.markerDialog} style={{ left: edit.x, top: edit.y }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onClose() }
        else event.stopPropagation()
      }}>
      {marker.kind === 'cue' && <label className="vis-tl-field"><span>{m.markerLabel}</span>
        <input autoFocus aria-label={m.markerLabel} value={label} maxLength={80} disabled={disabled} onChange={event => setLabel(event.target.value)} onBlur={commitLabel}
          onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur() }} /></label>}
      <label className="vis-tl-field"><span>{m.markerTime}</span>
        <input aria-label={m.markerTime} value={time} disabled={disabled} onChange={event => { setTime(event.target.value); setTimeEdited(true) }} onBlur={commitTime}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} /></label>
      <div className="vis-tl-marker-actions">
        <button type="button" autoFocus={marker.kind === 'beat'} onClick={() => { clock.seek(marker.timeMs); onClose() }}>{m.goToMarker}</button>
        <button type="button" className="vis-tl-danger" disabled={disabled} onClick={() => { if (run(removeMarker(draft.doc, marker.id))) onClose() }}>{m.deleteMarker}</button>
      </div>
      {marker.kind === 'beat' && <button type="button" className="vis-tl-danger" disabled={disabled} onClick={() => { if (run(removeBeatMarkers(draft.doc))) onClose() }}>{m.removeBeatMarkers}</button>}
    </div></>
}
