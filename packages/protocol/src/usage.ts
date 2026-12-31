import { z } from 'zod'
import { Id } from './common'

/**
 * Per-turn token usage reported by an Agent adapter at turn end (RFC 0066 Phase 2).
 * `inputTokens` always includes `cachedInputTokens` and `cacheWriteInputTokens`.
 * `partial: true` marks turns where subagent or foreign-thread activity could not be fully attributed.
 */
export const TurnUsage = z.strictObject({
  source: z.enum(['app-server', 'sdk', 'acp']),
  inputTokens: z.int().nonnegative(),
  cachedInputTokens: z.int().nonnegative(),
  cacheWriteInputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  totalTokens: z.int().nonnegative(),
  reasoningOutputTokens: z.int().nonnegative().optional(),
  modelCalls: z.int().nonnegative().optional(),
  modelContextWindow: z.int().positive().optional(),
  partial: z.literal(true).optional(),
})
export type TurnUsage = z.infer<typeof TurnUsage>

// Live estimates have their own lossy channel. They never enter transcript revisions or usage accounting.
export const TurnSpeed = z.strictObject({
  sessionId: Id,
  turnId: Id,
  live: z.number().positive().nullable(),
  firstOutputMs: z.int().nonnegative().optional(),
})
export type TurnSpeed = z.infer<typeof TurnSpeed>

export const TurnTiming = z.strictObject({
  activeMs: z.int().positive().optional(),
  firstOutputMs: z.int().nonnegative().optional(),
}).refine(t => t.activeMs !== undefined || t.firstOutputMs !== undefined)
export type TurnTiming = z.infer<typeof TurnTiming>
