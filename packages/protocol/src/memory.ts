import { z } from 'zod'
import { Id, RequestId, Revision } from './common'

// RFC 0057 Phase 1: project memory. Typed, versioned, anchored entries that only the author makes effective; agents
// only propose. Budgets, expiry and secret refusal are mechanism; nothing here ranks or rewrites what an entry says.

export const MEMORY_LIMITS = {
  title: 80, statement: 2000, rationale: 2000, quote: 1000, rejectedOptions: 8, optionLabel: 120, optionReason: 300,
  scopeTags: 8, scopeTag: 40, anchors: 16, reason: 300, rejectReason: 300, quoteFind: 500, quoteContext: 200,
  frozenLabel: 200, frozenDescription: 500, queryText: 200,
  // Pull is bounded: at most 20 results and 16 KiB of serialized entries
  queryResults: 20, queryBytes: 16 * 1024, listPage: 200, proposalList: 200, proposalsPerCall: 30,
  // Online proposals: one per turn; pending and conflict proposals share a cap and expire
  proposalsPerTurn: 1, openProposals: 50, proposalTtlMs: 14 * 24 * 60 * 60 * 1000,
  // Phase 2: a merge folds at most this many duplicates into its target; an Organize memory run proposes at most 30
  mergeSources: 4, runProposals: 30, reviewed: 64, runList: 50, runAccept: 30,
} as const

/**
 * Phase 2 Organize memory runs. The input allowance is consumed across every history read of the run's own turn;
 * the turn limit and the token cap bound the turn itself.
 */
export const MEMORY_RUN_LIMITS = {
  maxItems: 200, maxChars: 60_000, turnMs: 10 * 60 * 1000,
  // Milestone trigger: at most one automatic run per project per day
  autoPerDayMs: 24 * 60 * 60 * 1000,
} as const

/** Phase 2 history search bounds (RFC 0057 History search). */
export const HISTORY_LIMITS = {
  query: 200, hits: 20, snippet: 300, bytes: 16 * 1024,
  // Queries shorter than the trigram width fall back to a bounded scan of the newest visible rows
  trigram: 3, fallbackRows: 5000,
} as const

/** Token budgets of the stable prefix and the task slice, measured with estimateTokens. */
export const MEMORY_BUDGET = {
  // Tier A demotes pinned entries least recently referenced first while the memory lines exceed this
  prefixSoft: 1200,
  // No author action may let the worst-case block exceed this; the product never truncates the prefix
  prefixHard: 1500,
  // Fixed share of the hard cap for the block's tags, header, section labels, the withdrawal line and the confirmation
  // line (about 270 tokens at most), so worst-case memory lines can use up to 1,200
  prefixReserve: 300,
  slice: 800,
  // The withdrawal line names at most this many ids, then counts the rest; the block replaces every earlier one anyway
  withdrawnListed: 8,
  // Tier A demotion at a boundary: not referenced in the last 40 project turns and through the last 3 work items done
  demoteAfterTurns: 40,
  demoteAfterDone: 3,
} as const

// CJK ideographs, kana, Hangul, CJK punctuation and fullwidth forms each count as one token.
const CJK = /[⺀-⿿　-〿぀-ヿ㄀-ㇿ㐀-䶿一-鿿ꥠ-꥿가-퟿豈-﫿︰-﹏＀-￯\u{20000}-\u{3FFFF}]/u

/**
 * The single token estimator for memory budgets: one per CJK code point plus a third of every other code point,
 * rounded up. Conservative for Chinese and dependency-free; recalibrate here only.
 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let rest = 0
  for (const char of text) {
    if (CJK.test(char)) cjk++
    else rest++
  }
  return cjk + Math.ceil(rest / 3)
}

export const MemoryKind = z.enum(['do_not', 'decision_log', 'visual_directive', 'continuity_fact', 'world_rule', 'production_note'])
export type MemoryKind = z.infer<typeof MemoryKind>
export const MemoryStatus = z.enum(['active', 'pinned', 'cold', 'superseded', 'archived'])
export type MemoryStatus = z.infer<typeof MemoryStatus>
export const MemoryStaleReason = z.enum(['anchor_changed', 'anchor_gone'])
export type MemoryStaleReason = z.infer<typeof MemoryStaleReason>
export const MemoryOrigin = z.enum(['author', 'proposal', 'organize'])
export const MemoryAnchorRole = z.enum(['subject', 'reference', 'rejected'])
export type MemoryAnchorRole = z.infer<typeof MemoryAnchorRole>
export const MemoryAnchorTarget = z.enum(['entity', 'node', 'slot', 'asset_version', 'quote'])
export type MemoryAnchorTarget = z.infer<typeof MemoryAnchorTarget>
export const MemoryAnchorStale = z.enum(['changed', 'gone', 'ambiguous'])
export type MemoryAnchorStale = z.infer<typeof MemoryAnchorStale>

export const RejectedOption = z.strictObject({
  label: z.string().trim().min(1).max(MEMORY_LIMITS.optionLabel),
  reason: z.string().trim().min(1).max(MEMORY_LIMITS.optionReason),
})
export type RejectedOption = z.infer<typeof RejectedOption>

export const MemoryQuote = z.strictObject({
  find: z.string().min(1).max(MEMORY_LIMITS.quoteFind),
  before: z.string().max(MEMORY_LIMITS.quoteContext).optional(),
  after: z.string().max(MEMORY_LIMITS.quoteContext).optional(),
})
export type MemoryQuote = z.infer<typeof MemoryQuote>

/** A label kept with each anchor so a stale or missing target still reads sensibly. */
export const AnchorFrozen = z.strictObject({
  label: z.string().max(MEMORY_LIMITS.frozenLabel),
  kind: z.string().max(40).optional(),
  name: z.string().max(MEMORY_LIMITS.frozenLabel).optional(),
  description: z.string().max(MEMORY_LIMITS.frozenDescription).optional(),
  coverAssetVersionId: Id.optional(),
  title: z.string().max(MEMORY_LIMITS.frozenLabel).optional(),
})
export type AnchorFrozen = z.infer<typeof AnchorFrozen>

