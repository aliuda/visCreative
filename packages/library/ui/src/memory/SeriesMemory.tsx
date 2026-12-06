import type { MemoryEntryView, MethodResult, SeriesMemoryRevisionView, SeriesMemoryView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useRef, useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import type { MemoryLibraryHost } from './host'
import { ChevronIcon } from './icons'
import { MemoryBody, MemoryKindLabel } from './MemoryCard'
import { memoryMessages } from './messages'
import { memorySeriesMoved, seriesChoiceExpired, seriesCompareStale, seriesDiffCurrent, seriesMemoryBadges } from './model'

// RFC 0057 Phase 3: series memory in the Memory tab. A project always holds its own pinned copy; every path here is an
// author action through a UI-only method, and a newer series revision changes nothing until the author takes it.

export type SeriesMemoryAction = 'update' | 'publish' | 'reset'
type Diff = MethodResult<'memory.seriesDiff'>
type Content = Pick<MemoryEntryView, 'kind' | 'title' | 'statement' | 'rationale' | 'authorQuote' | 'rejectedOptions' | 'scopeTags'>
const contentKey = (value: Content) => JSON.stringify([value.kind, value.title, value.statement, value.rationale, value.authorQuote ?? null, value.rejectedOptions, value.scopeTags])

/** Compare and update, publish (with the overwrite or take-series choice when the series moved on) and reset. */
export function SeriesMemoryDialog({ host, entry, action, seriesName, onClose, onDone }: {
  host: MemoryLibraryHost; entry: MemoryEntryView; action: SeriesMemoryAction; seriesName: string
  onClose(): void; onDone(message: string): void
}) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [diff, setDiff] = useState<Diff | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState('')
  // The series memory the conflict was shown for: the choice is sent bound to it, and it lapses when the pin changes
  const [conflict, setConflict] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // A retry of the same choice reuses its requestId, so a publish whose series write landed but whose project pin failed
  // finishes instead of conflicting with itself
  const requestIds = useRef(new Map<string, string>())
  const [reads, setReads] = useState(0)
  useEffect(() => {
    if (action !== 'update') return
    let active = true
    // The old comparison goes while the new one loads, so Update never applies against content no longer on screen
    setDiff(null)
    void host.call('memory.seriesDiff', { entryId: entry.entryId }).then(value => { if (active) setDiff(value) }, cause => { if (active) setError(cause) })
    return () => { active = false }
  }, [host, entry.entryId, entry.revision, entry.series?.latestSeriesRevision, action, reads])
  const pinned = entry.series?.seriesMemoryId
  useEffect(() => {
    if (conflict && conflict !== pinned) { setConflict(null); setNotice(m.seriesChoiceExpired) }
  }, [conflict, pinned])
  const current = seriesDiffCurrent(diff, entry)
  const run = async (resolve?: 'overwrite' | 'takeSeries') => {
    if (action === 'update' && (!diff || !current)) return
    setBusy(true); setError(null); setNotice('')
    try {
      // Update is bound to the comparison it shows; publish and reset to the entry the tab shows
      const expectedRevision = action === 'update' ? diff!.entry.revision : entry.revision
      const key = `${action}:${resolve ?? ''}:${expectedRevision}:${resolve ? conflict : ''}`
      const requestId = requestIds.current.get(key) ?? crypto.randomUUID()
      requestIds.current.set(key, requestId)
      const params = { requestId, entryId: entry.entryId, expectedRevision }
      if (action === 'publish') {
        const result = await host.call('memory.publish', { ...params, ...(resolve && conflict ? { resolve, seriesMemoryId: conflict } : {}) })
        onDone(resolve === 'takeSeries' ? m.seriesTookSeries : m.seriesPublished(format.number('seriesRevision' in result ? result.seriesRevision : 0)))
      } else if (action === 'update') {
        await host.call('memory.updateFromSeries', { ...params, expectedSeriesRevision: diff!.latest.revision })
        onDone(m.seriesUpdated)
      } else {
        await host.call('memory.resetToSeries', params)
        onDone(m.seriesWasReset)
      }
      onClose()
    } catch (cause) {
      if (action === 'publish' && memorySeriesMoved(cause) && pinned) setConflict(pinned)
      else if (action === 'publish' && seriesChoiceExpired(cause)) { setConflict(null); setNotice(m.seriesChoiceExpired) }
      else if (action === 'update' && seriesCompareStale(cause)) { setNotice(m.seriesCompareChanged); setReads(count => count + 1) }
      else setError(cause)
    } finally { setBusy(false) }
  }
  const badges = seriesMemoryBadges(entry)
  const upToDate = !!diff && diff.latest.revision <= diff.pinned.revision
  const title = conflict ? m.seriesConflictTitle : action === 'update' ? m.seriesUpdateTitle : action === 'publish' ? m.seriesPublishTitle : m.seriesResetTitle
  const close = () => { if (!busy) onClose() }
  return <SettingsDialog title={title} onClose={close} footer={<>
    <button type="button" disabled={busy} onClick={close}>{action === 'update' ? m.seriesLater : m.cancel}</button>
    {conflict ? <>
      <button type="button" disabled={busy} onClick={() => void run('takeSeries')}>{m.seriesTakeSeries}</button>
      <button type="button" className="is-primary" disabled={busy} onClick={() => void run('overwrite')}>{m.seriesOverwrite}</button>
    </> : <button type="button" className="is-primary" disabled={busy || (action === 'update' && (!diff || !current || upToDate))} onClick={() => void run()}>
      {action === 'update' ? m.seriesUpdateAction : action === 'publish' ? m.seriesPublish : m.seriesResetAction}
    </button>}
  </>}>
    {action === 'update' ? diff ? <div className="memory-series-diff">
      <div className="memory-series-compare">
        <SeriesColumn title={m.seriesLocal} content={diff.entry} />
        <SeriesColumn title={m.seriesPinned} version={m.seriesRevision(format.number(diff.pinned.revision))} content={diff.pinned} same={contentKey(diff.pinned) === contentKey(diff.entry)} />
        <SeriesColumn title={m.seriesLatest} version={m.seriesRevision(format.number(diff.latest.revision))} content={diff.latest} same={contentKey(diff.latest) === contentKey(diff.entry)} />
      </div>
      <p className="memory-hint">{upToDate ? m.seriesUpToDate : m.seriesUpdateNote}</p>
      {badges.modified && !upToDate ? <p className="memory-warning">{m.seriesUpdateLoses}</p> : null}
    </div> : error ? null : <p role="status" className="memory-hint">{m.loading}</p>
      : <p>{conflict ? m.seriesConflictNote(format.number(entry.series?.seriesRevision ?? 0))
        : action === 'publish' ? entry.series ? m.seriesPublishNote(format.number((entry.series.latestSeriesRevision ?? entry.series.seriesRevision) + 1)) : m.seriesPublishFirst(seriesName)
        : m.seriesResetNote(format.number(entry.series?.seriesRevision ?? 0))}</p>}
    {notice ? <p role="status" className="memory-warning">{notice}</p> : null}
    {error ? <p role="alert">{describeError(error, locale)}</p> : null}
  </SettingsDialog>
}

