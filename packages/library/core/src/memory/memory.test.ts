import { afterEach, beforeEach, expect, it } from 'vitest'
import { isMemoryForgotten, MEMORY_BUDGET, type MemoryEntryInput, type MemoryForgotten, type MemoryProposalInput } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { worstCasePrefix } from './entries'
import { packTurnMemory } from './pack'
import { createMemoryService, type MemoryService } from './service'
import { sweepMemory } from './sweep'

let db: SpaceDb
let memory: MemoryService
let clock = 1000
let serial = 0
const rid = () => `request-${++serial}`
// Built at runtime so the repository itself never contains a key-shaped literal
const fakeKey = () => ['sk', 'a1B2c3D4e5F6g7H8i9J0kLmN'].join('-')

beforeEach(() => {
  clock = 1000
  db = openSpaceDb(':memory:')
  memory = createMemoryService({ db, now: () => clock })
  db.insert(s.operations).values({ id: 'op', actorKind: 'user', createdAt: 1 }).run()
  db.insert(s.nodes).values({ id: 'node1', kind: 'text', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1 }).run()
  db.insert(s.slots).values({ id: 'slot1', nodeId: 'node1', slotKey: 'main', contentType: 'text', currentRevision: 1 }).run()
  db.insert(s.slotRevisions).values({ slotId: 'slot1', revision: 1, textBody: 'Morning. The lantern stays unlit until the end.', operationId: 'op', createdAt: 1 }).run()
  for (const id of ['sessionA', 'sessionB']) db.insert(s.sessions).values({ id, agentKind: 'codex', title: id, createdAt: 1 }).run()
})
afterEach(() => db.$client.close())

let turnSerial = 0
function turn(sessionId: string, text = 'Go on', authorInput = false) {
  const n = ++turnSerial
  db.insert(s.messages).values({ id: `message${n}`, sessionId, text, deliveryState: 'delivered', createdAt: n, authorInput }).run()
  db.insert(s.turns).values({ id: `turn${n}`, sessionId, messageId: `message${n}`, status: 'running' }).run()
  return { turnId: `turn${n}`, messageId: `message${n}` }
}
const entry = (input: Partial<MemoryEntryInput> = {}): MemoryEntryInput => ({ kind: 'visual_directive', title: 'Night rain', statement: 'One rain-soaked night, cold key light', ...input })
/** A fresh request never replays a forget tombstone; narrow its result for the assertions. */
function live<T>(result: T): Exclude<T, MemoryForgotten> {
  if (isMemoryForgotten(result)) throw new Error('unexpected forget tombstone')
  return result as Exclude<T, MemoryForgotten>
}
const create = (input: Partial<MemoryEntryInput> = {}, status?: 'active' | 'pinned' | 'cold') => live(memory.create({ requestId: rid(), entry: entry(input), ...(status ? { status } : {}) }))
function propose(sessionId: string, proposal: MemoryProposalInput, t = turn(sessionId)) {
  return memory.propose({ sessionId, turnId: t.turnId, agentKind: 'codex' }, { requestId: rid(), proposals: [proposal] }).proposals[0]!
}
const fkClean = () => expect(db.$client.prepare('PRAGMA foreign_key_check').all()).toEqual([])
const reason = (value: string) => expect.objectContaining({ details: expect.objectContaining({ reason: value }) })

it('confirms on the first author write, defaults do_not to pinned and keeps a revision per change', () => {
  expect(db.select().from(s.memoryState).all()).toEqual([])
  const rule = create({ kind: 'do_not', title: 'No frontal face before shot 12' })
  expect(rule).toMatchObject({ status: 'pinned', revision: 1, origin: 'author' })
  expect(db.select().from(s.memoryState).all()).toEqual([{ id: 1, confirmedAt: 1000, sessionId: null, autoOrganize: null }])
  expect(memory.list({}, 'ui').state.confirmed).toBe(true)
  const edited = live(memory.update({ requestId: rid(), entryId: rule.entryId, expectedRevision: 1, edits: { statement: 'Hide the face until shot 12' } }))
  expect(edited.revision).toBe(2)
  expect(memory.get({ entryId: rule.entryId }, 'ui').revisions?.map(row => row.revision)).toEqual([2, 1])
  expect(() => memory.update({ requestId: rid(), entryId: rule.entryId, expectedRevision: 1, edits: { title: 'Stale' } })).toThrow(reason('memory.revision_conflict'))
})