/** Where an agent-proposed quote came from: an author-typed session message or an author-sent work message. */
export const MemoryQuoteSource = z.strictObject({ source: z.enum(['message', 'work_message']), id: Id })
export type MemoryQuoteSource = z.infer<typeof MemoryQuoteSource>

export const MemoryAnchorInput = z.strictObject({
  role: MemoryAnchorRole.default('subject'),
  // rejected_options[optionIndex] for role rejected
  optionIndex: z.int().min(0).max(MEMORY_LIMITS.rejectedOptions - 1).optional(),
  targetKind: MemoryAnchorTarget,
  // entity, node, slot (also for quote) or asset version id
  targetId: Id,
  // slot only: the version this anchor pins; defaults to the slot's current revision
  revision: z.int().positive().optional(),
  // quote only: matched in the slot's current text (a unique exact match or nothing)
  quote: MemoryQuote.optional(),
}).superRefine((anchor, ctx) => {
  if ((anchor.targetKind === 'quote') !== (anchor.quote !== undefined)) ctx.addIssue({ code: 'custom', message: 'quote is required for, and only for, quote anchors' })
  if ((anchor.role === 'rejected') !== (anchor.optionIndex !== undefined)) ctx.addIssue({ code: 'custom', message: 'optionIndex is required for, and only for, rejected anchors' })
  if (anchor.revision !== undefined && anchor.targetKind !== 'slot') ctx.addIssue({ code: 'custom', message: 'revision is only allowed on slot anchors' })
})
export type MemoryAnchorInput = z.input<typeof MemoryAnchorInput>

const Title = z.string().trim().min(1).max(MEMORY_LIMITS.title).refine(value => !/[\r\n]/.test(value), 'title is one line')
const ScopeTag = z.string().trim().min(1).max(MEMORY_LIMITS.scopeTag)

export const MemoryEntryFields = z.strictObject({
  kind: MemoryKind,
  title: Title,
  statement: z.string().trim().min(1).max(MEMORY_LIMITS.statement),
  rationale: z.string().max(MEMORY_LIMITS.rationale).default(''),
  // The author's exact words
  authorQuote: z.string().min(1).max(MEMORY_LIMITS.quote).optional(),
  // decision_log only
  rejectedOptions: z.array(RejectedOption).max(MEMORY_LIMITS.rejectedOptions).default([]),
  scopeTags: z.array(ScopeTag).max(MEMORY_LIMITS.scopeTags).default([]),
  anchors: z.array(MemoryAnchorInput).max(MEMORY_LIMITS.anchors).default([]),
})

function checkEntry(entry: { kind: MemoryKind; rejectedOptions: RejectedOption[]; anchors: { role: MemoryAnchorRole; optionIndex?: number | undefined }[] }, ctx: z.RefinementCtx) {
  if (entry.kind !== 'decision_log' && entry.rejectedOptions.length) ctx.addIssue({ code: 'custom', message: 'rejectedOptions belong to decision_log entries' })
  for (const anchor of entry.anchors) {
    if (anchor.role === 'rejected' && (anchor.optionIndex ?? 0) >= entry.rejectedOptions.length) ctx.addIssue({ code: 'custom', message: 'a rejected anchor must point at an existing rejected option' })
  }
}

export const MemoryEntryInput = MemoryEntryFields.superRefine(checkEntry)
export type MemoryEntryInput = z.input<typeof MemoryEntryInput>
export type MemoryEntryContent = z.output<typeof MemoryEntryInput>
/** Edits replace whole fields; anchors, when given, replace the anchor list; authorQuote null removes the quote. */
// Spelled out rather than MemoryEntryFields.partial(): zod keeps .default() inside .partial(), so an omitted field would arrive as '' or [] and erase stored data
export const MemoryEntryEdits = z.strictObject({
  kind: MemoryKind.optional(),
  title: Title.optional(),
  statement: z.string().trim().min(1).max(MEMORY_LIMITS.statement).optional(),
  rationale: z.string().max(MEMORY_LIMITS.rationale).optional(),
  authorQuote: z.string().min(1).max(MEMORY_LIMITS.quote).nullable().optional(),
  rejectedOptions: z.array(RejectedOption).max(MEMORY_LIMITS.rejectedOptions).optional(),
  scopeTags: z.array(ScopeTag).max(MEMORY_LIMITS.scopeTags).optional(),
  anchors: z.array(MemoryAnchorInput).max(MEMORY_LIMITS.anchors).optional(),
})
export type MemoryEntryEdits = z.input<typeof MemoryEntryEdits>
/** Merge edits over stored content before parsing it again; a null quote is dropped rather than kept. */
export function applyMemoryEdits<T extends object>(base: T, edits: MemoryEntryEdits): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [key, value] of Object.entries(edits)) if (value !== undefined) merged[key] = value
  if (edits.authorQuote === null) delete merged.authorQuote
  return merged
}
/** Validate an entry merged from edits; exported so the service and import share one check. */
export function parseMemoryEntry(value: unknown): MemoryEntryContent {
  return MemoryEntryInput.parse(value)
}

// -- Stored documents ----------------------------------------------------

export const MemoryAnchorSnapshot = z.strictObject({
  role: MemoryAnchorRole,
  optionIndex: z.int().min(0).max(MEMORY_LIMITS.rejectedOptions - 1).nullable(),
  targetKind: MemoryAnchorTarget,
  targetId: Id,
  pinnedRevision: z.int().positive().nullable(),
  quote: MemoryQuote.nullable(),
  frozen: AnchorFrozen,
})
export type MemoryAnchorSnapshot = z.infer<typeof MemoryAnchorSnapshot>

