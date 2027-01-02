import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { ChapterStatus, type WorkDocView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { workMessages } from './work-messages'

export type Chapter = WorkDocView & { chapter: NonNullable<WorkDocView['chapter']> }

/** The author's chapter actions; the host adds request IDs, expected revisions and the one retry after a conflict. */
export type ChapterListHost = {
  chapters: readonly Chapter[]
  documents: readonly WorkDocView[]
  openId: string | null
  open(nodeId: string): void
  create(title: string): Promise<void>
  promote(nodeId: string): Promise<void>
  update(nodeId: string, patch: { title?: string; status?: ChapterStatus; targetWords?: number | null }): Promise<void>
  move(nodeId: string, beforeNodeId: string | null): Promise<void>
  /** Marks the chapter's current saved revision and title as published, or clears the mark */
  publish(nodeId: string, mark: boolean): Promise<void>
  remove(nodeId: string): Promise<void>
}

type Editing = { nodeId: string; kind: 'rename' | 'target' | 'delete' }

/** Derived, never stored: a chapter whose current revision is past its published one (RFC 0059 D1). */
export const editedSincePublished = (doc: Chapter) => !!doc.chapter.published && doc.revision > doc.chapter.published.revision

/** `footer` holds the host's whole-work actions (export, backup) at the foot of the rail. */
export function ChapterList({ host, footer, dailyProgress }: { host: ChapterListHost; footer?: ReactNode; dailyProgress?: { netWords: number; chaptersTouched: number } | null | undefined }) {
  const m = useMessages(workMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const [editing, setEditing] = useState<Editing | null>(null)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [dropBefore, setDropBefore] = useState<string | null | undefined>(undefined)
  const total = host.chapters.reduce((sum, doc) => sum + doc.words, 0)
  const dailyDelta = dailyProgress
    ? dailyProgress.netWords > 0 ? `+${f.number(dailyProgress.netWords)}`
      : dailyProgress.netWords < 0 ? `−${f.number(-dailyProgress.netWords)}`
        : f.number(0)
    : null
  const title = (doc: WorkDocView) => doc.title?.trim() || m.untitled
  const run = (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true); setError(null)
    void action().then(() => setEditing(null)).catch(setError).finally(() => setBusy(false))
  }
  const closeMenu = (event: { currentTarget: HTMLElement }) => event.currentTarget.closest('details')?.removeAttribute('open')
  const nav = useRef<HTMLElement>(null)
  // A details menu only closes from its own summary; Escape or a press anywhere else closes it as other menus do
  useEffect(() => {
    const openMenus = () => [...nav.current?.querySelectorAll<HTMLDetailsElement>('details.vis-work-menu[open]') ?? []]
    const press = (event: PointerEvent) => { for (const menu of openMenus()) if (!menu.contains(event.target as Node)) menu.open = false }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const menus = openMenus()
      if (!menus.length) return
      event.preventDefault()
      for (const menu of menus) { menu.open = false; menu.querySelector('summary')?.focus() }
    }
    document.addEventListener('pointerdown', press)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', press); document.removeEventListener('keydown', key) }
  }, [])
  const edit = (doc: Chapter, kind: Editing['kind']) => {
    setEditing({ nodeId: doc.nodeId, kind })
    setValue(kind === 'rename' ? doc.title ?? '' : kind === 'target' ? doc.chapter.targetWords?.toString() ?? '' : '')
  }
  const drop = (event: DragEvent, beforeNodeId: string | null) => {
    event.preventDefault()
    const nodeId = dragging
    setDragging(null); setDropBefore(undefined)
    if (nodeId && nodeId !== beforeNodeId) run(() => host.move(nodeId, beforeNodeId))
  }
  const over = (event: DragEvent, beforeNodeId: string | null) => {
    if (!dragging) return
    event.preventDefault()
    setDropBefore(beforeNodeId)
  }
  const row = (doc: Chapter, index: number) => {
    const next = host.chapters[index + 2]?.nodeId ?? null
    const previous = host.chapters[index - 1]?.nodeId
    const edited = editedSincePublished(doc)
    const target = doc.chapter.targetWords
    return <li key={doc.nodeId} className={`vis-work-chapter${dragging === doc.nodeId ? ' is-dragging' : ''}${dropBefore === doc.nodeId ? ' is-drop-before' : ''}`}
      onDragOver={event => over(event, doc.nodeId)} onDrop={event => drop(event, doc.nodeId)}>
      <span className="vis-work-grip" draggable={!busy} role="img" aria-label={m.reorder(title(doc))} onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', doc.nodeId); setDragging(doc.nodeId) }} onDragEnd={() => { setDragging(null); setDropBefore(undefined) }}>
        <svg viewBox="0 0 12 16" aria-hidden="true"><circle cx="4" cy="4" r="1.2" /><circle cx="8" cy="4" r="1.2" /><circle cx="4" cy="8" r="1.2" /><circle cx="8" cy="8" r="1.2" /><circle cx="4" cy="12" r="1.2" /><circle cx="8" cy="12" r="1.2" /></svg>
      </span>
      <button className="vis-work-chapter-open" aria-current={host.openId === doc.nodeId ? 'page' : undefined} aria-label={m.openChapter(title(doc))} onClick={() => host.open(doc.nodeId)}>
        <span className="vis-work-chapter-title">{title(doc)}</span>
        <span className="vis-work-chapter-meta">
          {doc.chapter.published ? <i className={`vis-work-published${edited ? ' is-edited' : ''}`} title={edited ? m.editedSincePublished : m.publishedAt(f.dateTime(doc.chapter.published.at))} aria-label={edited ? m.editedSincePublished : m.published} /> : null}
          <span className={`vis-work-status is-${doc.chapter.status}`}>{m[doc.chapter.status]}</span>
          <span>{target ? m.progress(f.number(doc.words), f.number(target)) : m.words(f.number(doc.words))}</span>
        </span>
        {target ? <span className="vis-work-progress" aria-hidden="true"><span style={{ inlineSize: `${Math.min(100, doc.words / target * 100)}%` }} /></span> : null}
      </button>
      <details className="vis-work-menu"><summary aria-label={m.chapterActions(title(doc))}>···</summary><div role="menu">
        <button role="menuitem" onClick={event => { closeMenu(event); edit(doc, 'rename') }}>{m.rename}</button>
        <label>{m.status}<select aria-label={`${m.status} · ${title(doc)}`} value={doc.chapter.status} disabled={busy} onChange={event => { closeMenu(event); const status = ChapterStatus.parse(event.target.value); run(() => host.update(doc.nodeId, { status })) }}>
          {ChapterStatus.options.map(status => <option key={status} value={status}>{m[status]}</option>)}
        </select></label>
        <button role="menuitem" onClick={event => { closeMenu(event); edit(doc, 'target') }}>{m.target}</button>
        <button role="menuitem" disabled={busy || index === 0} onClick={event => { closeMenu(event); run(() => host.move(doc.nodeId, previous ?? null)) }}>{m.moveUp}</button>
        <button role="menuitem" disabled={busy || index === host.chapters.length - 1} onClick={event => { closeMenu(event); run(() => host.move(doc.nodeId, next)) }}>{m.moveDown}</button>
        <label>{m.moveTo}<select aria-label={`${m.moveTo} · ${title(doc)}`} value="" disabled={busy} onChange={event => { closeMenu(event); const before = event.target.value; run(() => host.move(doc.nodeId, before === '-' ? null : before)) }}>
          <option value="" disabled>{m.moveTo}</option>
          {host.chapters.filter(other => other.nodeId !== doc.nodeId).map(other => <option key={other.nodeId} value={other.nodeId}>{m.moveToLabel(title(other))}</option>)}
          <option value="-">{m.moveLast}</option>
        </select></label>
        <button role="menuitem" disabled={busy} onClick={event => { closeMenu(event); run(() => host.publish(doc.nodeId, true)) }}>{doc.chapter.published ? m.republish : m.publish}</button>
        {doc.chapter.published ? <button role="menuitem" disabled={busy} onClick={event => { closeMenu(event); run(() => host.publish(doc.nodeId, false)) }}>{m.unpublish}</button> : null}
        <button role="menuitem" className="is-danger" onClick={event => { closeMenu(event); edit(doc, 'delete') }}>{m.delete}</button>
      </div></details>
      {editing?.nodeId === doc.nodeId ? editing.kind === 'delete'
        ? <div className="vis-work-inline" role="alertdialog" aria-label={m.delete}><p>{m.confirmDelete(title(doc))}</p>
          <button disabled={busy} onClick={() => setEditing(null)}>{m.cancel}</button><button className="is-danger" disabled={busy} autoFocus onClick={() => run(() => host.remove(doc.nodeId))}>{m.confirm}</button></div>
        : <form className="vis-work-inline" onSubmit={event => {
          event.preventDefault()
          if (editing.kind === 'rename') { const next = value.trim(); if (next) run(() => host.update(doc.nodeId, { title: next })) }
          else run(() => host.update(doc.nodeId, { targetWords: value.trim() ? Math.max(1, Math.round(Number(value))) : null }))
        }} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setEditing(null) } }}>
          <input autoFocus aria-label={editing.kind === 'rename' ? m.titleLabel : m.targetLabel} {...(editing.kind === 'rename' ? { maxLength: 200, required: true } : { type: 'number', min: 1, max: 100_000_000, placeholder: m.noTarget })} value={value} disabled={busy} onChange={event => setValue(event.target.value)} />
          <button type="button" disabled={busy} onClick={() => setEditing(null)}>{m.cancel}</button><button className="is-primary" disabled={busy}>{m.save}</button>
        </form> : null}
    </li>
  }
  return <nav ref={nav} className="vis-work-chapters" aria-label={m.chapters}>
    <header>
      <h2>{m.chapters}</h2>
      <div className="vis-work-counts">
        <span>{m.totalWords(f.number(total))}</span>
        {dailyDelta !== null ? <span className={`vis-work-daily${dailyProgress && dailyProgress.netWords > 0 ? ' is-positive' : dailyProgress && dailyProgress.netWords < 0 ? ' is-negative' : ''}`}>{m.todayWords(dailyDelta)}</span> : null}
      </div>
    </header>
    {error ? <p role="alert" className="vis-work-error">{describeError(error, locale)}</p> : null}
    {host.chapters.length ? <ol onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropBefore(undefined) }}>
      {host.chapters.map(row)}
      <li className={`vis-work-drop-end${dropBefore === null ? ' is-drop-before' : ''}`} aria-hidden="true" onDragOver={event => over(event, null)} onDrop={event => drop(event, null)} />
    </ol> : <p className="vis-work-empty">{m.noChapters}</p>}
    <button className="vis-work-add" disabled={busy} onClick={() => run(() => host.create(m.newChapterTitle(f.number(host.chapters.length + 1))))}>{m.addChapter}</button>
    <h2 className="vis-work-documents-heading">{m.documents}</h2>
    {host.documents.length ? <ul>{host.documents.map(doc => <li key={doc.nodeId} className="vis-work-document">
      <button className="vis-work-chapter-open" aria-current={host.openId === doc.nodeId ? 'page' : undefined} aria-label={m.openDocument(title(doc))} onClick={() => host.open(doc.nodeId)}>
        <span className="vis-work-chapter-title">{title(doc)}</span><span className="vis-work-chapter-meta"><span>{m.words(f.number(doc.words))}</span></span>
      </button>
      <button className="vis-work-promote" disabled={busy} aria-label={`${m.makeChapter} · ${title(doc)}`} onClick={() => run(() => host.promote(doc.nodeId))}>{m.makeChapter}</button>
    </li>)}</ul> : <p className="vis-work-empty">{m.noDocuments}</p>}
    {footer ? <footer className="vis-work-rail-actions">{footer}</footer> : null}
  </nav>
}
