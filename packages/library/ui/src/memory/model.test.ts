import { describe, expect, it } from 'vitest'
import { SkillContent, type MemoryAnchorView, type MemoryEntryView, type MemoryProposalView, type MemoryRunView, type SeriesMemoryView } from '@vis/protocol'
import { composeSkillDraft, memoryMeterOf, memorySeriesMoved, seriesChoiceExpired, seriesCompareStale, seriesDiffCurrent, seriesMemoryBadges, seriesMemoryUpdateCount, skillNameOf, unusedSeriesMemory, type SkillDraftCopy } from './model'
import { emptyMemoryDraft, matchesMemory, memoryDraftOf, memoryDraftValid, memoryEditsOf, memoryErrorReason, memoryInputOf, memoryReviewCount, memorySections, prefixFullUnpin, proposalGroups, reviewedOf, staleStillLoads,
  anchorCompares, anchorMedia, bulkSelection, entryLinks, memoryRunStatus, onlineProposals, openedDigests, openRunProposals, runProposalGroups } from './model'

const entry = (entryId: string, patch: Partial<MemoryEntryView> = {}): MemoryEntryView => ({
  entryId, kind: 'decision_log', title: entryId, statement: 'Statement', rationale: '', rejectedOptions: [], scopeTags: [],
  status: 'active', locked: false, origin: 'author', revision: 1, createdAt: 1, updatedAt: 1, anchors: [], contentDigest: `digest-${entryId}`, ...patch,
})
const proposal = (proposalId: string, patch: Partial<MemoryProposalView> = {}): MemoryProposalView => ({
  proposalId, sessionId: 's1', action: 'create', reason: 'Because', status: 'pending', endorsements: 0, needsRecheck: false, createdAt: 1, ...patch,
})