/** One memory revision: content, status, lock and anchors. No local fields and no derived health. */
export const MemoryEntrySnapshot = z.strictObject({
  kind: MemoryKind,
  title: z.string().max(MEMORY_LIMITS.title),
  statement: z.string().max(MEMORY_LIMITS.statement),
  rationale: z.string().max(MEMORY_LIMITS.rationale),
  authorQuote: z.string().max(MEMORY_LIMITS.quote).nullable(),
  rejectedOptions: z.array(RejectedOption).max(MEMORY_LIMITS.rejectedOptions),
  scopeTags: z.array(z.string().max(MEMORY_LIMITS.scopeTag)).max(MEMORY_LIMITS.scopeTags),
  status: MemoryStatus,
  locked: z.boolean(),
  supersededBy: Id.nullable(),
  anchors: z.array(MemoryAnchorSnapshot).max(MEMORY_LIMITS.anchors),
})
export type MemoryEntrySnapshot = z.infer<typeof MemoryEntrySnapshot>

// Phase 2 adds merge (fold duplicates into a target) and link (a typed relation between two entries)
export const MemoryProposalAction = z.enum(['create', 'update', 'supersede', 'demote', 'archive', 'merge', 'link'])
export type MemoryProposalAction = z.infer<typeof MemoryProposalAction>
export const MemoryProposalStatus = z.enum(['pending', 'conflict', 'accepted', 'rejected', 'superseded', 'expired', 'withdrawn'])
export type MemoryProposalStatus = z.infer<typeof MemoryProposalStatus>

/** Bundle groups of an Organize memory run: transcript audit, repeated rejections, prefix hygiene, merges and repairs. */
export const MemoryProposalGroup = z.enum(['audit', 'repeat_rejection', 'prefix_hygiene', 'merge_repair'])
export type MemoryProposalGroup = z.infer<typeof MemoryProposalGroup>

export const MemoryLinkRelation = z.enum(['depends_on', 'constrains', 'refines', 'conflicts_with'])
export type MemoryLinkRelation = z.infer<typeof MemoryLinkRelation>
/** One typed relation between two entries; also the stored before/after of a link in a run change. */
export const MemoryLinkRow = z.strictObject({ fromId: Id, toId: Id, relation: MemoryLinkRelation, createdAt: z.int() })
export type MemoryLinkRow = z.infer<typeof MemoryLinkRow>
export const MemoryLinkView = MemoryLinkRow
export type MemoryLinkView = MemoryLinkRow
/** The key a link change is recorded under in memory_run_changes. */
export function memoryLinkKey(link: Pick<MemoryLinkRow, 'fromId' | 'toId' | 'relation'>): string {
  return `${link.fromId}>${link.toId}:${link.relation}`
}

/** A merge participant: an entry folded into the target, at the revision the proposer read. */
export const MemoryMergeSource = z.strictObject({ entryId: Id, baseRevision: Revision })
export type MemoryMergeSource = z.infer<typeof MemoryMergeSource>
export const MemoryLinkTarget = z.strictObject({ toId: Id, relation: MemoryLinkRelation })

/** What a proposal would write; stored as given by the agent and shown to the author before anything takes effect. */
export const MemoryProposalPayload = z.strictObject({
  entry: MemoryEntryInput.optional(),
  authorQuoteSource: MemoryQuoteSource.optional(),
  // merge: the duplicates folded into targetEntryId
  mergeEntryIds: z.array(MemoryMergeSource).min(1).max(MEMORY_LIMITS.mergeSources).optional(),
  // link: targetEntryId is the link's from side
  link: MemoryLinkTarget.optional(),
})
export type MemoryProposalPayload = z.output<typeof MemoryProposalPayload>

/** What an Organize memory run may read: the whole project, one work item, or everything since the last accepted run. */
export const MemoryRunScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.literal('work_item'), workItemId: Id }),
  z.strictObject({ kind: z.literal('since_last_run') }),
])
export type MemoryRunScope = z.infer<typeof MemoryRunScope>

/** The author's per-run allowance; tokenCap applies only where the adapter reports token usage. */
export const MemoryRunBudgetInput = z.strictObject({
  maxItems: z.int().min(1).max(MEMORY_RUN_LIMITS.maxItems).default(MEMORY_RUN_LIMITS.maxItems),
  maxChars: z.int().min(1).max(MEMORY_RUN_LIMITS.maxChars).default(MEMORY_RUN_LIMITS.maxChars),
  tokenCap: z.int().positive().max(10_000_000).optional(),
})
export type MemoryRunBudgetInput = z.input<typeof MemoryRunBudgetInput>
/** Stored with the run: the allowance plus what its reads have consumed so far. */
export const MemoryRunBudget = z.strictObject({
  maxItems: z.int().min(1).max(MEMORY_RUN_LIMITS.maxItems),
  maxChars: z.int().min(1).max(MEMORY_RUN_LIMITS.maxChars),
  tokenCap: z.int().positive().optional(),
  turnMs: z.int().positive().max(MEMORY_RUN_LIMITS.turnMs),
  usedItems: z.int().nonnegative(),
  usedChars: z.int().nonnegative(),
})
export type MemoryRunBudget = z.infer<typeof MemoryRunBudget>

/**
 * The opt-in milestone trigger. Off is null. Enabling names the agent and model it runs with and a per-run budget;
 * at least one of everyDone and everyAccepted is required.
 */
