// RFC 0057 Phase 2 backend: links, Forget with run changes, Organize memory runs, anchor health on every write path,
// one-hop slices and the milestone trigger.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { isMemoryForgotten, MEMORY_BUDGET, METHODS, type MemoryEntryInput, type MemoryForgotten, type MemoryProposalInput } from '@vis/protocol'
import { and, appendEvent, eq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { detachSeriesEntities } from '../series-entities'
import { refreshMemoryHealth } from './health'
import { packTurnMemory } from './pack'
import {
  assertRunBudgetLeft, bindRunTurn, chargeRunBudget, dueAutoOrganize, memoryRunMessageRequestId, organizerRun, runLowerBound, startAutoOrganizeRun,
} from './runs'
import { runRow } from './run-state'
import { createMemoryService, type MemoryService } from './service'

let db: SpaceDb
let memory: MemoryService
let clock = 1000
let serial = 0
const rid = () => `request-${++serial}`

beforeEach(() => {
  clock = 1000
  db = openSpaceDb(':memory:')
  memory = createMemoryService({ db, now: () => clock })
  db.insert(s.operations).values({ id: 'op', actorKind: 'user', createdAt: 1 }).run()
  db.insert(s.nodes).values({ id: 'node1', kind: 'text', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1 }).run()
  db.insert(s.slots).values({ id: 'slot1', nodeId: 'node1', slotKey: 'main', contentType: 'text', currentRevision: 1 }).run()
  db.insert(s.slotRevisions).values({ slotId: 'slot1', revision: 1, textBody: 'Morning. The lantern stays unlit until the end.', operationId: 'op', createdAt: 1 }).run()
  for (const id of ['root', 'child', 'other']) {
    db.insert(s.workItems).values({ id, title: id, workDir: '', status: 'in_progress', createdBy: { kind: 'user' }, statusChangedAt: 1, createdAt: 1, ...(id === 'child' ? { parentId: 'root' } : {}) }).run()
  }
  db.insert(s.sessions).values({ id: 'organizer', agentKind: 'codex', agentModel: 'model-a', title: 'Organizer', workItemId: 'root', createdAt: 1 }).run()
  db.insert(s.sessions).values({ id: 'sessionB', agentKind: 'codex', title: 'B', workItemId: 'other', createdAt: 1 }).run()
  db.insert(s.sessions).values({ id: 'loose', agentKind: 'codex', title: 'Loose', createdAt: 1 }).run()
})
afterEach(() => db.$client.close())

let turnSerial = 0
function turn(sessionId: string, text = 'Go on') {
  const n = ++turnSerial
  db.insert(s.messages).values({ id: `message${n}`, sessionId, text, deliveryState: 'delivered', createdAt: n }).run()
  db.insert(s.turns).values({ id: `turn${n}`, sessionId, messageId: `message${n}`, status: 'running' }).run()
  return { turnId: `turn${n}`, messageId: `message${n}` }
}
const entry = (input: Partial<MemoryEntryInput> = {}): MemoryEntryInput => ({ kind: 'production_note', title: 'Night rain', statement: 'One rain-soaked night', ...input })
function live<T>(result: T): Exclude<T, MemoryForgotten> {
  if (isMemoryForgotten(result)) throw new Error('unexpected forget tombstone')
  return result as Exclude<T, MemoryForgotten>
}
const create = (input: Partial<MemoryEntryInput> = {}, status?: 'active' | 'pinned' | 'cold') => live(memory.create({ requestId: rid(), entry: entry(input), ...(status ? { status } : {}) }))
const view = (id: string) => memory.get({ entryId: id }, 'ui')
const digest = (id: string) => ({ entryId: id, contentDigest: view(id).entry.contentDigest })
const fkClean = () => expect(db.$client.prepare('PRAGMA foreign_key_check').all()).toEqual([])
const reason = (value: string) => expect.objectContaining({ details: expect.objectContaining({ reason: value }) })

function startRun(scope: Parameters<MemoryService['runStart']>[0]['scope'] = { kind: 'project' }, budget?: { maxItems: number; maxChars: number }) {
  memory.setSession({ requestId: rid(), sessionId: 'organizer' })
  return memory.runStart({ requestId: rid(), sessionId: 'organizer', scope, ...(budget ? { budget } : {}) })
}
function proposeInRun(runId: string, proposals: MemoryProposalInput[], t = turn('organizer'), sessionId = 'organizer') {
  return memory.propose({ sessionId, turnId: t.turnId, agentKind: 'codex' }, { requestId: rid(), runId, proposals }).proposals
}
// Every item carries the same digests here; the review-fix tests below give each item its own
const accept = (runId: string, proposalIds: string[], reviewed: { entryId: string; contentDigest: string }[] = []) =>
  live(memory.runAccept({ requestId: rid(), runId, items: proposalIds.map(proposalId => ({ proposalId, reviewed })) }))

// -- Links -------------------------------------------------------------------------

it('links two entries idempotently, refuses a self link, lists links on get and drops them when an entry is forgotten', () => {
  const a = create({ title: 'A' })
  const b = create({ title: 'B' })
  const first = live(memory.link({ requestId: rid(), fromId: a.entryId, toId: b.entryId, relation: 'depends_on' }))
  const again = live(memory.link({ requestId: rid(), fromId: a.entryId, toId: b.entryId, relation: 'depends_on' }))
  expect(again.link).toEqual(first.link)
  expect(() => memory.link({ requestId: rid(), fromId: a.entryId, toId: a.entryId, relation: 'refines' })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  expect(view(a.entryId).links).toEqual([first.link])
  expect(view(b.entryId).links).toEqual([first.link])
  // The Memory tab reads every link of a page with the list; agents never get them there
  expect(memory.list({ limit: 1 }, 'ui').links).toEqual([first.link])
  expect(memory.list({}, 'ui').links).toEqual([first.link])
  expect(memory.list({}, 'agent', 'organizer').links).toBeUndefined()
  // Linking is not content: no revision bump
  expect(view(a.entryId).entry.revision).toBe(1)
  expect(memory.unlink({ requestId: rid(), fromId: a.entryId, toId: b.entryId, relation: 'depends_on' })).toEqual({ removed: true })
  expect(memory.unlink({ requestId: rid(), fromId: a.entryId, toId: b.entryId, relation: 'depends_on' })).toEqual({ removed: false })
  memory.link({ requestId: rid(), fromId: b.entryId, toId: a.entryId, relation: 'constrains' })
  memory.forget({ requestId: rid(), entryId: a.entryId, expectedRevision: 1 })
  expect(db.select().from(s.memoryLinks).all()).toEqual([])
  fkClean()
})

it('adds one hop of links to the slice after every direct match, keeping stale do_not entries with their warning', () => {
  const anchored = create({ title: 'Lantern', anchors: [{ targetKind: 'slot', targetId: 'slot1' }] })
  const related = create({ title: 'Lamp oil', statement: 'Oil runs out in act two' })
  const rule = create({ kind: 'do_not', title: 'No lit lamps', statement: 'Never light a lamp' }, 'active')
  const unrelated = create({ title: 'Unrelated' })
  memory.link({ requestId: rid(), fromId: related.entryId, toId: anchored.entryId, relation: 'refines' })
  memory.link({ requestId: rid(), fromId: anchored.entryId, toId: rule.entryId, relation: 'constrains' })
  const pack = () => db.transaction(tx => packTurnMemory(tx, { sessionId: 'sessionB', slotIds: ['slot1'], nodeIds: ['node1'], assetVersionIds: [] }, clock))
  expect(pack().slice.map(item => item.entryId)).toEqual([anchored.entryId, rule.entryId, related.entryId])
  expect(pack().slice.map(item => item.entryId)).not.toContain(unrelated.entryId)
  // The same input yields the same order
  expect(pack().slice).toEqual(pack().slice)
})

// -- Health ------------------------------------------------------------------------

it('marks anchors stale from canvas events in the same transaction, ignores layout moves and rechecks quotes only for changed text', () => {
  const pinned = create({ anchors: [{ targetKind: 'slot', targetId: 'slot1' }] }, 'pinned')
  const rule = create({ kind: 'do_not', title: 'Lantern stays unlit', anchors: [{ targetKind: 'quote', targetId: 'slot1', quote: { find: 'lantern stays unlit' } }] })
  // A layout move appends node.updated only: nothing is read, nothing changes
  const moved = db.transaction(tx => {
    tx.update(s.nodes).set({ x: 50 }).where(eq(s.nodes.id, 'node1')).run()
    appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: 'node1', payload: {} }, clock)
    return refreshMemoryHealth(tx, clock)
  })
  expect(moved).toEqual([])
  const touched = db.transaction(tx => {
    tx.insert(s.slotRevisions).values({ slotId: 'slot1', revision: 2, textBody: 'Dusk. Nothing about lamps.', operationId: 'op', createdAt: 2 }).run()
    tx.update(s.slots).set({ currentRevision: 2 }).where(eq(s.slots.id, 'slot1')).run()
    appendEvent(tx, { type: 'slot.revised', entityType: 'slot', entityId: 'slot1', payload: {} }, clock)
    return refreshMemoryHealth(tx, clock)
  })
  expect(touched.sort()).toEqual([pinned.entryId, rule.entryId].sort())
  expect(view(pinned.entryId).entry.staleReason).toBe('anchor_changed')
  expect(view(rule.entryId).entry.staleReason).toBe('anchor_changed')
  // A second pass with no new events changes nothing
  expect(db.transaction(tx => refreshMemoryHealth(tx, clock))).toEqual([])
  // The stale do_not keeps loading with its warning in the prefix and in a matching slice
  const packed = db.transaction(tx => packTurnMemory(tx, { sessionId: 'sessionB', slotIds: ['slot1'], nodeIds: ['node1'], assetVersionIds: [] }, clock))
  expect(packed.prefix).toEqual([{ entryId: rule.entryId, kind: 'do_not', title: 'Lantern stays unlit', stale: true }])
  expect(packed.slice.map(item => [item.entryId, item.stale])).toEqual([[rule.entryId, true]])
})