describe('memory tab model (RFC 0057)', () => {
  it('puts every entry in exactly one section, with warnings above the always-loaded list', () => {
    const sections = memorySections([
      entry('pinned', { status: 'pinned', createdAt: 2 }),
      entry('rule', { kind: 'do_not', createdAt: 3 }),
      entry('stale-rule', { kind: 'do_not', staleReason: 'anchor_changed' }),
      entry('stale-pinned', { status: 'pinned', staleReason: 'anchor_gone' }),
      entry('active'),
      entry('cold', { status: 'cold' }),
      entry('old', { status: 'superseded', updatedAt: 5 }),
      entry('gone', { status: 'archived', updatedAt: 9 }),
    ])
    // do_not sorts first by kind; the always list ignores staleness so a repaired entry returns to it
    expect(sections.always.map(item => item.entryId)).toEqual(['rule', 'pinned'])
    expect(sections.attention.map(item => item.entryId)).toEqual(['stale-rule', 'stale-pinned'])
    expect(sections.onDemand.map(item => item.entryId)).toEqual(['active', 'cold'])
    expect(sections.archived.map(item => item.entryId)).toEqual(['gone', 'old'])
  })

  it('searches everything a card shows, including rejected options and anchor labels', () => {
    const item = entry('a', { rejectedOptions: [{ label: 'Handheld', reason: 'Too shaky' }], anchors: [{ frozen: { label: 'Hero Lin' } } as MemoryEntryView['anchors'][number]] })
    expect(matchesMemory(item, 'SHAKY')).toBe(true)
    expect(matchesMemory(item, 'hero')).toBe(true)
    expect(matchesMemory(item, 'drone')).toBe(false)
    expect(memorySections([item], 'drone').onDemand).toEqual([])
  })

  it('lets the entry a link chip jumped to through the search, and only that one', () => {
    const source = entry('src', { title: 'Lantern' })
    const target = entry('dst', { title: 'Oil' })
    const other = entry('other', { title: 'Rain' })
    const shown = memorySections([source, target, other], 'lantern', 'dst')
    expect([...shown.always, ...shown.onDemand].map(item => item.entryId).sort()).toEqual(['dst', 'src'])
  })

  it('counts pending proposals and stale entries for the tab label', () => {
    expect(memoryReviewCount({ pendingProposals: 2, stale: 1 })).toBe(3)
    expect(memoryReviewCount(null)).toBe(0)
  })

  it('tells which stale entries still reach agents', () => {
    expect(staleStillLoads(entry('a', { kind: 'do_not', staleReason: 'anchor_gone' }))).toBe(true)
    expect(staleStillLoads(entry('b', { locked: true, status: 'pinned', staleReason: 'anchor_changed' }))).toBe(true)
    expect(staleStillLoads(entry('c', { status: 'pinned', staleReason: 'anchor_changed' }))).toBe(false)
    expect(staleStillLoads(entry('d', { kind: 'do_not', status: 'archived', staleReason: 'anchor_gone' }))).toBe(false)
  })

  it('reads the reason and the comma-joined unpin list from a prefix_full error', () => {
    const full = { code: 'invalid_params', data: { reason: 'memory.prefix_full', params: { unpin: 'e1,e2' } } }
    expect(memoryErrorReason(full)).toBe('memory.prefix_full')
    expect(prefixFullUnpin(full)).toEqual(['e1', 'e2'])
    expect(prefixFullUnpin({ data: { reason: 'memory.prefix_full', params: {} } })).toEqual([])
    expect(prefixFullUnpin({ data: { reason: 'memory.locked' } })).toBeUndefined()
    expect(prefixFullUnpin(new Error('boom'))).toBeUndefined()
  })

  it('sends only changed fields and clears a quote with null', () => {
    const original = memoryDraftOf({ kind: 'decision_log', title: 'Night palette', statement: 'Teal and amber', rationale: 'Mood', authorQuote: 'Keep it cold', rejectedOptions: [], scopeTags: ['ep1'] })
    expect(memoryEditsOf(original, { ...original })).toEqual({})
    expect(memoryEditsOf(original, { ...original, title: ' Night palette  ', authorQuote: '' })).toEqual({ authorQuote: null })
    expect(memoryEditsOf(original, { ...original, scopeTags: 'ep1，ep2, ep2' })).toEqual({ scopeTags: ['ep1', 'ep2'] })
  })

  it('keeps rejected options only on decision logs and requires both halves of each', () => {
    const draft = { ...emptyMemoryDraft(), title: 'Lens', statement: '35mm', rejectedOptions: [{ label: 'Fisheye', reason: '' }] }
    expect(memoryDraftValid(draft)).toBe(false)
    expect(memoryDraftValid({ ...draft, rejectedOptions: [{ label: 'Fisheye', reason: 'Distorts faces' }] })).toBe(true)
    expect(memoryInputOf({ ...draft, kind: 'visual_directive' }).rejectedOptions).toEqual([])
    expect(memoryDraftValid({ ...draft, rejectedOptions: [], title: 'Two\nlines' })).toBe(false)
  })

  it('groups conflicting proposals side by side and leaves the rest single', () => {
    const groups = proposalGroups([
      proposal('p3', { status: 'conflict', conflictsWith: ['p1'], createdAt: 3 }),
      proposal('p2', { createdAt: 2 }),
      proposal('p1', { status: 'conflict', conflictsWith: ['p3'], createdAt: 1 }),
    ])
    expect(groups.map(group => group.kind === 'single' ? group.proposal.proposalId : group.proposals.map(item => item.proposalId))).toEqual([['p1', 'p3'], 'p2'])
  })

  it('reviews the digest of the target as shown and nothing for a new entry', () => {
    const entries = new Map([['e1', entry('e1')]])
    expect(reviewedOf(proposal('p', { action: 'update', targetEntryId: 'e1' }), entries)).toEqual([{ entryId: 'e1', contentDigest: 'digest-e1' }])
    expect(reviewedOf(proposal('q'), entries)).toEqual([])
  })

  // -- Phase 2 ---------------------------------------------------------------------

  it('never preselects or bulk-selects a review-only proposal, nor one that needs an edit first', () => {
    const list = [proposal('plain'), proposal('locked', { reviewOnly: true }), proposal('drifted', { action: 'update', targetEntryId: 'e1', needsRecheck: true }), proposal('other')]
    expect([...bulkSelection(list)]).toEqual(['plain', 'other'])
    expect(bulkSelection([proposal('only', { reviewOnly: true })]).size).toBe(0)
  })

  it('groups open run proposals in a fixed order and keeps them out of the online list', () => {
    const run: MemoryRunView = {
      runId: 'r', sessionId: 's1', trigger: 'manual', scope: { kind: 'project' }, startedAt: 1, changeGroups: 0,
      budget: { maxItems: 200, maxChars: 60_000, turnMs: 600_000, usedItems: 0, usedChars: 0 },
      proposals: [
        proposal('late', { runId: 'r', group: 'merge_repair', createdAt: 3 }), proposal('done', { runId: 'r', group: 'audit', status: 'accepted' }),
        proposal('first', { runId: 'r', group: 'audit', createdAt: 1 }), proposal('hygiene', { runId: 'r', group: 'prefix_hygiene', createdAt: 2 }),
      ],
    }
    const open = openRunProposals(run)
    expect(open.map(item => item.proposalId)).toEqual(['first', 'hygiene', 'late'])
    expect(runProposalGroups(open).map(section => [section.group, section.proposals.map(item => item.proposalId)])).toEqual([['audit', ['first']], ['prefix_hygiene', ['hygiene']], ['merge_repair', ['late']]])
    expect(onlineProposals([...run.proposals, proposal('online')]).map(item => item.proposalId)).toEqual(['online'])
    expect(memoryRunStatus(run)).toBe('active')
    expect(memoryRunStatus({ acceptedAt: 2 })).toBe('accepted')
    expect(memoryRunStatus({ acceptedAt: 2, revertedAt: 3 })).toBe('reverted')
  })

  it('sends the digest an editor opened with, and the shown one for every other entry the proposal touches', () => {
    const entries = new Map([['t', entry('t')], ['d1', entry('d1')], ['d2', entry('d2')]])
    const merge = proposal('m', { action: 'merge', targetEntryId: 't', mergeEntryIds: [{ entryId: 'd1', baseRevision: 1 }, { entryId: 'd2', baseRevision: 1 }] })
    expect(reviewedOf(merge, entries, new Map([['t', 'opened-t']]))).toEqual([{ entryId: 't', contentDigest: 'opened-t' }, { entryId: 'd1', contentDigest: 'digest-d1' }, { entryId: 'd2', contentDigest: 'digest-d2' }])
    expect(reviewedOf(proposal('c'), entries)).toEqual([])
  })

  it('keeps each proposal’s frozen digests apart, so one editor never borrows another item’s newer view of the same entry', () => {
    const entries = new Map([['a', entry('a', { contentDigest: 'revision-2' })], ['b', entry('b')]])
    const link = proposal('l', { action: 'link', targetEntryId: 'a', link: { toId: 'b', relation: 'depends_on' } })
    const update = proposal('u', { action: 'update', targetEntryId: 'a' })
    const frozen = openedDigests(update, new Map([['a', entry('a', { contentDigest: 'revision-1' })]]))
    expect(reviewedOf(link, entries)).toEqual([{ entryId: 'a', contentDigest: 'revision-2' }])
    expect(reviewedOf(update, entries, frozen)).toEqual([{ entryId: 'a', contentDigest: 'revision-1' }])
  })

  it('submits an online merge with the digests of its target and every duplicate', () => {
    const entries = new Map([['keep', entry('keep')], ['dupe', entry('dupe')]])
    const merge = proposal('m', { action: 'merge', targetEntryId: 'keep', mergeEntryIds: [{ entryId: 'dupe', baseRevision: 1 }] })
    expect(reviewedOf(merge, entries)).toEqual([{ entryId: 'keep', contentDigest: 'digest-keep' }, { entryId: 'dupe', contentDigest: 'digest-dupe' }])
    expect([...openedDigests(merge, entries).keys()]).toEqual(['keep', 'dupe'])
  })

  it('lists links in both directions, outgoing first, skipping ends that are not listed', () => {
    const entries = new Map([['a', entry('a', { title: 'Alpha' })], ['b', entry('b', { title: 'Beta' })], ['c', entry('c', { title: 'Gamma' })]])
    const links = [
      { fromId: 'c', toId: 'a', relation: 'constrains' as const, createdAt: 1 }, { fromId: 'a', toId: 'b', relation: 'refines' as const, createdAt: 1 },
      { fromId: 'a', toId: 'b', relation: 'depends_on' as const, createdAt: 1 }, { fromId: 'a', toId: 'gone', relation: 'depends_on' as const, createdAt: 1 },
    ]
    expect(entryLinks('a', links, entries).map(item => [item.direction, item.link.relation, item.other.title])).toEqual([['out', 'depends_on', 'Beta'], ['out', 'refines', 'Beta'], ['in', 'constrains', 'Gamma']])
    expect(entryLinks('b', links, entries).map(item => [item.direction, item.other.title])).toEqual([['in', 'Alpha'], ['in', 'Alpha']])
  })

  it('previews asset versions, setting covers and visual slots, and compares only versions and visual or changed slots', () => {
    const anchor = (patch: Partial<MemoryAnchorView>): MemoryAnchorView => ({ ordinal: 0, role: 'subject', optionIndex: null, targetKind: 'node', targetId: 'n', pinnedRevision: null, quote: null, frozen: { label: 'Label' }, ...patch })
    expect(anchorMedia(anchor({ targetKind: 'asset_version', targetId: 'av', frozen: { label: 'Poster v2', kind: 'image' } }))).toEqual({ kind: 'image', assetVersionId: 'av' })
    expect(anchorMedia(anchor({ targetKind: 'asset_version', targetId: 'av', frozen: { label: 'Theme v1', kind: 'audio' } }))).toBeNull()
    expect(anchorMedia(anchor({ targetKind: 'entity', frozen: { label: 'Mara', coverAssetVersionId: 'cover' } }))).toEqual({ kind: 'image', assetVersionId: 'cover' })
    expect(anchorMedia(anchor({ targetKind: 'slot', pinnedRevision: 3, frozen: { label: 'Shot r3', kind: 'video' } }))).toBe('slot')
    expect(anchorMedia(anchor({ targetKind: 'slot', pinnedRevision: 3, frozen: { label: 'Draft r3', kind: 'text' } }))).toBeNull()
    expect(anchorCompares(anchor({ targetKind: 'asset_version' }))).toBe(true)
    expect(anchorCompares(anchor({ targetKind: 'slot', pinnedRevision: 2, frozen: { label: 'x', kind: 'image' } }))).toBe(true)
    expect(anchorCompares(anchor({ targetKind: 'slot', pinnedRevision: 2, frozen: { label: 'x', kind: 'text' } }))).toBe(false)
    expect(anchorCompares(anchor({ targetKind: 'slot', pinnedRevision: 2, frozen: { label: 'x', kind: 'text' }, staleReason: 'changed' }))).toBe(true)
    expect(anchorCompares(anchor({ targetKind: 'node' }))).toBe(false)
  })
})