export const MemoryAutoOrganizeInput = z.strictObject({
  agentKind: z.string().min(1).max(64),
  model: z.string().trim().min(1).max(200),
  everyDone: z.int().min(1).max(100).optional(),
  everyAccepted: z.int().min(1).max(500).optional(),
  budget: z.strictObject({
    maxItems: z.int().min(1).max(MEMORY_RUN_LIMITS.maxItems),
    maxChars: z.int().min(1).max(MEMORY_RUN_LIMITS.maxChars),
    tokenCap: z.int().positive().max(10_000_000).optional(),
  }),
  // Power-user option: duplicate merges of production_note entries apply without review, and still revert with the run
  autoMergeProductionNotes: z.boolean().default(false),
}).refine(input => input.everyDone !== undefined || input.everyAccepted !== undefined, 'everyDone or everyAccepted is required')
export type MemoryAutoOrganizeInput = z.input<typeof MemoryAutoOrganizeInput>
/** Stored form: the author's settings plus the counters the next milestone is measured from. */
export type MemoryAutoOrganize = z.output<typeof MemoryAutoOrganizeInput> & { since: { done: number; accepted: number; at: number }; lastRunAt?: number }

/** Local per-session delivery state kept in memory_telemetry (subject session). */
export type MemoryTelemetryDetail = { digest: string; entryIds: string[] }

// -- Views -----------------------------------------------------------------

export const MemoryAnchorView = MemoryAnchorSnapshot.extend({
  ordinal: z.int().nonnegative(),
  staleReason: MemoryAnchorStale.optional(),
})
export type MemoryAnchorView = z.infer<typeof MemoryAnchorView>

export const MemoryEntryView = z.object({
  entryId: Id,
  kind: MemoryKind,
  title: z.string(),
  statement: z.string(),
  rationale: z.string(),
  authorQuote: z.string().optional(),
  // UI only: the local message the quote was verified against
  authorQuoteSource: MemoryQuoteSource.optional(),
  rejectedOptions: z.array(RejectedOption),
  scopeTags: z.array(z.string()),
  status: MemoryStatus,
  staleReason: MemoryStaleReason.optional(),
  locked: z.boolean(),
  supersededBy: Id.optional(),
  origin: MemoryOrigin,
  // Agent kind of an accepted proposal
  proposedBy: z.string().optional(),
  revision: Revision,
  createdAt: z.int(),
  updatedAt: z.int(),
  anchors: z.array(MemoryAnchorView),
  // sha256 of the content fields; proposalResolve takes it back in reviewed
  contentDigest: z.string(),
  // UI only (Phase 3): the series memory revision this entry is a pinned copy of. latestSeriesRevision is present when
  // the series could be read; a larger value than seriesRevision means a newer series revision waits, untouched
  series: z.object({
    seriesMemoryId: Id,
    seriesRevision: Revision,
    seriesBaseRevision: Revision,
    latestSeriesRevision: Revision.optional(),
    // The copy's content differs from the revision it was pinned at
    modifiedLocally: z.boolean(),
  }).optional(),
})
export type MemoryEntryView = z.infer<typeof MemoryEntryView>

/** One immutable series memory revision: portable content only, never anchors, provenance or local fields. */
export const SeriesMemoryRevisionView = z.object({
  revision: Revision,
  kind: MemoryKind,
  title: z.string(),
  statement: z.string(),
  rationale: z.string(),
  authorQuote: z.string().optional(),
  rejectedOptions: z.array(RejectedOption),
  scopeTags: z.array(z.string()),
  publishedAt: z.int(),
  // Project the revision was published from; may have been deleted since
  publishedFromSpaceId: Id.optional(),
})
export type SeriesMemoryRevisionView = z.infer<typeof SeriesMemoryRevisionView>

export const SeriesMemoryView = z.object({
  seriesMemoryId: Id,
  kind: MemoryKind,
  latest: SeriesMemoryRevisionView,
  // The calling project's open entry linked to this series memory, if any, and the revision it is pinned to
  linkedEntryId: Id.optional(),
  linkedRevision: Revision.optional(),
})
export type SeriesMemoryView = z.infer<typeof SeriesMemoryView>

export const MemoryRevisionView = z.object({
  revision: Revision,
  snapshot: MemoryEntrySnapshot,
  actorKind: z.enum(['user', 'agent', 'system']),
  createdAt: z.int(),
})
export type MemoryRevisionView = z.infer<typeof MemoryRevisionView>

export const MemoryProposalView = z.object({
  proposalId: Id,
  sessionId: Id,
  turnId: Id.optional(),
  action: MemoryProposalAction,
  targetEntryId: Id.optional(),
  baseRevision: Revision.optional(),
  entry: MemoryEntryInput.optional(),
  authorQuoteSource: MemoryQuoteSource.optional(),
  reason: z.string(),
  status: MemoryProposalStatus,
  // Sessions that proposed exactly the same change; the card shows the count
  endorsements: z.int().nonnegative(),
  // The target's content changed after baseRevision; accepting then needs author edits
  needsRecheck: z.boolean(),
  // UI only: the other proposals this one conflicts with
  conflictsWith: z.array(Id).optional(),
  // Phase 2: the Organize memory run and bundle group this proposal belongs to
  runId: Id.optional(),
  group: MemoryProposalGroup.optional(),
  mergeEntryIds: z.array(MemoryMergeSource).optional(),
  link: MemoryLinkTarget.optional(),
  // Touches a do_not or locked entry: never preselected, never in accept-all, never auto-applied
  reviewOnly: z.boolean().optional(),
  resolvedEntryId: Id.optional(),
  rejectReason: z.string().optional(),
  createdAt: z.int(),
  resolvedAt: z.int().optional(),
})
export type MemoryProposalView = z.infer<typeof MemoryProposalView>

