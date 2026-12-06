import type { MemoryEntryView, MemoryProposalView } from '@vis/protocol'
import { useMessages } from '@vis/ui-kit'
import { memoryMessages } from './messages'

/** A merge's duplicates: each is closed as superseded by the target when the author accepts. */
export function MergeDuplicates({ proposal, entries }: { proposal: MemoryProposalView; entries: ReadonlyMap<string, MemoryEntryView> }) {
  const m = useMessages(memoryMessages)
  if (proposal.action !== 'merge' || !proposal.mergeEntryIds?.length) return null
  return <div className="memory-merge">
    <span>{m.mergeDuplicates}</span>
    <ul>{proposal.mergeEntryIds.map(source => {
      const entry = entries.get(source.entryId)
      return <li key={source.entryId}>{entry ? entry.title : m.unknownEntry}{entry?.locked ? <em>{m.locked}</em> : null}</li>
    })}</ul>
  </div>
}

/** A link proposal in words: both endpoints by title and the relation between them, never the stored enum. */
export function LinkSummary({ proposal, entries }: { proposal: MemoryProposalView; entries: ReadonlyMap<string, MemoryEntryView> }) {
  const m = useMessages(memoryMessages)
  if (proposal.action !== 'link' || !proposal.link) return null
  const from = proposal.targetEntryId ? entries.get(proposal.targetEntryId)?.title : undefined
  const to = entries.get(proposal.link.toId)?.title
  return <p className="memory-link-summary">{m[`linkProposal_${proposal.link.relation}`](from ?? m.unknownEntry, to ?? m.unknownEntry)}</p>
}
