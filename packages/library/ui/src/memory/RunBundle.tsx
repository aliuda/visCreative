import { MEMORY_LIMITS, type MemoryEntryView, type MemoryProposalView, type MemoryRunView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useRef, useState } from 'react'
import { refreshMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { AgentIcon, LockIcon } from './icons'
import { MemoryBody, MemoryKindLabel } from './MemoryCard'
import { Field, MemoryFields } from './MemoryFields'
import { memoryMessages } from './messages'
import {
  bulkSelectable, bulkSelection, memoryDraftOf, memoryDraftValid, memoryEditsOf, memoryErrorReason, openRunProposals, prefixFullUnpin, reviewedEntryIds,
  openedDigests, reviewedOf, runProposalGroups, type MemoryDraft,
} from './model'
import { PrefixFullNotice } from './PrefixFullNotice'
import { agentHue } from './ProposalCard'
import { LinkSummary, MergeDuplicates } from './ProposalDetails'

type Editing = { draft: MemoryDraft; original: MemoryDraft; seen: Map<string, string> }

/**
 * The open proposals of one Organize memory run, grouped as the agent filed them. Nothing takes effect until the author
 * accepts; a review-only proposal (it touches a do_not or locked entry) has no checkbox at all, so it can never be
 * preselected or swept into a bulk accept, and is accepted on its own.
 */
export function RunBundle({ host, run, entries }: { host: MemoryLibraryHost; run: MemoryRunView; entries: ReadonlyMap<string, MemoryEntryView> }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const proposals = openRunProposals(run)
  const [selected, setSelected] = useState(() => bulkSelection(proposals))
  const known = useRef(new Set(proposals.map(proposal => proposal.proposalId)))
  const [editing, setEditing] = useState<ReadonlyMap<string, Editing>>(new Map())
  const [rejecting, setRejecting] = useState<{ proposalId: string; reason: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null)
  const [unpin, setUnpin] = useState<string[] | null>(null)
  const openIds = proposals.map(proposal => proposal.proposalId).join(',')
  useEffect(() => {
    // Proposals that arrive while the bundle is open are preselected under the same rule; resolved ones drop out
    const fresh = proposals.filter(proposal => !known.current.has(proposal.proposalId))
    for (const proposal of fresh) known.current.add(proposal.proposalId)
    const still = new Set(proposals.map(proposal => proposal.proposalId))
    setSelected(previous => new Set([...previous].filter(id => still.has(id)).concat(fresh.filter(bulkSelectable).map(proposal => proposal.proposalId))))
    setEditing(previous => new Map([...previous].filter(([id]) => still.has(id))))
  }, [openIds])

  const session = host.memorySession?.(run.sessionId)
  const agent = session ? host.agentLabel?.(session.agentKind) ?? session.agentKind : m.actor_agent
  const date = format.dateTime(run.startedAt)
  const edits = (proposal: MemoryProposalView) => {
    const open = editing.get(proposal.proposalId)
    return open ? memoryEditsOf(open.original, open.draft) : {}
  }
  const edited = (proposal: MemoryProposalView) => Object.keys(edits(proposal)).length > 0
  // A proposal whose target changed since it was written needs the author's edit first, the same rule as online proposals
  const blocked = (proposal: MemoryProposalView) => proposal.needsRecheck && !edited(proposal)
  const invalid = (proposal: MemoryProposalView) => { const open = editing.get(proposal.proposalId); return !!open && !memoryDraftValid(open.draft) }
  const checkable = (proposal: MemoryProposalView) => !proposal.reviewOnly && !blocked(proposal) && !invalid(proposal)
  const chosen = proposals.filter(proposal => selected.has(proposal.proposalId) && checkable(proposal))
  const bulk = proposals.filter(proposal => bulkSelectable(proposal) && !invalid(proposal))

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null); setNotice(null); setUnpin(null)
    try { await action(); return true } catch (cause) {
      const full = prefixFullUnpin(cause)
      if (full) setUnpin(full)
      else if (memoryErrorReason(cause) === 'memory.reviewed_changed') {
        // The author now reviews what is on screen: open editors take the refreshed versions as their new starting point
        const fresh = new Map<string, string>()
        for (const [id] of editing) {
          const proposal = proposals.find(item => item.proposalId === id)
          for (const entryId of proposal ? reviewedEntryIds(proposal) : []) {
            const read = await host.call('memory.get', { entryId }).catch(() => null)
            if (read) fresh.set(entryId, read.entry.contentDigest)
          }
        }
        setEditing(previous => new Map([...previous].map(([id, open]) => [id, { ...open, seen: new Map([...open.seen].map(([entryId, digest]) => [entryId, fresh.get(entryId) ?? digest])) }])))
        setNotice({ text: m.runReviewRefreshed, warn: true })
      } else setError(cause)
      return false
    } finally { setBusy(false); void refreshMemory(host) }
  }
  // Each item carries its own digests: an open editor's frozen ones, otherwise what is on screen. mode says whether the
  // author is accepting a selection or reviewing one proposal on its own; a review-only proposal is always the latter
  const accept = (list: readonly MemoryProposalView[], mode: 'bulk' | 'single') => act(async () => {
    const result = await host.call('memory.runAccept', {
      requestId: crypto.randomUUID(), runId: run.runId, mode,
      items: list.map(proposal => {
        const changes = edits(proposal)
        return { proposalId: proposal.proposalId, ...(Object.keys(changes).length ? { edits: changes } : {}), reviewed: reviewedOf(proposal, entries, editing.get(proposal.proposalId)?.seen) }
      }),
    })
    const count = 'accepted' in result ? result.accepted.length : list.length
    setNotice({ text: m.runAccepted(format.number(count)), warn: false })
  })
  const reject = (proposal: MemoryProposalView, reason: string) => act(async () => {
    await host.call('memory.proposalResolve', { requestId: crypto.randomUUID(), proposalId: proposal.proposalId, accept: false, reviewed: [], ...(reason.trim() ? { rejectReason: reason.trim() } : {}) })
    setRejecting(null)
  })
  const startEdit = (proposal: MemoryProposalView) => {
    if (!proposal.entry) return
    const original = memoryDraftOf(proposal.entry)
    // The versions the author sees as editing begins; accepting this draft is checked against them, never the latest
    const seen = openedDigests(proposal, entries)
    setEditing(previous => new Map(previous).set(proposal.proposalId, { draft: original, original, seen }))
  }
  const stopEdit = (proposal: MemoryProposalView) => setEditing(previous => { const next = new Map(previous); next.delete(proposal.proposalId); return next })
  const toggle = (proposal: MemoryProposalView, on: boolean) => setSelected(previous => { const next = new Set(previous); if (on) next.add(proposal.proposalId); else next.delete(proposal.proposalId); return next })

  if (!proposals.length) return null
  return <section className="memory-bundle" style={agentHue(session?.agentKind)} aria-label={m.bundleTitle(date)}>
    <header className="memory-bundle-head">
      <span className="memory-bundle-badge">{m.organize}</span>
      <h4>{date}</h4>
      <span className="memory-agent-badge"><AgentIcon />{agent}</span>
      {session ? <span className="memory-session" title={m.sessionBadge(session.title)}>{session.title}</span> : null}
      <span className="memory-bundle-trigger">{m[`trigger_${run.trigger}`]}</span>
    </header>
    <p className="memory-hint">{m.bundleHint}</p>
    {runProposalGroups(proposals).map(section => <div key={section.group} className="memory-bundle-group" role="group" aria-label={m[`group_${section.group}`]}>
      <h5>{m[`group_${section.group}`]} <span className="memory-count">{format.number(section.proposals.length)}</span></h5>
      {section.proposals.map(proposal => {
        const target = proposal.targetEntryId ? entries.get(proposal.targetEntryId) : undefined
        const open = editing.get(proposal.proposalId)
        const title = proposal.entry?.title ?? target?.title ?? m[`action_${proposal.action}`]
        const label = m.runItemLabel(m[`action_${proposal.action}`], title)
        return <article key={proposal.proposalId} className={`memory-bundle-item${proposal.reviewOnly ? ' is-review-only' : ''}`} aria-label={label}>
          <div className="memory-bundle-row">
            {proposal.reviewOnly ? <span className="memory-review-only"><LockIcon /><span>{m.reviewOnly}</span></span>
              : <label className="memory-check"><input type="checkbox" aria-label={m.selectProposal(title)} checked={selected.has(proposal.proposalId) && checkable(proposal)}
                disabled={busy || !checkable(proposal)} onChange={event => toggle(proposal, event.target.checked)} /></label>}
            <p className="memory-proposal-action"><span className="memory-action">{m[`action_${proposal.action}`]}</span>{proposal.entry ? <MemoryKindLabel kind={proposal.entry.kind} /> : null}</p>
          </div>
          {proposal.reviewOnly ? <p className="memory-hint">{m.reviewOnlyHint}</p> : null}
          {target && proposal.action === 'merge' ? <p className="memory-proposal-target">{m.mergeInto(target.title)}</p>
            : target && proposal.action !== 'create' && proposal.action !== 'link' ? <p className="memory-proposal-target">{m.forEntry(target.title)}</p> : null}
          <LinkSummary proposal={proposal} entries={entries} />
          {open ? <MemoryFields draft={open.draft} disabled={busy} onChange={draft => setEditing(previous => new Map(previous).set(proposal.proposalId, { ...open, draft }))} />
            : proposal.entry ? <>
              {proposal.action === 'merge' ? <span className="memory-merge-label">{m.mergedWording}</span> : null}
              <h4 className="memory-title">{proposal.entry.title}</h4>
              <MemoryBody entry={{ statement: proposal.entry.statement, rationale: proposal.entry.rationale ?? '', authorQuote: proposal.entry.authorQuote, rejectedOptions: proposal.entry.rejectedOptions ?? [] }} />
            </> : target && proposal.action !== 'link' ? <><h4 className="memory-title">{target.title}</h4><p className="memory-statement">{target.statement}</p></> : null}
          <MergeDuplicates proposal={proposal} entries={entries} />
          {target && proposal.entry && proposal.action !== 'create' ? <details className="memory-proposal-current"><summary>{m.currentEntry}</summary><h4 className="memory-title">{target.title}</h4><MemoryBody entry={target} /></details> : null}
          <blockquote className="memory-reason"><AgentIcon /><span className="memory-visually-hidden">{m.agentReason}</span><span>{proposal.reason}</span></blockquote>
          {proposal.needsRecheck ? <p className="memory-warning" role="status">{m.recheck}</p> : null}
          {rejecting?.proposalId === proposal.proposalId ? <div className="memory-reject">
            <Field label={m.rejectReason}>{id => <input id={id} value={rejecting.reason} maxLength={MEMORY_LIMITS.rejectReason} disabled={busy} autoFocus onChange={event => setRejecting({ ...rejecting, reason: event.target.value })} />}</Field>
            <div className="memory-card-actions">
              <button type="button" disabled={busy} onClick={() => setRejecting(null)}>{m.cancel}</button>
              <button type="button" disabled={busy} onClick={() => void reject(proposal, rejecting.reason)}>{m.rejectConfirm}</button>
            </div>
          </div> : <footer className="memory-card-actions">
            <button type="button" disabled={busy} onClick={() => setRejecting({ proposalId: proposal.proposalId, reason: '' })}>{m.reject}</button>
            {proposal.entry && !open ? <button type="button" disabled={busy} onClick={() => startEdit(proposal)}>{m.editProposal}</button> : null}
            {open ? <button type="button" disabled={busy} onClick={() => stopEdit(proposal)}>{m.cancelEdit}</button> : null}
            {/* Review-only proposals are accepted here, one at a time; others may be too, without touching the selection */}
            {proposal.reviewOnly || blocked(proposal) || open ? <button type="button" className={proposal.reviewOnly ? 'is-primary' : undefined} disabled={busy || blocked(proposal) || invalid(proposal)}
              title={blocked(proposal) ? m.recheck : undefined} onClick={() => void accept([proposal], 'single')}>{edited(proposal) ? m.acceptEditedOne : m.acceptOne}</button> : null}
          </footer>}
        </article>
      })}
    </div>)}
    <footer className="memory-bundle-actions">
      <button type="button" className="memory-quiet" disabled={busy || !bulk.length} onClick={() => setSelected(new Set(bulk.map(proposal => proposal.proposalId)))}>{m.selectAll}</button>
      <button type="button" className="memory-quiet" disabled={busy || !chosen.length} onClick={() => setSelected(new Set())}>{m.selectNone}</button>
      <button type="button" className="is-primary" disabled={busy || !chosen.length} aria-busy={busy} onClick={() => void accept(chosen, 'bulk')}>{m.acceptSelected(format.number(chosen.length))}</button>
    </footer>
    {unpin ? <PrefixFullNotice unpin={unpin} entries={entries} busy={busy} onUnpin={entry => void act(() => host.call('memory.setStatus', { requestId: crypto.randomUUID(), entryId: entry.entryId, expectedRevision: entry.revision, status: 'active' }))} /> : null}
    {notice ? <p role="status" className={notice.warn ? 'memory-warning' : 'memory-hint'}>{notice.text}</p> : null}
    {error ? <p role="alert">{describeError(error, locale)}</p> : null}
  </section>
}
