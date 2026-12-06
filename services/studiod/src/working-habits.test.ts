import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { habit as habitSpec, HABIT_LIMITS, habitSectionTokens, isHabitDeleted, type HabitDeleted } from '@vis/protocol'
import { appSchema as a, openAppDb } from '@vis/storage'
import { createWorkingHabits } from './working-habits'

let dir: string
let db: ReturnType<typeof openAppDb>
let habits: ReturnType<typeof createWorkingHabits>
let seq = 0
const rid = () => `habit-request-${++seq}`
// A fake key shape the secret detector must catch; never a real credential
const fakeKey = () => ['sk', 'a1B2c3D4e5F6g7H8i9J0kLmN'].join('-')
const reason = (value: string) => expect.objectContaining({ details: expect.objectContaining({ reason: value }) })
function live<T>(value: T): Exclude<T, HabitDeleted> {
  if (isHabitDeleted(value)) throw new Error('unexpected deleted tombstone')
  return value as Exclude<T, HabitDeleted>
}
const create = (text: string, category: 'language' | 'reporting' | 'options' | 'naming' = 'reporting', enabled = true) =>
  live(habits.create({ requestId: rid(), category, text, enabled }))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-habits-'))
  db = openAppDb(join(dir, 'app.db'))
  let clock = 1000
  habits = createWorkingHabits(db, () => ++clock)
})
afterEach(() => { db.$client.close(); rmSync(dir, { recursive: true, force: true }) })

