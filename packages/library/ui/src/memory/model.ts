import {
  admittedToMemoryPrefix, type MemoryAnchorView, type MemoryEntryContent, type MemoryEntryInput, type MemoryEntryView, type MemoryKind, type MemoryLinkRelation,
  type MemoryLinkView, type MemoryProposalGroup, type MemoryProposalView, type MemoryRunView, type MemoryStateView, type MethodParams, type RejectedOption, type SeriesMemoryView,
  MEMORY_REASONS,
} from '@vis/protocol'

/** Edits as the RPC takes them (parsed shape); the UI never edits anchors in Phase 1. */
export type MemoryEdits = NonNullable<MethodParams<'memory.proposalResolve'>['edits']>

export const MEMORY_KINDS: readonly MemoryKind[] = ['do_not', 'decision_log', 'visual_directive', 'continuity_fact', 'world_rule', 'production_note']

export type MemorySections = {
  always: MemoryEntryView[]
  attention: MemoryEntryView[]
  onDemand: MemoryEntryView[]
  archived: MemoryEntryView[]
}

const closed = (entry: MemoryEntryView) => entry.status === 'superseded' || entry.status === 'archived'
const kindRank = (kind: MemoryKind) => MEMORY_KINDS.indexOf(kind)

/** Plain substring search over everything a card shows, folding case beyond ASCII like memory.query does. */
export function matchesMemory(entry: MemoryEntryView, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [entry.title, entry.statement, entry.rationale, entry.authorQuote ?? '', ...entry.scopeTags,
    ...entry.rejectedOptions.flatMap(option => [option.label, option.reason]), ...entry.anchors.map(anchor => anchor.frozen.label)]
    .some(text => text.toLowerCase().includes(needle))
}

/**
 * The tab's sections, top to bottom. An entry sits in exactly one: stale entries go to Needs attention even when a
 * do_not keeps loading, so the warning is never buried in the always-loaded list. revealed: an entry a link chip
 * jumped to, shown through the search so the jump always lands on a card.
 */
export function memorySections(entries: readonly MemoryEntryView[], query = '', revealed: string | null = null): MemorySections {
  const sections: MemorySections = { always: [], attention: [], onDemand: [], archived: [] }
  for (const entry of entries) {
    if (entry.entryId !== revealed && !matchesMemory(entry, query)) continue
    if (closed(entry)) sections.archived.push(entry)
    else if (entry.staleReason) sections.attention.push(entry)
    else if (admittedToMemoryPrefix({ ...entry, staleReason: null })) sections.always.push(entry)
    else sections.onDemand.push(entry)
  }
  const order = (a: MemoryEntryView, b: MemoryEntryView) => kindRank(a.kind) - kindRank(b.kind) || a.createdAt - b.createdAt || a.entryId.localeCompare(b.entryId)
  sections.always.sort(order)
  sections.attention.sort(order)
  sections.onDemand.sort(order)
  sections.archived.sort((a, b) => b.updatedAt - a.updatedAt || a.entryId.localeCompare(b.entryId))
  return sections
}

/** Pending proposals plus entries needing attention: the count the tab label carries. */
export function memoryReviewCount(state: Pick<MemoryStateView, 'pendingProposals' | 'stale'> | null | undefined): number {
  return state ? state.pendingProposals + state.stale : 0
}

/** Whether a stale entry still reaches agents: do_not and locked entries keep loading with their warning. */
export function staleStillLoads(entry: MemoryEntryView): boolean {
  return !!entry.staleReason && (entry.kind === 'do_not' || entry.locked) && !closed(entry) && entry.status !== 'cold'
}

type ErrorData = { reason?: unknown; params?: Record<string, unknown> }
function errorData(error: unknown): ErrorData | undefined {
  const value = error as { data?: ErrorData } | null
  return value?.data && typeof value.data === 'object' ? value.data : undefined
}

export function memoryErrorReason(error: unknown): string | undefined {
  const reason = errorData(error)?.reason
  return typeof reason === 'string' ? reason : undefined
}

/** The entries memory.prefix_full names as unpinnable; error parameters are scalars, so the ids arrive comma-joined. */
export function prefixFullUnpin(error: unknown): string[] | undefined {
  const data = errorData(error)
  if (data?.reason !== 'memory.prefix_full') return undefined
  const unpin = data.params?.unpin
  return typeof unpin === 'string' && unpin ? unpin.split(',') : []
}

// -- Drafts ------------------------------------------------------------------

