import { afterEach, beforeEach, expect, it } from 'vitest'
import { createMemoryService, forgetMemoryDelivery, type MemoryService } from '@vis/library-core'
import { estimateTokens, HABIT_LIMITS, habitSectionTokens, HABITS_LABEL, isMemoryForgotten, MEMORY_BUDGET, type HabitLine } from '@vis/protocol'
import type { CanvasDeliveryPort } from '@vis/domain'
import { appendEvent, eq, openSpaceDb, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'
import { HABITS_OMITTED, type MemoryTurnContext } from '@vis/workbench-core'
import { memoryAwareDelivery, packMemoryForTurn } from './memory-context'

let db: SpaceDb
let memory: MemoryService
let serial = 0
const rid = () => `memory-context-${++serial}`

beforeEach(() => {
  db = openSpaceDb(':memory:')
  memory = createMemoryService({ db, now: () => 1000 })
  for (const id of ['sessionA', 'sessionB']) db.insert(s.sessions).values({ id, agentKind: 'codex', title: id, createdAt: 1 }).run()
})
afterEach(() => db.$client.close())

/** One dispatched turn: pack in the snapshot transaction, then record delivery only if the Agent accepted it. */
function dispatch(sessionId: string, accepted = true, habits: readonly HabitLine[] = []): MemoryTurnContext | undefined {
  const n = ++serial
  db.insert(s.messages).values({ id: `message${n}`, sessionId, text: 'Go on', deliveryState: 'delivered', createdAt: n }).run()
  db.insert(s.turns).values({ id: `turn${n}`, sessionId, messageId: `message${n}`, status: 'running' }).run()
  const context = db.transaction(tx => packMemoryForTurn(tx, { sessionId, refs: [], assetVersionIds: [], habits }, 1000 + n))
  if (accepted && context?.onDelivered) db.transaction(tx => context.onDelivered!(tx, 1000 + n))
  return context
}

it('delivers a superseded rule to every existing session once, marked as withdrawn, with one shared digest', () => {
  const rule = memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No dusk warmth', statement: 'Keep the night cold' } })
  const firstA = dispatch('sessionA')!.block!
  const firstB = dispatch('sessionB')!.block!
  expect(firstA).toBe(firstB)
  expect(firstA).toContain(`[${rule.entryId}] No dusk warmth`)
  // Unchanged memory carries no block on the next turns, only the full copy for a new native conversation
  const unchanged = dispatch('sessionA')!
  expect(unchanged.block).toBeUndefined()
  expect(unchanged.full).toBe(firstA)
  expect(unchanged.onDelivered).toBeUndefined()
  expect(dispatch('sessionB')!.block).toBeUndefined()

  const superseded = memory.supersede({ requestId: rid(), entryId: rule.entryId, expectedRevision: 1, entry: { kind: 'do_not', title: 'No warm light at all', statement: 'Cold only' } })
  if (isMemoryForgotten(superseded)) throw new Error('unexpected forget tombstone')
  const next = superseded.entry
  const a = dispatch('sessionA')!.block!
  const b = dispatch('sessionB')!.block!
  expect(a).toBe(b)
  expect(a).toContain('This block replaces every earlier project-memory block.')
  expect(a).toContain(`Withdrawn since the previous block: [${rule.entryId}]`)
  expect(a).toContain(`[${next.entryId}] No warm light at all`)
  expect(a).not.toContain('No dusk warmth')
  expect(dispatch('sessionA')!.block).toBeUndefined()
  // A fresh conversation never saw the old rule, so its full block lists nothing as withdrawn
  expect(dispatch('sessionA')!.full).not.toContain('Withdrawn')
})

it('re-sends the block after a rejected dispatch and never shows pending proposals', () => {
  memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No crowds', statement: 'Empty streets' } })
  const rejected = dispatch('sessionA', false)!.block
  expect(dispatch('sessionA')!.block).toBe(rejected)
  const n = ++serial
  db.insert(s.messages).values({ id: `message${n}`, sessionId: 'sessionB', text: 'x', deliveryState: 'delivered', createdAt: n }).run()
  db.insert(s.turns).values({ id: `turn${n}`, sessionId: 'sessionB', messageId: `message${n}`, status: 'running' }).run()
  memory.propose({ sessionId: 'sessionB', turnId: `turn${n}`, agentKind: 'codex' }, { requestId: rid(), proposals: [{ action: 'create', entry: { kind: 'do_not', title: 'No rain', statement: 'Dry' }, reason: 'Maybe' }] })
  expect(dispatch('sessionA')!.block).toBeUndefined()
})

it('clears a delivered waiting notice once an on-demand-only import is confirmed', () => {
  memory.create({ requestId: rid(), entry: { kind: 'decision_log', title: 'Lens', statement: '35mm' } })
  db.update(s.memoryState).set({ confirmedAt: null }).run()
  expect(dispatch('sessionA')!.block).toContain('waiting for the author to confirm')
  memory.confirm({ requestId: rid() })
  const cleared = dispatch('sessionA')!
  expect(cleared.block).toContain('This block replaces every earlier project-memory block.')
  expect(cleared.block).not.toContain('waiting for the author')
  expect(dispatch('sessionA')).toBeUndefined()
})

it('sends nothing in a project without memory', () => {
  expect(dispatch('sessionA')).toBeUndefined()
})

it('delivers Working habits in a project without memory, re-sends on change and clears after the last habit goes (RFC 0057 Phase 3)', () => {
  const habits: HabitLine[] = [{ category: 'language', text: 'Report in English' }, { category: 'options', text: 'Offer <two> directions' }]
  const first = dispatch('sessionA', true, habits)!
  expect(first.block).toContain(`${HABITS_LABEL}\n- (language) Report in English\n- (options) Offer &lt;two&gt; directions`)
  expect(first.full).toBe(first.block)
  // Unchanged habits send nothing new; a changed habit changes the digest
  expect(dispatch('sessionA', true, habits)!.block).toBeUndefined()
  const changed = dispatch('sessionA', true, habits.slice(0, 1))!.block!
  expect(changed).not.toContain('(options)')
  // Deleting the last habit sends one empty replacement, then nothing
  const cleared = dispatch('sessionA', true, [])!
  expect(cleared.block).toContain('<project-memory digest="empty">')
  expect(cleared.block).not.toContain(HABITS_LABEL)
  expect(dispatch('sessionA', true, [])).toBeUndefined()
})

it('places habits before Do not: and Pinned:, and keeps habit-free projects at their full line room', () => {
  memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No crowds', statement: 'Empty streets' } })
  memory.create({ requestId: rid(), entry: { kind: 'decision_log', title: 'Lens', statement: '35mm' }, status: 'pinned' })
  const block = dispatch('sessionA', true, [{ category: 'reporting', text: 'Keep reports short' }])!.block!
  const at = (text: string) => block.indexOf(text)
  expect(at(HABITS_LABEL)).toBeGreaterThan(0)
  expect(at(HABITS_LABEL)).toBeLessThan(at('Do not:'))
  expect(at('Do not:')).toBeLessThan(at('Pinned:'))
})

it('omits the habits with a notice when do-not lines leave them no room, never cutting project lines', () => {
  // Filled on a machine without habits: do-not lines are never demoted, so they can hold the whole line room
  let created = 0
  for (let i = 0; ; i++) {
    try { memory.create({ requestId: rid(), entry: { kind: 'do_not', title: `Rule ${i} ${'x'.repeat(70)}`, statement: 'Never' } }); created++ }
    catch { break }
  }
  const habits: HabitLine[] = [{ category: 'language', text: 'Report in English with a short summary first' }]
  const context = dispatch('sessionA', true, habits)!
  const block = context.block!
  expect(block).toContain(HABITS_OMITTED)
  expect(block).not.toContain('Report in English')
  expect(block.match(/\] Rule \d+ /g)).toHaveLength(created)
  expect(created).toBeGreaterThan(10)
  expect(estimateTokens(block)).toBeLessThanOrEqual(MEMORY_BUDGET.prefixHard)
})

