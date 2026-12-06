import { createHash } from 'node:crypto'
import type { MemoryAnchorInput, MemoryEntrySnapshot, MemoryProposalAction, MemoryEntryContent } from '@vis/protocol'

/** JSON with sorted keys, so digests do not depend on field order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Digest of what an entry says: kind, text, options, tags and what each anchor pins. Status, lock, supersession and
 * frozen labels are left out, so a Tier A demotion or a lock never invalidates what the author reviewed.
 */
export function memoryContentDigest(snapshot: Pick<MemoryEntrySnapshot, 'kind' | 'title' | 'statement' | 'rationale' | 'authorQuote' | 'rejectedOptions' | 'scopeTags' | 'anchors'>): string {
  return sha256(canonicalJson({
    kind: snapshot.kind, title: snapshot.title, statement: snapshot.statement, rationale: snapshot.rationale, authorQuote: snapshot.authorQuote,
    rejectedOptions: snapshot.rejectedOptions, scopeTags: snapshot.scopeTags,
    anchors: snapshot.anchors.map(anchor => ({ role: anchor.role, optionIndex: anchor.optionIndex, targetKind: anchor.targetKind, targetId: anchor.targetId, pinnedRevision: anchor.pinnedRevision, quote: anchor.quote })),
  }))
}

const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * The identity of a subject: kind plus the sorted set of subject anchors; empty when the entry has none. A quote
 * anchor counts with its exact passage and context and a slot anchor with its pinned revision, so decisions about two
 * passages of one manuscript, or two versions of one slot, stay apart instead of replacing each other.
 */
export function subjectKey(kind: string, anchors: readonly Pick<MemoryAnchorInput, 'role' | 'targetKind' | 'targetId' | 'revision' | 'quote'>[]): string {
  const subjects = anchors.filter(anchor => (anchor.role ?? 'subject') === 'subject').map(anchor => {
    const base = `${anchor.targetKind}:${anchor.targetId}`
    // Exact text, as quoteMatches resolves it: EVE WAITS. and Eve waits. are different passages
    if (anchor.quote) return `${base}#${sha256(canonicalJson({ find: anchor.quote.find, before: anchor.quote.before ?? null, after: anchor.quote.after ?? null })).slice(0, 16)}`
    return anchor.revision !== undefined ? `${base}@${anchor.revision}` : base
  })
  return subjects.length ? `${kind}|${[...new Set(subjects)].sort().join(',')}` : ''
}

/** sha256 of action, target, normalized content and sorted anchors: identical proposals fold, anything else stays apart. */
export function proposalFingerprint(input: {
  action: MemoryProposalAction; targetEntryId?: string | undefined; entry?: MemoryEntryContent | undefined
  mergeEntryIds?: readonly { entryId: string }[] | undefined; link?: { toId: string; relation: string } | undefined
}): string {
  const entry = input.entry
  return sha256(canonicalJson({
    action: input.action,
    target: input.targetEntryId ?? null,
    // Phase 2 participants; absent keys keep Phase 1 fingerprints unchanged
    merge: input.mergeEntryIds ? input.mergeEntryIds.map(source => source.entryId).sort() : undefined,
    link: input.link ? { toId: input.link.toId, relation: input.link.relation } : undefined,
    entry: entry ? {
      kind: entry.kind, title: normalize(entry.title), statement: normalize(entry.statement), rationale: normalize(entry.rationale),
      authorQuote: entry.authorQuote ?? null,
      rejectedOptions: entry.rejectedOptions.map(option => ({ label: normalize(option.label), reason: normalize(option.reason) })),
      scopeTags: [...new Set(entry.scopeTags.map(normalize))].sort(),
      anchors: entry.anchors.map(anchor => canonicalJson({ role: anchor.role, optionIndex: anchor.optionIndex ?? null, targetKind: anchor.targetKind, targetId: anchor.targetId, revision: anchor.revision ?? null, quote: anchor.quote ?? null })).sort(),
    } : null,
  }))
}