export const MemoryStateView = z.object({
  // Agents see entries only once the author has confirmed this project's memory
  confirmed: z.boolean(),
  entries: z.int().nonnegative(),
  pendingProposals: z.int().nonnegative(),
  conflicts: z.int().nonnegative(),
  stale: z.int().nonnegative(),
  // Worst-case estimate of the always-loaded block against its budgets; reserve is the fixed share for tags and labels
  // Phase 3: habits is the share of tokens the author's enabled Working habits take (zero without any); memory lines are
  // tokens - reserve - habits
  // habits is what the enabled Working habits would cost; habitsOmitted says turns carry a notice instead (no room left
  // under the hard cap), and then tokens leaves the habits out, as the rendered block does
  prefix: z.object({ tokens: z.int().nonnegative(), soft: z.int().positive(), hard: z.int().positive(), reserve: z.int().nonnegative(), habits: z.int().nonnegative().optional(), habitsOmitted: z.boolean().optional() }),
  // UI only: entries Tier A moved to on demand that nobody has changed since, newest first; the tab offers Undo
  demoted: z.array(Id),
  // UI only (Phase 2): the Organize memory session, the milestone trigger and the run still open for proposals
  organizer: z.object({
    sessionId: Id.nullable(),
    autoOrganize: MemoryAutoOrganizeInput.nullable(),
    activeRunId: Id.optional(),
  }).optional(),
})
export type MemoryStateView = z.infer<typeof MemoryStateView>

export const MemoryRunView = z.object({
  runId: Id,
  sessionId: Id,
  trigger: z.enum(['manual', 'milestone']),
  scope: MemoryRunScope,
  turnId: Id.optional(),
  budget: MemoryRunBudget,
  startedAt: z.int(),
  acceptedAt: z.int().optional(),
  revertedAt: z.int().optional(),
  // Every proposal of the run, newest first; the tab groups them by group
  proposals: z.array(MemoryProposalView),
  // Accepted proposals recorded as change groups, which revert as units
  changeGroups: z.int().nonnegative(),
})
export type MemoryRunView = z.infer<typeof MemoryRunView>

/** One history search hit. quoteSource is present only on an eligible author-typed body. */
export const HistoryHit = z.object({
  source: z.enum(['transcript', 'work_message', 'proposal']),
  // transcript: `${sessionId}/${itemId}`; work_message: message id; proposal: `${proposalId}:reason` or `:reject`
  id: z.string().max(200),
  kind: z.string().max(40),
  sessionId: Id.optional(),
  sessionTitle: z.string().optional(),
  workItemId: Id.optional(),
  at: z.int(),
  snippet: z.string(),
  quoteSource: MemoryQuoteSource.optional(),
})
export type HistoryHit = z.infer<typeof HistoryHit>

const Count = z.int().nonnegative()

/** Local usage counters (RFC 0057 Telemetry). They never leave the machine and never enter packages. */
export const MemoryUsageView = z.object({
  // When counting started: the last reset, absent before the first one
  since: z.int().optional(),
  proposals: z.object({ proposed: Count, endorsed: Count, accepted: Count, editedAccepted: Count, rejected: Count, expired: Count }),
  // Phase 2: outcomes of Organize memory run proposals, kept apart from online proposals
  runProposals: z.object({ proposed: Count, accepted: Count, editedAccepted: Count, rejected: Count, withdrawn: Count }).optional(),
  // Turns that carried memory, and the estimated always-loaded tokens per turn against the hard cap
  prefix: z.object({ turns: Count, averageTokens: Count, lastTokens: Count, hard: z.int().positive() }),
  // searches: history.search calls (Phase 2)
  agents: z.array(z.object({ agentKind: z.string(), queries: Count, proposals: Count, searches: Count.optional() })),
  // Entries used most, by task-slice inclusions, agent reads and proposal citations; demotions by Tier A
  entries: z.array(z.object({ entryId: Id, title: z.string(), slice: Count, reads: Count, cited: Count, demoted: Count })),
})
export type MemoryUsageView = z.infer<typeof MemoryUsageView>

export const MemoryProposalInput = z.strictObject({
  action: MemoryProposalAction,
  targetEntryId: Id.optional(),
  // The target revision the proposal was written against
  baseRevision: Revision.optional(),
  entry: MemoryEntryInput.optional(),
  // Required when entry.authorQuote is set: the author's original message containing it verbatim
  authorQuoteSource: MemoryQuoteSource.optional(),
  // merge: the duplicates folded into targetEntryId, each at the revision read
  mergeEntryIds: z.array(MemoryMergeSource).min(1).max(MEMORY_LIMITS.mergeSources).optional(),
  // link: a typed relation from targetEntryId to toId
  link: MemoryLinkTarget.optional(),
  // Required inside an Organize memory run (runId), not allowed outside one
  group: MemoryProposalGroup.optional(),
  reason: z.string().trim().min(1).max(MEMORY_LIMITS.reason),
}).superRefine((input, ctx) => {
  const targeted = input.action !== 'create'
  if (targeted !== (input.targetEntryId !== undefined) || targeted !== (input.baseRevision !== undefined)) ctx.addIssue({ code: 'custom', message: 'targetEntryId and baseRevision are required for, and only for, actions on an existing entry' })
  const writes = input.action === 'create' || input.action === 'update' || input.action === 'supersede' || input.action === 'merge'
  if (writes !== (input.entry !== undefined)) ctx.addIssue({ code: 'custom', message: 'entry is required for create, update, supersede and merge, and not allowed otherwise' })
  if (input.authorQuoteSource !== undefined && input.entry?.authorQuote === undefined) ctx.addIssue({ code: 'custom', message: 'authorQuoteSource needs entry.authorQuote' })
  if ((input.action === 'merge') !== (input.mergeEntryIds !== undefined)) ctx.addIssue({ code: 'custom', message: 'mergeEntryIds are required for, and only for, merge' })
  const sources = input.mergeEntryIds?.map(source => source.entryId) ?? []
  if (new Set(sources).size !== sources.length || sources.includes(input.targetEntryId ?? '')) ctx.addIssue({ code: 'custom', message: 'merge sources are distinct and differ from the target' })
  if ((input.action === 'link') !== (input.link !== undefined)) ctx.addIssue({ code: 'custom', message: 'link is required for, and only for, the link action' })
  if (input.link && input.link.toId === input.targetEntryId) ctx.addIssue({ code: 'custom', message: 'an entry cannot link to itself' })
})
export type MemoryProposalInput = z.input<typeof MemoryProposalInput>

