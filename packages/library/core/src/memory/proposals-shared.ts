import { memoryLinkKey } from '@vis/protocol'
import type { spaceSchema as s } from '@vis/storage'
import { subjectKey } from './digest'

type ProposalRow = Pick<typeof s.memoryProposals.$inferSelect, 'action' | 'targetEntryId' | 'payload'>

/**
 * What two proposals from different sessions collide on: the same target entry, or creates of the same kind with the
 * same non-empty set of subject anchors. Creates without subject anchors keep independent identities. A merge collides
 * on every participant; a link only with the same link, since linking leaves both entries' content alone.
 */
export function conflictKey(row: ProposalRow): string[] {
  const link = row.payload.link
  if (row.action === 'link' && row.targetEntryId && link) return [`link:${memoryLinkKey({ fromId: row.targetEntryId, ...link })}`]
  if (row.targetEntryId) return [`target:${row.targetEntryId}`, ...(row.payload.mergeEntryIds ?? []).map(source => `target:${source.entryId}`)]
  const entry = row.payload.entry
  const key = row.action === 'create' && entry ? subjectKey(entry.kind, entry.anchors) : ''
  return key ? [`subject:${key}`] : []
}

/** Proposals fold, supersede and conflict only within one lane: online proposals, or the proposals of one run. */
export const sameLane = (a: { runId: string | null }, b: { runId: string | null }) => a.runId === b.runId