export type MemoryDraft = {
  kind: MemoryKind
  title: string
  statement: string
  rationale: string
  authorQuote: string
  rejectedOptions: RejectedOption[]
  scopeTags: string
}

export const emptyMemoryDraft = (kind: MemoryKind = 'decision_log'): MemoryDraft => ({ kind, title: '', statement: '', rationale: '', authorQuote: '', rejectedOptions: [], scopeTags: '' })

export function memoryDraftOf(entry: Pick<MemoryEntryInput, 'kind' | 'title' | 'statement' | 'rationale' | 'authorQuote' | 'rejectedOptions' | 'scopeTags'>): MemoryDraft {
  return {
    kind: entry.kind, title: entry.title, statement: entry.statement, rationale: entry.rationale ?? '', authorQuote: entry.authorQuote ?? '',
    rejectedOptions: (entry.rejectedOptions ?? []).map(option => ({ ...option })), scopeTags: (entry.scopeTags ?? []).join(', '),
  }
}

const tags = (text: string) => [...new Set(text.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))]
const options = (draft: MemoryDraft) => draft.kind === 'decision_log'
  ? draft.rejectedOptions.map(option => ({ label: option.label.trim(), reason: option.reason.trim() })).filter(option => option.label || option.reason)
  : []

/** A new entry from a draft. Phase 1 author entries carry no anchors; picking anchors in the UI is Phase 2. */
export function memoryInputOf(draft: MemoryDraft): MemoryEntryContent {
  return {
    kind: draft.kind, title: draft.title.trim(), statement: draft.statement.trim(), rationale: draft.rationale.trim(),
    ...(draft.authorQuote.trim() ? { authorQuote: draft.authorQuote.trim() } : {}),
    rejectedOptions: options(draft), scopeTags: tags(draft.scopeTags), anchors: [],
  }
}

/** Only the fields the author changed, so anchors and an unchanged verified quote stay exactly as stored. */
export function memoryEditsOf(original: MemoryDraft, draft: MemoryDraft): MemoryEdits {
  const before = memoryInputOf(original)
  const after = memoryInputOf(draft)
  const edits: MemoryEdits = {}
  if (after.kind !== before.kind) edits.kind = after.kind
  if (after.title !== before.title) edits.title = after.title
  if (after.statement !== before.statement) edits.statement = after.statement
  if (after.rationale !== before.rationale) edits.rationale = after.rationale
  // null removes the quote; an absent field would keep the stored one
  if ((after.authorQuote ?? '') !== (before.authorQuote ?? '')) edits.authorQuote = after.authorQuote ?? null
  if (JSON.stringify(after.rejectedOptions) !== JSON.stringify(before.rejectedOptions)) edits.rejectedOptions = after.rejectedOptions
  if (JSON.stringify(after.scopeTags) !== JSON.stringify(before.scopeTags)) edits.scopeTags = after.scopeTags
  return edits
}

export function memoryDraftValid(draft: MemoryDraft): boolean {
  const input = memoryInputOf(draft)
  return !!input.title && input.title.length <= 80 && !/[\r\n]/.test(input.title) && !!input.statement
    && input.rejectedOptions.every(option => option.label && option.reason)
}

// -- Proposals -----------------------------------------------------------------

export type ProposalGroup = { kind: 'single'; proposal: MemoryProposalView } | { kind: 'conflict'; proposals: MemoryProposalView[] }

/** Search over what a proposal card shows: its content, the agent's reason and the target's title. */
export function proposalMatches(proposal: MemoryProposalView, target: MemoryEntryView | undefined, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const entry = proposal.entry
  return [proposal.reason, target?.title ?? '', entry?.title ?? '', entry?.statement ?? '', entry?.rationale ?? '', entry?.authorQuote ?? '', ...(entry?.scopeTags ?? []),
    ...(entry?.rejectedOptions ?? []).flatMap(option => [option.label, option.reason])].some(text => text.toLowerCase().includes(needle))
}

/** Conflicting proposals are shown side by side; each group keeps the position of its newest member. */
export function proposalGroups(proposals: readonly MemoryProposalView[]): ProposalGroup[] {
  const byId = new Map(proposals.map(proposal => [proposal.proposalId, proposal]))
  const seen = new Set<string>()
  const groups: ProposalGroup[] = []
  for (const proposal of proposals) {
    if (seen.has(proposal.proposalId)) continue
    const members: MemoryProposalView[] = []
    const queue = [proposal.proposalId]
    while (queue.length) {
      const id = queue.shift()!
      const member = byId.get(id)
      if (!member || seen.has(id)) continue
      seen.add(id)
      members.push(member)
      if (member.status === 'conflict') queue.push(...(member.conflictsWith ?? []))
    }
    groups.push(members.length > 1 ? { kind: 'conflict', proposals: members.sort((a, b) => a.createdAt - b.createdAt || a.proposalId.localeCompare(b.proposalId)) } : { kind: 'single', proposal })
  }
  return groups
}

