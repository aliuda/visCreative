import type { MemoryAnchorView, MemoryEntryView, MemoryLinkView } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { MemoryLibraryHost } from './host'
import { AnchorChip, type AnchorActions } from './anchors'
import { LockIcon, MoreIcon, NoIcon, PinIcon, WarnIcon } from './icons'
import { memoryMessages } from './messages'
import { MemoryLinks } from './MemoryLinks'
import { seriesMemoryBadges, staleStillLoads, type EntryLink } from './model'

export type MemoryCardAction = 'pin' | 'unpin' | 'lock' | 'unlock' | 'edit' | 'supersede' | 'history' | 'archive' | 'restore' | 'forget' | 'repair' | 'link'
  // Phase 3: series memory and skill drafts, each an author action
  | 'seriesUpdate' | 'seriesPublish' | 'seriesReset' | 'skillDraft'

/** The kind label; do_not carries a glyph as well, so the hard exclusions stand out without relying on colour. */
export function MemoryKindLabel({ kind }: { kind: MemoryEntryView['kind'] }) {
  const m = useMessages(memoryMessages)
  return <span className={`memory-kind is-${kind}`}>{kind === 'do_not' ? <NoIcon /> : null}{m[kind]}</span>
}

/** Entry text is always plain text: React escapes it and nothing here parses Markdown or HTML. */
export function MemoryBody({ entry, optionAnchors }: { entry: Pick<MemoryEntryView, 'statement' | 'rationale' | 'authorQuote' | 'rejectedOptions'>; optionAnchors?(index: number): ReactNode }) {
  const m = useMessages(memoryMessages)
  return <>
    <p className="memory-statement">{entry.statement}</p>
    {entry.rationale ? <p className="memory-rationale"><span>{m.why}</span>{entry.rationale}</p> : null}
    {entry.authorQuote ? <figure className="memory-quote"><blockquote>{entry.authorQuote}</blockquote><figcaption>{m.quote}</figcaption></figure> : null}
    {entry.rejectedOptions.length ? <div className="memory-options">
      <span>{m.rejectedOptions}</span>
      <ul>{entry.rejectedOptions.map((option, index) => <li key={index}><strong>{option.label}</strong><span>{option.reason}</span>{optionAnchors?.(index)}</li>)}</ul>
    </div> : null}
  </>
}

export function MemoryCard({ host, entry, successor, busy, highlighted = false, links = [], inSeries = false, onAction, onShowSetting, onCompare, onJump, onUnlink, cardRef }: {
  host: MemoryLibraryHost; entry: MemoryEntryView; successor?: MemoryEntryView | undefined; busy: boolean; highlighted?: boolean
  /** Phase 3: the project belongs to a series, so any open entry can be published to it */
  inSeries?: boolean
  /** Phase 2: links to and from this entry whose other end is listed */
  links?: readonly EntryLink[]
  onAction(action: MemoryCardAction, entry: MemoryEntryView): void; onShowSetting(label: string): void
  onCompare(anchor: MemoryAnchorView): void; onJump(entryId: string): void; onUnlink(link: MemoryLinkView): void
  cardRef?(element: HTMLElement | null): void
}) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const closed = entry.status === 'superseded' || entry.status === 'archived'
  const pinnable = !closed && entry.kind !== 'do_not'
  const pinned = entry.status === 'pinned'
  const actions: AnchorActions = { onShowSetting, onCompare }
  // Rejected-option anchors sit with their option, so a pinned image reads as the option it illustrates
  const optionAnchors = (index: number) => {
    const list = entry.anchors.filter(anchor => anchor.role === 'rejected' && anchor.optionIndex === index)
    return list.length ? <ul className="memory-anchors" aria-label={m.optionLinks}>{list.map(anchor => <li key={anchor.ordinal}><AnchorChip host={host} anchor={anchor} actions={actions} /></li>)}</ul> : null
  }
  const series = seriesMemoryBadges(entry)
  const anchors = entry.anchors.filter(anchor => anchor.role !== 'rejected' || anchor.optionIndex === null || anchor.optionIndex >= entry.rejectedOptions.length)
  return <article ref={cardRef} tabIndex={-1} className={`memory-card${entry.locked ? ' is-locked' : ''}${entry.staleReason ? ' is-stale' : ''}${closed ? ' is-closed' : ''}${highlighted ? ' is-highlighted' : ''}`} aria-label={entry.title} data-entry-id={entry.entryId}>
    <header className="memory-card-head">
      <MemoryKindLabel kind={entry.kind} />
      {/* Provenance: the tungsten edge marks an entry the author made effective; the glyphs say so in words for screen readers */}
      <span className="memory-sovereign" title={entry.locked ? m.locked : m.yours}>{entry.locked ? <><LockIcon /><span>{m.locked}</span></> : <span className="memory-visually-hidden">{m.yours}</span>}</span>
      <span className="memory-card-tools">
        {pinnable ? <button type="button" className="memory-toggle" aria-label={m.pin} title={pinned ? m.unpin : m.pin} aria-pressed={pinned} disabled={busy} onClick={() => onAction(pinned ? 'unpin' : 'pin', entry)}><PinIcon /></button> : null}
        {!closed ? <button type="button" className="memory-toggle" aria-label={m.lock} title={entry.locked ? m.unlock : m.lockHint} aria-pressed={entry.locked} disabled={busy} onClick={() => onAction(entry.locked ? 'unlock' : 'lock', entry)}><LockIcon open={!entry.locked} /></button> : null}
        <CardMenu entry={entry} busy={busy} inSeries={inSeries} skillDraft={!!host.createSkillDraft} onAction={action => onAction(action, entry)} />
      </span>
    </header>
    <h4 className="memory-title">{entry.title}</h4>
    {/* A series copy shows the revision it is pinned to; a newer one only raises this badge and the tab count */}
    {series.revision ? <div className="memory-series-badges">
      <small>{m.seriesRevision(format.number(series.revision))}</small>
      {series.modified ? <small className="is-modified">{m.seriesModified}</small> : null}
      {series.newer && !closed ? <button type="button" className="memory-series-newer" disabled={busy} aria-label={m.seriesNewerLabel(entry.title)} onClick={() => onAction('seriesUpdate', entry)}>{m.seriesNewer}</button> : null}
    </div> : null}
    {entry.staleReason && !closed ? <p className="memory-stale"><WarnIcon /><strong>{m[`stale_${entry.staleReason}`]}</strong><span>{staleStillLoads(entry) ? m.staleStillLoads : m.stalePaused}</span></p> : null}
    <MemoryBody entry={entry} optionAnchors={optionAnchors} />
    {anchors.length ? <ul className="memory-anchors" aria-label={m.links}>{anchors.map(anchor => <li key={anchor.ordinal}><AnchorChip host={host} anchor={anchor} actions={actions} /></li>)}</ul> : null}
    <MemoryLinks links={links} busy={busy} onJump={onJump} onUnlink={onUnlink} />
    {entry.staleReason && !closed ? <div className="memory-card-actions">
      {entry.staleReason === 'anchor_changed' ? <button type="button" disabled={busy} title={m.stillHoldsHint} onClick={() => onAction('repair', entry)}>{m.stillHolds}</button> : null}
      <button type="button" disabled={busy} onClick={() => onAction('edit', entry)}>{m.edit}</button>
      {!entry.locked ? <button type="button" disabled={busy} onClick={() => onAction('archive', entry)}>{m.archive}</button> : null}
    </div> : null}
    {entry.origin === 'proposal' && entry.proposedBy || entry.status === 'superseded' ? <footer className="memory-card-foot">
      {entry.origin === 'proposal' && entry.proposedBy ? <span>{m.suggestedBy(host.agentLabel?.(entry.proposedBy) ?? entry.proposedBy)}</span> : null}
      {entry.status === 'superseded' ? <span>{successor ? m.supersededBy(successor.title) : m.supersededNote}</span> : null}
    </footer> : null}
  </article>
}

