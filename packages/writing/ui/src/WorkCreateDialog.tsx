import { useMemo, useRef, useState } from 'react'
import { CHAPTER_TITLE_MAX, defaultSplitLevel, splitWork, writingChapters, writingWordCount, type MethodParams, type WritingImportPreview } from '@vis/protocol'
import { CloseIcon, describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { containDialogFocus } from './focus'
import { workMessages } from './work-messages'

/** Turn into a work reads one saved revision of a project's manuscript; the dialog never writes that project. */
export type WorkManuscript = { name: string; body: string; spaceId: string; nodeId: string; revision: number }
export type WorkCreateHost = {
  upload(file: File): Promise<WritingImportPreview>
  create(params: MethodParams<'writing.createWork'>): Promise<void>
}

type Row = { title: string; checked: boolean; titleCut: boolean }

/** RFC 0059 §2.3: an empty work, a file, or a manuscript, split at the heading level the author picks. */
export function WorkCreateDialog({ host, manuscript, close }: { host: WorkCreateHost; manuscript?: WorkManuscript | undefined; close(): void }) {
  const m = useMessages(workMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const input = useRef<HTMLInputElement>(null)
  const [mode, setMode] = useState<'empty' | 'file'>('empty')
  const [name, setName] = useState(manuscript?.name.slice(0, CHAPTER_TITLE_MAX) ?? '')
  const [file, setFile] = useState<{ fileName: string; body: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  // A retry with unchanged choices reuses its request ID, so a lost response never creates a second work
  const attempt = useRef<{ key: string; requestId: string } | null>(null)
  const body = manuscript?.body ?? (mode === 'file' ? file?.body : undefined)
  const levels = useMemo(() => body === undefined ? [] : [...new Set(writingChapters(body).map(chapter => chapter.level))].sort(), [body])
  const [level, setLevel] = useState<number | null>(() => manuscript ? defaultSplitLevel(manuscript.body) : null)
  const entries = useMemo(() => body === undefined ? [] : splitWork(body, level), [body, level])
  const [rows, setRows] = useState<Row[]>([])
  const [rowsFor, setRowsFor] = useState<typeof entries | null>(null)
  // Untitled entries (an opening, or a text with no headings) take dictionary copy; the server never invents titles
  if (rowsFor !== entries) {
    setRowsFor(entries)
    setRows(entries.map(entry => ({ title: entry.title ?? (entries.length === 1 ? name.trim() || m.opening : m.opening), checked: true, titleCut: entry.titleCut })))
  }
  const choose = (file: File) => {
    setBusy(true); setError(null)
    void host.upload(file).then(preview => {
      setFile({ fileName: file.name.slice(0, 255), body: preview.body })
      setLevel(defaultSplitLevel(preview.body))
      if (!name.trim()) setName(preview.name.replace(/\.[^.]+$/, '').slice(0, CHAPTER_TITLE_MAX))
    }).catch(setError).finally(() => setBusy(false))
  }
  const selected = rows.flatMap((row, index) => row.checked ? [{ index, title: row.title.trim() }] : [])
  const source: MethodParams<'writing.createWork'>['source'] | null = manuscript ? { kind: 'manuscript', spaceId: manuscript.spaceId, nodeId: manuscript.nodeId, revision: manuscript.revision }
    : mode === 'empty' ? { kind: 'empty' } : file ? { kind: 'file', fileName: file.fileName, body: file.body } : null
  const ready = !!name.trim() && !!source && (source.kind === 'empty' || (selected.length > 0 && selected.every(row => row.title)))
  const submit = async () => {
    if (!ready || busy || !source) return
    const params = { name: name.trim(), source, ...(source.kind === 'empty' ? {} : { split: { level, chapters: selected } }) }
    const key = JSON.stringify(params)
    if (attempt.current?.key !== key) attempt.current = { key, requestId: `writing-work-${crypto.randomUUID()}` }
    setBusy(true); setError(null)
    try { await host.create({ requestId: attempt.current.requestId, ...params }); close() }
    catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  return <div className="vis-writing-import-backdrop" onKeyDown={event => { event.stopPropagation(); containDialogFocus(event); if (event.key === 'Escape' && !busy) { event.preventDefault(); close() } }}>
    <section className="vis-writing-import vis-work-create" role="dialog" aria-modal="true" aria-label={m.newWork}>
      <header><h2>{m.newWork}</h2><button aria-label={m.cancel} disabled={busy} onClick={close}><CloseIcon /></button></header>
      <form onSubmit={event => { event.preventDefault(); void submit() }}>
        <label className="vis-work-field">{m.workName}<input autoFocus aria-label={m.workName} maxLength={200} required value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
        {manuscript ? <p className="vis-work-source">{m.sourceManuscript(manuscript.name)}</p> : <fieldset className="vis-work-source" disabled={busy}><legend>{m.sourceLabel}</legend>
          {(['empty', 'file'] as const).map(value => <label key={value}><input type="radio" name="vis-work-source" checked={mode === value} onChange={() => setMode(value)} />{value === 'file' ? m.sourceFile : m.sourceEmpty}</label>)}
        </fieldset>}
        {!manuscript && mode === 'file' ? <>
          <input hidden ref={input} type="file" accept=".txt,.md,.docx" aria-label={m.chooseFile} onChange={event => { const chosen = event.target.files?.[0]; if (chosen) choose(chosen); event.target.value = '' }} />
          <button type="button" disabled={busy} onClick={() => input.current?.click()}>{busy && !file ? m.reading : file ? file.fileName : m.chooseFile}</button>
        </> : null}
        {body !== undefined && (manuscript || mode === 'file') ? <div className="vis-work-split">
          <div className="vis-work-split-head"><h3>{m.splitPreview}</h3>
            <label>{m.splitLevel}<select aria-label={m.splitLevel} value={level ?? ''} disabled={busy} onChange={event => setLevel(event.target.value ? Number(event.target.value) : null)}>
              {levels.map(value => <option key={value} value={value}>{m.headingLevel(f.number(value))}</option>)}
              <option value="">{m.oneChapter}</option>
            </select></label>
            <span>{m.chapterCount(f.number(selected.length))}</span>
          </div>
          <ol className="vis-work-split-rows">{rows.map((row, index) => <li key={index}>
            <input type="checkbox" aria-label={m.includeChapter(row.title || m.opening)} checked={row.checked} disabled={busy} onChange={event => setRows(list => list.map((item, i) => i === index ? { ...item, checked: event.target.checked } : item))} />
            <input aria-label={m.chapterTitle(f.number(index + 1))} maxLength={CHAPTER_TITLE_MAX} value={row.title} disabled={busy || !row.checked} onChange={event => setRows(list => list.map((item, i) => i === index ? { ...item, title: event.target.value } : item))} />
            <span>{m.words(f.number(writingWordCount(entries[index]?.body ?? '')))}</span>
            {row.titleCut ? <small role="note">{m.titleCut}</small> : null}
          </li>)}</ol>
          {rows.some(row => !row.checked) ? <p className="vis-work-hint">{m.mergedHint}</p> : null}
        </div> : null}
        {error ? <p role="alert" className="vis-work-error">{describeError(error, locale)}</p> : null}
        <footer><button type="button" disabled={busy} onClick={close}>{m.cancel}</button><button className="is-primary" disabled={!ready || busy}>{busy && (source?.kind === 'empty' || file || manuscript) ? m.creating : m.create}</button></footer>
      </form>
    </section>
  </div>
}
