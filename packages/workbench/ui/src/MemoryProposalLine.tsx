import { useFormat, useMessages } from '@vis/ui-kit'
import type { TranscriptItem } from '@vis/protocol'
import { memoryProposalMessages } from './messages'
import { groupTranscript } from './toolGroups'

export type MemoryProposalHost = { open(proposalId: string): void }
export type MemoryReceipt = { proposalIds: string[] }

const NAMES = ['memory.propose', 'vis.memory_propose', 'mcp__vis__memory_propose']

/** Only successful memory.propose receipts make a line; what happens next is read from the Memory tab, not the transcript. */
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

/** One line in the transcript; it never opens a dialog or blocks the turn. */
export function MemoryProposalLine({ receipt, host }: { receipt: MemoryReceipt; host?: MemoryProposalHost | undefined }) {
  const m = useMessages(memoryProposalMessages)
  const format = useFormat()
  return <p className="vis-memory-proposal-line">
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 2.5h8v11L8 10.8 4 13.5Z" /></svg>
    <span>{m.suggested(format.number(receipt.proposalIds.length))}</span>
    {host ? <button type="button" aria-label={m.reviewLabel} onClick={() => host.open(receipt.proposalIds[0]!)}>{m.review}</button> : null}
  </p>
}
