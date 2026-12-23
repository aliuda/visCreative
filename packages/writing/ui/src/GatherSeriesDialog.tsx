import { useCallback, useEffect, useRef, useState } from 'react'
import { CHAPTER_TITLE_MAX, type GatherEpisode, type GatherText, type MethodParams, type MethodResult } from '@vis/protocol'
import { CloseIcon, describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { containDialogFocus } from './focus'
import { gatherMessages } from './gather-messages'

export type GatherSeriesHost = {
  preview(): Promise<MethodResult<'writing.seriesPreview'>>
  create(params: MethodParams<'writing.createWork'>): Promise<void>
  /** The name of a work a text was copied from, when it is still on this computer */
  workName(workId: string): string | undefined
}

/** offered: the title the preview suggested, so a reload can tell an edited title from an untouched one */
type Choice = { title: string; offered: string; checked: boolean }
const keyOf = (spaceId: string, nodeId: string) => JSON.stringify([spaceId, nodeId])
const unavailable = (error: unknown) => (error as { data?: { reason?: unknown } } | null)?.data?.reason === 'writing.gather_unavailable'

/** RFC 0059 D3: copies the texts of a series into a new work, one chapter each. The episodes are only read. */
export function GatherSeriesDialog({ host, close }: { host: GatherSeriesHost; close(): void }) {
  const m = useMessages(gatherMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const dialog = useRef<HTMLElement>(null)
  const [opener] = useState(() => document.activeElement)
  const [name, setName] = useState<string | null>(null)
  const [preview, setPreview] = useState<MethodResult<'writing.seriesPreview'> | null>(null)
  const [choices, setChoices] = useState<ReadonlyMap<string, Choice>>(new Map())
  const [busy, setBusy] = useState<'loading' | 'creating' | null>('loading')
  const [error, setError] = useState<unknown>(null)
  // A retry with unchanged choices reuses its request ID, so a lost response never creates a second work
  const attempt = useRef<{ key: string; requestId: string } | null>(null)
  // The host is rebuilt on every App render; the preview is read on opening and on request only
  const latestHost = useRef(host)
  latestHost.current = host
  const loads = useRef(0)
  const load = useCallback(() => {
    const run = ++loads.current
    setBusy('loading'); setError(null)
    void latestHost.current.preview().then(result => {
      if (run !== loads.current) return
      setPreview(result)
      setName(current => current ?? result.name)
      // The author's titles and choices survive a reload for every text that is still there. An untouched title follows
      // the text: kept, it would no longer match a changed heading, which would then stay in the body beside it
      setChoices(current => new Map(result.episodes.flatMap(episode => episode.texts.map(text => {
        const key = keyOf(episode.spaceId, text.nodeId)
        const kept = current.get(key)
        return [key, { title: kept && kept.title !== kept.offered ? kept.title : text.title, offered: text.title, checked: kept ? kept.checked : text.words > 0 && !text.source }] as const
      }))))
    }).catch(cause => { if (run === loads.current) setError(cause) }).finally(() => { if (run === loads.current) setBusy(null) })
  }, [])
  useEffect(() => { load(); return () => { loads.current++ } }, [load])

  const texts = preview?.episodes.flatMap(episode => episode.texts.map(text => ({ episode, text, choice: choices.get(keyOf(episode.spaceId, text.nodeId)) }))) ?? []
  const selected = texts.flatMap(({ episode, text, choice }) => choice?.checked ? [{ words: text.words, pin: { spaceId: episode.spaceId, nodeId: text.nodeId, revision: text.revision, title: choice.title.trim() } }] : [])
  const ready = !!preview && !!name?.trim() && selected.length > 0 && selected.every(({ pin }) => pin.title)
  const choose = (key: string, change: Partial<Choice>) => setChoices(current => new Map(current).set(key, { ...current.get(key)!, ...change }))
  // The pressed button is disabled while busy; keep the keyboard inside the dialog
  const holdFocus = () => dialog.current?.focus({ preventScroll: true })
  const cancel = () => { close(); if (opener instanceof HTMLElement) opener.focus() }
  const submit = async () => {
    if (!ready || busy || !preview || !name) return
    const params = { name: name.trim(), source: { kind: 'series' as const, seriesId: preview.seriesId, chapters: selected.map(({ pin }) => pin) } }
    const key = JSON.stringify(params)
    if (attempt.current?.key !== key) attempt.current = { key, requestId: `writing-gather-${crypto.randomUUID()}` }
    holdFocus()
    setBusy('creating'); setError(null)
    try { await host.create({ requestId: attempt.current.requestId, ...params }); close() }
    catch (cause) { setError(cause) }
    finally { setBusy(null) }
  }

  const row = (episode: GatherEpisode, text: GatherText, index: number) => {
    const key = keyOf(episode.spaceId, text.nodeId)
    const choice = choices.get(key) ?? { title: text.title, offered: text.title, checked: false }
    const work = text.source && host.workName(text.source.workId)
    return <li key={text.nodeId} className="vis-gather-text">
      <input type="checkbox" aria-label={m.include(choice.title.trim() || text.title)} checked={choice.checked} disabled={!!busy} onChange={event => choose(key, { checked: event.target.checked })} />
      <input aria-label={episode.texts.length > 1 ? m.chapterTitleOf(episode.name, f.number(index + 1)) : m.chapterTitle(episode.name)} maxLength={CHAPTER_TITLE_MAX} value={choice.title}
        disabled={!!busy || !choice.checked} aria-invalid={choice.checked && !choice.title.trim()} onChange={event => choose(key, { title: event.target.value })} />
      <span>{m.words(f.number(text.words))}</span>
      {text.source ? <small>{work ? m.copyOf(work) : m.copyOfUnknown}</small> : text.units === 0 ? <small>{m.noText}</small> : null}
    </li>
  }
  return <div className="vis-writing-import-backdrop" onKeyDown={event => { event.stopPropagation(); containDialogFocus(event); if (event.key === 'Escape' && busy !== 'creating') { event.preventDefault(); cancel() } }}>
    <section ref={dialog} tabIndex={-1} className="vis-writing-import vis-work-create vis-gather" role="dialog" aria-modal="true" aria-label={m.title}>
      <header><h2>{m.title}</h2><button type="button" aria-label={m.cancel} disabled={busy === 'creating'} onClick={cancel}><CloseIcon /></button></header>
      <form onSubmit={event => { event.preventDefault(); void submit() }}>
        <label className="vis-work-field">{m.workName}<input autoFocus aria-label={m.workName} maxLength={200} required value={name ?? ''} disabled={busy === 'creating'} onChange={event => setName(event.target.value)} /></label>
        <p className="vis-gather-note">{m.note}</p>
        {preview ? <div className="vis-work-split">
          <div className="vis-work-split-head"><h3>{m.episodes}</h3><span aria-live="polite">{m.selected(f.number(selected.length), f.number(selected.reduce((total, { words }) => total + words, 0)))}</span></div>
          {preview.episodes.length ? <ol className="vis-gather-episodes">{preview.episodes.map(episode => <li key={episode.spaceId}>
            <div className="vis-gather-episode"><small>{m.episode(f.number(episode.episode))}</small><strong>{episode.name}</strong>
              {episode.unavailable ? <span className="is-unavailable">{m.unavailable}</span> : episode.texts.length ? null : <span>{m.noText}</span>}</div>
            {episode.texts.length ? <ul>{episode.texts.map((text, index) => row(episode, text, index))}</ul> : null}
          </li>)}</ol> : <p>{m.noEpisodes}</p>}
        </div> : null}
        {busy === 'loading' ? <p role="status" className="vis-gather-note">{m.loading}</p> : null}
        {error ? <div className="vis-gather-error"><p role="alert" className="vis-work-error">{describeError(error, locale)}</p>
          {!preview || unavailable(error) ? <button type="button" disabled={!!busy} onClick={() => { holdFocus(); load() }}>{m.reload}</button> : null}</div> : null}
        <footer><button type="button" disabled={busy === 'creating'} onClick={cancel}>{m.cancel}</button><button className="is-primary" disabled={!ready || !!busy}>{busy === 'creating' ? m.creating : m.create}</button></footer>
      </form>
    </section>
  </div>
}