describe('series memory and skill drafts (RFC 0057 Phase 3)', () => {
  const series = (patch: Partial<NonNullable<MemoryEntryView['series']>> = {}): NonNullable<MemoryEntryView['series']> =>
    ({ seriesMemoryId: 'sm1', seriesRevision: 2, seriesBaseRevision: 1, modifiedLocally: false, ...patch })
  const item = (seriesMemoryId: string, patch: Partial<SeriesMemoryView> = {}): SeriesMemoryView => ({
    seriesMemoryId, kind: 'decision_log', ...patch,
    latest: { revision: 3, kind: 'decision_log', title: `Title ${seriesMemoryId}`, statement: 'Warm light', rationale: 'Mood', rejectedOptions: [], scopeTags: [], publishedAt: 1, ...patch.latest },
  })

  it('counts only open copies whose series moved past the pinned revision', () => {
    const entries = [
      entry('newer', { series: series({ latestSeriesRevision: 3 }) }),
      entry('same', { series: series({ latestSeriesRevision: 2 }) }),
      entry('unknown', { series: series() }),
      entry('archived', { status: 'archived', series: series({ latestSeriesRevision: 5 }) }),
      entry('plain'),
    ]
    expect(seriesMemoryUpdateCount(entries)).toBe(1)
    expect(seriesMemoryBadges(entries[0]!)).toEqual({ revision: 2, newer: true, modified: false })
    expect(seriesMemoryBadges(entry('local', { series: series({ modifiedLocally: true }) })).modified).toBe(true)
    expect(seriesMemoryBadges(entry('plain'))).toEqual({ revision: undefined, newer: false, modified: false })
  })

  it('lists series memory this project does not use, counting a closed copy as unused', () => {
    const entries = new Map([entry('open'), entry('gone', { status: 'archived' })].map(value => [value.entryId, value]))
    const items = [item('a'), item('b', { linkedEntryId: 'open' }), item('c', { linkedEntryId: 'gone' }), item('d', { linkedEntryId: 'deleted' })]
    expect(unusedSeriesMemory(items, entries).map(value => value.seriesMemoryId)).toEqual(['a', 'c', 'd'])
    expect(unusedSeriesMemory(items, entries, 'title c').map(value => value.seriesMemoryId)).toEqual(['c'])
    expect(unusedSeriesMemory(items, entries, 'MOOD')).toHaveLength(3)
  })

  it('recognises the series_moved conflict and nothing else', () => {
    expect(memorySeriesMoved({ code: 'revision_conflict', data: { reason: 'memory.series_moved' } })).toBe(true)
    expect(memorySeriesMoved({ code: 'revision_conflict', data: { reason: 'memory.revision_conflict' } })).toBe(false)
    expect(memorySeriesMoved({ code: 'forbidden', data: { reason: 'memory.series_moved' } })).toBe(false)
    expect(memorySeriesMoved(null)).toBe(false)
  })

  it('makes skill names the library accepts', () => {
    for (const title of ['Warm light: always', 'a\\b/c', '  .hidden.  ', 'con', 'COM1.txt', '<>|?*', 'x'.repeat(90), '暖光 light'])
      expect(SkillContent.shape.name.safeParse(skillNameOf(title, 'Fallback')).success, title).toBe(true)
    expect(skillNameOf('Warm light: always', 'Fallback')).toBe('Warm light always')
    expect(skillNameOf('con', 'Fallback')).toBe('Fallback')
    expect(skillNameOf('<>|?*', 'Fallback')).toBe('Fallback')
  })

  it('composes a SKILL.md with valid frontmatter and no entry ids', () => {
    const copy: SkillDraftCopy = {
      kind: kind => kind === 'do_not' ? 'Do not' : 'Decision', multiName: 'Project taste', description: titles => `Taste from ${titles}`,
      titleJoin: ', ', intro: 'Written from project memory.', kindLine: kind => `Kind: ${kind}`, why: 'Why', quote: 'In my words', rejected: 'Ruled out',
      option: (label, reason) => `${label}: ${reason}`,
    }
    const one = composeSkillDraft([entry('mem_1', { title: 'Warm "light"', statement: 'Keep it warm', rationale: 'Mood', authorQuote: 'line one\nline two', rejectedOptions: [{ label: 'Neon', reason: 'Too cold' }] })], copy)
    expect(one.filename).toBe('SKILL.md')
    expect(one.content).not.toContain('mem_1')
    const [, front, body] = one.content.split(/^---$/m)
    const fields = Object.fromEntries(front!.trim().split('\n').map(line => [line.slice(0, line.indexOf(':')), JSON.parse(line.slice(line.indexOf(':') + 1))]))
    expect(fields).toEqual({ name: 'Warm light', description: 'Taste from Warm "light"' })
    expect(SkillContent.safeParse({ ...fields, body }).success).toBe(true)
    expect(body).toContain('> line one\n> line two')
    expect(body).toContain('- Neon: Too cold')
    const many = composeSkillDraft([entry('mem_a', { title: 'A' }), entry('mem_b', { title: 'B', kind: 'do_not' })], copy)
    expect(many.content).toMatch(/^---\nname: "Project taste"\ndescription: "Taste from A, B"\n---\n/)
    expect(many.content).toContain('*Kind: Do not*')
  })
})

