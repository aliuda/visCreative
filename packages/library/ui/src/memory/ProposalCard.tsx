import { MEMORY_LIMITS, type MemoryEntryView, type MemoryProposalView } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { forwardRef, useEffect, useState, type CSSProperties } from 'react'
import type { MemoryLibraryHost } from './host'
import { AgentIcon } from './icons'
import { MemoryBody, MemoryKindLabel } from './MemoryCard'
import { Field, MemoryFields } from './MemoryFields'
import { memoryMessages } from './messages'
import { memoryDraftOf, memoryDraftValid, memoryEditsOf, openedDigests, reviewedOf, type MemoryEdits } from './model'
import { LinkSummary, MergeDuplicates } from './ProposalDetails'

/** reviewed: the target and every merged duplicate as the author reviewed them, never the latest read at submit. */
export type ProposalDecision = { accept: true; edits?: MemoryEdits; reviewed: { entryId: string; contentDigest: string }[] } | { accept: false; rejectReason?: string }
/** refreshed: the target changed under the review, so the author has to look again before accepting. */
export type ProposalOutcome = 'done' | 'refreshed' | 'failed'

/** The proposing agent's hue for the dashed outline and badge; unknown kinds fall back to the dim text colour. */
export function agentHue(agentKind: string | undefined): CSSProperties {
  return { '--memory-agent': agentKind && /^[a-z0-9-]+$/.test(agentKind) ? `var(--vis-agent-${agentKind}, var(--vis-text-dim))` : 'var(--vis-text-dim)' } as CSSProperties
}

/**
 * One agent proposal. Nothing here takes effect until the author accepts; the card reads as a suggestion (dashed,
 * in the agent's hue) rather than as memory (solid, tungsten).
 */