it('marks a deleted node and its child slots gone, and entity revisions changed, through explicit changes', () => {
  db.insert(s.entities).values({ id: 'ent1', kind: 'character', name: 'Eve', description: '', refs: [], revision: 1, createdAt: 1, updatedAt: 1 }).run()
  const onSlot = create({ title: 'Slot', anchors: [{ targetKind: 'slot', targetId: 'slot1' }] })
  const onEntity = create({ title: 'Eve', anchors: [{ targetKind: 'entity', targetId: 'ent1' }] })
  db.transaction(tx => {
    tx.update(s.entities).set({ revision: 2 }).where(eq(s.entities.id, 'ent1')).run()
    refreshMemoryHealth(tx, clock, { entityIds: ['ent1'] })
  })
  expect(view(onEntity.entryId).entry.staleReason).toBe('anchor_changed')
  db.transaction(tx => {
    tx.update(s.nodes).set({ deletedAt: 5 }).where(eq(s.nodes.id, 'node1')).run()
    refreshMemoryHealth(tx, clock, { nodeIds: ['node1'] })
  })
  expect(view(onSlot.entryId).entry.staleReason).toBe('anchor_gone')
})

// -- Organize memory runs ----------------------------------------------------------

it('needs a linked memory session to start a run, and binds the organizer turn its task message started', () => {
  expect(() => memory.runStart({ requestId: rid(), sessionId: 'organizer', scope: { kind: 'project' } })).toThrow(reason('memory.session_required'))
  expect(() => memory.setSession({ requestId: rid(), sessionId: 'loose' })).toThrow(expect.objectContaining({ code: 'forbidden' }))
  const run = startRun()
  expect(run).toMatchObject({ sessionId: 'organizer', trigger: 'manual', budget: { maxItems: 200, maxChars: 60000, usedItems: 0, usedChars: 0, turnMs: 600000 } })
  expect(memory.list({}, 'ui').state.organizer).toEqual({ sessionId: 'organizer', autoOrganize: null, activeRunId: run.runId })
  // An unrelated turn of the same session stays ordinary
  const other = turn('organizer')
  expect(db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: other.turnId }))).toBeUndefined()
  const task = turn('organizer', 'Memory task: organize')
  db.insert(s.idempotencyKeys).values({ requestId: memoryRunMessageRequestId(run.runId), method: 'session.sendMessage', fingerprint: 'f', result: { messageId: task.messageId }, createdAt: 1 }).run()
  expect(db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: task.turnId }))?.turnId).toBe(task.turnId)
  expect(db.transaction(tx => organizerRun(tx, task.turnId))?.id).toBe(run.runId)
  expect(db.transaction(tx => organizerRun(tx, other.turnId))).toBeUndefined()
})

it('requires an active run of the caller session and a group, bypasses the per-turn limit and caps a run at 30', () => {
  const run = startRun()
  const t = turn('organizer')
  const create1 = (title: string): MemoryProposalInput => ({ action: 'create', entry: entry({ title }), group: 'audit', reason: 'Seen twice' })
  expect(() => proposeInRun(run.runId, [{ action: 'create', entry: entry(), reason: 'x' }], t)).toThrow(reason('memory.group_required'))
  expect(() => proposeInRun(run.runId, [create1('x')], turn('sessionB'), 'sessionB')).toThrow(reason('memory.run_session_mismatch'))
  expect(() => memory.propose({ sessionId: 'organizer', turnId: t.turnId, agentKind: 'codex' }, { requestId: rid(), proposals: [create1('x')] })).toThrow(reason('memory.group_outside_run'))
  const many = Array.from({ length: 30 }, (_, i) => create1(`Note ${i}`))
  expect(proposeInRun(run.runId, many, t)).toHaveLength(30)
  expect(() => proposeInRun(run.runId, [create1('One more')], t)).toThrow(reason('memory.proposal_limit'))
  // The same turn may still make its one online proposal
  expect(memory.propose({ sessionId: 'organizer', turnId: t.turnId, agentKind: 'codex' }, { requestId: rid(), proposals: [{ action: 'create', entry: entry({ title: 'Online' }), reason: 'x' }] }).proposals[0]!.status).toBe('pending')
  // Run proposals are outside the shared online cap and are accepted only through runAccept
  const runProposal = db.select().from(s.memoryProposals).where(eq(s.memoryProposals.runId, run.runId)).get()!
  expect(() => memory.proposalResolve({ requestId: rid(), proposalId: runProposal.id, accept: true })).toThrow(reason('memory.run_accept_required'))
  accept(run.runId, [runProposal.id])
  expect(() => proposeInRun(run.runId, [create1('Late')])).toThrow(reason('memory.run_not_active'))
})

it('keeps run proposals in their own lane: they neither supersede nor conflict with online proposals', () => {
  const target = create({ title: 'Target' })
  const online = memory.propose({ sessionId: 'organizer', turnId: turn('organizer').turnId, agentKind: 'codex' },
    { requestId: rid(), proposals: [{ action: 'demote', targetEntryId: target.entryId, baseRevision: 1, reason: 'Old' }] }).proposals[0]!
  const run = startRun()
  const [inRun] = proposeInRun(run.runId, [{ action: 'archive', targetEntryId: target.entryId, baseRevision: 1, group: 'prefix_hygiene', reason: 'Finished' }])
  const status = (id: string) => db.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, id)).get()!.status
  expect([status(online.proposalId), status(inRun!.proposalId)]).toEqual(['pending', 'pending'])
  const reverted = live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(reverted.withdrawn).toEqual([inRun!.proposalId])
  expect(status(online.proposalId)).toBe('pending')
})