function SeriesColumn({ title, version, content, same = false }: { title: string; version?: string; content: Content | SeriesMemoryRevisionView; same?: boolean }) {
  const m = useMessages(memoryMessages)
  return <section className="memory-series-column" aria-label={title}>
    <header><strong>{title}</strong>{version ? <span>{version}</span> : null}</header>
    <MemoryKindLabel kind={content.kind} />
    <h4 className="memory-title">{content.title}</h4>
    <MemoryBody entry={content} />
    {/* Tags decide where an entry is found and Update replaces them, so a tag-only revision must be visible here */}
    <ul className={`memory-series-tags${content.scopeTags.length ? '' : ' is-empty'}`} aria-label={m.seriesTags}>
      {content.scopeTags.length ? content.scopeTags.map(tag => <li key={tag}>{tag}</li>) : <li>{m.seriesNoTags}</li>}
    </ul>
    {same ? <p className="memory-series-same">{m.seriesSameAsLocal}</p> : null}
  </section>
}

/** Series memory this project does not use yet; using one copies its latest revision in as this project's own entry. */
export function UnusedSeriesMemory({ seriesName, items, busy, onLink }: { seriesName: string; items: readonly SeriesMemoryView[]; busy: boolean; onLink(item: SeriesMemoryView): void }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const [open, setOpen] = useState(false)
  return <details className="memory-section memory-series-unused" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><h3>{m.unusedSeries(seriesName, format.number(items.length))}</h3><ChevronIcon /></summary>
    <p className="memory-hint">{m.unusedSeriesHint}</p>
    {items.map(item => <article key={item.seriesMemoryId} className="memory-series-card" aria-label={item.latest.title}>
      <header><MemoryKindLabel kind={item.kind} /><small>{m.seriesRevision(format.number(item.latest.revision))}</small></header>
      <h4 className="memory-title">{item.latest.title}</h4>
      <p className="memory-statement">{item.latest.statement}</p>
      <button type="button" disabled={busy} aria-label={m.useInProjectLabel(item.latest.title)} onClick={() => onLink(item)}>{m.useInProject}</button>
    </article>)}
  </details>
}
