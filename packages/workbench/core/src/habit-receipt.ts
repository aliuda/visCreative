import { HabitDraft } from '@vis/protocol'

/** RFC 0057 Phase 3: keep a Working habit draft's identity even if the adapter cuts the tool log. */
export function habitReceiptValue(result: unknown) {
  if (!result || typeof result !== 'object' || !('location' in result) || result.location !== 'Settings > Working habits' || !('draft' in result)) return {}
  const parsed = HabitDraft.safeParse(result.draft)
  return parsed.success ? { habitDraft: parsed.data } : {}
}
