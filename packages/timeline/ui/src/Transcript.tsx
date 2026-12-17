import { useEffect, useMemo, useRef, useState } from 'react'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { PlaybackClock, TimelineDraft, TimelineEditorHost, TranscribeChoice } from './types'
import type { SourceKind } from './av-polish-actions'
import { transcriptMessages } from './transcript-messages'
import { timelineEditorMessages } from './messages'
import { locateClip } from './model/edit'
import { ripples, SHORT_CAPTION_CHARS } from './model/transcript'
import { addTranscriptCaptions, cutSelectedText, effectiveSelection, NO_SELECTION, runTranscribe, transcriptView, type TranscribeContext, type TranscriptSelection } from './transcript-actions'

/** Remembered for the editor session, so the panel stays as the author left it from clip to clip */
let panelOpen = false

/**
 * #44 Part B: Transcript and auto-captions for one media clip. Transcribe reads what the clip plays; the words then
 * select (and move the playhead), cut out of the timeline, or become captions. Each edit is one draft edit, so one
 * undo. Hosts without transcribe never render this.
 */
export function ClipTranscript({ host, draft, clipId, sourceKind, clock, holdFollow, notify, clearNotice, locked, formatTime }: {
  host: TimelineEditorHost; draft: TimelineDraft; clipId: string; sourceKind: SourceKind; clock: PlaybackClock; holdFollow?: (() => void) | undefined
  notify(text: string): void; clearNotice(text: string): void; locked?: ReadonlySet<string> | undefined; formatTime(ms: number): string
}) {
  const m = useMessages(transcriptMessages)
  const e = useMessages(timelineEditorMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const [open, setOpen] = useState(panelOpen)
  const [engines, setEngines] = useState<{ openai: boolean; local: boolean } | null>(null)
  const [engine, setEngine] = useState<TranscribeChoice>('auto')
  const [busy, setBusy] = useState(false)
  // Bumped when a transcription lands in the cache, so the view below reads it
  const [version, setVersion] = useState(0)
  const [selection, setSelection] = useState<TranscriptSelection>(NO_SELECTION)
  const [captionLength, setCaptionLength] = useState<'segments' | 'short'>('segments')
  // Feedback lives beside the commands, inside the panel, so it is in view where the author clicked (#44 review P2-2)
  const [notice, setNotice] = useState('')
  const anchor = useRef<{ identity: string; key: string } | null>(null)
  const generation = useRef(0)
  const mounted = useRef(true)
  const latest = useRef({ draft, host, notify, clearNotice, sourceKind })
  latest.current = { draft, host, notify, clearNotice, sourceKind }
  const say = setNotice

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; generation.current++ }
  }, [])
  // A pending transcription, the selection and this panel's notice belong to the clip they started on
  useEffect(() => () => {
    generation.current++
    setBusy(false)
    setSelection(NO_SELECTION)
    anchor.current = null
    setNotice('')
  }, [clipId])
  useEffect(() => {
    if (!open || engines || !host.transcribeEngines) return
    let live = true
    host.transcribeEngines().then(result => { if (live) setEngines(result) }, () => {})
    return () => { live = false }
  }, [open, engines, host])

  const entry = locateClip(draft.doc, clipId)
  // Selection and Shift-click anchor belong to this clip, source version and transcript result; under any other
  // identity (undo of a new version, a new transcription) nothing is selected, and only words still shown count
  const view = useMemo(() => entry ? transcriptView(draft.doc, clipId) : undefined, [draft.doc, clipId, entry?.clip, version])
  const cached = view?.entry
  const items = view?.items ?? []
  const selected = effectiveSelection(view, selection)
  if (!host.transcribe || !entry || sourceKind === 'image' || sourceKind === undefined) return null
  const trackLocked = !!locked?.has(entry.track.id)
  const disabled = !!draft.conflict || busy

  const context = (): TranscribeContext => {
    const token = generation.current
    return {
      host: latest.current.host,
      draft: () => latest.current.draft,
      alive: () => mounted.current && generation.current === token,
      kindOf: () => latest.current.sourceKind,
    }
  }
  async function transcribe() {
    if (busy) return
    const ctx = context()
    setBusy(true)
    say(m.transcribing)
    try {
      const outcome = await runTranscribe(ctx, clipId, engine)
      if (outcome.type === 'cancelled') return
      if (outcome.type === 'notice') say(m[outcome.notice])
      else if (outcome.type === 'failed') say(describeError(outcome.error, locale) || m.failed)
      else {
        setSelection(NO_SELECTION)
        anchor.current = null
        setVersion(version => version + 1)
        say(m.transcribed(f.number(outcome.words), outcome.words === 1))
      }
    } finally { if (ctx.alive()) setBusy(false) }
  }

  const pick = (key: string, timelineMs: number, extend: boolean) => {
    if (!view) return
    const next = new Set(selected)
    const from = extend && anchor.current?.identity === view.identity ? items.findIndex(item => item.key === anchor.current!.key) : -1
    const to = items.findIndex(item => item.key === key)
    if (from >= 0 && to >= 0) for (const item of items.slice(Math.min(from, to), Math.max(from, to) + 1)) { if (item.selectable) next.add(item.key) }
    else if (next.has(key)) next.delete(key)
    else next.add(key)
    anchor.current = { identity: view.identity, key }
    setSelection({ identity: view.identity, keys: next })
    seek(timelineMs)
  }
  const seek = (timelineMs: number) => {
    holdFollow?.()
    clock.pause()
    clock.seek(timelineMs)
  }
  const cut = () => {
    const outcome = cutSelectedText(draft, clipId, selection, locked)
    if (outcome.type === 'notice') { say(outcome.notice === 'captions' ? e.captions : outcome.notice === 'locked' ? e.locked : outcome.notice === 'kind' ? m.kind : m[outcome.notice]); return }
    setSelection(NO_SELECTION)
    anchor.current = null
    const done = m.cutDone(f.number(outcome.removedWords), f.number(Math.round(outcome.removedMs / 100) / 10), outcome.removedWords === 1)
    // The whole clip went, and this panel with it: the Inspector carries the notice instead
    if (outcome.removedClip) latest.current.notify(done)
    else say(done)
  }
  const addCaptions = () => {
    const outcome = addTranscriptCaptions(draft, clipId, { locked, ...(captionLength === 'short' ? { maxChars: SHORT_CAPTION_CHARS } : {}) })
    if (outcome.type === 'notice') { say(outcome.notice === 'captions' ? e.captions : outcome.notice === 'locked' ? e.locked : m[outcome.notice]); return }
    say(outcome.skipped ? m.captionsPartial(f.number(outcome.count), f.number(outcome.skipped)) : m.captionsAdded(f.number(outcome.count), outcome.count === 1))
  }

  const option = (value: 'openai' | 'local', label: string) => {
    const available = engines ? engines[value] : true
    return <option value={value} disabled={!available}>{available ? label : m.engineUnavailable(label)}</option>
  }
  const segments = [...new Set(items.map(item => item.segment))]
  return <details className="vis-tl-transcript" open={open} onToggle={event => { const next = event.currentTarget.open; panelOpen = next; setOpen(next) }}>
    <summary>{m.transcript}</summary>
    {engines && !engines.openai && !engines.local ? <p className="vis-tl-dim">{m.setupHint}</p> : null}
    <div className="vis-tl-transcript-run">
      {host.transcribeEngines && <label className="vis-tl-field"><span>{m.engine}</span><select aria-label={m.engine} value={engine} disabled={disabled} onChange={event => setEngine(event.target.value as TranscribeChoice)}>
        <option value="auto">{m.engineAuto}</option>
        {option('local', m.engineLocal)}
        {option('openai', m.engineOpenai)}
      </select></label>}
      <button type="button" disabled={disabled} aria-busy={busy} onClick={() => void transcribe()}>{busy ? m.transcribing : cached ? m.transcribeAgain : m.transcribe}</button>
    </div>
    {(!engines || engines.openai) && <small className="vis-tl-dim">{m.engineHint}</small>}
    {cached && items.length > 0 && <>
      <div className="vis-tl-transcript-words" role="group" aria-label={m.wordsLabel}>
        {segments.map(segment => {
          const words = items.filter(item => item.segment === segment)
          const time = formatTime(words[0]!.timelineMs)
          return <p key={segment}>
            <button type="button" className="vis-tl-transcript-time" aria-label={m.jumpTo(time)} onClick={() => seek(words[0]!.timelineMs)}>{time}</button>
            {words.map(item => item.selectable
              ? <button type="button" key={item.key} className="vis-tl-word" aria-pressed={selected.has(item.key)} disabled={!!draft.conflict}
                onClick={event => pick(item.key, item.timelineMs, event.shiftKey)}>{item.text}</button>
              : <span key={item.key} className="vis-tl-word vis-tl-word-fixed" title={m.ambiguous}>{item.text}</span>)}
          </p>
        })}
      </div>
      <div className="vis-tl-transcript-actions">
        <span className="vis-tl-dim" role="status">{m.selected(f.number(selected.size))}</span>
        <button type="button" className="vis-tl-transcript-cut" disabled={!!draft.conflict || !selected.size || trackLocked} title={ripples(draft.doc, clipId) ? m.cutSelectedHint : m.cutGapHint} onClick={cut}>{m.cutSelected}</button>
        <button type="button" disabled={!selected.size} onClick={() => { setSelection(NO_SELECTION); anchor.current = null }}>{m.clearSelection}</button>
      </div>
      <div className="vis-tl-transcript-actions">
        <label className="vis-tl-field"><span>{m.captionLength}</span><select aria-label={m.captionLength} value={captionLength} onChange={event => setCaptionLength(event.target.value as 'segments' | 'short')}>
          <option value="segments">{m.captionSegments}</option>
          <option value="short">{m.captionShort}</option>
        </select></label>
        <button type="button" disabled={!!draft.conflict} onClick={addCaptions}>{m.addCaptions}</button>
      </div>
    </>}
    {notice && <p className="vis-tl-transcript-notice" role="status">{notice}</p>}
  </details>
}