describe('series memory and meter review fixes (RFC 0057 Phase 3)', () => {
  const series = (patch: Partial<NonNullable<MemoryEntryView['series']>> = {}) => ({ seriesMemoryId: 'sm', seriesRevision: 1, seriesBaseRevision: 1, latestSeriesRevision: 2, modifiedLocally: false, ...patch })
  const diff = (entryRevision: number, latest: number) => ({ entry: { revision: entryRevision }, latest: { revision: latest } })

  it('treats a comparison as current only while the entry and series revisions it was read at still hold', () => {
    const live = entry('mem_a', { revision: 4, series: series() })
    expect(seriesDiffCurrent(diff(4, 2), live)).toBe(true)
    expect(seriesDiffCurrent(null, live)).toBe(false)
    // A local edit since the read, a newer series revision, or a lost pin make it stale
    expect(seriesDiffCurrent(diff(4, 2), { ...live, revision: 5 })).toBe(false)
    expect(seriesDiffCurrent(diff(4, 2), { ...live, series: series({ latestSeriesRevision: 3 }) })).toBe(false)
    expect(seriesDiffCurrent(diff(4, 2), { revision: 4 })).toBe(false)
  })

  it('tells a stale comparison and a voided publish choice apart from other refusals', () => {
    const refusal = (code: string, reason: string) => ({ code, data: { reason } })
    expect(seriesCompareStale(refusal('revision_conflict', 'memory.series_moved'))).toBe(true)
    expect(seriesCompareStale(refusal('revision_conflict', 'memory.revision_conflict'))).toBe(true)
    expect(seriesCompareStale(refusal('invalid_params', 'memory.series_required'))).toBe(false)
    expect(seriesChoiceExpired(refusal('revision_conflict', 'memory.series_required'))).toBe(true)
    // Outside a choice, a missing link is an ordinary refusal shown as an error
    expect(seriesChoiceExpired(refusal('invalid_params', 'memory.series_required'))).toBe(false)
  })

  it('counts on the meter only the habits a turn carries, and names omitted ones', () => {
    const prefix = { soft: 1200, hard: 1500, reserve: 300 }
    expect(memoryMeterOf({ ...prefix, tokens: 1500, habits: 239, habitsOmitted: true })).toEqual({ lines: 1200, habits: 0, omitted: 239 })
    expect(memoryMeterOf({ ...prefix, tokens: 839, habits: 239 })).toEqual({ lines: 539, habits: 239, omitted: 0 })
    expect(memoryMeterOf({ ...prefix, tokens: 300 })).toEqual({ lines: 0, habits: 0, omitted: 0 })
  })
})