it('reports the habits as omitted in the meter state exactly when the rendered block omits them (RFC 0057 Phase 3 review)', () => {
  // Admission filled to the hard cap without habits, then 239 tokens of habits enabled
  for (let i = 0; ; i++) {
    try { memory.create({ requestId: rid(), entry: { kind: 'do_not', title: `Rule ${i} ${'x'.repeat(70)}`, statement: 'Never' } }) }
    catch { break }
  }
  // One Chinese-heavy habit, lengthened until its rendered section measures 239 tokens
  let habits: HabitLine[] = []
  for (let length = 1; length <= HABIT_LIMITS.text && habitSectionTokens(habits) < 239; length++) habits = [{ category: 'language', text: `${'用'.repeat(length)}x` }]
  if (habitSectionTokens(habits) > 239) habits = [{ category: 'language', text: habits[0]!.text.replace(/x$/, '') }]
  expect(habitSectionTokens(habits)).toBe(239)
  const meter = createMemoryService({ db, now: () => 1000, habitTokens: () => habitSectionTokens(habits) })
  const { prefix } = meter.list({}, 'ui').state
  const block = dispatch('sessionA', true, habits)!.block!
  expect(block).toContain(HABITS_OMITTED)
  expect(prefix).toMatchObject({ habits: 239, habitsOmitted: true })
  // The meter counts what the turn carries: the project lines and the reserve, not the 239 habit tokens
  expect(prefix.tokens).toBeLessThanOrEqual(MEMORY_BUDGET.prefixHard)
  expect(prefix.tokens - prefix.reserve + 239 + prefix.reserve).toBeGreaterThan(MEMORY_BUDGET.prefixHard)
  expect(estimateTokens(block)).toBeLessThanOrEqual(prefix.tokens)
  // Without the overflow the habits are counted and carried
  const roomy = createMemoryService({ db: openSpaceDb(':memory:'), now: () => 1000, habitTokens: () => 239 }).list({}, 'ui').state.prefix
  expect(roomy).toMatchObject({ habits: 239, tokens: MEMORY_BUDGET.prefixReserve + 239 })
  expect(roomy).not.toHaveProperty('habitsOmitted')
})