it('refuses archive and merge of a locked entry at propose time and marks do_not or locked participants review-only', () => {
  const locked = live(memory.create({ requestId: rid(), entry: entry({ title: 'Locked' }), locked: true }))
  const rule = create({ kind: 'do_not', title: 'No dusk' })
  const run = startRun()
  expect(() => proposeInRun(run.runId, [{ action: 'archive', targetEntryId: locked.entryId, baseRevision: 1, group: 'prefix_hygiene', reason: 'x' }])).toThrow(reason('memory.locked'))
  // A merge would supersede the locked duplicate
  const target = create({ title: 'Target' })
  expect(() => proposeInRun(run.runId, [{ action: 'merge', targetEntryId: target.entryId, baseRevision: 1, entry: entry({ title: 'Target' }), mergeEntryIds: [{ entryId: locked.entryId, baseRevision: 1 }], group: 'merge_repair', reason: 'x' }])).toThrow(reason('memory.locked'))
  const [demote, link, plain] = proposeInRun(run.runId, [
    { action: 'demote', targetEntryId: rule.entryId, baseRevision: 1, group: 'prefix_hygiene', reason: 'x' },
    { action: 'link', targetEntryId: create({ title: 'C' }).entryId, baseRevision: 1, link: { toId: locked.entryId, relation: 'refines' }, group: 'merge_repair', reason: 'x' },
    { action: 'create', entry: entry({ title: 'Plain' }), group: 'audit', reason: 'x' },
  ])
  const views = new Map(memory.runList({}).runs[0]!.proposals.map(p => [p.proposalId, p.reviewOnly]))
  expect([views.get(demote!.proposalId), views.get(link!.proposalId), views.get(plain!.proposalId)]).toEqual([true, true, false])
})

it('accepts a bundle atomically, records one change group per proposal and refuses overlapping subjects', () => {
  const a = create({ title: 'A' })
  const b = create({ title: 'B' })
  const c = create({ title: 'C' })
  const run = startRun()
  // A link to B and a merge that moves B's edges onto C both change the link A>B: they cannot be separate undo units
  const [link, merge, created] = proposeInRun(run.runId, [
    { action: 'link', targetEntryId: a.entryId, baseRevision: 1, link: { toId: b.entryId, relation: 'depends_on' }, group: 'merge_repair', reason: 'x' },
    { action: 'merge', targetEntryId: c.entryId, baseRevision: 1, mergeEntryIds: [{ entryId: b.entryId, baseRevision: 1 }], entry: entry({ title: 'C' }), group: 'merge_repair', reason: 'x' },
    { action: 'create', entry: entry({ title: 'New' }), group: 'audit', reason: 'x' },
  ])
  const reviewed = [digest(a.entryId), digest(b.entryId), digest(c.entryId)]
  expect(() => accept(run.runId, [created!.proposalId, link!.proposalId, merge!.proposalId], reviewed)).toThrow(reason('memory.run_overlap'))
  // Nothing applied: no new entry, no link, no change rows
  expect(db.select().from(s.memoryEntries).all()).toHaveLength(3)
  expect(db.select().from(s.memoryLinks).all()).toEqual([])
  expect(db.select().from(s.memoryRunChanges).all()).toEqual([])
  // A stale reviewed digest refuses as in proposalResolve
  expect(() => accept(run.runId, [merge!.proposalId], [{ entryId: c.entryId, contentDigest: 'stale' }, digest(b.entryId)])).toThrow(reason('memory.reviewed_changed'))
  const result = accept(run.runId, [link!.proposalId, created!.proposalId], reviewed)
  expect(result.run.acceptedAt).toBe(clock)
  expect(result.run.changeGroups).toBe(2)
  expect(db.select().from(s.memoryRunChanges).where(eq(s.memoryRunChanges.groupId, link!.proposalId)).all().map(row => [row.subjectKind, row.before, row.after !== null]))
    .toEqual([['link', null, true]])
  // A later accept may not touch a subject this run already changed
  expect(() => accept(run.runId, [merge!.proposalId], reviewed)).toThrow(reason('memory.run_overlap'))
  fkClean()
})

it('reverts a merge group with its moved edges as a unit, skips a drifted group while undoing independent ones', () => {
  const keep = create({ title: 'Rain', statement: 'Rain all night' })
  const dupe = create({ title: 'Rain again', statement: 'It rains' })
  const other = create({ title: 'Wet streets' })
  const drift = create({ title: 'Drift' })
  memory.link({ requestId: rid(), fromId: other.entryId, toId: dupe.entryId, relation: 'depends_on' })
  const run = startRun()
  const [merge, update] = proposeInRun(run.runId, [
    { action: 'merge', targetEntryId: keep.entryId, baseRevision: 1, mergeEntryIds: [{ entryId: dupe.entryId, baseRevision: 1 }], entry: entry({ title: 'Rain', statement: 'Rain all night, streets wet' }), group: 'merge_repair', reason: 'Duplicates' },
    { action: 'update', targetEntryId: drift.entryId, baseRevision: 1, entry: entry({ title: 'Drift 2' }), group: 'audit', reason: 'x' },
  ])
  accept(run.runId, [merge!.proposalId, update!.proposalId], [digest(keep.entryId), digest(dupe.entryId), digest(drift.entryId)])
  expect(view(dupe.entryId).entry).toMatchObject({ status: 'superseded', supersededBy: keep.entryId })
  expect(db.select().from(s.memoryLinks).all().map(l => [l.fromId, l.toId])).toEqual([[other.entryId, keep.entryId]])
  // The author edits one group's entry after the run
  memory.update({ requestId: rid(), entryId: drift.entryId, expectedRevision: 2, edits: { statement: 'Author wording' } })
  const result = live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(result.reverted).toEqual([merge!.proposalId])
  expect(result.skipped).toEqual([{ groupId: update!.proposalId, reason: 'drifted' }])
  expect(view(keep.entryId).entry).toMatchObject({ statement: 'Rain all night', status: 'active' })
  expect(view(dupe.entryId).entry).toMatchObject({ status: 'active' })
  expect(view(dupe.entryId).entry.supersededBy).toBeUndefined()
  expect(db.select().from(s.memoryLinks).all().map(l => [l.fromId, l.toId])).toEqual([[other.entryId, dupe.entryId]])
  // Restoring appends a revision; it never rewrites history
  expect(view(keep.entryId).entry.revision).toBe(3)
  expect(view(drift.entryId).entry.title).toBe('Drift 2')
  expect(() => memory.runRevert({ requestId: rid(), runId: run.runId })).toThrow(reason('memory.run_reverted'))
  fkClean()
})