it('replays a request id and refuses a changed payload', () => {
  const params = { requestId: rid(), entry: entry() }
  expect(memory.create(params)).toEqual(memory.create(params))
  expect(() => memory.create({ ...params, entry: entry({ title: 'Other' }) })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
})

it('refuses key-shaped text on author writes and proposals without echoing it', () => {
  let error: unknown
  try { create({ statement: `use ${fakeKey()}` }) } catch (caught) { error = caught }
  expect(error).toMatchObject({ code: 'invalid_params', details: { reason: 'memory.secret_like' } })
  expect(JSON.stringify(error)).not.toContain(fakeKey())
  expect(() => propose('sessionA', { action: 'create', entry: entry({ rationale: fakeKey() }), reason: 'Keep it' })).toThrow(reason('memory.secret_like'))
})

it('allows one proposal per turn, counting endorsements folded into another session', () => {
  const a = turn('sessionA')
  const first = propose('sessionA', { action: 'create', entry: entry(), reason: 'Settled today' }, a)
  expect(first).toMatchObject({ status: 'pending', endorsed: false })
  expect(() => propose('sessionA', { action: 'create', entry: entry({ title: 'Second' }), reason: 'Also' }, a)).toThrow(reason('memory.proposal_limit'))
  // The same content from another session folds into the first proposal and uses that session's turn
  const b = turn('sessionB')
  expect(propose('sessionB', { action: 'create', entry: entry({ title: ' night  RAIN ' }), reason: 'Seen too' }, b)).toEqual({ proposalId: first.proposalId, status: 'pending', endorsed: true })
  expect(() => propose('sessionB', { action: 'create', entry: entry({ title: 'Other' }), reason: 'More' }, b)).toThrow(reason('memory.proposal_limit'))
  expect(memory.proposalList({ status: 'open' }, 'ui').items[0]!.endorsements).toBe(1)
})

it('supersedes within a session, marks cross-session rivals as conflicts and scopes agent lists to their session', () => {
  const target = create()
  const update = (sessionId: string, statement: string) => propose(sessionId, { action: 'update', targetEntryId: target.entryId, baseRevision: 1, entry: entry({ statement }), reason: 'Refine' })
  const older = update('sessionA', 'Colder light')
  const newer = update('sessionA', 'Even colder light')
  expect(memory.proposalList({ status: 'all' }, 'ui').items.find(item => item.proposalId === older.proposalId)?.status).toBe('superseded')
  const rival = update('sessionB', 'Warm light')
  expect(rival.status).toBe('conflict')
  const ui = memory.proposalList({ status: 'open' }, 'ui').items
  expect(ui.map(item => item.status)).toEqual(['conflict', 'conflict'])
  expect(ui.find(item => item.proposalId === newer.proposalId)?.conflictsWith).toEqual([rival.proposalId])
  const agent = memory.proposalList({ status: 'open' }, 'agent', 'sessionB').items
  expect(agent.map(item => item.proposalId)).toEqual([rival.proposalId])
  expect(agent[0]!.conflictsWith).toBeUndefined()
  // Two unrelated unanchored do_not creates never conflict
  expect(propose('sessionA', { action: 'create', entry: entry({ kind: 'do_not', title: 'No dusk' }), reason: 'Rule' }).status).toBe('pending')
  expect(propose('sessionB', { action: 'create', entry: entry({ kind: 'do_not', title: 'No crowds' }), reason: 'Rule' }).status).toBe('pending')
})

it('accepts only with a fresh reviewed digest, requires edits after content drift and refuses a locked participant', () => {
  const target = create()
  const p = propose('sessionA', { action: 'update', targetEntryId: target.entryId, baseRevision: 1, entry: entry({ statement: 'Colder' }), reason: 'Refine' })
  const resolve = (extra: object = {}) => live(memory.proposalResolve({ requestId: rid(), proposalId: p.proposalId, accept: true, reviewed: [{ entryId: target.entryId, contentDigest: target.contentDigest }], ...extra }))
  // A status-only change keeps the digest and the proposal valid
  memory.setStatus({ requestId: rid(), entryId: target.entryId, expectedRevision: 1, status: 'cold' })
  expect(memory.proposalList({}, 'ui').items[0]!.needsRecheck).toBe(false)
  // A content change makes the reviewed digest stale and requires edits
  const edited = live(memory.update({ requestId: rid(), entryId: target.entryId, expectedRevision: 2, edits: { title: 'Rain night' } }))
  expect(() => resolve()).toThrow(reason('memory.reviewed_changed'))
  expect(memory.proposalList({}, 'ui').items[0]!.needsRecheck).toBe(true)
  const fresh = [{ entryId: target.entryId, contentDigest: edited.contentDigest }]
  expect(() => resolve({ reviewed: fresh })).toThrow(reason('memory.recheck_required'))
  const locked = live(memory.setLocked({ requestId: rid(), entryId: target.entryId, expectedRevision: 3, locked: true }))
  expect(() => resolve({ reviewed: [{ entryId: target.entryId, contentDigest: locked.contentDigest }], edits: { statement: 'Colder still' } })).toThrow(reason('memory.locked'))
  memory.setLocked({ requestId: rid(), entryId: target.entryId, expectedRevision: 4, locked: false })
  const result = resolve({ reviewed: [{ entryId: target.entryId, contentDigest: locked.contentDigest }], edits: { statement: 'Colder still' } })
  expect(result.entry).toMatchObject({ statement: 'Colder still', revision: 6 })
  expect(() => resolve({ reviewed: fresh })).toThrow(reason('memory.proposal_resolved'))
})

it('verifies quotes against author-typed messages only', () => {
  const typed = turn('sessionA', 'Keep the lantern unlit, always.', true)
  const generated = turn('sessionA', 'Keep the lantern unlit, always.', false)
  const quoted = (source: string) => ({ action: 'create' as const, entry: entry({ authorQuote: 'lantern unlit' }), authorQuoteSource: { source: 'message' as const, id: source }, reason: 'Author said so' })
  expect(() => propose('sessionA', quoted(generated.messageId))).toThrow(reason('memory.quote_unverified'))
  expect(() => propose('sessionA', { ...quoted(typed.messageId), entry: entry({ authorQuote: 'lantern lit' }) })).toThrow(reason('memory.quote_unverified'))
  expect(propose('sessionA', quoted(typed.messageId)).status).toBe('pending')
})

it('marks anchors stale on content change and gone on deletion, and pauses non-do_not entries from the prefix', () => {
  const pinned = create({ anchors: [{ targetKind: 'slot', targetId: 'slot1' }] }, 'pinned')
  const rule = create({ kind: 'do_not', title: 'Lantern stays unlit', anchors: [{ targetKind: 'quote', targetId: 'slot1', quote: { find: 'lantern stays unlit' } }] })
  db.insert(s.slotRevisions).values({ slotId: 'slot1', revision: 2, textBody: 'Dusk. Nothing about lamps.', operationId: 'op', createdAt: 2 }).run()
  db.update(s.slots).set({ currentRevision: 2 }).where(eq(s.slots.id, 'slot1')).run()
  db.transaction(tx => { sweepMemory(tx, clock) })
  expect(memory.get({ entryId: pinned.entryId }, 'ui').entry.staleReason).toBe('anchor_changed')
  const packed = db.transaction(tx => packTurnMemory(tx, { sessionId: 'sessionA', slotIds: [], nodeIds: [], assetVersionIds: [] }, clock))
  expect(packed.prefix).toEqual([{ entryId: rule.entryId, kind: 'do_not', title: 'Lantern stays unlit', stale: true }])
  db.update(s.nodes).set({ deletedAt: 5 }).where(eq(s.nodes.id, 'node1')).run()
  db.transaction(tx => { sweepMemory(tx, clock) })
  expect(memory.get({ entryId: rule.entryId }, 'ui').entry.staleReason).toBe('anchor_gone')
  // Repair is refused while the target is gone, so an orphan cannot be silently re-admitted
  expect(() => memory.update({ requestId: rid(), entryId: pinned.entryId, expectedRevision: 1, repinAnchors: true })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
})

it.each([['Chinese', '夜'], ['English', 'N']])('refuses growth past the hard cap with worst-case accounting (%s titles)', (_, char) => {
  let refused: unknown
  for (let i = 0; i < 80 && !refused; i++) {
    try { create({ kind: 'do_not', title: `${char.repeat(78)}${String(i).padStart(2, '0')}` }) } catch (error) { refused = error }
  }
  expect(refused).toMatchObject({ code: 'invalid_params', details: { reason: 'memory.prefix_full' } })
  expect(db.transaction(tx => worstCasePrefix(tx))).toBeLessThanOrEqual(MEMORY_BUDGET.prefixHard)
  // Shrinking stays allowed at the cap
  const last = memory.list({ limit: 1 }, 'ui').items[0]!
  expect(live(memory.setStatus({ requestId: rid(), entryId: last.entryId, expectedRevision: last.revision, status: 'archived' })).status).toBe('archived')
})

it('demotes least recently referenced pins past the soft budget but never do_not or locked entries', () => {
  const locked = memory.create({ requestId: rid(), entry: entry({ title: `Locked ${'x'.repeat(70)}` }), status: 'pinned', locked: true })
  const ids: string[] = []
  for (let i = 0; i < 40; i++) {
    clock += 1
    ids.push(create({ title: `Pin ${i} ${'y'.repeat(70)}` }, 'pinned').entryId)
  }
  const statuses = new Map(memory.list({ limit: 100 }, 'ui').items.map(item => [item.entryId, item.status]))
  expect(statuses.get(locked.entryId)).toBe('pinned')
  expect(statuses.get(ids[0]!)).toBe('cold')
  expect(statuses.get(ids.at(-1)!)).toBe('pinned')
  expect(memory.list({}, 'ui').state.prefix.tokens - MEMORY_BUDGET.prefixReserve).toBeLessThanOrEqual(MEMORY_BUDGET.prefixSoft)
  // The tab lists what Tier A moved; agents never get the list; Undo (a re-pin) takes an entry off it
  const demoted = memory.list({}, 'ui').state.demoted
  expect(demoted).toContain(ids[0])
  expect(demoted).not.toContain(locked.entryId)
  expect(memory.list({}, 'agent').state.demoted).toEqual([])
  // Demotions that arrived with a package predate this project's confirmation, so they never offer Undo
  const confirmedAt = db.select().from(s.memoryState).get()!.confirmedAt
  db.update(s.memoryState).set({ confirmedAt: clock + 1 }).run()
  expect(memory.list({}, 'ui').state.demoted).toEqual([])
  db.update(s.memoryState).set({ confirmedAt }).run()
  const first = memory.get({ entryId: ids[0]! }, 'ui').entry
  memory.setStatus({ requestId: rid(), entryId: first.entryId, expectedRevision: first.revision, status: 'pinned' })
  expect(memory.list({}, 'ui').state.demoted).not.toContain(ids[0])
})

it('reports usage counters and resets them without forgetting the references Tier A relies on', () => {
  const pinned = create({ title: 'Kept' }, 'pinned')
  propose('sessionA', { action: 'create', entry: entry({ title: 'Rain' }), reason: 'Said twice' })
  const rejected = propose('sessionB', { action: 'create', entry: entry({ title: 'Snow' }), reason: 'Once' })
  memory.proposalResolve({ requestId: rid(), proposalId: rejected.proposalId, accept: false, rejectReason: 'Not this film' })
  memory.query({ text: 'Kept' }, 'agent', 'codex')
  const usage = memory.usage({})
  expect(usage.proposals).toMatchObject({ proposed: 2, rejected: 1 })
  expect(usage.agents).toEqual([{ agentKind: 'codex', queries: 1, proposals: 2 }])
  expect(usage.entries).toEqual([expect.objectContaining({ entryId: pinned.entryId, title: 'Kept', reads: 1 })])
  expect(usage.since).toBeUndefined()
  clock += 5
  const reset = memory.usageReset({ requestId: rid() })
  expect(reset).toMatchObject({ since: clock, proposals: { proposed: 0, rejected: 0 }, agents: [], entries: [] })
  expect(db.select().from(s.memoryTelemetry).where(eq(s.memoryTelemetry.subjectId, pinned.entryId)).all().map(row => row.metric)).toEqual(['referenced'])
})

it('forgets an entry and leaves no dangling references', () => {
  const first = create()
  const { entry: second } = live(memory.supersede({ requestId: rid(), entryId: first.entryId, expectedRevision: 1, entry: entry({ statement: 'Two nights now' }) }))
  const accepted = propose('sessionA', { action: 'demote', targetEntryId: second.entryId, baseRevision: 1, reason: 'Rarely needed' })
  memory.proposalResolve({ requestId: rid(), proposalId: accepted.proposalId, accept: true, reviewed: [{ entryId: second.entryId, contentDigest: second.contentDigest }] })
  const open = propose('sessionB', { action: 'archive', targetEntryId: second.entryId, baseRevision: 2, reason: 'Obsolete' })
  memory.forget({ requestId: rid(), entryId: second.entryId, expectedRevision: 2 })
  fkClean()
  expect(memory.get({ entryId: first.entryId }, 'ui').entry).toMatchObject({ status: 'superseded' })
  expect(memory.get({ entryId: first.entryId }, 'ui').entry.supersededBy).toBeUndefined()
  const proposals = memory.proposalList({ status: 'all' }, 'ui').items
  expect(proposals.find(item => item.proposalId === open.proposalId)).toMatchObject({ status: 'expired' })
  expect(proposals.find(item => item.proposalId === accepted.proposalId)).toMatchObject({ status: 'accepted' })
  expect(proposals.find(item => item.proposalId === accepted.proposalId)?.resolvedEntryId).toBeUndefined()
  expect(db.select().from(s.memoryTelemetry).where(eq(s.memoryTelemetry.subjectId, second.entryId)).all()).toEqual([])
})

it('hides unconfirmed imported memory from agents until the author confirms it', () => {
  create({ kind: 'do_not', title: 'No dusk' })
  db.delete(s.memoryState).run()
  expect(memory.list({}, 'agent').items).toEqual([])
  expect(memory.query({ text: 'dusk' }, 'agent', 'codex').items).toEqual([])
  const packed = db.transaction(tx => packTurnMemory(tx, { sessionId: 'sessionA', slotIds: [], nodeIds: [], assetVersionIds: [] }, clock))
  expect(packed).toMatchObject({ prefix: [], awaitingConfirmation: true })
  // An author write on top of unconfirmed entries does not confirm them
  create({ title: 'Another' })
  expect(memory.list({}, 'agent').items).toEqual([])
  memory.confirm({ requestId: rid() })
  expect(memory.list({}, 'agent').items).toHaveLength(2)
})

it('exports MEMORY.md grouped by kind without session ids', () => {
  create({ kind: 'do_not', title: 'No *dusk*' })
  create({ kind: 'decision_log', title: 'Ending', statement: 'Quiet ending', rejectedOptions: [{ label: 'Explosion', reason: 'Too loud' }] })
  const { markdown } = memory.export({})
  expect(markdown).toContain('## Do not')
  expect(markdown).toContain('No \\*dusk\\*')
  expect(markdown).toContain('- Explosion: Too loud')
  expect(markdown).not.toContain('session')
})

it('exports status and links in the Memory tab’s words, never stored enums', () => {
  create({ kind: 'do_not', title: 'No dusk' }, 'active')
  create({ title: 'Pinned' }, 'pinned')
  const cold = create({ title: 'Cold', anchors: [{ targetKind: 'node', targetId: 'node1' }, { role: 'reference', targetKind: 'slot', targetId: 'slot1' }] }, 'cold')
  db.update(s.nodes).set({ deletedAt: 5 }).where(eq(s.nodes.id, 'node1')).run()
  create({ title: 'Touch' })
  const { markdown } = memory.export({})
  expect(markdown.match(/· always loaded/g)).toHaveLength(2)
  expect(markdown).toContain(`\`${cold.entryId}\` · on demand · needs attention`)
  expect(markdown).toContain('Linked to: text (deleted); text · main r1 (reference, deleted)')
  for (const raw of ['Anchors:', '· pinned', '· active', '· cold', 'subject ', '(gone)']) expect(markdown).not.toContain(raw)
})

// -- Phase 1 review regressions --------------------------------------------------

it('keeps every omitted field on a title-only edit, a repair and an edited acceptance', () => {
  const full = { kind: 'decision_log' as const, rationale: 'Mood', rejectedOptions: [{ label: 'Handheld', reason: 'Too shaky' }], scopeTags: ['ep1'], anchors: [{ targetKind: 'node' as const, targetId: 'node1' }] }
  const kept = { rationale: 'Mood', rejectedOptions: [{ label: 'Handheld', reason: 'Too shaky' }], scopeTags: ['ep1'] }
  const target = create(full)
  const edited = live(memory.update({ requestId: rid(), entryId: target.entryId, expectedRevision: 1, edits: { title: 'Rain night' } }))
  expect(edited).toMatchObject({ title: 'Rain night', ...kept })
  expect(edited.anchors).toHaveLength(1)
  const repaired = live(memory.update({ requestId: rid(), entryId: target.entryId, expectedRevision: 2, edits: { title: 'Rain night again' }, repinAnchors: true }))
  expect(repaired).toMatchObject(kept)
  expect(repaired.anchors).toHaveLength(1)
  const p = propose('sessionA', { action: 'create', entry: entry({ ...full, title: 'Lens' }), reason: 'Settled' })
  const accepted = live(memory.proposalResolve({ requestId: rid(), proposalId: p.proposalId, accept: true, edits: { title: 'Lens, edited' } })).entry!
  expect(accepted).toMatchObject({ title: 'Lens, edited', ...kept })
  expect(accepted.anchors).toHaveLength(1)
})

it('leaves no copy of a forgotten entry in cached responses and never recreates it on replay', () => {
  const params = { requestId: rid(), entry: entry({ statement: 'First private wording' }) }
  const created = memory.create(params)
  memory.update({ requestId: rid(), entryId: created.entryId, expectedRevision: 1, edits: { statement: 'Second private wording' } })
  memory.forget({ requestId: rid(), entryId: created.entryId, expectedRevision: 2 })
  expect(JSON.stringify(db.select().from(s.idempotencyKeys).all())).not.toContain('private wording')
  expect(memory.create(params)).toEqual({ entryId: created.entryId, forgotten: true })
  expect(db.select().from(s.memoryEntries).all()).toEqual([])
  // A changed payload under the same id is still refused: the fingerprint survived
  expect(() => memory.create({ ...params, entry: entry({ title: 'Other' }) })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
})

it('drops proposal text that wrote a forgotten entry', () => {
  const p = propose('sessionA', { action: 'create', entry: entry({ statement: 'Proposed private wording' }), reason: 'Settled' })
  const { entry: made } = live(memory.proposalResolve({ requestId: rid(), proposalId: p.proposalId, accept: true }))
  memory.forget({ requestId: rid(), entryId: made!.entryId, expectedRevision: 1 })
  expect(JSON.stringify(db.select().from(s.memoryProposals).all())).not.toContain('private wording')
  expect(JSON.stringify(db.select().from(s.idempotencyKeys).all())).not.toContain('private wording')
})

it('builds agent aggregates from what the agent may see', () => {
  create({ kind: 'do_not', title: 'No dusk' })
  propose('sessionA', { action: 'create', entry: entry({ title: 'From A' }), reason: 'Settled' })
  expect(memory.list({}, 'agent', 'sessionA').state).toMatchObject({ pendingProposals: 1, conflicts: 0 })
  expect(memory.list({}, 'agent', 'sessionB').state).toMatchObject({ pendingProposals: 0, conflicts: 0 })
  expect(memory.list({}, 'ui').state).toMatchObject({ pendingProposals: 1 })
  db.delete(s.memoryState).run()
  expect(memory.list({}, 'agent', 'sessionB').state).toMatchObject({ confirmed: false, entries: 0, stale: 0, prefix: { tokens: MEMORY_BUDGET.prefixReserve } })
  expect(memory.list({}, 'ui').state.entries).toBe(1)
})

it('refuses key-shaped rejection reasons and frozen anchor labels without echoing them', () => {
  const p = propose('sessionA', { action: 'create', entry: entry(), reason: 'Settled' })
  let error: unknown
  try { memory.proposalResolve({ requestId: rid(), proposalId: p.proposalId, accept: false, rejectReason: `no, ${fakeKey()}` }) } catch (caught) { error = caught }
  expect(error).toMatchObject({ details: { reason: 'memory.secret_like' } })
  expect(JSON.stringify(error)).not.toContain(fakeKey())
  expect(memory.proposalList({ status: 'open' }, 'ui').items).toHaveLength(1)
  db.update(s.nodes).set({ title: `Shot ${fakeKey()}` }).where(eq(s.nodes.id, 'node1')).run()
  expect(() => create({ anchors: [{ targetKind: 'node', targetId: 'node1' }] })).toThrow(reason('memory.secret_like'))
  expect(() => propose('sessionB', { action: 'create', entry: entry({ anchors: [{ targetKind: 'node', targetId: 'node1' }] }), reason: 'Link' })).toThrow(reason('memory.secret_like'))
})

it('refuses to accept a proposal past 14 days or from an archived session', () => {
  const old = propose('sessionA', { action: 'create', entry: entry({ title: 'Old' }), reason: 'Settled' })
  clock += 15 * 24 * 60 * 60 * 1000
  expect(() => memory.proposalResolve({ requestId: rid(), proposalId: old.proposalId, accept: true })).toThrow(reason('memory.proposal_expired'))
  const archived = propose('sessionB', { action: 'create', entry: entry({ title: 'Archived' }), reason: 'Settled' })
  db.update(s.sessions).set({ archivedAt: clock }).where(eq(s.sessions.id, 'sessionB')).run()
  expect(() => memory.proposalResolve({ requestId: rid(), proposalId: archived.proposalId, accept: true })).toThrow(reason('memory.proposal_expired'))
  expect(db.select().from(s.memoryEntries).all()).toEqual([])
})

it('keeps decisions about two passages of one manuscript apart', () => {
  const quoted = (find: string) => ({ action: 'create' as const, entry: entry({ kind: 'continuity_fact', title: find, anchors: [{ targetKind: 'quote' as const, targetId: 'slot1', quote: { find } }] }), reason: 'Keep it' })
  propose('sessionA', quoted('Morning'))
  propose('sessionA', quoted('lantern stays unlit'))
  expect(memory.proposalList({ status: 'open' }, 'ui').items).toHaveLength(2)
})

it('keeps two passages that differ only in case apart within one session', () => {
  db.insert(s.nodes).values({ id: 'node2', kind: 'text', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1 }).run()
  db.insert(s.slots).values({ id: 'slot2', nodeId: 'node2', slotKey: 'main', contentType: 'text', currentRevision: 1 }).run()
  db.insert(s.slotRevisions).values({ slotId: 'slot2', revision: 1, textBody: 'EVE WAITS. The hall empties, and much later, Eve waits.', operationId: 'op', createdAt: 1 }).run()
  const quoted = (find: string) => ({ action: 'create' as const, entry: entry({ kind: 'continuity_fact', title: find, anchors: [{ targetKind: 'quote' as const, targetId: 'slot2', quote: { find } }] }), reason: 'Keep it' })
  // The shout and the whisper are two passages, so one does not supersede the other even from the same session
  const shout = propose('sessionA', quoted('EVE WAITS.'))
  const whisper = propose('sessionA', quoted('Eve waits.'))
  expect([shout.status, whisper.status]).toEqual(['pending', 'pending'])
  expect(memory.proposalList({ status: 'open' }, 'ui').items.map(item => item.proposalId).sort()).toEqual([shout.proposalId, whisper.proposalId].sort())
})

it('clears a session’s old alternative when it endorses the rival', () => {
  const target = create()
  const update = (sessionId: string, statement: string) => propose(sessionId, { action: 'update', targetEntryId: target.entryId, baseRevision: 1, entry: entry({ statement }), reason: 'Refine' })
  const mine = update('sessionA', 'Colder light')
  const theirs = update('sessionB', 'Warm light')
  expect(theirs.status).toBe('conflict')
  expect(update('sessionA', 'Warm light')).toEqual({ proposalId: theirs.proposalId, status: 'pending', endorsed: true })
  const all = memory.proposalList({ status: 'all' }, 'ui').items
  expect(all.find(item => item.proposalId === mine.proposalId)?.status).toBe('superseded')
  expect(all.find(item => item.proposalId === theirs.proposalId)?.status).toBe('pending')
})

it('never commits more open proposals than the cap', () => {
  for (let n = 0; n <= 50; n++) propose('sessionA', { action: 'create', entry: entry({ title: `Idea ${n}` }), reason: 'Maybe' })
  expect(memory.proposalList({ status: 'open' }, 'ui').items).toHaveLength(50)
})