/**
 * The digests one proposal is accepted against: its target and every merged duplicate. While an editor is open the
 * digests it opened with are sent (opened), so a draft is never accepted against a version the author did not see;
 * otherwise the versions on screen.
 */
export function reviewedOf(proposal: Pick<MemoryProposalView, 'targetEntryId' | 'mergeEntryIds'>, entries: ReadonlyMap<string, MemoryEntryView>, opened?: ReadonlyMap<string, string>) {
  return reviewedEntryIds(proposal).flatMap(entryId => {
    const contentDigest = opened?.get(entryId) ?? entries.get(entryId)?.contentDigest
    return contentDigest ? [{ entryId, contentDigest }] : []
  })
}

/** What an editor freezes as it opens: the digest of every entry the proposal is checked against. */
export function openedDigests(proposal: Pick<MemoryProposalView, 'targetEntryId' | 'mergeEntryIds'>, entries: ReadonlyMap<string, MemoryEntryView>): Map<string, string> {
  return new Map(reviewedOf(proposal, entries).map(item => [item.entryId, item.contentDigest]))
}

// -- Anchors (Phase 2) ----------------------------------------------------------

export type AnchorMedia = { kind: 'image' | 'video'; assetVersionId: string }
const visual = (kind: string | undefined): kind is 'image' | 'video' => kind === 'image' || kind === 'video'

/**
 * The media a chip can preview without another read: an asset version or a setting's cover. A visual slot pins a
 * revision whose asset is read with slot.history, so it answers 'slot'. Anything else has no thumbnail.
 */
export function anchorMedia(anchor: MemoryAnchorView): AnchorMedia | 'slot' | null {
  if (anchor.targetKind === 'asset_version') return visual(anchor.frozen.kind) ? { kind: anchor.frozen.kind, assetVersionId: anchor.targetId } : null
  if (anchor.targetKind === 'entity') return anchor.frozen.coverAssetVersionId ? { kind: 'image', assetVersionId: anchor.frozen.coverAssetVersionId } : null
  if (anchor.targetKind === 'slot' && anchor.pinnedRevision !== null && visual(anchor.frozen.kind)) return 'slot'
  return null
}

/** Asset versions, visual slots and slots whose content changed open the side-by-side compare; other chips focus the canvas. */
export function anchorCompares(anchor: MemoryAnchorView): boolean {
  if (anchor.targetKind === 'asset_version') return true
  return anchor.targetKind === 'slot' && anchor.pinnedRevision !== null && (visual(anchor.frozen.kind) || anchor.staleReason === 'changed')
}

/** The chip label: the frozen label first, so a deleted target still reads sensibly. Never an internal id. */
export function anchorLabel(anchor: MemoryAnchorView, fallback: string): string {
  return anchor.frozen.label || anchor.frozen.title || anchor.frozen.name || fallback
}

// -- Links (Phase 2) ------------------------------------------------------------

export const MEMORY_LINK_RELATIONS: readonly MemoryLinkRelation[] = ['depends_on', 'constrains', 'refines', 'conflicts_with']

export type EntryLink = { link: MemoryLinkView; direction: 'out' | 'in'; other: MemoryEntryView }

/** An entry's links in both directions whose other end is still listed, outgoing first, each in relation order. */
export function entryLinks(entryId: string, links: readonly MemoryLinkView[], entries: ReadonlyMap<string, MemoryEntryView>): EntryLink[] {
  const rank = (link: MemoryLinkView) => MEMORY_LINK_RELATIONS.indexOf(link.relation)
  const out: EntryLink[] = []
  const incoming: EntryLink[] = []
  for (const link of links) {
    if (link.fromId === link.toId) continue
    const other = entries.get(link.fromId === entryId ? link.toId : link.toId === entryId ? link.fromId : '')
    if (!other) continue
    ;(link.fromId === entryId ? out : incoming).push({ link, direction: link.fromId === entryId ? 'out' : 'in', other })
  }
  const order = (a: EntryLink, b: EntryLink) => rank(a.link) - rank(b.link) || a.other.title.localeCompare(b.other.title)
  return [...out.sort(order), ...incoming.sort(order)]
}

