import type { HabitDraft, WorkingHabitView } from '@vis/protocol'
import { describe, expect, it, vi } from 'vitest'
import { readAllHabits, type HabitList } from './working-habits-loader'

const habit = (index: number, enabled = false): WorkingHabitView => ({ habitId: `habit_${index}`, category: 'naming', text: `Habit ${index}`, enabled, revision: 1, createdAt: index, updatedAt: index })
const draft = (id: string): HabitDraft => ({ draftId: id, revision: 1, category: 'options', text: `Draft ${id}`, spaceId: 'space_a', sessionId: 'session_a', createdAt: 1 })
const budget = { tokens: 12, limit: 300 }

describe('Working habits loader (RFC 0057 Phase 3 review)', () => {
  it('reads every page so an enabled habit behind 200 disabled ones stays in Settings', async () => {
    const pages: Record<string, HabitList> = {
      first: { habits: Array.from({ length: 200 }, (_, index) => habit(index)), drafts: [], budget, nextCursor: 'two' },
      two: { habits: [habit(200, true)], drafts: [], budget },
    }
    const call = vi.fn(async (method: string, params: { cursor?: string }) => {
      expect(method).toBe('habit.list')
      return pages[params.cursor ?? 'first']
    })
    const list = await readAllHabits(call as never)
    expect(list.habits).toHaveLength(201)
    expect(list.habits.filter(item => item.enabled).map(item => item.habitId)).toEqual(['habit_200'])
    expect(list.budget).toEqual(budget)
    expect(call.mock.calls.map(([, params]) => params)).toEqual([{}, { cursor: 'two' }])
  })

  it('reads past 50 pages, so an enabled habit after row 10,000 stays reachable', async () => {
    // 51 distinct pages of 200; the only enabled habit is on the last one
    const pages = 51
    const call = vi.fn(async (_method: string, params: { cursor?: string }) => {
      const index = params.cursor ? Number(params.cursor.slice('page-'.length)) : 0
      return { habits: Array.from({ length: 200 }, (_, row) => habit(index * 200 + row, index === pages - 1 && row === 199)), drafts: [], budget,
        ...(index < pages - 1 ? { nextCursor: `page-${index + 1}` } : {}) }
    })
    const list = await readAllHabits(call as never)
    expect(call).toHaveBeenCalledTimes(pages)
    expect(list.habits).toHaveLength(pages * 200)
    expect(list.habits.filter(item => item.enabled).map(item => item.habitId)).toEqual([`habit_${pages * 200 - 1}`])
  })

  it('stops on a cursor it has already followed instead of looping forever', async () => {
    const repeating = vi.fn(async () => ({ habits: [habit(1)], drafts: [], budget, nextCursor: 'again' }))
    expect((await readAllHabits(repeating as never)).habits).toHaveLength(2)
    expect(repeating).toHaveBeenCalledTimes(2)
    // A longer cycle (a -> b -> a) halts too, after each page was read once
    const cycle = vi.fn(async (_method: string, params: { cursor?: string }) => ({ habits: [habit(params.cursor === 'b' ? 3 : params.cursor === 'a' ? 2 : 1)], drafts: [], budget, nextCursor: params.cursor === 'a' ? 'b' : 'a' }))
    expect((await readAllHabits(cycle as never)).habits.map(item => item.habitId)).toEqual(['habit_1', 'habit_2', 'habit_3'])
    expect(cycle.mock.calls.map(([, params]) => params)).toEqual([{}, { cursor: 'a' }, { cursor: 'b' }])
  })

  it('reads a targeted draft by id when the list does not hold it, and skips decided ones', async () => {
    const call = vi.fn(async (method: string, params: { draftId?: string }) => {
      if (method === 'habit.list') return { habits: [], drafts: [draft('listed')], budget }
      return params.draftId === 'open' ? { status: 'draft', draft: draft('open') } : { status: 'saved' }
    })
    expect((await readAllHabits(call as never, 'open')).drafts.map(item => item.draftId)).toEqual(['listed', 'open'])
    expect((await readAllHabits(call as never, 'decided')).drafts.map(item => item.draftId)).toEqual(['listed'])
    call.mockClear()
    expect((await readAllHabits(call as never, 'listed')).drafts).toHaveLength(1)
    expect(call.mock.calls.map(([method]) => method)).toEqual(['habit.list'])
  })
})