it('removes run-created entries with the Forget cleanup, but skips the group when the author built on them', () => {
  const old = create({ title: 'Old rule' })
  const run = startRun()
  const [supersede, created] = proposeInRun(run.runId, [
    { action: 'supersede', targetEntryId: old.entryId, baseRevision: 1, entry: entry({ title: 'New rule' }), group: 'audit', reason: 'Changed' },
    { action: 'create', entry: entry({ title: 'Fresh' }), group: 'audit', reason: 'x' },
  ])
  const done = accept(run.runId, [supersede!.proposalId, created!.proposalId], [digest(old.entryId)])
  const successor = done.accepted.find(item => item.proposalId === supersede!.proposalId)!.entryId!
  const fresh = done.accepted.find(item => item.proposalId === created!.proposalId)!.entryId!
  // The author links something to the fresh entry: that group must stay
  const mine = create({ title: 'Mine' })
  memory.link({ requestId: rid(), fromId: mine.entryId, toId: fresh, relation: 'refines' })
  const result = live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(result.reverted).toEqual([supersede!.proposalId])
  expect(result.skipped).toEqual([{ groupId: created!.proposalId, reason: 'dependents' }])
  expect(db.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, successor)).get()).toBeUndefined()
  expect(view(old.entryId).entry).toMatchObject({ status: 'active', title: 'Old rule' })
  expect(view(fresh).entry.title).toBe('Fresh')
  fkClean()
})

it('forgets an entry with accepted, pending and run history: the predecessor stays superseded and revert cannot bring it back', () => {
  const old = create({ title: 'Old' })
  const run = startRun()
  const [supersede] = proposeInRun(run.runId, [{ action: 'supersede', targetEntryId: old.entryId, baseRevision: 1, entry: entry({ title: 'Successor' }), group: 'audit', reason: 'x' }])
  const successor = accept(run.runId, [supersede!.proposalId], [digest(old.entryId)]).accepted[0]!.entryId!
  const pending = memory.propose({ sessionId: 'sessionB', turnId: turn('sessionB').turnId, agentKind: 'codex' },
    { requestId: rid(), proposals: [{ action: 'demote', targetEntryId: successor, baseRevision: 1, reason: 'x' }] }).proposals[0]!
  const target = create({ title: 'Linked' })
  memory.link({ requestId: rid(), fromId: target.entryId, toId: successor, relation: 'depends_on' })
  expect(isMemoryForgotten(memory.forget({ requestId: rid(), entryId: successor, expectedRevision: 1 }))).toBe(true)
  expect(view(old.entryId).entry).toMatchObject({ status: 'superseded' })
  expect(view(old.entryId).entry.supersededBy).toBeUndefined()
  expect(db.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, pending.proposalId)).get()!.status).toBe('expired')
  expect(db.select().from(s.memoryRunChanges).where(eq(s.memoryRunChanges.subjectId, successor)).get()).toMatchObject({ forgotten: true, before: null, after: null })
  const result = live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(result.skipped).toEqual([{ groupId: supersede!.proposalId, reason: 'forgotten' }])
  expect(db.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, successor)).get()).toBeUndefined()
  // No cached response still carries the forgotten entry
  expect(db.select().from(s.idempotencyKeys).all().filter(key => JSON.stringify(key.result).includes(successor) && !JSON.stringify(key.result).includes('"forgotten":true'))
    .map(key => key.method).filter(method => method.startsWith('memory.'))).toEqual([])
  fkClean()
})

it('charges the input allowance across successive reads and refuses a read past it', () => {
  const small = startRun({ kind: 'project' }, { maxItems: 5, maxChars: 100 })
  const row = () => db.transaction(tx => runRow(tx, small.runId))
  db.transaction(tx => chargeRunBudget(tx, row(), 3, 40))
  db.transaction(tx => chargeRunBudget(tx, row(), 2, 40))
  expect(row().budget).toMatchObject({ usedItems: 5, usedChars: 80 })
  expect(() => db.transaction(tx => chargeRunBudget(tx, row(), 1, 1))).toThrow(reason('memory.run_budget'))
  expect(() => assertRunBudgetLeft(row())).toThrow(reason('memory.run_budget'))
  expect(row().budget.usedItems).toBe(5)
  // since_last_run reads nothing older than the previous accepted run's start
  expect(db.transaction(tx => runLowerBound(tx, runRow(tx, small.runId)))).toBeNull()
})

it('reverts a run whose task message failed to send, leaving no active run', () => {
  const run = startRun()
  live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(memory.list({}, 'ui').state.organizer?.activeRunId).toBeUndefined()
})

// -- Milestone trigger --------------------------------------------------------------

it('enables the milestone trigger only with a matching session, model and budget, and starts at most one run a day', () => {
  const config = { agentKind: 'codex', model: 'model-a', everyDone: 2, budget: { maxItems: 50, maxChars: 10000 } }
  expect(() => memory.setAutoOrganize({ requestId: rid(), autoOrganize: config })).toThrow(reason('memory.session_required'))
  memory.setSession({ requestId: rid(), sessionId: 'organizer' })
  expect(() => memory.setAutoOrganize({ requestId: rid(), autoOrganize: { ...config, model: 'model-b' } })).toThrow(reason('memory.auto_session_mismatch'))
  expect(() => memory.setAutoOrganize({ requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', budget: config.budget } as never })).toThrow()
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: config })
  expect(db.transaction(tx => dueAutoOrganize(tx, clock))).toBeNull()
  clock += 10
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock }).where(eq(s.workItems.id, 'child')).run()
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock }).where(eq(s.workItems.id, 'other')).run()
  expect(db.transaction(tx => dueAutoOrganize(tx, clock))?.sessionId).toBe('organizer')
  const started = db.transaction(tx => startAutoOrganizeRun(tx, clock))!
  expect(started).toMatchObject({ trigger: 'milestone', scope: { kind: 'since_last_run' }, budget: { maxItems: 50, maxChars: 10000 } })
  // Counters restart and the daily limit holds even when the next milestone is reached at once
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock + 5 }).where(eq(s.workItems.id, 'other')).run()
  db.insert(s.workItems).values({ id: 'more', title: 'more', workDir: '', status: 'done', createdBy: { kind: 'user' }, statusChangedAt: clock + 5, createdAt: 1 }).run()
  expect(db.transaction(tx => dueAutoOrganize(tx, clock + 6))).toBeNull()
  // An open run blocks the next one whatever the day; once it is reverted, the next day may start one
  expect(db.transaction(tx => dueAutoOrganize(tx, clock + 24 * 60 * 60 * 1000))).toBeNull()
  memory.runRevert({ requestId: rid(), runId: started.runId })
  expect(db.transaction(tx => dueAutoOrganize(tx, clock + 6))).toBeNull()
  expect(db.transaction(tx => dueAutoOrganize(tx, clock + 24 * 60 * 60 * 1000))?.sessionId).toBe('organizer')
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: null })
  expect(db.transaction(tx => dueAutoOrganize(tx, clock + 24 * 60 * 60 * 1000))).toBeNull()
})

it('auto-applies only production_note duplicate merges of a milestone run with the option on, and reverts them with the run', () => {
  memory.setSession({ requestId: rid(), sessionId: 'organizer' })
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', everyDone: 1, budget: { maxItems: 50, maxChars: 10000 }, autoMergeProductionNotes: true } })
  const keep = create({ title: 'Lens kit' })
  const dupe = create({ title: 'Lens kit again' })
  const decision = create({ kind: 'decision_log', title: 'Chose rain' })
  const decisionDupe = create({ kind: 'decision_log', title: 'Chose rain too' })
  clock += 10
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock }).where(eq(s.workItems.id, 'other')).run()
  const run = db.transaction(tx => startAutoOrganizeRun(tx, clock))!
  const [notes, decisions] = proposeInRun(run.runId, [
    { action: 'merge', targetEntryId: keep.entryId, baseRevision: 1, mergeEntryIds: [{ entryId: dupe.entryId, baseRevision: 1 }], entry: entry({ title: 'Lens kit' }), group: 'merge_repair', reason: 'Same note' },
    { action: 'merge', targetEntryId: decision.entryId, baseRevision: 1, mergeEntryIds: [{ entryId: decisionDupe.entryId, baseRevision: 1 }], entry: entry({ kind: 'decision_log', title: 'Chose rain' }), group: 'merge_repair', reason: 'Same decision' },
  ])
  const status = (id: string) => db.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, id)).get()!.status
  expect([status(notes!.proposalId), status(decisions!.proposalId)]).toEqual(['accepted', 'pending'])
  expect(view(dupe.entryId).entry.status).toBe('superseded')
  // Auto-apply leaves the run open for proposals; the author's own accept closes it
  expect(memory.runList({}).runs[0]!.acceptedAt).toBeUndefined()
  const result = live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(result.reverted).toEqual([notes!.proposalId])
  expect(view(dupe.entryId).entry.status).toBe('active')
  fkClean()
})