const ReviewedDigest = z.strictObject({ entryId: Id, contentDigest: z.string().min(1).max(128) })
const Reviewed = z.array(ReviewedDigest).max(MEMORY_LIMITS.reviewed)
// One run proposal touches its target and at most mergeSources duplicates, so each item carries at most that many
const ItemReviewed = z.array(ReviewedDigest).max(1 + MEMORY_LIMITS.mergeSources)
const AuthorStatus = z.enum(['active', 'pinned', 'cold'])

/**
 * Forget (RFC 0057) rewrites every cached memory response that mentioned the entry to this tombstone, keeping the
 * request fingerprint. Replaying such a requestId returns it instead of the original result, so each of those results
 * declares it as an alternative and callers check for it.
 */
export const MemoryForgotten = z.strictObject({ entryId: Id, forgotten: z.literal(true) })
export type MemoryForgotten = z.infer<typeof MemoryForgotten>
export function isMemoryForgotten(value: unknown): value is MemoryForgotten {
  return MemoryForgotten.safeParse(value).success
}
const orForgotten = <T extends z.ZodType>(result: T) => z.union([result, MemoryForgotten])
/** The cached responses forget may rewrite: exactly the methods whose results declare MemoryForgotten. */
export const MEMORY_FORGETTABLE_METHODS = [
  'memory.proposalResolve', 'memory.create', 'memory.update', 'memory.setStatus', 'memory.setLocked', 'memory.supersede',
  'memory.restoreRevision', 'memory.forget', 'memory.confirm', 'memory.usageReset',
  // Phase 2: run results carry proposal payloads and entry views; link results name both endpoints
  'memory.runAccept', 'memory.runRevert', 'memory.link',
  // Phase 3: series memory results carry the project copy
  'memory.linkSeries', 'memory.updateFromSeries', 'memory.publish', 'memory.resetToSeries',
] as const
/**
 * Cached state views that forget scrubs instead of replacing: their results carry demoted entry ids and nothing else
 * about entries, so the forgotten id is removed from the list and the replay still matches MemoryStateView.
 */
export const MEMORY_STATE_RESULT_METHODS = ['memory.setSession', 'memory.setAutoOrganize'] as const