// -- Organize memory runs (Phase 2) -------------------------------------------------

export type MemoryRunStatus = 'active' | 'accepted' | 'reverted'
export const MEMORY_RUN_GROUPS: readonly MemoryProposalGroup[] = ['audit', 'repeat_rejection', 'prefix_hygiene', 'merge_repair']

export function memoryRunStatus(run: Pick<MemoryRunView, 'acceptedAt' | 'revertedAt'>): MemoryRunStatus {
  return run.revertedAt !== undefined ? 'reverted' : run.acceptedAt !== undefined ? 'accepted' : 'active'
}

const open = (proposal: MemoryProposalView) => proposal.status === 'pending' || proposal.status === 'conflict'

/** Proposals still waiting for the author, oldest first so the bundle reads in the order the agent wrote it. */
export function openRunProposals(run: MemoryRunView): MemoryProposalView[] {
  return run.proposals.filter(open).sort((a, b) => a.createdAt - b.createdAt || a.proposalId.localeCompare(b.proposalId))
}

/** The bundle's sections in a fixed order; a proposal without a group (not expected) reads as an audit finding. */
export function runProposalGroups(proposals: readonly MemoryProposalView[]): { group: MemoryProposalGroup; proposals: MemoryProposalView[] }[] {
  return MEMORY_RUN_GROUPS.map(group => ({ group, proposals: proposals.filter(proposal => (proposal.group ?? 'audit') === group) })).filter(section => section.proposals.length > 0)
}

/**
 * The hard lock (RFC 0057): a review-only proposal touches a do_not or locked entry. It is never preselected and never
 * part of Select all; the author accepts it on its own. A proposal whose target changed needs an edit first.
 */
export function bulkSelectable(proposal: MemoryProposalView): boolean {
  return !proposal.reviewOnly && !proposal.needsRecheck
}

/** What a bundle preselects and what Select all selects: the same set, and never a review-only proposal. */
export function bulkSelection(proposals: readonly MemoryProposalView[]): Set<string> {
  return new Set(proposals.filter(bulkSelectable).map(proposal => proposal.proposalId))
}

/** Entries whose content a run proposal's acceptance is checked against: the target and every merged duplicate. */
export function reviewedEntryIds(proposal: Pick<MemoryProposalView, 'targetEntryId' | 'mergeEntryIds'>): string[] {
  return [...new Set([proposal.targetEntryId, ...(proposal.mergeEntryIds ?? []).map(source => source.entryId)].filter((id): id is string => !!id))]
}

/** Online proposals only: run proposals are reviewed in their bundle and accepted with memory.runAccept. */
export function onlineProposals(proposals: readonly MemoryProposalView[]): MemoryProposalView[] {
  return proposals.filter(proposal => !proposal.runId)
}

// -- Phase 3: series memory ----------------------------------------------------

/**
 * The meter's numbers. habits is the share a turn actually carries; when the project's own lines leave the habits no room
 * the block carries a notice instead, and omitted names their cost without counting it (the state already leaves it out).
 */
export function memoryMeterOf(prefix: MemoryStateView['prefix']): { lines: number; habits: number; omitted: number } {
  const lines = Math.max(0, prefix.tokens - prefix.reserve)
  if (prefix.habitsOmitted) return { lines, habits: 0, omitted: prefix.habits ?? 0 }
  return { lines, habits: Math.min(lines, prefix.habits ?? 0), omitted: 0 }
}

/** Badges for a series copy: the pinned revision, whether a newer one waits, and whether the copy was edited here. */
export function seriesMemoryBadges(entry: Pick<MemoryEntryView, 'series'>) {
  const series = entry.series
  return {
    revision: series?.seriesRevision,
    newer: !!series && (series.latestSeriesRevision ?? 0) > series.seriesRevision,
    modified: series?.modifiedLocally ?? false,
  }
}

/** Open copies with a newer series revision waiting: the count the tab label adds. Nothing about them changes on its own. */
export function seriesMemoryUpdateCount(entries: readonly MemoryEntryView[]): number {
  return entries.filter(entry => !closed(entry) && seriesMemoryBadges(entry).newer).length
}

/**
 * Series memory this project does not use: never linked, or only through a copy that was since archived or superseded,
 * which linking again replaces with a fresh copy.
 */