it('marks setting anchors stale in the same transaction when series settings are detached', () => {
  db.insert(s.entities).values({ id: 'linked', kind: 'character', name: 'Eve', description: '', refs: [], revision: 1, seriesEntityId: 'series-eve', seriesRevision: 1, seriesBaseRevision: 1, createdAt: 1, updatedAt: 1 }).run()
  const onLinked = create({ title: 'Eve', anchors: [{ targetKind: 'entity', targetId: 'linked' }] })
  let staleInside: string | null = null
  detachSeriesEntities(db, clock, (tx, ids) => {
    refreshMemoryHealth(tx, clock, { entityIds: ids })
    staleInside = tx.select({ reason: s.memoryEntries.staleReason }).from(s.memoryEntries).where(eq(s.memoryEntries.id, onLinked.entryId)).get()!.reason
  })
  expect(staleInside).toBe('anchor_changed')
  expect(view(onLinked.entryId).entry.staleReason).toBe('anchor_changed')
})

// -- Phase 2 review fixes ------------------------------------------------------------

it('checks each bundle item against the digests its own editor froze, in either order, so a newer author save survives', () => {
  for (const linkFirst of [true, false]) {
    const a = create({ title: `Lantern ${linkFirst}` })
    const b = create({ title: `Oil ${linkFirst}` })
    const run = startRun()
    const [link, update] = proposeInRun(run.runId, [
      { action: 'link', targetEntryId: a.entryId, baseRevision: 1, link: { toId: b.entryId, relation: 'depends_on' }, group: 'merge_repair', reason: 'x' },
      { action: 'update', targetEntryId: a.entryId, baseRevision: 1, entry: entry({ title: `Lantern ${linkFirst}`, statement: 'Agent wording' }), group: 'audit', reason: 'x' },
    ])
    // The update editor opened at revision 1; the author then saved revision 2 elsewhere and the link row reread it
    const frozen = digest(a.entryId)
    memory.update({ requestId: rid(), entryId: a.entryId, expectedRevision: 1, edits: { statement: 'Author wording' } })
    const items = [
      { proposalId: link!.proposalId, reviewed: [digest(a.entryId), digest(b.entryId)] },
      { proposalId: update!.proposalId, edits: { statement: 'Editor wording' }, reviewed: [frozen] },
    ]
    expect(() => memory.runAccept({ requestId: rid(), runId: run.runId, items: linkFirst ? items : [...items].reverse() })).toThrow(reason('memory.reviewed_changed'))
    expect(view(a.entryId).entry).toMatchObject({ revision: 2, statement: 'Author wording' })
    expect(db.select().from(s.memoryLinks).all()).toEqual([])
    expect(db.select().from(s.memoryRunChanges).all()).toEqual([])
    memory.runRevert({ requestId: rid(), runId: run.runId })
  }
})

it('scrubs replayable receipts of a forgotten entry: run views cached before it had an id, and state views naming it', () => {
  const run = startRun()
  const [first, second] = proposeInRun(run.runId, [
    { action: 'create', entry: entry({ title: 'Kept note' }), group: 'audit', reason: 'x' },
    { action: 'create', entry: entry({ title: 'Secret plot twist', statement: 'The lighthouse keeper is the thief' }), group: 'audit', reason: 'x' },
  ])
  // The first accept caches a run view holding the second proposal's text while it is still pending
  const firstAccept = { requestId: rid(), runId: run.runId, items: [{ proposalId: first!.proposalId }] }
  live(memory.runAccept(firstAccept))
  const twist = accept(run.runId, [second!.proposalId]).accepted[0]!.entryId!
  memory.forget({ requestId: rid(), entryId: twist, expectedRevision: 1 })
  expect(JSON.stringify(memory.runAccept(firstAccept))).not.toContain('Secret plot twist')
  expect(JSON.stringify(memory.runList({}))).not.toContain('Secret plot twist')
  const receipts = JSON.stringify(db.select().from(s.idempotencyKeys).all())
  expect(receipts).not.toContain('Secret plot twist')
  expect(receipts).not.toContain('lighthouse keeper')
  fkClean()
})

