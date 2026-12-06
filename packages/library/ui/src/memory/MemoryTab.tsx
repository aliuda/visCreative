import { memoryPrefixLineTokens, type MemoryAnchorView, type MemoryEntryView, type MemoryLinkView, type MemoryProposalView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { memoryScopeValue, refreshMemory, useMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { ChevronIcon } from './icons'
import { MemoryBody, MemoryCard, type MemoryCardAction } from './MemoryCard'
import { MemoryEditor, type MemoryEditorMode } from './MemoryEditor'
import { MemoryHistory } from './MemoryHistory'
import { memoryMessages } from './messages'
import { entryLinks, memoryErrorReason, memoryMeterOf, memorySections, onlineProposals, openRunProposals, prefixFullUnpin, proposalGroups, proposalMatches, reviewedOf, unusedSeriesMemory } from './model'
import { LinkDialog } from './MemoryLinks'
import { MemorySettings } from './MemorySettings'
import { OrganizeDialog } from './OrganizeDialog'
import { RunBundle } from './RunBundle'
import { RunHistory } from './RunHistory'
import { VersionCompare } from './VersionCompare'
import { PrefixFullNotice } from './PrefixFullNotice'
import { ProposalCard, type ProposalDecision, type ProposalOutcome } from './ProposalCard'
import { UsageSection } from './UsageSection'
import { SeriesMemoryDialog, UnusedSeriesMemory, type SeriesMemoryAction } from './SeriesMemory'
import { SkillDraftDialog } from './SkillDraftDialog'
import './memory.css'

export type MemoryFocusRequest = { proposalId: string; seq: number }
/** Dialogs opened from the panel's action bar: Organize memory and Memory settings (Phase 2), Save as skill draft (Phase 3) */
export type MemoryPanelDialog = 'organize' | 'settings' | 'skillDraft' | null

// Dismissed demotion notices, per project so a switch starts clean; keyed by the exact set of ids shown
const dismissedDemotions = memoryScopeValue<string>()
// The last transcript request already brought into view, so remounting the tab does not jump back to it
const handledFocus = memoryScopeValue<number>()

export function MemoryTab({ host, query = '', creating, onCreatingChange, focus, onShowSetting, dialog = null, onDialogChange = () => {} }: {
  host: MemoryLibraryHost; query?: string; creating: boolean; onCreatingChange(creating: boolean): void
  focus?: MemoryFocusRequest | undefined; onShowSetting(name: string): void
  dialog?: MemoryPanelDialog; onDialogChange?(dialog: MemoryPanelDialog): void
}) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const data = useMemory(host)
  const entries = useMemo(() => new Map(data.entries.map(entry => [entry.entryId, entry])), [data.entries])
  // A link chip's target stays shown through the current search; typing a new search drops it again
  const [revealed, setRevealed] = useState<string | null>(null)
  useEffect(() => setRevealed(null), [query])
  const sections = useMemo(() => memorySections(data.entries, query, revealed), [data.entries, query, revealed])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [unpin, setUnpin] = useState<string[] | null>(null)
  const [notice, setNotice] = useState('')
  const [info, setInfo] = useState('')
  const [editor, setEditor] = useState<Exclude<MemoryEditorMode, { kind: 'create' }> | null>(null)
  const [historyOf, setHistoryOf] = useState<MemoryEntryView | null>(null)
  const [highlight, setHighlight] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(() => dismissedDemotions.get(host) ?? '')
  const proposalElements = useRef(new Map<string, HTMLElement>())
  const [pending, setPending] = useState<MemoryFocusRequest | null>(null)
  const [compare, setCompare] = useState<MemoryAnchorView | null>(null)
  const [linking, setLinking] = useState<MemoryEntryView | null>(null)
  const [jumpTo, setJumpTo] = useState<string | null>(null)
  const [entryHighlight, setEntryHighlight] = useState<string | null>(null)
  const [archivedOpen, setArchivedOpen] = useState(false)
  // A series dialog belongs to the series it was opened in; moving the project to another series (or out) closes it, so a
  // choice prepared for one series can never be sent while another is current
  const [seriesAction, setSeriesAction] = useState<{ entry: MemoryEntryView; action: SeriesMemoryAction; seriesId: string } | null>(null)
  const seriesId = data.series?.seriesId
  useEffect(() => { if (seriesAction && seriesAction.seriesId !== seriesId) setSeriesAction(null) }, [seriesAction, seriesId])
  // Entries a card menu preselected for a skill draft; the action bar opens the same dialog with none
  const [skillPick, setSkillPick] = useState<string[] | null>(null)
  const cardElements = useRef(new Map<string, HTMLElement>())

  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true); setError(null); setUnpin(null); setNotice('')
    try { await action(); return true }
    catch (cause) {
      const full = prefixFullUnpin(cause)
      if (full) setUnpin(full)
      else if (memoryErrorReason(cause) === 'memory.reviewed_changed') setNotice(m.reviewRefreshed)
      else setError(cause)
      return false
    } finally { setBusy(false); void refreshMemory(host) }
  }
  const rid = () => crypto.randomUUID()
  const setStatus = (entry: MemoryEntryView, status: 'active' | 'pinned' | 'cold' | 'archived') => host.call('memory.setStatus', { requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision, status })
  const act = (action: MemoryCardAction, entry: MemoryEntryView) => {
    switch (action) {
      case 'pin': return void run(() => setStatus(entry, 'pinned'))
      case 'unpin': return void run(() => setStatus(entry, 'active'))
      case 'archive': return void run(() => setStatus(entry, 'archived'))
      case 'restore': return void run(() => setStatus(entry, 'active'))
      case 'lock': case 'unlock': return void run(() => host.call('memory.setLocked', { requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision, locked: action === 'lock' }))
      case 'repair': return void run(() => host.call('memory.update', { requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision, edits: {}, repinAnchors: true }))
      case 'edit': case 'supersede': return setEditor({ kind: action, entry })
      case 'history': return setHistoryOf(entry)
      case 'link': return setLinking(entry)
      case 'seriesUpdate': return seriesId ? setSeriesAction({ entry, action: 'update', seriesId }) : undefined
      case 'seriesPublish': return seriesId ? setSeriesAction({ entry, action: 'publish', seriesId }) : undefined
      case 'seriesReset': return seriesId ? setSeriesAction({ entry, action: 'reset', seriesId }) : undefined
      case 'skillDraft': return setSkillPick([entry.entryId])
      case 'forget':
        if (!window.confirm(m.forgetConfirm(entry.title))) return
        return void run(() => host.call('memory.forget', { requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }))
    }
  }
  const decide = async (proposal: MemoryProposalView, decision: ProposalDecision): Promise<ProposalOutcome> => {
    // The card says which versions the author reviewed; reading the latest entries here would accept an old draft over a newer decision
    const reviewed = decision.accept ? decision.reviewed : reviewedOf(proposal, entries)
    let refreshed = false
    const done = await run(async () => {
      try {
        await host.call('memory.proposalResolve', {
          requestId: rid(), proposalId: proposal.proposalId, accept: decision.accept, reviewed,
          ...(decision.accept && decision.edits ? { edits: decision.edits } : {}),
          ...(!decision.accept && decision.rejectReason ? { rejectReason: decision.rejectReason } : {}),
        })
      } catch (cause) {
        refreshed = memoryErrorReason(cause) === 'memory.reviewed_changed'
        throw cause
      }
    })
    return done ? 'done' : refreshed ? 'refreshed' : 'failed'
  }

  // A transcript link asks for a proposal that may not have arrived yet; keep the request until its card renders
  useEffect(() => {
    if (focus && handledFocus.get(host) !== focus.seq) setPending(focus)
  }, [focus?.seq])
  useEffect(() => {
    if (!pending) return
    const element = proposalElements.current.get(pending.proposalId)
    if (!element) {
      // Already resolved or expired: show the tab as it is rather than waiting forever
      if (!data.loading && !data.proposals.some(proposal => proposal.proposalId === pending.proposalId)) { handledFocus.set(host, pending.seq); setPending(null) }
      return
    }
    handledFocus.set(host, pending.seq)
    setPending(null)
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    element.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
    element.focus({ preventScroll: true })
    setHighlight(pending.proposalId)
  }, [pending, data.proposals, data.loading])
  useEffect(() => {
    if (!highlight) return
    const timer = setTimeout(() => setHighlight(null), 2400)
    return () => clearTimeout(timer)
  }, [highlight])

  const unlink = (link: MemoryLinkView) => void run(() => host.call('memory.unlink', { requestId: rid(), fromId: link.fromId, toId: link.toId, relation: link.relation }))
  // A link chip brings the other entry into view: a search that hides it lets it through, an archived one opens its
  // section first, and the focus waits for the render that mounts the card
  const jump = (entryId: string) => {
    const target = entries.get(entryId)
    if (target && (target.status === 'superseded' || target.status === 'archived')) setArchivedOpen(true)
    setRevealed(entryId)
    setJumpTo(entryId)
  }
  useEffect(() => {
    if (!jumpTo) return
    const element = cardElements.current.get(jumpTo)
    if (!element) return
    setJumpTo(null)
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    element.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
    element.focus({ preventScroll: true })
    setEntryHighlight(jumpTo)
  }, [jumpTo, archivedOpen, data.entries, sections])
  useEffect(() => {
    if (!entryHighlight) return
    const timer = setTimeout(() => setEntryHighlight(null), 2400)
    return () => clearTimeout(timer)
  }, [entryHighlight])

  const state = data.state
  const demoted = (state?.demoted ?? []).filter(id => entries.get(id)?.status === 'cold')
  const demotedKey = demoted.join(',')
  const showDemoted = demoted.length > 0 && demotedKey !== dismissed
  // Undo brings back only what fits under the soft target, newest first; more would just be demoted again by the next sweep
  const restorable = (() => {
    if (!state) return []
    let lines = state.prefix.tokens - state.prefix.reserve
    return demoted.flatMap(id => {
      const entry = entries.get(id)
      const cost = entry ? memoryPrefixLineTokens(entry) : Infinity
      if (lines + cost > state.prefix.soft) return []
      lines += cost
      return [entry!]
    })
  })()
  // The card a transcript link asked for stays visible through a search until it has been shown. Run proposals are
  // reviewed in their own bundle and accepted together, so they never appear as online suggestions.
  const proposals = onlineProposals(data.proposals).filter(proposal => proposal.proposalId === pending?.proposalId || proposal.proposalId === highlight
    || proposalMatches(proposal, proposal.targetEntryId ? entries.get(proposal.targetEntryId) : undefined, query))
  const groups = proposalGroups(proposals)
  const bundles = data.runs.filter(item => openRunProposals(item).length > 0)
  const bundled = bundles.reduce((sum, item) => sum + openRunProposals(item).length, 0)
  const nothing = !data.loading && !data.entries.length && !data.proposals.length && !data.runs.length
  const filteredOut = !nothing && query.trim() && !proposals.length && !sections.always.length && !sections.attention.length && !sections.onDemand.length && !sections.archived.length
  // Enabled Working habits are already inside tokens; the meter shows them as their own share so the memory part reads true
  const { lines, habits, omitted } = state ? memoryMeterOf(state.prefix) : { lines: 0, habits: 0, omitted: 0 }
  const unused = data.series ? unusedSeriesMemory(data.seriesItems, entries, query) : []
  const link = (item: (typeof data.seriesItems)[number]) => void run(() => host.call('memory.linkSeries', { requestId: rid(), seriesMemoryId: item.seriesMemoryId })).then(done => { if (done) setInfo(m.seriesLinked(item.latest.title)) })
  const card = (entry: MemoryEntryView) => <MemoryCard key={entry.entryId} host={host} entry={entry} busy={busy} onAction={act} onShowSetting={onShowSetting}
    successor={entry.supersededBy ? entries.get(entry.supersededBy) : undefined} links={entryLinks(entry.entryId, data.links, entries)} highlighted={entryHighlight === entry.entryId}
    onCompare={setCompare} onJump={jump} onUnlink={unlink} inSeries={!!data.series}
    cardRef={element => { if (element) cardElements.current.set(entry.entryId, element); else cardElements.current.delete(entry.entryId) }} />
  const proposalCard = (proposal: MemoryProposalView, showTarget = true) => <ProposalCard key={proposal.proposalId} host={host} proposal={proposal} busy={busy} showTarget={showTarget} entries={entries}
    target={proposal.targetEntryId ? entries.get(proposal.targetEntryId) : undefined} highlighted={highlight === proposal.proposalId}
    ref={element => { if (element) proposalElements.current.set(proposal.proposalId, element); else proposalElements.current.delete(proposal.proposalId) }}
    onDecide={decision => decide(proposal, decision)} />

  return <div className="memory-tab">
    {data.error ? <p role="alert">{describeError(data.error, locale)} <button type="button" onClick={() => void refreshMemory(host)}>{m.retry}</button></p> : null}
    {data.loading ? <p role="status" className="memory-hint">{m.loading}</p> : null}
    {state && !state.confirmed ? <section className="memory-notice is-import" aria-label={m.confirmTitle}>
      <h3>{m.confirmTitle}</h3>
      <p>{m.confirmBody(format.number(state.entries))}</p>
      <button type="button" className="is-primary" disabled={busy} onClick={() => void run(() => host.call('memory.confirm', { requestId: rid() }))}>{m.confirmAction}</button>
    </section> : null}
    {showDemoted ? <div className="memory-notice is-demoted" role="status">
      <p title={m.demotedHint}>{m.demoted(format.number(demoted.length))}</p>
      {restorable.length ? <button type="button" disabled={busy} onClick={() => void run(async () => {
        // One at a time: each re-pin is its own author action and its own admission check
        for (const entry of restorable) await setStatus(entry, 'pinned')
      })}>{restorable.length < demoted.length ? m.undoSome(format.number(restorable.length)) : m.undo}</button> : <p className="memory-hint">{m.undoFull}</p>}
      <button type="button" className="memory-quiet" onClick={() => { dismissedDemotions.set(host, demotedKey); setDismissed(demotedKey) }}>{m.dismiss}</button>
    </div> : null}
    {unpin ? <PrefixFullNotice unpin={unpin} entries={entries} busy={busy} onUnpin={entry => void run(() => setStatus(entry, 'active'))} /> : null}
    {notice ? <p role="status" className="memory-warning">{notice}</p> : null}
    {info ? <p role="status" className="memory-hint">{info}</p> : null}
    {error ? <p role="alert">{describeError(error, locale)}</p> : null}
    {nothing ? <div className="memory-empty">
      <h3>{m.emptyTitle}</h3><p>{m.emptyHint}</p>
      <button type="button" onClick={() => onCreatingChange(true)}>{m.create}</button>
    </div> : null}
    {filteredOut ? <p className="memory-hint">{m.noMatches}</p> : null}

    {groups.length || bundles.length ? <Section title={m.review} count={format.number(proposals.length + bundled)}>
      {bundles.map(item => <RunBundle key={item.runId} host={host} run={item} entries={entries} />)}
      {groups.map(group => group.kind === 'single' ? proposalCard(group.proposal) : <div key={group.proposals[0]!.proposalId} className="memory-conflict" role="group" aria-label={m.conflictPair}>
        <p className="memory-conflict-note">{m.conflictPair}</p>
        {(() => {
          const target = group.proposals[0]!.targetEntryId ? entries.get(group.proposals[0]!.targetEntryId!) : undefined
          return target && group.proposals.every(proposal => proposal.targetEntryId === target.entryId) ? <details className="memory-proposal-current">
            <summary>{m.currentEntry}</summary><h4 className="memory-title">{target.title}</h4><MemoryBody entry={target} />
          </details> : null
        })()}
        <div className="memory-conflict-pair">{group.proposals.map(proposal => proposalCard(proposal, false))}</div>
      </div>)}
    </Section> : null}

    {state && (sections.always.length || data.entries.length) && !nothing ? <Section title={m.always} count={format.number(sections.always.length)} hint={m.sectionHint_always}
      extra={<div className="memory-meter" role="meter" aria-label={m.meterLabel} aria-valuemin={0} aria-valuemax={state.prefix.soft} aria-valuenow={Math.min(lines, state.prefix.soft)}
        aria-valuetext={habits ? m.meterWithHabits(format.number(lines), format.number(state.prefix.soft), format.number(habits)) : m.meter(format.number(lines), format.number(state.prefix.soft))}
        title={omitted ? m.meterHintHabitsOmitted(format.number(state.prefix.soft), format.number(state.prefix.hard), format.number(omitted))
          : habits ? m.meterHintWithHabits(format.number(state.prefix.soft), format.number(state.prefix.hard), format.number(habits))
          : m.meterHint(format.number(state.prefix.soft), format.number(state.prefix.hard))}>
        <span className="memory-meter-track"><span style={{ width: `${Math.min(100, lines / state.prefix.soft * 100)}%` }} />
          {habits ? <span className="is-habits" style={{ width: `${Math.min(100, habits / state.prefix.soft * 100)}%` }} /> : null}</span>
        <span className="memory-meter-value">{m.meter(format.number(lines), format.number(state.prefix.soft))}</span>
        {habits ? <span className="memory-meter-habits">{m.meterHabits(format.number(habits))}</span> : null}
        {omitted ? <span className="memory-meter-habits is-omitted">{m.meterHabitsOmitted(format.number(omitted))}</span> : null}
      </div>}>
      {sections.always.map(card)}
    </Section> : null}
    {sections.attention.length ? <Section title={m.attention} count={format.number(sections.attention.length)}>{sections.attention.map(card)}</Section> : null}
    {sections.onDemand.length ? <Section title={m.onDemand} count={format.number(sections.onDemand.length)} hint={m.sectionHint_onDemand}>{sections.onDemand.map(card)}</Section> : null}
    {data.series && unused.length ? <UnusedSeriesMemory seriesName={data.series.name} items={unused} busy={busy} onLink={link} /> : null}
    {sections.archived.length ? <details className="memory-section" open={archivedOpen} onToggle={event => setArchivedOpen(event.currentTarget.open)}>
      <summary><h3>{m.archived} <span className="memory-count">{format.number(sections.archived.length)}</span></h3><ChevronIcon /></summary>
      {sections.archived.map(card)}
    </details> : null}
    <RunHistory host={host} runs={data.runs} entries={entries} more={data.moreRuns} onLoadOlder={() => data.loadOlderRuns()} />
    {!nothing ? <UsageSection host={host} /> : null}

    {creating ? <MemoryEditor host={host} mode={{ kind: 'create' }} entries={entries} onClose={() => onCreatingChange(false)} /> : null}
    {editor ? <MemoryEditor key={editor.entry.entryId + editor.kind} host={host} mode={editor} entries={entries} onClose={() => setEditor(null)} /> : null}
    {historyOf ? <MemoryHistory host={host} entry={historyOf} entries={entries} onClose={() => setHistoryOf(null)} /> : null}
    {compare ? <VersionCompare host={host} anchor={compare} onClose={() => setCompare(null)} /> : null}
    {linking ? <LinkDialog host={host} entry={linking} entries={data.entries} links={data.links} onClose={() => setLinking(null)} /> : null}
    {dialog === 'organize' ? <OrganizeDialog host={host} state={state} onStarted={setInfo} onClose={() => onDialogChange(null)} /> : null}
    {dialog === 'settings' ? <MemorySettings host={host} state={state} onClose={() => onDialogChange(null)} /> : null}
    {/* The live entry, not the one the menu was opened on: an edit or a series change while the dialog is open moves its revision */}
    {seriesAction && data.series && data.series.seriesId === seriesAction.seriesId ? <SeriesMemoryDialog key={seriesAction.seriesId + seriesAction.entry.entryId + seriesAction.action} host={host} entry={entries.get(seriesAction.entry.entryId) ?? seriesAction.entry} action={seriesAction.action} seriesName={data.series.name}
      onClose={() => setSeriesAction(null)} onDone={message => { setInfo(message); void refreshMemory(host) }} /> : null}
    {(skillPick || dialog === 'skillDraft') && host.createSkillDraft ? <SkillDraftDialog host={{ ...host, createSkillDraft: host.createSkillDraft }} entries={data.entries} initial={skillPick ?? []} confirmed={state?.confirmed ?? true}
      onClose={() => { setSkillPick(null); onDialogChange(null) }} /> : null}
  </div>
}

function Section({ title, count, hint, extra, children }: { title: string; count: string; hint?: string; extra?: ReactNode; children: ReactNode }) {
  return <section className="memory-section" aria-label={title}>
    <header><h3>{title} <span className="memory-count">{count}</span></h3>{extra}</header>
    {hint ? <p className="memory-hint">{hint}</p> : null}
    {children}
  </section>
}
