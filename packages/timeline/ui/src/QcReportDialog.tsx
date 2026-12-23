import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { MediaTaskView, QcSpan, TimelineDoc, TimelineExportQcReport } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { qcMessages } from './qc-messages'

/**
 * RFC 0058 2.3: what an exported file measures, next to the reference values used. It states facts and leaves judging
 * them to the author. Every time is on the exported file's clock; `onSeek` gets the matching timeline position.
 */
export function QcReportDialog({ report, range, doc, openRevision, time, onSeek, copyText, onClose }: {
  report: TimelineExportQcReport
  range?: MediaTaskView['range']
  /** The open document, used only to name tracks and captions that still exist */
  doc: TimelineDoc
  openRevision: number
  time(ms: number): string
  onSeek(timelineMs: number): void
  copyText(text: string): Promise<void>
  onClose(): void
}) {
  const m = useMessages(qcMessages)
  const format = useFormat()
  const titleId = useId()
  const dialog = useRef<HTMLDivElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const [copyState, setCopyState] = useState<'copied' | 'copyFailed' | null>(null)
  useEffect(() => { closeButton.current?.focus() }, [])

  const n = (value: number) => format.number(value)
  const { settings, audio, video, captions, gaps, unavailable } = report
  const missing = (part: TimelineExportQcReport['unavailable'][number]) => unavailable.includes(part)
  const copy = async () => {
    try { await copyText(JSON.stringify(report, null, 2)); setCopyState('copied') } catch { setCopyState('copyFailed') }
  }
  const at = (span: QcSpan) => <>
    <button className="vis-tl-qc-time" aria-label={m.seek(time(span.startMs))} onClick={() => onSeek((range?.startMs ?? 0) + span.startMs)}>{m.span(time(span.startMs), time(span.endMs))}</button>
    <span>{m.seconds(n(Math.round((span.endMs - span.startMs) / 10) / 100))}</span>
  </>
  function list<T extends QcSpan>(label: string, found: { items: T[]; total: number } | null, detail: (item: T) => ReactNode) {
    if (!found) return <p>{m.notMeasured}</p>
    if (!found.total) return <p>{m.noneFound}</p>
    return <>
      <ul aria-label={label}>{found.items.map((item, index) => <li key={index}>{at(item)}{detail(item)}</li>)}</ul>
      {found.total > found.items.length ? <p>{m.shown(n(found.items.length), n(found.total))}</p> : null}
    </>
  }
  const values = audio ? [
    [m.integrated, audio.integratedLufs, m.lufs], [m.loudnessRange, audio.loudnessRangeLu, m.lu],
    [m.shortTerm, audio.maxShortTermLufs, m.lufs], [m.truePeak, audio.truePeakDbtp, m.dbtp],
  ] as const : []
  const captionText = (trackId: string, clipId: string) => doc.textTracks?.find(track => track.id === trackId)?.clips.find(clip => clip.id === clipId)?.text.split('\n')
  const trackName = (id: string) => doc.tracks.find(track => track.id === id)?.name ?? doc.textTracks?.find(track => track.id === id)?.name

  return <div className="vis-tl-review-backdrop" onMouseDown={event => {
    // A press on the backdrop would focus the editor behind, where Escape no longer reaches this dialog
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    dialog.current?.focus({ preventScroll: true })
  }}>
    <div ref={dialog} tabIndex={-1} className="vis-tl-review-dialog vis-tl-qc" role="dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}>
      <h2 id={titleId}>{m.title}</h2>
      <p>{m.intro(n(report.timelineRevision), time(report.durationMs))}</p>
      {range ? <p>{m.rangeClock(time(range.startMs))}</p> : null}
      {openRevision !== report.timelineRevision ? <p className="vis-tl-qc-notice" role="note">{m.otherRevision(n(report.timelineRevision), n(openRevision))}</p> : null}
      {/* Focusable, so the keyboard can scroll a long report */}
      <div className="vis-tl-qc-body" role="group" aria-labelledby={titleId} tabIndex={0}>
        <section aria-label={m.loudness}>
          <h3>{m.loudness}</h3>
          {audio ? <dl>{values.map(([label, value, unit]) => <div key={label}><dt>{label}</dt>
            <dd>{value !== null ? unit(n(Math.round(value * 10) / 10)) : label === m.truePeak && missing('truePeak') ? m.notMeasured : m.noValue}</dd></div>)}</dl>
            : <p>{missing('audio') ? m.notMeasured : m.noAudio}</p>}
        </section>
        <section aria-label={m.picture}>
          <h3>{m.picture}</h3>
          {!video && !missing('black') && !missing('frozen') ? <p>{m.noPicture}</p> : <>
            <h4>{m.black} <small>{m.blackReference(n(settings.blackMinMs))}</small></h4>
            {list(m.black, video?.black ?? null, () => null)}
            <h4>{m.frozen} <small>{m.frozenReference(n(settings.freezeMinMs))}</small></h4>
            {list(m.frozen, video?.frozen ?? null, item => <>
              {item.overlapsStill ? <span>{m.overlapsStill}</span> : null}{item.overlapsBlack ? <span>{m.overlapsBlack}</span> : null}
            </>)}
          </>}
        </section>
        <section aria-label={m.captions}>
          <h3>{m.captions}</h3>
          {captions ? <>
            <p><small>{m.captionReference(n(settings.safeWidthPct))}</small></p>
            {missing('captionMetrics') ? <p>{m.captionsPartial}</p> : null}
            {captions.total || !missing('captionMetrics') ? list(m.captions, captions, item => {
              const lines = captionText(item.trackId, item.clipId)
              const text = item.lineIndex === null ? lines?.join(' ') : lines?.[item.lineIndex]
              return <>
                <span>{item.lineIndex === null ? m.captionHeight(n(item.sizePx), n(item.limitPx)) : m.lineWidth(n(item.lineIndex + 1), n(item.sizePx), n(item.limitPx))}</span>
                {item.beyondFrame ? <span>{m.beyondFrame}</span> : null}
                {text ? <q>{text}</q> : null}
              </>
            }) : null}
          </> : <p>{m.noCaptions}</p>}
        </section>
        <section aria-label={m.gaps}>
          <h3>{m.gaps}</h3>
          <p><small>{m.gapReference(n(settings.gapMaxMs))}</small></p>
          {list(m.gaps, gaps, item => <span>{trackName(item.trackId) ?? m[item.trackKind]}</span>)}
        </section>
      </div>
      <div className="vis-tl-review-dialog-actions">
        <span className="vis-tl-qc-copied" role="status">{copyState ? m[copyState] : null}</span>
        <button onClick={() => void copy()}>{m.copy}</button>
        <button ref={closeButton} className="is-primary" onClick={onClose}>{m.close}</button>
      </div>
    </div>
  </div>
}
