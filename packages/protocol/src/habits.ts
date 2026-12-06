import { z } from 'zod'
import { Id, RequestId } from './common'
import { estimateTokens, memoryPromptText } from './memory'

// RFC 0057 Phase 3: Working Habits (L1). Personal collaboration habits from a fixed, non-aesthetic category list,
// written or saved only by the author. They live in app.db and reach a local turn only through the project-memory
// block; they never enter a package, a transfer, a team projection or the cloud MCP catalog.

export const HABIT_LIMITS = {
  text: 280,
  // Enabled habits, rendered with their label line, share this much of the always-loaded block's 1,500-token cap
  budget: 300,
  // Habits and open drafts per habit.list page; nextCursor continues both lists, so every row stays reachable
  list: 200,
} as const

export const HabitCategory = z.enum(['language', 'reporting', 'options', 'confirmation', 'naming', 'delegation', 'budget'])
export type HabitCategory = z.infer<typeof HabitCategory>

const HabitText = z.string().trim().min(1).max(HABIT_LIMITS.text).refine(value => !/[\r\n]/.test(value), 'A habit is one line')
const HabitRevision = z.int().positive()

export const HabitContent = z.strictObject({ category: HabitCategory, text: HabitText })
export type HabitContent = z.infer<typeof HabitContent>
/** What a habit contributes to a prompt: its category and text, nothing else. */
export type HabitLine = { category: HabitCategory; text: string }

export const WorkingHabitView = z.object({
  habitId: Id,
  category: HabitCategory,
  text: z.string(),
  enabled: z.boolean(),
  revision: HabitRevision,
  createdAt: z.int(),
  updatedAt: z.int(),
})
export type WorkingHabitView = z.infer<typeof WorkingHabitView>

export const HabitDraft = z.object({
  draftId: Id,
  category: HabitCategory,
  text: z.string(),
  revision: HabitRevision,
  // Where the author asked for it; provenance only, never a scope
  spaceId: Id,
  sessionId: Id,
  createdAt: z.int(),
})
export type HabitDraft = z.infer<typeof HabitDraft>

/**
 * What a create or update receipt becomes once its habit is deleted: replaying the request reveals neither text nor
 * state, and the fingerprint still guards the requestId.
 */
export const HabitDeleted = z.strictObject({ habitId: Id, deleted: z.literal(true) })
export type HabitDeleted = z.infer<typeof HabitDeleted>
export function isHabitDeleted(value: unknown): value is HabitDeleted {
  return HabitDeleted.safeParse(value).success
}
const orDeleted = <T extends z.ZodType>(result: T) => z.union([result, HabitDeleted])

/** Rendered cost of the enabled habits against HABIT_LIMITS.budget, measured like every memory budget. */
export const HabitBudgetView = z.object({ tokens: z.int().nonnegative(), limit: z.int().positive() })
export type HabitBudgetView = z.infer<typeof HabitBudgetView>

export const habit = {
  // Keyset pages of both lists, oldest first; pass nextCursor back until it is absent. budget always covers every enabled habit
  list: {
    params: z.object({ cursor: z.string().max(400).optional() }),
    result: z.object({ habits: z.array(WorkingHabitView), drafts: z.array(HabitDraft), budget: HabitBudgetView, nextCursor: z.string().optional() }),
  },
  // Creates a habit directly, or saves an Agent's draft (draftId with the draft's revision) with the author's wording
  create: {
    params: HabitContent.extend({
      requestId: RequestId,
      enabled: z.boolean().default(true),
      draftId: Id.optional(),
      expectedRevision: HabitRevision.optional(),
    }).refine(p => (p.draftId === undefined) === (p.expectedRevision === undefined), 'draftId and expectedRevision go together'),
    result: orDeleted(WorkingHabitView),
  },
  update: {
    params: z.strictObject({
      requestId: RequestId,
      habitId: Id,
      expectedRevision: HabitRevision,
      category: HabitCategory.optional(),
      text: HabitText.optional(),
      enabled: z.boolean().optional(),
    }),
    result: orDeleted(WorkingHabitView),
  },
  delete: {
    params: z.strictObject({ requestId: RequestId, habitId: Id, expectedRevision: HabitRevision }),
    result: z.object({ ok: z.literal(true) }),
  },
  discardDraft: {
    params: z.strictObject({ draftId: Id, expectedRevision: HabitRevision }),
    result: z.object({ ok: z.literal(true) }),
  },
  draftState: {
    params: z.object({ draftId: Id }),
    result: z.object({ status: z.enum(['draft', 'saved', 'discarded']), draft: HabitDraft.optional() }),
  },
  proposeDraft: {
    params: HabitContent.extend({ requestId: RequestId }),
    result: z.object({ draft: HabitDraft, location: z.literal('Settings > Working habits') }),
  },
} as const

/** Stable reasons habit errors carry, under existing error codes. */
export const HABIT_REASONS = {
  revisionConflict: 'habit.revision_conflict', // revision_conflict
  budgetFull: 'habit.budget_full', // invalid_params
  notFound: 'habit.not_found', // not_found
  draftNotFound: 'habit.draft_not_found', // not_found
  cursorInvalid: 'habit.cursor_invalid', // invalid_params
} as const

// -- Prompt lines ------------------------------------------------------------

export const HABITS_LABEL = 'Working habits:'

/** One habit line in the project-memory block. Never starts with "- [", which marks a memory entry line. */
export function habitPromptLine(habit: { category: HabitCategory; text: string }): string {
  return `- (${habit.category}) ${memoryPromptText(habit.text)}`
}

/**
 * Tokens the habits section adds to the block: its label and every line, each with its newline. Zero without enabled
 * habits, so a project without habits keeps its whole memory-line room.
 */
export function habitSectionTokens(habits: readonly { category: HabitCategory; text: string }[]): number {
  if (!habits.length) return 0
  return estimateTokens(`${HABITS_LABEL}\n`) + habits.reduce((sum, habit) => sum + estimateTokens(`${habitPromptLine(habit)}\n`), 0)
}