export function unusedSeriesMemory(items: readonly SeriesMemoryView[], entries: ReadonlyMap<string, MemoryEntryView>, query = ''): SeriesMemoryView[] {
  const needle = query.trim().toLowerCase()
  return items.filter(item => {
    const copy = item.linkedEntryId ? entries.get(item.linkedEntryId) : undefined
    if (copy && !closed(copy)) return false
    return !needle || [item.latest.title, item.latest.statement, item.latest.rationale].some(text => text.toLowerCase().includes(needle))
  })
}

/** memory.publish refused because the series moved past the pinned revision; the author chooses overwrite or takeSeries. */
export function memorySeriesMoved(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'revision_conflict' && memoryErrorReason(error) === MEMORY_REASONS.seriesMoved
}

/**
 * The comparison on screen still describes the entry and the series as the tab knows them, so Update applies exactly what
 * the author compared. A local edit or a newer series revision since the read makes it stale until it is read again.
 */
export function seriesDiffCurrent(diff: { entry: Pick<MemoryEntryView, 'revision'>; latest: { revision: number } } | null, entry: Pick<MemoryEntryView, 'revision' | 'series'>): boolean {
  if (!diff || !entry.series) return false
  return diff.entry.revision === entry.revision && (entry.series.latestSeriesRevision ?? diff.latest.revision) === diff.latest.revision
}

/** Update was refused because the entry or the series moved after the comparison was read; the dialog reads it again. */
export function seriesCompareStale(error: unknown): boolean {
  const reason = memoryErrorReason(error)
  return (error as { code?: unknown } | null)?.code === 'revision_conflict' && (reason === MEMORY_REASONS.revisionConflict || reason === MEMORY_REASONS.seriesMoved)
}

/** A publish choice whose series pin is gone (the project left or changed series); the choice is void and nothing was published. */
export function seriesChoiceExpired(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'revision_conflict' && memoryErrorReason(error) === MEMORY_REASONS.seriesRequired
}

// -- Phase 3: an author skill draft from selected entries ----------------------

export type SkillDraftCopy = {
  kind(kind: MemoryKind): string
  multiName: string
  description(titles: string): string
  titleJoin: string
  intro: string
  kindLine(kind: string): string
  why: string
  quote: string
  rejected: string
  option(label: string, reason: string): string
}

const SKILL_NAME_MAX = 64
const SKILL_DESCRIPTION_MAX = 4000

/** A portable skill directory name from a title, the same rules SkillContent enforces; the fallback when nothing is left. */
export function skillNameOf(title: string, fallback: string): string {
  const cleaned = title.replace(/[\\/:<>"|?*\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SKILL_NAME_MAX).replace(/^[.\s]+|[.\s]+$/g, '')
  if (!cleaned || /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(cleaned)) return fallback
  return cleaned
}

/**
 * A SKILL.md for skill.importDrafts: name and description frontmatter (JSON-quoted, as the library writes it) and one
 * section per entry with its kind, statement, reason, quote and ruled-out options. Entry ids, anchors, sessions and
 * series pins stay out: a skill is the author's method in their words, portable to any project.
 */
export function composeSkillDraft(entries: readonly Pick<MemoryEntryView, 'kind' | 'title' | 'statement' | 'rationale' | 'authorQuote' | 'rejectedOptions'>[], copy: SkillDraftCopy): { filename: 'SKILL.md'; content: string } {
  const name = entries.length === 1 ? skillNameOf(entries[0]!.title, copy.multiName) : copy.multiName
  const titles = entries.map(entry => entry.title.replace(/\s+/g, ' ').trim()).join(copy.titleJoin)
  const description = copy.description(titles).slice(0, SKILL_DESCRIPTION_MAX).trim()
  const sections = entries.map(entry => {
    const lines = [`## ${entry.title.replace(/\s+/g, ' ').trim()}`, '', `*${copy.kindLine(copy.kind(entry.kind))}*`, '', entry.statement.trim()]
    if (entry.rationale.trim()) lines.push('', `**${copy.why}**`, '', entry.rationale.trim())
    if (entry.authorQuote?.trim()) lines.push('', `**${copy.quote}**`, '', ...entry.authorQuote.trim().split(/\r?\n/).map(line => `> ${line}`))
    if (entry.rejectedOptions.length) lines.push('', `**${copy.rejected}**`, '', ...entry.rejectedOptions.map(option => `- ${copy.option(option.label.trim(), option.reason.trim())}`))
    return lines.join('\n')
  })
  const body = [`# ${name}`, '', copy.intro, '', ...sections.flatMap(section => [section, ''])].join('\n')
  return { filename: 'SKILL.md', content: `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}` }
}