it('removes a forgotten demoted entry from cached setSession and setAutoOrganize receipts, which still parse as state views', () => {
  const ids: string[] = []
  for (let i = 0; i < 40; i++) {
    clock += 1
    ids.push(create({ title: `Pin ${i} ${'y'.repeat(70)}` }, 'pinned').entryId)
  }
  const demoted = memory.list({}, 'ui').state.demoted[0]!
  const setSession = { requestId: rid(), sessionId: 'organizer' }
  expect(memory.setSession(setSession).demoted).toContain(demoted)
  const setAuto = { requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', everyDone: 2, budget: { maxItems: 50, maxChars: 10000 } } }
  expect(memory.setAutoOrganize(setAuto).demoted).toContain(demoted)
  memory.forget({ requestId: rid(), entryId: demoted, expectedRevision: view(demoted).entry.revision })
  for (const [method, replay] of [['memory.setSession', memory.setSession(setSession)], ['memory.setAutoOrganize', memory.setAutoOrganize(setAuto)]] as const) {
    expect(JSON.stringify(replay)).not.toContain(demoted)
    expect(METHODS[method].result.safeParse(replay).success).toBe(true)
  }
  // Only Forget's own tombstones still name the id
  expect(db.select().from(s.idempotencyKeys).all().filter(key => JSON.stringify(key.result).includes(demoted) && !isMemoryForgotten(key.result))).toEqual([])
})

it('starts a run only in the session the author chose and keeps one open run per project', () => {
  const windowB = createMemoryService({ db, now: () => clock })
  db.insert(s.sessions).values({ id: 'organizer2', agentKind: 'codex', title: 'Organizer 2', workItemId: 'child', createdAt: 1 }).run()
  memory.setSession({ requestId: rid(), sessionId: 'organizer' })
  // Window B switches the memory session after window A chose the organizer
  windowB.setSession({ requestId: rid(), sessionId: 'organizer2' })
  expect(() => memory.runStart({ requestId: rid(), sessionId: 'organizer', scope: { kind: 'project' } }))
    .toThrow(expect.objectContaining({ code: 'revision_conflict', details: expect.objectContaining({ reason: 'memory.session_mismatch' }) }))
  expect(db.select().from(s.memoryRuns).all()).toEqual([])
  // Two starts in the same session: the second, from any window, is refused while the first is open
  const first = windowB.runStart({ requestId: rid(), sessionId: 'organizer2', scope: { kind: 'project' } })
  expect(() => memory.runStart({ requestId: rid(), sessionId: 'organizer2', scope: { kind: 'project' } }))
    .toThrow(expect.objectContaining({ code: 'busy', details: expect.objectContaining({ reason: 'memory.run_already_active' }) }))
  expect(db.select().from(s.memoryRuns).all().map(row => row.id)).toEqual([first.runId])
  memory.runRevert({ requestId: rid(), runId: first.runId })
  // A missing work item is reported without its id
  const missing = (() => {
    try { memory.runStart({ requestId: rid(), sessionId: 'organizer2', scope: { kind: 'work_item', workItemId: 'wi_gone' } }) } catch (error) { return error }
  })()
  expect(missing).toMatchObject({ code: 'not_found', details: { reason: 'memory.work_item_not_found' } })
  expect(JSON.stringify(missing)).not.toContain('wi_gone')
  expect(memory.runStart({ requestId: rid(), sessionId: 'organizer2', scope: { kind: 'project' } }).sessionId).toBe('organizer2')
})

it('refuses a whole bulk accept when an item became review-only, and accepts it on its own in single mode', () => {
  const a = create({ title: 'A' })
  const b = create({ title: 'B' })
  const run = startRun()
  const [link, plain, rule] = proposeInRun(run.runId, [
    { action: 'link', targetEntryId: a.entryId, baseRevision: 1, link: { toId: b.entryId, relation: 'depends_on' }, group: 'merge_repair', reason: 'x' },
    { action: 'create', entry: entry({ title: 'Plain' }), group: 'audit', reason: 'x' },
    { action: 'create', entry: entry({ title: 'Wide lenses only' }), group: 'audit', reason: 'x' },
  ])
  const loaded = [digest(a.entryId)]
  // Another window locks B after the bundle loaded the link as an ordinary row
  memory.setLocked({ requestId: rid(), entryId: b.entryId, expectedRevision: 1, locked: true })
  const reviewOnly = expect.objectContaining({ code: 'forbidden', details: expect.objectContaining({ reason: 'memory.review_only_required' }) })
  expect(() => memory.runAccept({ requestId: rid(), runId: run.runId, items: [{ proposalId: link!.proposalId, reviewed: loaded }, { proposalId: plain!.proposalId }] })).toThrow(reviewOnly)
  expect(db.select().from(s.memoryLinks).all()).toEqual([])
  expect(db.select().from(s.memoryEntries).all()).toHaveLength(2)
  expect(db.select().from(s.memoryRunChanges).all()).toEqual([])
  // An author edit that turns a create into a do_not needs individual review as well
  expect(() => memory.runAccept({ requestId: rid(), runId: run.runId, items: [{ proposalId: rule!.proposalId, edits: { kind: 'do_not' } }] })).toThrow(reviewOnly)
  expect(() => memory.runAccept({ requestId: rid(), runId: run.runId, mode: 'single', items: [{ proposalId: link!.proposalId, reviewed: loaded }, { proposalId: plain!.proposalId }] })).toThrow()
  live(memory.runAccept({ requestId: rid(), runId: run.runId, mode: 'single', items: [{ proposalId: link!.proposalId, reviewed: [digest(a.entryId)] }] }))
  live(memory.runAccept({ requestId: rid(), runId: run.runId, mode: 'single', items: [{ proposalId: rule!.proposalId, edits: { kind: 'do_not' } }] }))
  accept(run.runId, [plain!.proposalId])
  expect(db.select().from(s.memoryLinks).all().map(l => [l.fromId, l.toId])).toEqual([[a.entryId, b.entryId]])
  expect(memory.list({}, 'ui').items.find(item => item.title === 'Wide lenses only')?.kind).toBe('do_not')
  fkClean()
})

it('leaves a production_note merge pending when it would move an edge of a locked do_not entry', () => {
  memory.setSession({ requestId: rid(), sessionId: 'organizer' })
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', everyDone: 1, budget: { maxItems: 50, maxChars: 10000 }, autoMergeProductionNotes: true } })
  const keep = create({ title: 'Lens kit' })
  const dupe = create({ title: 'Lens kit again' })
  const rule = live(memory.create({ requestId: rid(), entry: entry({ kind: 'do_not', title: 'No zoom lenses' }), locked: true }))
  memory.link({ requestId: rid(), fromId: rule.entryId, toId: dupe.entryId, relation: 'depends_on' })
  clock += 10
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock }).where(eq(s.workItems.id, 'other')).run()
  const run = db.transaction(tx => startAutoOrganizeRun(tx, clock))!
  const [merge] = proposeInRun(run.runId, [
    { action: 'merge', targetEntryId: keep.entryId, baseRevision: 1, mergeEntryIds: [{ entryId: dupe.entryId, baseRevision: 1 }], entry: entry({ title: 'Lens kit' }), group: 'merge_repair', reason: 'Same note' },
  ])
  expect(db.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, merge!.proposalId)).get()!.status).toBe('pending')
  expect(memory.runList({}).runs[0]!.proposals[0]!.reviewOnly).toBe(true)
  expect(db.select().from(s.memoryLinks).all().map(l => [l.fromId, l.toId])).toEqual([[rule.entryId, dupe.entryId]])
  expect(() => accept(run.runId, [merge!.proposalId], [digest(keep.entryId), digest(dupe.entryId)])).toThrow(reason('memory.review_only_required'))
})

it('keeps an automatic merge pending when it would push the always-loaded block past its hard cap', () => {
  memory.setSession({ requestId: rid(), sessionId: 'organizer' })
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', everyDone: 1, budget: { maxItems: 50, maxChars: 10000 }, autoMergeProductionNotes: true } })
  const keep = create({ title: 'a' }, 'pinned')
  const dupe = create({ title: 'a again' })
  // Locked pins are never demoted: fill the block until one more would not fit
  for (let i = 0; ; i++) {
    try { memory.create({ requestId: rid(), entry: entry({ title: `Filler ${i} ${'y'.repeat(60)}` }), status: 'pinned', locked: true }) } catch { break }
  }
  const before = memory.list({}, 'ui').state.prefix.tokens
  expect(before).toBeLessThanOrEqual(MEMORY_BUDGET.prefixHard)
  clock += 10
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock }).where(eq(s.workItems.id, 'other')).run()
  const run = db.transaction(tx => startAutoOrganizeRun(tx, clock))!
  // 80 CJK characters cost 80 tokens, more than one filler line, so the merged title cannot fit
  const [merge] = proposeInRun(run.runId, [
    { action: 'merge', targetEntryId: keep.entryId, baseRevision: 1, mergeEntryIds: [{ entryId: dupe.entryId, baseRevision: 1 }], entry: entry({ title: '雨'.repeat(80) }), group: 'merge_repair', reason: 'Same note' },
  ])
  expect(db.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, merge!.proposalId)).get()!.status).toBe('pending')
  expect(view(keep.entryId).entry).toMatchObject({ title: 'a', revision: 1 })
  expect(view(dupe.entryId).entry.status).toBe('active')
  expect(memory.list({}, 'ui').state.prefix.tokens).toBe(before)
  expect(db.select().from(s.memoryRunChanges).all()).toEqual([])
})

it('derives the milestone daily cap from the runs themselves, so reverting and toggling the trigger cannot reset it', () => {
  const config = { agentKind: 'codex', model: 'model-a', everyDone: 1, budget: { maxItems: 50, maxChars: 10000 } }
  memory.setSession({ requestId: rid(), sessionId: 'organizer' })
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: config })
  clock += 10
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock }).where(eq(s.workItems.id, 'other')).run()
  const started = db.transaction(tx => startAutoOrganizeRun(tx, clock))!
  memory.runRevert({ requestId: rid(), runId: started.runId })
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: null })
  clock += 1
  memory.setAutoOrganize({ requestId: rid(), autoOrganize: config })
  clock += 1
  db.update(s.workItems).set({ status: 'done', statusChangedAt: clock }).where(eq(s.workItems.id, 'child')).run()
  expect(db.transaction(tx => dueAutoOrganize(tx, clock))).toBeNull()
  expect(db.transaction(tx => startAutoOrganizeRun(tx, clock))).toBeNull()
  expect(db.select().from(s.memoryRuns).all()).toHaveLength(1)
})

