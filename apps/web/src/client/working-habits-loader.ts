import type { MethodResult } from '@vis/protocol'

type Call = <T = any>(method: string, params?: any) => Promise<T>
export type HabitList = MethodResult<'habit.list'>

/**
 * Settings shows every saved habit, because an enabled one shapes turns and must stay reachable to edit or disable
 * (RFC 0057 Phase 3 review). Pages are read in order and concatenated with no page limit, which would silently hide rows
 * past it; a cursor seen before ends the loop instead, so a server repeating itself cannot spin forever. The budget covers
 * all enabled habits on any page.
 * A draft a transcript card asks for is read by id when it is not in the list, so a long list never hides it.
 */
export async function readAllHabits(call: Call, draftId?: string): Promise<HabitList> {
  let page = await call<HabitList>('habit.list', {})
  const habits = [...page.habits]
  const drafts = [...page.drafts]
  const seen = new Set<string>()
  while (page.nextCursor && !seen.has(page.nextCursor)) {
    seen.add(page.nextCursor)
    page = await call<HabitList>('habit.list', { cursor: page.nextCursor })
    habits.push(...page.habits)
    drafts.push(...page.drafts)
  }
  if (draftId && !drafts.some(draft => draft.draftId === draftId)) {
    const state = await call<MethodResult<'habit.draftState'>>('habit.draftState', { draftId }).catch(() => null)
    if (state?.draft) drafts.push(state.draft)
  }
  return { habits, drafts, budget: page.budget }
}