it('marks memory stale inside the transaction of generation delivery and of placeholder release with its child slots (RFC 0057 Phase 2)', () => {
  db.insert(s.operations).values({ id: 'op', actorKind: 'user', createdAt: 1 }).run()
  for (const node of ['delivered', 'placeholder']) {
    db.insert(s.nodes).values({ id: node, kind: 'image', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1 }).run()
    db.insert(s.slots).values({ id: `${node}-slot`, nodeId: node, slotKey: 'main', contentType: 'image', currentRevision: 1 }).run()
    db.insert(s.slotRevisions).values({ slotId: `${node}-slot`, revision: 1, operationId: 'op', createdAt: 1 }).run()
  }
  const make = (slotId: string) => {
    const created = memory.create({ requestId: rid(), entry: { kind: 'production_note', title: slotId, statement: 'Holds', anchors: [{ targetKind: 'slot', targetId: slotId }] } })
    if (isMemoryForgotten(created)) throw new Error('unexpected tombstone')
    return created.entryId
  }
  const onDelivered = make('delivered-slot')
  const onPlaceholder = make('placeholder-slot')
  const stale = (id: string) => db.select({ reason: s.memoryEntries.staleReason }).from(s.memoryEntries).where(eq(s.memoryEntries.id, id)).get()!.reason
  // A delivery port that writes like the canvas service but never calls the canvas onChanged callback
  const port: CanvasDeliveryPort<SpaceTx> = {
    deliverOutput(tx) {
      tx.insert(s.slotRevisions).values({ slotId: 'delivered-slot', revision: 2, operationId: 'op', createdAt: 2 }).run()
      tx.update(s.slots).set({ currentRevision: 2 }).where(eq(s.slots.id, 'delivered-slot')).run()
      appendEvent(tx, { type: 'slot.revised', entityType: 'slot', entityId: 'delivered-slot', payload: {} }, 2)
      return { status: 'delivered', nodeId: 'delivered', slotId: 'delivered-slot', slotRevision: 2 }
    },
    releasePlaceholders(tx) {
      tx.update(s.nodes).set({ deletedAt: 3 }).where(eq(s.nodes.id, 'placeholder')).run()
      appendEvent(tx, { type: 'node.deleted', entityType: 'node', entityId: 'placeholder', payload: {} }, 3)
    },
  }
  const delivery = memoryAwareDelivery(port, () => 2000)
  db.transaction(tx => {
    delivery.deliverOutput(tx, { bindingId: 'b', assetVersionId: 'v' })
    expect(stale(onDelivered)).toBe('anchor_changed')
  })
  db.transaction(tx => {
    delivery.releasePlaceholders!(tx, { jobId: 'job' })
    // The release reports the node; its slot's anchor goes with it, before the transaction commits
    expect(stale(onPlaceholder)).toBe('anchor_gone')
  })
})

it('sends the whole block again after the Agent compacted its context', () => {
  memory.create({ requestId: rid(), entry: { kind: 'do_not', title: 'No crowds', statement: 'Empty streets' } })
  const first = dispatch('sessionA')!.block!
  dispatch('sessionB')
  expect(dispatch('sessionA')!.block).toBeUndefined()
  db.transaction(tx => forgetMemoryDelivery(tx, 'sessionA'))
  expect(dispatch('sessionA')!.block).toBe(first)
  expect(dispatch('sessionB')!.block).toBeUndefined()
})