it('guards an unchanged merge target, so revert keeps the whole merge once the author edits the target', () => {
  const keep = create({ title: 'Rain', statement: 'Rain all night' })
  const dupe = create({ title: 'Rain again', statement: 'It rains' })
  const other = create({ title: 'Wet streets' })
  memory.link({ requestId: rid(), fromId: other.entryId, toId: dupe.entryId, relation: 'depends_on' })
  const run = startRun()
  // The merged wording is the target's own: its content stays the same while the duplicate closes and the edge moves
  const [merge] = proposeInRun(run.runId, [
    { action: 'merge', targetEntryId: keep.entryId, baseRevision: 1, mergeEntryIds: [{ entryId: dupe.entryId, baseRevision: 1 }], entry: entry({ title: 'Rain', statement: 'Rain all night' }), group: 'merge_repair', reason: 'Duplicates' },
  ])
  accept(run.runId, [merge!.proposalId], [digest(keep.entryId), digest(dupe.entryId)])
  memory.update({ requestId: rid(), entryId: keep.entryId, expectedRevision: view(keep.entryId).entry.revision, edits: { statement: 'Author wording' } })
  const result = live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(result.skipped).toEqual([{ groupId: merge!.proposalId, reason: 'drifted' }])
  expect(view(dupe.entryId).entry.status).toBe('superseded')
  expect(view(keep.entryId).entry.statement).toBe('Author wording')
  expect(db.select().from(s.memoryLinks).all().map(l => [l.fromId, l.toId])).toEqual([[other.entryId, keep.entryId]])
})

it('keeps a run-created entry on revert when a separate online proposal about it was reviewed, and keeps that record', () => {
  const run = startRun()
  const [created] = proposeInRun(run.runId, [{ action: 'create', entry: entry({ title: 'Fresh' }), group: 'audit', reason: 'x' }])
  const fresh = accept(run.runId, [created!.proposalId]).accepted[0]!.entryId!
  const online = memory.propose({ sessionId: 'sessionB', turnId: turn('sessionB').turnId, agentKind: 'codex' },
    { requestId: rid(), proposals: [{ action: 'update', targetEntryId: fresh, baseRevision: 1, entry: entry({ title: 'Fresh', statement: 'Online wording' }), reason: 'Sharper' }] }).proposals[0]!
  memory.proposalResolve({ requestId: rid(), proposalId: online.proposalId, accept: false, rejectReason: 'Keep mine' })
  const result = live(memory.runRevert({ requestId: rid(), runId: run.runId }))
  expect(result.skipped).toEqual([{ groupId: created!.proposalId, reason: 'dependents' }])
  expect(view(fresh).entry.title).toBe('Fresh')
  expect(db.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, online.proposalId)).get()).toMatchObject({
    status: 'rejected', targetEntryId: fresh, rejectReason: 'Keep mine', payload: { entry: expect.objectContaining({ statement: 'Online wording' }) },
  })
})

it('restores the verified quote source with the words when a run change is reverted', () => {
  db.insert(s.messages).values({ id: 'author-said', sessionId: 'sessionB', text: 'Please keep the lantern dark until the end', deliveryState: 'delivered', authorInput: true, createdAt: 1 }).run()
  const proposed = memory.propose({ sessionId: 'sessionB', turnId: turn('sessionB').turnId, agentKind: 'codex' }, {
    requestId: rid(), proposals: [{ action: 'create', entry: entry({ title: 'Dark lantern', authorQuote: 'keep the lantern dark' }), authorQuoteSource: { source: 'message', id: 'author-said' }, reason: 'Author said so' }],
  }).proposals[0]!
  const id = live(memory.proposalResolve({ requestId: rid(), proposalId: proposed.proposalId, accept: true })).entry!.entryId
  const source = () => db.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, id)).get()!.authorQuoteSource
  expect(source()).toEqual({ source: 'message', id: 'author-said' })
  const run = startRun()
  const [update] = proposeInRun(run.runId, [{ action: 'update', targetEntryId: id, baseRevision: 1, entry: entry({ title: 'Dark lantern' }), group: 'audit', reason: 'x' }])
  live(memory.runAccept({ requestId: rid(), runId: run.runId, items: [{ proposalId: update!.proposalId, edits: { authorQuote: 'my own words' }, reviewed: [digest(id)] }] }))
  expect(source()).toBeNull()
  expect(live(memory.runRevert({ requestId: rid(), runId: run.runId })).reverted).toEqual([update!.proposalId])
  expect(view(id).entry.authorQuote).toBe('keep the lantern dark')
  expect(source()).toEqual({ source: 'message', id: 'author-said' })
})

it('binds the organizer turn to a retried task message, following every retry', () => {
  const run = startRun()
  const retried = turn('organizer', 'Memory task: organize')
  const key = (requestId: string, method: string, result: object) => db.insert(s.idempotencyKeys).values({ requestId, method, fingerprint: 'f', result, createdAt: 1 }).run()
  key(memoryRunMessageRequestId(run.runId), 'session.sendMessage', { messageId: 'sent-first' })
  key('retry-1', 'session.retryMessage', { messageId: 'sent-second', withdrawnMessageId: 'sent-first', deliveryState: 'submitted' })
  key('retry-2', 'session.retryMessage', { messageId: retried.messageId, withdrawnMessageId: 'sent-second', deliveryState: 'submitted' })
  expect(db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: retried.turnId }))?.turnId).toBe(retried.turnId)
  expect(db.transaction(tx => organizerRun(tx, retried.turnId))?.id).toBe(run.runId)
})

it('accepts thirteen disjoint four-duplicate merges in one bulk request', () => {
  const run = startRun()
  const groups = Array.from({ length: 13 }, (_, g) => Array.from({ length: 5 }, (_, i) => create({ title: `Group ${g} note ${i}` })))
  const proposals = proposeInRun(run.runId, groups.map(([keep, ...dupes], g) => ({
    action: 'merge' as const, targetEntryId: keep!.entryId, baseRevision: 1, mergeEntryIds: dupes.map(d => ({ entryId: d.entryId, baseRevision: 1 })),
    entry: entry({ title: `Group ${g} note 0` }), group: 'merge_repair', reason: 'Same note',
  })))
  const items = proposals.map((p, g) => ({ proposalId: p.proposalId, reviewed: groups[g]!.map(e => digest(e.entryId)) }))
  expect(live(memory.runAccept({ requestId: rid(), runId: run.runId, items })).accepted).toHaveLength(13)
  expect(db.select().from(s.memoryEntries).where(eq(s.memoryEntries.status, 'superseded')).all()).toHaveLength(52)
})

it('refuses a new link to an archived or superseded entry, while unlinking an existing one still works', () => {
  const a = create({ title: 'A' })
  const b = create({ title: 'B' })
  const c = create({ title: 'C' })
  memory.link({ requestId: rid(), fromId: a.entryId, toId: b.entryId, relation: 'depends_on' })
  memory.setStatus({ requestId: rid(), entryId: b.entryId, expectedRevision: 1, status: 'archived' })
  expect(() => memory.link({ requestId: rid(), fromId: a.entryId, toId: b.entryId, relation: 'refines' })).toThrow(reason('memory.target_closed'))
  memory.supersede({ requestId: rid(), entryId: c.entryId, expectedRevision: 1, entry: entry({ title: 'C2' }) })
  expect(() => memory.link({ requestId: rid(), fromId: c.entryId, toId: a.entryId, relation: 'refines' })).toThrow(reason('memory.target_closed'))
  expect(memory.unlink({ requestId: rid(), fromId: a.entryId, toId: b.entryId, relation: 'depends_on' })).toEqual({ removed: true })
})

