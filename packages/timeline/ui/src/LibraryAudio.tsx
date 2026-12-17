import { useCallback, useEffect, useRef, useState } from 'react'
import { useFormat, useMessages } from '@vis/ui-kit'
import type { EditorPartProps, LibraryAudioItem } from './types'
import { markerMessages } from './marker-messages'
import { timelineEditorMessages } from './messages'
import { addLibraryAudio, type LibraryNotice, type LibraryOutcome, type LibraryTarget } from './library-audio-actions'
import { timecode } from './model/geometry'
import { LIBRARY_AUDIO_DRAG_TYPE, libraryDragData, libraryOnCanvas, matchLibrary } from './model/library'
import { MEDIA_DRAG_TYPE } from './model/media'
import { NO_TRACKS } from './model/tracks'

/** True when the host offers the project library seam (issue #29); otherwise the media bin shows canvas audio only */
export const hasLibrary = (host: EditorPartProps['host']) => !!host.libraryAudio && !!host.ensureAudioNode

/**
 * Add library audio from any editor part: wait for the host's node, then place the clip on the live draft. One add at a
 * time; a pending add is dropped when the part unmounts.
 */
export function useLibraryAdd({ host, draft, clock, tracks, select, notify }: Pick<EditorPartProps, 'host' | 'draft' | 'clock' | 'tracks'> & { select?(ids: readonly string[]): void; notify(text: string): void }) {
  const m = useMessages(markerMessages)
  const e = useMessages(timelineEditorMessages)
  const latest = useRef({ host, draft, clock, tracks, select, notify })
  latest.current = { host, draft, clock, tracks, select, notify }
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [busy, setBusy] = useState<string | null>(null)
  // Read synchronously: clicks of one gesture arrive before React renders the busy state, so state alone lets them through
  const inFlight = useRef(false)
  const text = useCallback((notice: LibraryNotice) => notice === 'libraryAddFailed' ? m.libraryAddFailed : notice === 'conflict' ? '' : e[notice], [m, e])
  const add = useCallback(async (item: LibraryAudioItem, target?: LibraryTarget): Promise<LibraryOutcome> => {
    if (inFlight.current) return { type: 'cancelled' }
    inFlight.current = true
    setBusy(item.assetId)
    try {
      const outcome = await addLibraryAudio({
        host: latest.current.host,
        // The rendered draft lags behind edits made in this same turn (a drop and a click resuming together)
        draft: () => latest.current.draft.latest?.() ?? latest.current.draft,
        alive: () => mounted.current,
        locked: () => latest.current.tracks?.locked ?? NO_TRACKS,
        playhead: () => latest.current.clock.now(),
      }, item, target)
      if (outcome.type === 'notice') latest.current.notify(text(outcome.notice))
      else if (outcome.type === 'added') { latest.current.notify(''); latest.current.select?.([outcome.clipId]) }
      return outcome
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }, [text])
  return { add, busy }
}

type LibraryState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; items: LibraryAudioItem[] }

/** The project library's audio in the media bin: search by title or tag, drag to an audio track, or add at the playhead. */
export function LibraryAudioList({ host, draft, clock, tracks, select, search, notify }: Pick<EditorPartProps, 'host' | 'draft' | 'clock' | 'tracks' | 'select'> & { search: string; notify(text: string): void }) {
  const m = useMessages(markerMessages)
  const e = useMessages(timelineEditorMessages)
  const f = useFormat()
  const [state, setState] = useState<LibraryState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const { add, busy } = useLibraryAdd({ host, draft, clock, ...(tracks ? { tracks } : {}), select, notify })
  const hostRef = useRef(host)
  hostRef.current = host
  // Read when the Library view opens or the author retries; hosts are rebuilt on canvas events, which must not refetch
  useEffect(() => {
    const current = hostRef.current
    if (!current.libraryAudio) return
    let live = true
    setState({ status: 'loading' })
    current.libraryAudio().then(items => { if (live) setState({ status: 'ready', items }) }, () => { if (live) setState({ status: 'failed' }) })
    return () => { live = false }
  }, [attempt])
  if (state.status === 'loading') return <p className="vis-tl-empty-media" role="status">{m.libraryLoading}</p>
  if (state.status === 'failed') return <div className="vis-tl-empty-media"><p role="alert">{m.libraryFailed}</p><button type="button" onClick={() => setAttempt(n => n + 1)}>{m.retryLibrary}</button></div>
  const items = matchLibrary(state.items, search)
  if (!items.length) return <p className="vis-tl-empty-media">{state.items.length ? e.noMatches : m.libraryEmpty}</p>
  const fps = draft.doc.output?.fps ?? 30
  // Live from the canvas, so an item added by drag or click shows the badge as soon as its node arrives
  const onCanvas = libraryOnCanvas(host.nodes)
  return <div className="vis-tl-media-grid vis-tl-library-grid" role="list" aria-label={m.libraryAudio}>
    {items.map(item => {
      const ready = !!item.durationMs
      const adding = busy === item.assetId
      return <div role="listitem" key={item.assetId} className="vis-tl-media-card vis-tl-library-card" title={item.title}
        draggable={!draft.conflict && ready && !busy}
        onDragStart={event => {
          event.dataTransfer.setData(LIBRARY_AUDIO_DRAG_TYPE, libraryDragData(item))
          // Lanes decide acceptance by these types, so library audio is offered exactly where canvas audio is
          event.dataTransfer.setData(MEDIA_DRAG_TYPE, '')
          event.dataTransfer.setData(`${MEDIA_DRAG_TYPE}-audio`, '')
          event.dataTransfer.effectAllowed = 'copy'
        }}
        onDoubleClick={() => { if (ready && !draft.conflict) void add(item) }}>
        <div className="vis-tl-media-picture">
          <div className="vis-tl-media-thumb"><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M6 12V3l7-1v9M6 5l7-1M6 12c0 2-4 2-4 0s4-2 4 0m7-1c0 2-4 2-4 0s4-2 4 0" /></svg></div>
          {item.durationMs !== undefined && <span className="vis-tl-duration-chip">{timecode(item.durationMs, fps, f.number)}</span>}
          {onCanvas(item) && <span className="vis-tl-used" title={m.onCanvas} aria-label={m.onCanvas}>&#10003;</span>}
          <button type="button" className="vis-tl-library-add" aria-label={m.addToTimeline(item.title)} title={ready ? m.addToTimeline(item.title) : e.loadingMetadata}
            disabled={!ready || !!draft.conflict || !!busy} aria-busy={adding}
            // One gesture adds once: later clicks of a double click (detail > 1) are ignored and the double click never
            // reaches the card's own handler. Keyboard activation has detail 0 and still adds.
            onClick={event => { if (event.detail <= 1) void add(item) }} onDoubleClick={event => event.stopPropagation()}
            onKeyDown={event => { if (event.key === ' ' || event.key === 'Enter') event.stopPropagation() }}>{adding ? '…' : '+'}</button>
        </div>
        <span className="vis-tl-media-title">{item.title}</span>
        {item.tags.length > 0 && <span className="vis-tl-library-tags">{item.tags.join(' · ')}</span>}
      </div>
    })}
  </div>
}