export const memory = {
  list: {
    params: z.object({
      status: z.array(MemoryStatus).max(5).optional(),
      kind: z.array(MemoryKind).max(6).optional(),
      stale: z.boolean().optional(),
      cursor: z.string().max(128).optional(),
      limit: z.int().min(1).max(MEMORY_LIMITS.listPage).default(100),
    }),
    // links (UI only, Phase 2): every link from or to an entry on this page, so cards show both directions without a get per entry
    result: z.object({ items: z.array(MemoryEntryView), nextCursor: z.string().optional(), state: MemoryStateView, links: z.array(MemoryLinkView).optional() }),
  },
  get: {
    params: z.object({ entryId: Id }),
    // links: every relation from or to the entry (Phase 2). Agents only reach get once memory is confirmed, so both ends are readable
    result: z.object({ entry: MemoryEntryView, links: z.array(MemoryLinkView), revisions: z.array(MemoryRevisionView).optional() }),
  },
  query: {
    params: z.object({
      text: z.string().trim().min(1).max(MEMORY_LIMITS.queryText).optional(),
      kinds: z.array(MemoryKind).max(6).optional(),
      scopeTags: z.array(ScopeTag).max(MEMORY_LIMITS.scopeTags).optional(),
      anchors: z.array(z.strictObject({ targetKind: MemoryAnchorTarget, targetId: Id })).max(MEMORY_LIMITS.anchors).optional(),
      limit: z.int().min(1).max(MEMORY_LIMITS.queryResults).default(MEMORY_LIMITS.queryResults),
    }),
    result: z.object({ items: z.array(MemoryEntryView), truncated: z.boolean() }),
  },
  propose: {
    // runId (Phase 2): proposals of the caller's own active Organize memory run; each then needs a group
    params: z.object({ requestId: RequestId, runId: Id.optional(), proposals: z.array(MemoryProposalInput).min(1).max(MEMORY_LIMITS.proposalsPerCall) }),
    result: z.object({ proposals: z.array(z.object({ proposalId: Id, status: MemoryProposalStatus, endorsed: z.boolean() })) }),
  },
  proposalList: {
    params: z.object({ status: z.enum(['open', 'pending', 'conflict', 'all']).default('open') }),
    result: z.object({ items: z.array(MemoryProposalView) }),
  },
  proposalResolve: {
    params: z.object({
      requestId: RequestId,
      proposalId: Id,
      accept: z.boolean(),
      // What the author saw: the target's content digest (and later every merge participant's)
      reviewed: Reviewed.default([]),
      edits: MemoryEntryEdits.optional(),
      // Tier for an accepted create or supersede; do_not defaults to pinned, everything else to active
      status: AuthorStatus.optional(),
      rejectReason: z.string().trim().min(1).max(MEMORY_LIMITS.rejectReason).optional(),
    }),
    result: orForgotten(z.object({ proposal: MemoryProposalView, entry: MemoryEntryView.optional() })),
  },
  create: {
    params: z.object({ requestId: RequestId, entry: MemoryEntryInput, status: AuthorStatus.optional(), locked: z.boolean().optional() }),
    result: orForgotten(MemoryEntryView),
  },
  update: {
    params: z.object({
      requestId: RequestId, entryId: Id, expectedRevision: Revision, edits: MemoryEntryEdits.default({}),
      // Repair: pin every anchor again to its target's current state and clear the stale condition
      repinAnchors: z.boolean().optional(),
    }),
    result: orForgotten(MemoryEntryView),
  },
  setStatus: {
    // pin, unpin (active), cold, archive; restore an archived entry with active
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision, status: z.enum(['active', 'pinned', 'cold', 'archived']) }),
    result: orForgotten(MemoryEntryView),
  },
  setLocked: {
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision, locked: z.boolean() }),
    result: orForgotten(MemoryEntryView),
  },
  supersede: {
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision, entry: MemoryEntryInput, status: AuthorStatus.optional() }),
    result: orForgotten(z.object({ entry: MemoryEntryView, superseded: MemoryEntryView })),
  },
  restoreRevision: {
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision, revision: z.int().positive() }),
    result: orForgotten(MemoryEntryView),
  },
  forget: {
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision }),
    result: MemoryForgotten,
  },
  confirm: {
    params: z.object({ requestId: RequestId }),
    result: orForgotten(MemoryStateView),
  },
  export: {
    params: z.object({}),
    result: z.object({ fileName: z.literal('MEMORY.md'), markdown: z.string() }),
  },
  usage: {
    params: z.object({}),
    result: MemoryUsageView,
  },
  // Clears the counters shown in the usage section; the references Tier A uses to decide demotions stay
  usageReset: {
    params: z.object({ requestId: RequestId }),
    result: orForgotten(MemoryUsageView),
  },
  // -- Phase 2 -----------------------------------------------------------------
  // The session Organize memory runs in; null clears it
  setSession: {
    params: z.object({ requestId: RequestId, sessionId: Id.nullable() }),
    result: MemoryStateView,
  },
  runStart: {
    // sessionId: the memory session the author chose; refused when another window changed it or a run is already open
    params: z.object({ requestId: RequestId, sessionId: Id, scope: MemoryRunScope, budget: MemoryRunBudgetInput.default({ maxItems: MEMORY_RUN_LIMITS.maxItems, maxChars: MEMORY_RUN_LIMITS.maxChars }) }),
    result: MemoryRunView,
  },
  runList: {
    // open: every run that still has pending or conflicting proposals, whatever its age; before: the page older than that run
    params: z.object({ limit: z.int().min(1).max(MEMORY_LIMITS.runList).default(10), open: z.boolean().optional(), before: Id.optional() }),
    result: z.object({ runs: z.array(MemoryRunView) }),
  },
  // Applies the selected proposals of one run in one transaction; each becomes one change group that reverts as a unit
  runAccept: {
    params: z.object({
      requestId: RequestId,
      runId: Id,
      // reviewed: what the author saw for this proposal, the content digest of its target and every merged duplicate.
      // Per item, so one proposal's frozen editor digest is never replaced by another proposal's view of the same entry
      items: z.array(z.strictObject({ proposalId: Id, edits: MemoryEntryEdits.optional(), status: AuthorStatus.optional(), reviewed: ItemReviewed.default([]) }))
        .min(1).max(MEMORY_LIMITS.runAccept),
      // bulk refuses the whole request when any item needs individual review; single accepts exactly one item on its own
      mode: z.enum(['bulk', 'single']).default('bulk'),
    }).superRefine((input, ctx) => {
      if (input.mode === 'single' && input.items.length !== 1) ctx.addIssue({ code: 'custom', message: 'single mode accepts exactly one proposal' })
    }),
    result: orForgotten(z.object({ run: MemoryRunView, accepted: z.array(z.object({ proposalId: Id, entryId: Id.optional() })) })),
  },
  // Pending proposals are withdrawn; accepted groups are undone as units, and drifted, dependent or forgotten ones are skipped
  runRevert: {
    params: z.object({ requestId: RequestId, runId: Id }),
    result: orForgotten(z.object({
      run: MemoryRunView,
      withdrawn: z.array(Id),
      reverted: z.array(Id),
      skipped: z.array(z.object({ groupId: Id, reason: z.enum(['drifted', 'forgotten', 'dependents']) })),
    })),
  },
  link: {
    params: z.object({ requestId: RequestId, fromId: Id, toId: Id, relation: MemoryLinkRelation }),
    result: orForgotten(z.object({ link: MemoryLinkView })),
  },
  unlink: {
    params: z.object({ requestId: RequestId, fromId: Id, toId: Id, relation: MemoryLinkRelation }),
    result: z.object({ removed: z.boolean() }),
  },
  // null switches the milestone trigger off; enabling needs the memory session, an agent, a model and a budget
  setAutoOrganize: {
    params: z.object({ requestId: RequestId, autoOrganize: MemoryAutoOrganizeInput.nullable() }),
    result: MemoryStateView,
  },
  // -- Phase 3: series memory. Every method is UI only: adopting or sharing series taste is an author decision --------
  // series is null for a standalone project
  seriesList: {
    params: z.object({ kind: MemoryKind.optional(), query: z.string().max(200).optional() }),
    result: z.object({ series: z.object({ seriesId: Id, name: z.string() }).nullable(), items: z.array(SeriesMemoryView) }),
  },
  // Copies the latest series revision into this project as a pinned copy; an open copy of it is returned as is
  linkSeries: {
    params: z.object({ requestId: RequestId, seriesMemoryId: Id, status: AuthorStatus.optional() }),
    result: orForgotten(MemoryEntryView),
  },
  seriesDiff: {
    params: z.object({ entryId: Id }),
    result: z.object({ entry: MemoryEntryView, pinned: SeriesMemoryRevisionView, latest: SeriesMemoryRevisionView }),
  },
  // expectedSeriesRevision (required) is the latest revision the compare showed; when the series moved past it the update
  // is refused with revision_conflict (memory.series_moved) instead of applying content the author never saw
  updateFromSeries: {
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision, expectedSeriesRevision: Revision }),
    result: orForgotten(MemoryEntryView),
  },
  // Publishes this entry as the next series revision (or a new series memory when not linked). When the series moved
  // on since the pin, omitting resolve returns revision_conflict (memory.series_moved) with params.seriesRevision;
  // overwrite publishes anyway, takeSeries discards local edits and copies the latest revision. A resolve must name the
  // series memory the conflict was shown for (seriesMemoryId); when the entry no longer holds that pin, for example after
  // the project left the series, it is refused with revision_conflict (memory.series_required) and nothing is published
  publish: {
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision, resolve: z.enum(['overwrite', 'takeSeries']).optional(), seriesMemoryId: Id.optional() }),
    result: orForgotten(z.object({ entry: MemoryEntryView, seriesMemoryId: Id, seriesRevision: Revision })),
  },
  // Replaces local edits with the pinned revision; never pulls a newer one
  resetToSeries: {
    params: z.object({ requestId: RequestId, entryId: Id, expectedRevision: Revision }),
    result: orForgotten(MemoryEntryView),
  },
} as const

