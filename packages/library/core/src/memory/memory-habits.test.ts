import { afterEach, beforeEach, expect, it } from 'vitest'
import { MEMORY_BUDGET } from '@vis/protocol'
import { openSpaceDb, type SpaceDb } from '@vis/storage'
import { prefixLineTarget, worstCasePrefix } from './entries'
import { createMemoryService, type MemoryService } from './service'

// RFC 0057 Phase 3: enabled Working habits are measured inside the always-loaded block, not reserved. A project with no
// habits keeps its whole line room; habits lower the room the sweep keeps unlocked pins within.

let db: SpaceDb
let memory: MemoryService
let habitTokens = 0
let serial = 0
const rid = () => `memory-habits-${++serial}`
const lines = () => db.transaction(tx => worstCasePrefix(tx)) - MEMORY_BUDGET.prefixReserve
const reason = (value: string) => expect.objectContaining({ details: expect.objectContaining({ reason: value }) })

beforeEach(() => {
  habitTokens = 0
  db = openSpaceDb(':memory:')
  memory = createMemoryService({ db, now: () => 1000 + serial, habitTokens: () => habitTokens })
})
afterEach(() => db.$client.close())

function fillPins() {
  for (let i = 0; ; i++) {
    const before = lines()
    memory.create({ requestId: rid(), entry: { kind: 'visual_directive', title: `Look ${i} ${'x'.repeat(70)}`, statement: 'Cold' }, status: 'pinned' })
    // The sweep starts demoting once pins pass the target; stop there
    if (lines() <= before) break
  }
}

it('keeps the full 1,200-token line room without habits', () => {
  expect(prefixLineTarget()).toBe(MEMORY_BUDGET.prefixSoft)
  expect(prefixLineTarget(0)).toBe(MEMORY_BUDGET.prefixSoft)
  fillPins()
  expect(lines()).toBeGreaterThan(MEMORY_BUDGET.prefixSoft - 60)
  expect(lines()).toBeLessThanOrEqual(MEMORY_BUDGET.prefixSoft)
})

it('lowers the line room by the habits section once habits would pass the hard cap, demoting the oldest pins', () => {
  fillPins()
  const full = lines()
  habitTokens = 250
  expect(prefixLineTarget(habitTokens)).toBe(MEMORY_BUDGET.prefixHard - MEMORY_BUDGET.prefixReserve - 250)
  // The next author write sweeps with the habits counted
  memory.create({ requestId: rid(), entry: { kind: 'production_note', title: 'Note', statement: 'On demand only' } })
  expect(lines()).toBeLessThan(full)
  expect(lines() + MEMORY_BUDGET.prefixReserve + habitTokens).toBeLessThanOrEqual(MEMORY_BUDGET.prefixHard)
})

it('refuses a do-not rule that would push lines, reserve and habits past the hard cap', () => {
  habitTokens = 300
  let refused: unknown
  for (let i = 0; i < 200 && !refused; i++) {
    try { memory.create({ requestId: rid(), entry: { kind: 'do_not', title: `Rule ${i} ${'x'.repeat(70)}`, statement: 'Never' } }) }
    catch (error) { refused = error }
  }
  expect(refused).toEqual(reason('memory.prefix_full'))
  expect(lines() + MEMORY_BUDGET.prefixReserve + habitTokens).toBeLessThanOrEqual(MEMORY_BUDGET.prefixHard)
})
