import { describe, expect, it } from 'vitest'
import { habit, HABIT_LIMITS, habitPromptLine, habitSectionTokens, HABITS_LABEL, isHabitDeleted } from './habits'
import { estimateTokens, memory, MEMORY_FORGETTABLE_METHODS, MemoryEntryView } from './memory'
import { METHODS } from './methods'

describe('working habits contract (RFC 0057 Phase 3)', () => {
  it('limits text to one line of 280 characters in a fixed, non-aesthetic category list', () => {
    const ok = { requestId: 'r', category: 'language', text: 'Report in Chinese, briefly' }
    expect(habit.create.params.parse(ok)).toMatchObject({ enabled: true })
    expect(habit.create.params.safeParse({ ...ok, text: 'x'.repeat(HABIT_LIMITS.text) }).success).toBe(true)
    expect(habit.create.params.safeParse({ ...ok, text: 'x'.repeat(HABIT_LIMITS.text + 1) }).success).toBe(false)
    expect(habit.create.params.safeParse({ ...ok, text: 'one\ntwo' }).success).toBe(false)
    expect(habit.create.params.safeParse({ ...ok, text: '   ' }).success).toBe(false)
    for (const category of ['style', 'tone', 'look', 'genre']) expect(habit.create.params.safeParse({ ...ok, category }).success, category).toBe(false)
    for (const category of ['language', 'reporting', 'options', 'confirmation', 'naming', 'delegation', 'budget']) expect(habit.create.params.safeParse({ ...ok, category }).success, category).toBe(true)
  })

  it('saves a draft only with its revision, and keeps the Agent draft strict', () => {
    const ok = { requestId: 'r', category: 'options', text: 'Offer two or three directions first' }
    expect(habit.create.params.safeParse({ ...ok, draftId: 'd' }).success).toBe(false)
    expect(habit.create.params.safeParse({ ...ok, draftId: 'd', expectedRevision: 1 }).success).toBe(true)
    expect(habit.proposeDraft.params.safeParse(ok).success).toBe(true)
    for (const extra of [{ enabled: true }, { spaceId: 's' }, { draftId: 'd' }]) expect(habit.proposeDraft.params.safeParse({ ...ok, ...extra }).success, Object.keys(extra)[0]).toBe(false)
    expect(habit.update.params.safeParse({ requestId: 'r', habitId: 'h', expectedRevision: 1, enabled: false }).success).toBe(true)
    expect(habit.update.params.safeParse({ requestId: 'r', habitId: 'h', enabled: false }).success).toBe(false)
    expect(METHODS['habit.proposeDraft'].description).toContain('Settings > Working habits')
  })

  it('measures the habits section on its rendered, encoded lines', () => {
    expect(habitSectionTokens([])).toBe(0)
    const habits = [{ category: 'language' as const, text: 'Report in Chinese' }, { category: 'naming' as const, text: 'Name files <shot>_<take>' }]
    expect(habitPromptLine(habits[1]!)).toBe('- (naming) Name files &lt;shot&gt;_&lt;take&gt;')
    expect(habitSectionTokens(habits)).toBe(estimateTokens(`${HABITS_LABEL}\n`) + habits.reduce((sum, item) => sum + estimateTokens(`${habitPromptLine(item)}\n`), 0))
    // A single 280-character CJK habit alone nearly fills the sub-budget
    expect(habitSectionTokens([{ category: 'language', text: '用'.repeat(280) }])).toBeGreaterThan(HABIT_LIMITS.budget - 20)
    expect(habitPromptLine({ category: 'reporting', text: 'x' }).startsWith('- [')).toBe(false)
  })

  it('pages the list by an opaque cursor and returns a text-free tombstone for a deleted habit', () => {
    expect(habit.list.params.safeParse({}).success).toBe(true)
    expect(habit.list.params.safeParse({ cursor: 'abc' }).success).toBe(true)
    expect(habit.list.params.safeParse({ cursor: 'x'.repeat(401) }).success).toBe(false)
    const page = { habits: [], drafts: [], budget: { tokens: 0, limit: HABIT_LIMITS.budget } }
    expect(habit.list.result.safeParse({ ...page, nextCursor: 'abc' }).success).toBe(true)
    for (const method of [habit.create, habit.update]) {
      expect(method.result.safeParse({ habitId: 'h', deleted: true }).success).toBe(true)
      expect(method.result.safeParse({ habitId: 'h', deleted: true, text: 'leak' }).success).toBe(false)
    }
    expect(isHabitDeleted({ habitId: 'h', deleted: true })).toBe(true)
  })
})

describe('series memory contract (RFC 0057 Phase 3)', () => {
  it('offers overwrite and takeSeries on publish and treats series results as forgettable', () => {
    expect(memory.publish.params.safeParse({ requestId: 'r', entryId: 'e', expectedRevision: 1, resolve: 'overwrite' }).success).toBe(true)
    expect(memory.publish.params.safeParse({ requestId: 'r', entryId: 'e', expectedRevision: 1, resolve: 'merge' }).success).toBe(false)
    // A conflict choice names the series memory it was shown for; Update names the series revision it compared
    expect(memory.publish.params.parse({ requestId: 'r', entryId: 'e', expectedRevision: 1, resolve: 'takeSeries', seriesMemoryId: 's' }).seriesMemoryId).toBe('s')
    expect(memory.updateFromSeries.params.parse({ requestId: 'r', entryId: 'e', expectedRevision: 1, expectedSeriesRevision: 3 }).expectedSeriesRevision).toBe(3)
    // Required: an Update that names no compared series revision could apply one the author never saw
    expect(memory.updateFromSeries.params.safeParse({ requestId: 'r', entryId: 'e', expectedRevision: 1 }).success).toBe(false)
    expect(METHODS['memory.updateFromSeries'].params.safeParse({ requestId: 'r', entryId: 'e', expectedRevision: 1 }).success).toBe(false)
    for (const method of ['memory.linkSeries', 'memory.updateFromSeries', 'memory.publish', 'memory.resetToSeries'] as const) {
      expect(MEMORY_FORGETTABLE_METHODS).toContain(method)
      expect(METHODS[method].result.safeParse({ entryId: 'e', forgotten: true }).success).toBe(true)
    }
  })

  it('carries series pins on the entry view as an optional UI field', () => {
    const base = { entryId: 'e', kind: 'do_not', title: 'T', statement: 'S', rationale: '', rejectedOptions: [], scopeTags: [], status: 'pinned', locked: false, origin: 'author',
      revision: 2, createdAt: 1, updatedAt: 1, anchors: [], contentDigest: 'd' }
    expect(MemoryEntryView.safeParse(base).success).toBe(true)
    expect(MemoryEntryView.parse({ ...base, series: { seriesMemoryId: 's', seriesRevision: 1, seriesBaseRevision: 2, latestSeriesRevision: 3, modifiedLocally: false } }).series?.latestSeriesRevision).toBe(3)
  })
})