it('seeds the health watermark when the first anchor is verified, so the next layout move rescans nothing', () => {
  const mark = () => db.select().from(s.memoryTelemetry).where(and(eq(s.memoryTelemetry.subjectKind, 'prefix'), eq(s.memoryTelemetry.metric, 'health_seq'))).get()
  expect(mark()).toBeUndefined()
  create({ kind: 'do_not', title: 'Lantern stays unlit', anchors: [{ targetKind: 'quote', targetId: 'slot1', quote: { find: 'lantern stays unlit' } }] })
  const seeded = mark()?.lastValue
  expect(seeded).toBeTypeOf('number')
  db.transaction(tx => {
    appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: 'node1', payload: {} }, clock)
    expect(refreshMemoryHealth(tx, clock)).toEqual([])
  })
  expect(mark()!.lastValue).toBeGreaterThan(seeded!)
})

it('lists runs with open proposals whatever their age, and pages older history before a run', () => {
  const run1 = startRun()
  const [plain] = proposeInRun(run1.runId, [
    { action: 'create', entry: entry({ title: 'Plain' }), group: 'audit', reason: 'x' },
    { action: 'create', entry: entry({ kind: 'do_not', title: 'No dusk' }), group: 'audit', reason: 'x' },
  ])
  accept(run1.runId, [plain!.proposalId])
  const later: string[] = []
  for (let i = 0; i < 3; i++) {
    clock += 1
    const run = startRun()
    memory.runRevert({ requestId: rid(), runId: run.runId })
    later.push(run.runId)
  }
  expect(memory.runList({ limit: 2 }).runs.map(r => r.runId)).toEqual([later[2], later[1]])
  expect(memory.runList({ open: true }).runs.map(r => r.runId)).toEqual([run1.runId])
  expect(memory.runList({ limit: 2, before: later[1] }).runs.map(r => r.runId)).toEqual([later[0], run1.runId])
  expect(memory.runList({ before: 'mrun_missing' }).runs).toEqual([])
})

// -- Final gate fixes --------------------------------------------------------------

it('scrubs receipts of a portable entry id that JSON escapes, so replaying its update returns the tombstone', () => {
  const made = create({ title: 'Harbor', statement: 'Plain harbor note' })
  const portable = 'portable"harbor'
  // Imported packages keep their ids; this one holds a quote, which JSON stores escaped
  db.$client.pragma('foreign_keys = OFF')
  db.update(s.memoryEntries).set({ id: portable }).where(eq(s.memoryEntries.id, made.entryId)).run()
  db.update(s.memoryRevisions).set({ entryId: portable }).where(eq(s.memoryRevisions.entryId, made.entryId)).run()
  db.$client.pragma('foreign_keys = ON')
  const update = { requestId: rid(), entryId: portable, expectedRevision: 1, edits: { statement: 'The harbor master hides the ledger' } }
  live(memory.update(update))
  memory.forget({ requestId: rid(), entryId: portable, expectedRevision: 2 })
  const replay = memory.update(update)
  expect(replay).toEqual({ entryId: portable, forgotten: true })
  expect(JSON.stringify(db.select().from(s.idempotencyKeys).all())).not.toContain('harbor master')
  fkClean()
})

it('forgets an entry with more than a thousand resolved proposals about it, scrubbing receipts that name any of them', () => {
  const made = create({ title: 'Popular' })
  const t = turn('organizer')
  db.transaction(tx => {
    for (let i = 0; i < 1001; i++) {
      tx.insert(s.memoryProposals).values({
        id: `old${i}`, requestId: `old-request-${i}`, sessionId: 'organizer', turnId: t.turnId, action: 'update', targetEntryId: made.entryId, baseRevision: 1,
        payload: { entry: { ...entry({ statement: `Old wording ${i}` }), rationale: '', rejectedOptions: [], scopeTags: [], anchors: [] } }, reason: 'x', fingerprint: `old-fingerprint-${i}`, status: 'rejected', createdAt: 1, resolvedAt: 2,
      }).run()
    }
  })
  // A cached resolve that names only the last proposal, not the entry
  db.insert(s.idempotencyKeys).values({ requestId: 'resolve-old', method: 'memory.proposalResolve', fingerprint: 'f', result: { proposal: { proposalId: 'old1000', reason: 'Old wording 1000' } }, createdAt: 1 }).run()
  memory.forget({ requestId: rid(), entryId: made.entryId, expectedRevision: 1 })
  expect(db.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, made.entryId)).all()).toEqual([])
  expect(db.select().from(s.idempotencyKeys).where(eq(s.idempotencyKeys.requestId, 'resolve-old')).get()?.result).toEqual({ entryId: made.entryId, forgotten: true })
  expect(JSON.stringify(db.select().from(s.memoryProposals).all())).not.toContain('Old wording')
  fkClean()
})

it('binds the organizer turn at the end of a fifty-retry chain', () => {
  const run = startRun()
  const key = (requestId: string, method: string, result: object) => db.insert(s.idempotencyKeys).values({ requestId, method, fingerprint: 'f', result, createdAt: 1 }).run()
  key(memoryRunMessageRequestId(run.runId), 'session.sendMessage', { messageId: 'sent-0' })
  for (let i = 1; i < 50; i++) key(`retry-${i}`, 'session.retryMessage', { messageId: `sent-${i}`, withdrawnMessageId: `sent-${i - 1}`, deliveryState: 'submitted' })
  const last = turn('organizer', 'Memory task: organize')
  key('retry-50', 'session.retryMessage', { messageId: last.messageId, withdrawnMessageId: 'sent-49', deliveryState: 'submitted' })
  expect(db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: last.turnId }))?.turnId).toBe(last.turnId)
  expect(db.transaction(tx => organizerRun(tx, last.turnId))?.id).toBe(run.runId)
})

it('moves an organizer run from a rejected turn to its retry, once, and never to an unrelated turn', () => {
  const run = startRun()
  const key = (requestId: string, method: string, result: object) => db.insert(s.idempotencyKeys).values({ requestId, method, fingerprint: 'f', result, createdAt: 1 }).run()
  const first = turn('organizer', 'Memory task: organize')
  key(memoryRunMessageRequestId(run.runId), 'session.sendMessage', { messageId: first.messageId })
  expect(db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: first.turnId }))?.turnId).toBe(first.turnId)
  // The first dispatch was rejected after packing; Retry queues a copy and its turn is packed next
  db.update(s.turns).set({ status: 'failed' }).where(eq(s.turns.id, first.turnId)).run()
  const retried = turn('organizer', 'Memory task: organize')
  key('retry-first', 'session.retryMessage', { messageId: retried.messageId, withdrawnMessageId: first.messageId, deliveryState: 'submitted' })
  const rebound = db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: retried.turnId }))
  expect(rebound).toMatchObject({ id: run.runId, turnId: retried.turnId, budget: expect.objectContaining({ turnMs: expect.any(Number) }) })
  expect(db.transaction(tx => organizerRun(tx, retried.turnId))?.id).toBe(run.runId)
  expect(db.transaction(tx => organizerRun(tx, first.turnId))).toBeUndefined()
  // Packing the same turn again changes nothing, so no second timer is installed
  expect(db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: retried.turnId }))).toBeUndefined()
  const other = turn('organizer', 'Anything else?')
  expect(db.transaction(tx => bindRunTurn(tx, { sessionId: 'organizer', turnId: other.turnId }))).toBeUndefined()
  expect(db.transaction(tx => organizerRun(tx, retried.turnId))?.id).toBe(run.runId)
})