/** RFC 0057 Phase 2: lexical search over this project's history, visible sources only. Local; never for external MCP. */
export const history = {
  search: {
    params: z.object({
      query: z.string().trim().min(1).max(HISTORY_LIMITS.query),
      sources: z.array(z.enum(['transcript', 'work_message', 'proposal'])).min(1).max(3).optional(),
      limit: z.int().min(1).max(HISTORY_LIMITS.hits).default(HISTORY_LIMITS.hits),
    }),
    // truncated: more hits matched than were returned; budget: the run allowance after this read (organizer turn only)
    result: z.object({
      hits: z.array(HistoryHit),
      truncated: z.boolean(),
      budget: z.object({ usedItems: z.int().nonnegative(), usedChars: z.int().nonnegative(), maxItems: z.int().positive(), maxChars: z.int().positive() }).optional(),
    }),
  },
} as const

/**
 * The task message of an Organize memory run, sent with request id `memory-message-<runId>` and source 'task'. Shared
 * by the UI (manual runs) and studiod (the milestone trigger). Agent-facing text.
 */
export function memoryOrganizeTaskText(run: { runId: string; scope: MemoryRunScope }): string {
  const scope = run.scope.kind === 'project' ? 'the whole project' : run.scope.kind === 'work_item' ? `work item ${run.scope.workItemId}` : 'everything since the last accepted run'
  return [
    'Memory task: organize',
    `runId: ${run.runId}`,
    `scope: ${scope}`,
    'Read the memory guide first: the guide tool with topic memory, or vis guide memory.',
    'Read memory.list and use history.search; this turn searches within the scope above, and every read counts against the run allowance.',
    'Propose with memory.propose, passing this runId and a group on every proposal: audit, repeat_rejection, prefix_hygiene or merge_repair. At most 30 proposals.',
    'Offer what the author should decide and explain why in reason; do not settle questions of taste for them.',
    'The author reviews the bundle. Do not change memory any other way. Do not call a generation provider.',
  ].join('\n')
}

/** Stable reasons memory errors carry, under existing error codes. */
export const MEMORY_REASONS = {
  revisionConflict: 'memory.revision_conflict', // revision_conflict
  reviewedChanged: 'memory.reviewed_changed', // revision_conflict
  proposalLimit: 'memory.proposal_limit', // quota_exceeded
  prefixFull: 'memory.prefix_full', // invalid_params
  quoteUnverified: 'memory.quote_unverified', // invalid_params
  secretLike: 'memory.secret_like', // invalid_params
  locked: 'memory.locked', // forbidden
  proposalResolved: 'memory.proposal_resolved', // already_resolved
  proposalExpired: 'memory.proposal_expired', // invalid_transition
  // Phase 2
  runBudget: 'memory.run_budget', // quota_exceeded
  runOverlap: 'memory.run_overlap', // invalid_params
  runNotActive: 'memory.run_not_active', // invalid_transition
  runReverted: 'memory.run_reverted', // invalid_transition
  reviewOnlyRequired: 'memory.review_only_required', // forbidden
  runAlreadyActive: 'memory.run_already_active', // busy
  sessionMismatch: 'memory.session_mismatch', // revision_conflict
  // Phase 3
  seriesMoved: 'memory.series_moved', // revision_conflict
  seriesRequired: 'memory.series_required', // invalid_params; revision_conflict when a publish choice lost its pin
} as const

// -- Prefix lines ------------------------------------------------------------

/** Whether an entry belongs in the always-loaded block. Stale entries pause, except do_not and locked ones. */
export function admittedToMemoryPrefix(entry: { kind: MemoryKind; status: MemoryStatus; locked: boolean; staleReason: MemoryStaleReason | null | undefined }): boolean {
  const candidate = entry.kind === 'do_not' ? entry.status === 'active' || entry.status === 'pinned' : entry.status === 'pinned'
  return candidate && (!entry.staleReason || entry.kind === 'do_not' || entry.locked)
}

/**
 * Encode author text for the delimiter-based prompt blocks, so a title or quote that spells out a closing tag
 * cannot end <project-memory> or <memory-slice> early. Token estimates run on the encoded text.
 */
export function memoryPromptText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export const MEMORY_STALE_MARKER = ' (anchor changed)'

/** One prefix line: do_not entries sit under their own label, every other entry names its kind. */
export function memoryPrefixLine(entry: { entryId: string; kind: MemoryKind; title: string }, stale: boolean): string {
  return `- [${memoryPromptText(entry.entryId)}] ${entry.kind === 'do_not' ? '' : `(${entry.kind}) `}${memoryPromptText(entry.title)}${stale ? MEMORY_STALE_MARKER : ''}`
}

/** Worst-case cost of one line, as if its anchors had changed; per-line estimates add up to an upper bound. */
export function memoryPrefixLineTokens(entry: { entryId: string; kind: MemoryKind; title: string }): number {
  return estimateTokens(`${memoryPrefixLine(entry, true)}\n`)
}

/**
 * Phase 3: whether the Working habits give way to a notice line because the project's own lines leave them no room under
 * the hard cap. The turn renderer and the meter both ask this, so the tab never counts habits a turn does not carry.
 */
export function memoryHabitsOmitted(lineTokens: number, habitTokens: number): boolean {
  return habitTokens > 0 && lineTokens + MEMORY_BUDGET.prefixReserve + habitTokens > MEMORY_BUDGET.prefixHard
}
