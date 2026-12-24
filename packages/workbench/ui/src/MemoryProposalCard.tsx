import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { MemoryProposalView, TranscriptItem } from '@vis/protocol'
import { useState } from 'react'
import { memoryProposalMessages } from './messages'
import { groupTranscript } from './toolGroups'

export type MemoryProposalHost = {
  open(proposalId: string): void
  /** The live suggestion; undefined while loading and once it is older than the host's list */
  proposal(proposalId: string): MemoryProposalView | undefined
  resolve(proposalId: string, accept: boolean): Promise<void>
}
export type MemoryReceipt = { proposalIds: string[] }

const NAMES = ['memory.propose', 'vis.memory_propose', 'mcp__vis__memory_propose']

/** Only successful memory.propose receipts make a card; its text and state are read live, never from the transcript. */
export function memoryProposalResults(items: TranscriptItem[]): Map<string, MemoryReceipt> {
  const results = new Map<string, MemoryReceipt>()
  for (const group of groupTranscript(items)) {
    if (group.kind === 'item') continue
    for (const pair of group.calls) {
      const name = (pair.call?.payload as { name?: string } | undefined)?.name
      if (!name || !NAMES.includes(name)) continue
      const payload = pair.result?.payload as { text?: unknown; isError?: boolean } | undefined
      if (!pair.result || payload?.isError || typeof payload?.text !== 'string') continue
      try {
        const parsed = JSON.parse(payload.text) as { proposals?: { proposalId?: unknown }[] }
        const proposalIds = (parsed.proposals ?? []).map(item => item.proposalId).filter((id): id is string => typeof id === 'string')
        if (proposalIds.length) results.set(pair.result.itemId, { proposalIds })
      } catch { /* A receipt that is not JSON names no proposal. */ }
    }
  }
  return results
}

const isOpen = (proposal: MemoryProposalView) => proposal.status === 'pending' || proposal.status === 'conflict'

/**
 * Whether the card itself can decide. It shows a new entry in full; a change to an existing entry has to be compared
 * with that entry first, and a conflict with its rivals, which only the Memory tab can do.
 */
export function decidableInChat(proposal: MemoryProposalView): boolean {
  return proposal.status === 'pending' && proposal.action === 'create' && !!proposal.entry && !proposal.needsRecheck && !proposal.reviewOnly
}

const MemoryIcon = () => <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 2.5h8v11L8 10.8 4 13.5Z" /></svg>

/** An Agent's memory suggestion at the end of its turn: decide here, or open the Memory tab to edit. It never blocks the turn. */
export function MemoryProposalCard({ receipt, host }: { receipt: MemoryReceipt; host?: MemoryProposalHost | undefined }) {
  const m = useMessages(memoryProposalMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const known = receipt.proposalIds.flatMap(id => { const proposal = host?.proposal(id); return proposal ? [proposal] : [] })
  const waiting = known.filter(isOpen)
  const single = receipt.proposalIds.length === 1 ? known[0] : undefined
  const review = (proposalId: string) => host ? <button type="button" aria-label={m.reviewLabel} disabled={busy} onClick={() => host.open(proposalId)}>{m.review}</button> : null

  // Several at once come from an Organize memory run, reviewed as one bundle; a suggestion not listed has no text to show
  if (!single) return <div className={`vis-memory-proposal${waiting.length ? ' is-open' : ''}`}>
    <p className="vis-memory-proposal-line"><MemoryIcon /><span>{m.suggested(format.number(receipt.proposalIds.length))}{waiting.length ? ` · ${m.waitingCount(format.number(waiting.length))}` : ''}</span>
      {waiting[0] ? review(waiting[0].proposalId) : null}</p>
  </div>

  const title = single.entry?.title
  if (!isOpen(single)) return <div className="vis-memory-proposal">
    <p className="vis-memory-proposal-line" role="status"><MemoryIcon /><span>{m.status(single.status as Exclude<MemoryProposalView['status'], 'pending' | 'conflict'>)}{title ? ` · ${title}` : ''}</span></p>
  </div>

  const decide = async (accept: boolean) => {
    setBusy(true)
    setError(null)
    try { await host!.resolve(single.proposalId, accept) } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  const decidable = decidableInChat(single)
  return <article className="vis-memory-proposal is-open" aria-label={m.cardLabel(title ?? m.action(single.action))}>
    <header>
      <MemoryIcon /><strong>{m.heading}</strong>
      <time dateTime={new Date(single.createdAt).toISOString()} title={format.dateTime(single.createdAt)}>{format.relativeTime(Math.min(single.createdAt, Date.now()))}</time>
    </header>
    <p className="vis-memory-proposal-kind">{m.action(single.action)}{single.entry ? ` · ${m.kind(single.entry.kind)}` : ''}</p>
    {title ? <h4>{title}</h4> : null}
    <p className="vis-memory-proposal-text">{single.entry?.statement ?? single.reason}</p>
    <footer>
      <span>{single.status === 'conflict' ? m.conflict : decidable ? m.waiting : m.compareFirst}</span>
      {review(single.proposalId)}
      {decidable && host ? <>
        <button type="button" disabled={busy} onClick={() => void decide(false)}>{m.reject}</button>
        <button type="button" className="is-primary" disabled={busy} onClick={() => void decide(true)}>{m.accept}</button>
      </> : null}
    </footer>
    {error ? <p className="vis-memory-proposal-error" role="alert">{describeError(error, locale)}</p> : null}
  </article>
}