/** A small menu button: arrow keys move between items, Escape and outside clicks close it and return focus. */
function CardMenu({ entry, busy, inSeries, skillDraft, onAction }: { entry: MemoryEntryView; busy: boolean; inSeries: boolean; skillDraft: boolean; onAction(action: MemoryCardAction): void }) {
  const m = useMessages(memoryMessages)
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  const closed = entry.status === 'superseded' || entry.status === 'archived'
  // Series actions: compare and update only when a newer revision waits, reset only after local edits
  const badges = seriesMemoryBadges(entry)
  const series: { action: MemoryCardAction; label: string }[] = [
    ...(badges.newer ? [{ action: 'seriesUpdate' as const, label: m.seriesUpdate }] : []),
    ...(inSeries ? [{ action: 'seriesPublish' as const, label: m.seriesPublish }] : []),
    ...(badges.modified ? [{ action: 'seriesReset' as const, label: m.seriesReset }] : []),
  ]
  const items: { action: MemoryCardAction; label: string; refused?: boolean; danger?: boolean }[] = closed
    ? [...(entry.status === 'archived' ? [{ action: 'restore' as const, label: m.restore }] : []), { action: 'history', label: m.history }, { action: 'forget', label: m.forget, refused: entry.locked, danger: true }]
    : [
      { action: 'edit', label: m.edit }, { action: 'supersede', label: m.supersede, refused: entry.locked }, { action: 'link', label: m.addLink }, { action: 'history', label: m.history },
      ...series, ...(skillDraft ? [{ action: 'skillDraft' as const, label: m.skillDraft }] : []),
      { action: 'archive', label: m.archive, refused: entry.locked }, { action: 'forget', label: m.forget, refused: entry.locked, danger: true },
    ]
  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLElement>('[role=menuitem]:not([aria-disabled=true])')?.focus()
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  const close = () => { setOpen(false); button.current?.focus() }
  const keys = (event: KeyboardEvent) => {
    const all = [...menu.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? []]
    const index = all.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); all[(index + (event.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus() }
    else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); (event.key === 'Home' ? all[0] : all.at(-1))?.focus() }
    else if (event.key === 'Tab') setOpen(false)
  }
  return <span className="memory-menu-anchor">
    <button ref={button} type="button" className="memory-toggle" aria-label={m.actions(entry.title)} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} disabled={busy} onClick={() => setOpen(value => !value)}><MoreIcon /></button>
    {open ? <div ref={menu} id={id} role="menu" aria-label={m.actions(entry.title)} className="memory-menu" onKeyDown={keys}>
      {items.map(item => <button key={item.action} type="button" role="menuitem" tabIndex={-1} className={item.danger ? 'is-danger' : undefined}
        aria-disabled={item.refused ? true : undefined} title={item.refused ? m.lockedRefuses : undefined}
        onClick={() => { if (item.refused) return; setOpen(false); onAction(item.action) }}>{item.label}</button>)}
      {items.some(item => item.refused) ? <p className="memory-menu-note"><LockIcon />{m.lockedRefuses}</p> : null}
    </div> : null}
  </span>
}