describe('working habits (RFC 0057 Phase 3)', () => {
  it('creates, edits, disables and deletes habits by revision, and lists only live ones', () => {
    const first = create('Report in Chinese, briefly', 'language')
    const second = create('Offer two or three directions first', 'options')
    expect(habits.enabled()).toEqual([{ category: 'language', text: 'Report in Chinese, briefly' }, { category: 'options', text: 'Offer two or three directions first' }])

    const edited = habits.update({ requestId: rid(), habitId: first.habitId, expectedRevision: 1, text: 'Report in Chinese' })
    expect(edited).toMatchObject({ revision: 2, text: 'Report in Chinese', enabled: true })
    expect(() => habits.update({ requestId: rid(), habitId: first.habitId, expectedRevision: 1, enabled: false })).toThrow(reason('habit.revision_conflict'))

    habits.update({ requestId: rid(), habitId: second.habitId, expectedRevision: 1, enabled: false })
    expect(habits.enabled()).toEqual([{ category: 'language', text: 'Report in Chinese' }])
    expect(habits.list({}).habits.map(h => h.enabled)).toEqual([true, false])

    habits.delete({ requestId: rid(), habitId: second.habitId, expectedRevision: 2 })
    expect(habits.list({}).habits.map(h => h.habitId)).toEqual([first.habitId])
    // A deleted habit keeps no readable text
    expect(db.select().from(a.workingHabits).all().find(row => row.id === second.habitId)).toMatchObject({ text: '', enabled: false })
    expect(() => habits.update({ requestId: rid(), habitId: second.habitId, expectedRevision: 3, enabled: true })).toThrow(reason('habit.not_found'))
  })

  it('is idempotent by requestId and refuses a reused id with other content', () => {
    const params = { requestId: rid(), category: 'naming' as const, text: 'Name files shot_take', enabled: true }
    const once = habits.create(params)
    expect(habits.create(params)).toEqual(once)
    expect(habits.list({}).habits).toHaveLength(1)
    expect(() => habits.create({ ...params, text: 'Something else' })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
  })

  it('caps text at 280 characters on one line and refuses secret-like text without echoing it', () => {
    expect(() => create('x'.repeat(HABIT_LIMITS.text + 1))).toThrow()
    expect(() => create('one\ntwo')).toThrow()
    let error: unknown
    try { create(`Use ${fakeKey()} for uploads`) } catch (caught) { error = caught }
    expect(error).toEqual(reason('memory.secret_like'))
    expect(JSON.stringify(error)).not.toContain(fakeKey())
    const habit = create('Keep reports short')
    expect(() => habits.update({ requestId: rid(), habitId: habit.habitId, expectedRevision: 1, text: `Key ${fakeKey()}` })).toThrow(reason('memory.secret_like'))
    expect(habits.list({}).habits).toHaveLength(1)
  })

  it('keeps enabled habits within the 300-token budget, while shrinking or disabling always passes', () => {
    const long = (n: number) => `${n} ${'用'.repeat(HABIT_LIMITS.text - 3)}`
    const first = create(long(1))
    expect(habits.tokens()).toBeLessThanOrEqual(HABIT_LIMITS.budget)
    expect(() => create(long(2))).toThrow(reason('habit.budget_full'))
    // A disabled habit costs nothing, so it can be saved; enabling it is refused
    const off = create(long(3), 'reporting', false)
    expect(() => habits.update({ requestId: rid(), habitId: off.habitId, expectedRevision: 1, enabled: true })).toThrow(reason('habit.budget_full'))
    expect(habits.list({}).budget).toEqual({ tokens: habitSectionTokens(habits.enabled()), limit: HABIT_LIMITS.budget })
    // Shrinking the enabled habit passes, then the other one fits
    habits.update({ requestId: rid(), habitId: first.habitId, expectedRevision: 1, text: 'Short now' })
    habits.update({ requestId: rid(), habitId: off.habitId, expectedRevision: 1, enabled: true })
    expect(habits.tokens()).toBeLessThanOrEqual(HABIT_LIMITS.budget)
  })

  it('stages an Agent draft that changes no effective habit until the author saves it, idempotently', () => {
    const params = { requestId: rid(), category: 'delegation' as const, text: 'Children may use the faster model for drafts' }
    const proposed = habits.propose(params, 'space_a', 'session_a')
    expect(proposed).toMatchObject({ location: 'Settings > Working habits', draft: { category: 'delegation', revision: 1, spaceId: 'space_a', sessionId: 'session_a' } })
    expect(habits.propose(params, 'space_a', 'session_a')).toEqual(proposed)
    expect(habits.enabled()).toEqual([])
    expect(habits.list({}).drafts.map(d => d.draftId)).toEqual([proposed.draft.draftId])
    expect(habits.draftState({ draftId: proposed.draft.draftId })).toMatchObject({ status: 'draft' })
    expect(() => habits.propose({ ...params, requestId: rid(), text: `token ${fakeKey()}` }, 'space_a', 'session_a')).toThrow(reason('memory.secret_like'))

    // The author saves it in their own words
    const saved = live(habits.create({ requestId: rid(), category: 'delegation', text: 'Children may use a faster model for drafts', enabled: true, draftId: proposed.draft.draftId, expectedRevision: 1 }))
    expect(habits.enabled()).toEqual([{ category: 'delegation', text: saved.text }])
    expect(habits.draftState({ draftId: proposed.draft.draftId })).toEqual({ status: 'saved' })
    expect(habits.list({}).drafts).toEqual([])
    expect(() => habits.create({ requestId: rid(), category: 'delegation', text: 'Again', enabled: true, draftId: proposed.draft.draftId, expectedRevision: 1 })).toThrow(reason('habit.draft_not_found'))
  })

  it('discards drafts by revision and reports the sequence the gateway broadcasts', () => {
    expect(habits.sequence()).toBe(0)
    const { draft } = habits.propose({ requestId: rid(), category: 'confirmation', text: 'Ask before any paid generation' }, 'space_a', 'session_a')
    const afterPropose = habits.sequence()
    expect(afterPropose).toBeGreaterThan(0)
    expect(() => habits.discardDraft({ draftId: draft.draftId, expectedRevision: 2 })).toThrow(reason('habit.revision_conflict'))
    habits.discardDraft({ draftId: draft.draftId, expectedRevision: 1 })
    expect(habits.draftState({ draftId: draft.draftId })).toEqual({ status: 'discarded' })
    // Discarding again is a no-op
    expect(habits.discardDraft({ draftId: draft.draftId, expectedRevision: 1 })).toEqual({ ok: true })
    expect(habits.sequence()).toBeGreaterThan(afterPropose)
    expect(() => habits.draftState({ draftId: 'habitDraft_missing' })).toThrow(reason('habit.draft_not_found'))
  })
})

describe('working habits review fixes (RFC 0057 Phase 3)', () => {
  it('pages past 200 rows so an enabled habit behind 200 disabled ones stays reachable', () => {
    for (let i = 0; i < HABIT_LIMITS.list; i++) create(`Old habit ${i}`, 'naming', false)
    const active = create('Report the result first')
    expect(habits.enabled()).toEqual([{ category: 'reporting', text: 'Report the result first' }])
    const first = habits.list({})
    expect(first.habits).toHaveLength(HABIT_LIMITS.list)
    expect(first.habits.some(habit => habit.habitId === active.habitId)).toBe(false)
    expect(first.nextCursor).toBeDefined()
    // The budget covers every enabled habit on every page
    expect(first.budget.tokens).toBe(habitSectionTokens([{ category: 'reporting', text: 'Report the result first' }]))
    const second = habits.list({ cursor: first.nextCursor! })
    expect(second.habits.map(habit => habit.habitId)).toEqual([active.habitId])
    expect(second.nextCursor).toBeUndefined()
    expect(habitSpec.list.result.safeParse(second).success).toBe(true)
    // Reachable means editable: the author disables it from the second page
    live(habits.update({ requestId: rid(), habitId: active.habitId, expectedRevision: active.revision, enabled: false }))
    expect(habits.enabled()).toEqual([])
    expect(() => habits.list({ cursor: 'not-a-cursor' })).toThrow(reason('habit.cursor_invalid'))
  })

  it('pages drafts with the same cursor', () => {
    for (let i = 0; i <= HABIT_LIMITS.list; i++) habits.propose({ requestId: rid(), category: 'naming', text: `Draft ${i}` }, 'space_a', 'session_a')
    const first = habits.list({})
    expect([first.drafts.length, first.habits.length]).toEqual([HABIT_LIMITS.list, 0])
    const second = habits.list({ cursor: first.nextCursor! })
    expect(second.drafts.map(draft => draft.text)).toEqual([`Draft ${HABIT_LIMITS.list}`])
    expect(second.nextCursor).toBeUndefined()
  })

  it('breaks same-millisecond ties by ID across habit and draft pages', () => {
    habits = createWorkingHabits(db, () => 1000)
    const count = HABIT_LIMITS.list + 1
    const habitIds = Array.from({ length: count }, (_, i) => create(`Habit ${i}`, 'naming', false).habitId).sort()
    const draftIds = Array.from({ length: count }, (_, i) =>
      habits.propose({ requestId: rid(), category: 'naming', text: `Draft ${i}` }, 'space_a', 'session_a').draft.draftId,
    ).sort()

    const first = habits.list({})
    expect(first.habits.map(habit => habit.habitId)).toEqual(habitIds.slice(0, HABIT_LIMITS.list))
    expect(first.drafts.map(draft => draft.draftId)).toEqual(draftIds.slice(0, HABIT_LIMITS.list))
    expect(first.nextCursor).toBeDefined()

    const second = habits.list({ cursor: first.nextCursor! })
    expect(second.habits.map(habit => habit.habitId)).toEqual(habitIds.slice(HABIT_LIMITS.list))
    expect(second.drafts.map(draft => draft.draftId)).toEqual(draftIds.slice(HABIT_LIMITS.list))
    expect(second.nextCursor).toBeUndefined()
  })

  it('turns cached create and update results of a deleted habit into a tombstone that reveals no text', () => {
    const requestId = rid()
    const params = { requestId, category: 'language' as const, text: 'Always answer in Chinese', enabled: true }
    const created = live(habits.create(params))
    const updateId = rid()
    const updated = live(habits.update({ requestId: updateId, habitId: created.habitId, expectedRevision: 1, text: 'Answer in Chinese, briefly' }))
    habits.delete({ requestId: rid(), habitId: created.habitId, expectedRevision: updated.revision })
    for (const replay of [habits.create(params), habits.update({ requestId: updateId, habitId: created.habitId, expectedRevision: 1, text: 'Answer in Chinese, briefly' })]) {
      expect(replay).toEqual({ habitId: created.habitId, deleted: true })
      expect(JSON.stringify(replay)).not.toContain('Chinese')
      expect(replay).not.toHaveProperty('enabled')
      expect(habitSpec.create.result.safeParse(replay).success).toBe(true)
    }
    // The fingerprint still guards the requestId
    expect(() => habits.create({ ...params, text: 'Something else' })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    expect(JSON.stringify(db.select().from(a.idempotencyKeys).all())).not.toContain('Always answer in Chinese')
    expect(habits.enabled()).toEqual([])
  })
})