export const ProposalCard = forwardRef<HTMLElement, {
  host: MemoryLibraryHost; proposal: MemoryProposalView; target?: MemoryEntryView | undefined; busy: boolean; highlighted: boolean; showTarget?: boolean
  /** Every listed entry, so a merge names its duplicates and a link both of its ends */
  entries: ReadonlyMap<string, MemoryEntryView>
  onDecide(decision: ProposalDecision): Promise<ProposalOutcome>
}>(function ProposalCard({ host, proposal, target, busy, highlighted, showTarget = true, entries, onDecide }, ref) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const session = host.memorySession?.(proposal.sessionId)
  const agent = session ? host.agentLabel?.(session.agentKind) ?? session.agentKind : m.actor_agent
  const content = proposal.entry
  const original = content ? memoryDraftOf(content) : null
  const [draft, setDraft] = useState(original)
  const [editing, setEditing] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  // The target and every merged duplicate as the author saw them when editing began. A draft written against one
  // version must not be accepted against a newer one, so the latest digests are never read at submit while editing.
  const [seen, setSeen] = useState<ReadonlyMap<string, string> | undefined>(undefined)
  const [resnap, setResnap] = useState(false)
  const shown = openedDigests(proposal, entries)
  const shownKey = [...shown].join(',')
  useEffect(() => {
    // After a refused accept the refreshed entries are what the author now reviews; take them once they have arrived
    if (resnap && [...shown].some(([id, digest]) => seen?.get(id) !== digest)) { setSeen(shown); setResnap(false) }
  }, [resnap, shownKey])
  const edits = original && draft && editing ? memoryEditsOf(original, draft) : {}
  const edited = Object.keys(edits).length > 0
  // After content drift the author must edit before accepting (the entity.proposalResolve rule)
  const blocked = proposal.needsRecheck && !edited
  const title = content?.title ?? target?.title ?? proposal.reason
  const decide = async (decision: ProposalDecision) => {
    const outcome = await onDecide(decision)
    if (outcome === 'done') { setEditing(false); setRejecting(false); setReason('') }
    else if (outcome === 'refreshed' && editing) setResnap(true)
  }
  const reviewed = reviewedOf(proposal, entries, editing ? seen : undefined)
  return <article ref={ref} tabIndex={-1} data-proposal-id={proposal.proposalId} style={agentHue(session?.agentKind)}
    className={`memory-proposal${highlighted ? ' is-highlighted' : ''}`} aria-label={m.proposalLabel(agent, title)}>
    <header className="memory-proposal-head">
      <span className="memory-agent-badge"><AgentIcon />{agent}</span>
      {session ? <span className="memory-session" title={m.sessionBadge(session.title)}>{session.title}</span> : null}
      <time className="memory-proposal-time" dateTime={new Date(proposal.createdAt).toISOString()} title={format.dateTime(proposal.createdAt)}>{format.relativeTime(Math.min(proposal.createdAt, Date.now()))}</time>
      {proposal.endorsements > 0 ? <span className="memory-endorsed" title={m.endorsements(format.number(proposal.endorsements + 1))} aria-label={m.endorsements(format.number(proposal.endorsements + 1))}>{format.number(proposal.endorsements + 1)}×</span> : null}
    </header>
    <p className="memory-proposal-action"><span className="memory-action">{m[`action_${proposal.action}`]}</span>{content ? <MemoryKindLabel kind={content.kind} /> : null}</p>
    {target && proposal.action === 'merge' ? <p className="memory-proposal-target">{m.mergeInto(target.title)}</p>
      : target && proposal.action !== 'create' && proposal.action !== 'link' ? <p className="memory-proposal-target">{m.forEntry(target.title)}</p> : null}
    <LinkSummary proposal={proposal} entries={entries} />
    {editing && draft ? <MemoryFields draft={draft} onChange={setDraft} disabled={busy} /> : proposal.action === 'link' ? null : content ? <>
      <h4 className="memory-title">{content.title}</h4>
      <MemoryBody entry={{ statement: content.statement, rationale: content.rationale ?? '', authorQuote: content.authorQuote, rejectedOptions: content.rejectedOptions ?? [] }} />
    </> : target ? <><h4 className="memory-title">{target.title}</h4><p className="memory-statement">{target.statement}</p></> : null}
    <MergeDuplicates proposal={proposal} entries={entries} />
    {showTarget && target && content && proposal.action !== 'create' ? <details className="memory-proposal-current">
      <summary>{m.currentEntry}</summary>
      <h4 className="memory-title">{target.title}</h4>
      <MemoryBody entry={target} />
    </details> : null}
    <blockquote className="memory-reason"><AgentIcon /><span className="memory-visually-hidden">{m.agentReason}</span><span>{proposal.reason}</span></blockquote>
    {proposal.needsRecheck ? <p className="memory-warning" role="status">{m.recheck}</p> : null}
    {rejecting ? <div className="memory-reject">
      <Field label={m.rejectReason}>{id => <input id={id} value={reason} maxLength={MEMORY_LIMITS.rejectReason} disabled={busy} onChange={event => setReason(event.target.value)} autoFocus />}</Field>
      <div className="memory-card-actions">
        <button type="button" disabled={busy} onClick={() => setRejecting(false)}>{m.cancel}</button>
        <button type="button" disabled={busy} onClick={() => void decide({ accept: false, ...(reason.trim() ? { rejectReason: reason.trim() } : {}) })}>{m.rejectConfirm}</button>
      </div>
    </div> : <footer className="memory-card-actions">
      <button type="button" disabled={busy} onClick={() => setRejecting(true)}>{m.reject}</button>
      {original && !editing ? <button type="button" disabled={busy} onClick={() => { setDraft(original); setEditing(true); setSeen(shown); setResnap(false) }}>{m.editProposal}</button> : null}
      {editing ? <button type="button" disabled={busy} onClick={() => { setEditing(false); setDraft(original) }}>{m.cancel}</button> : null}
      <button type="button" className="is-primary" disabled={busy || blocked || (editing && !!draft && !memoryDraftValid(draft))} title={blocked ? m.recheck : undefined}
        onClick={() => void decide({ accept: true, ...(edited ? { edits } : {}), reviewed })}>{edited ? m.acceptEdited : m.accept}</button>
    </footer>}
  </article>
})
