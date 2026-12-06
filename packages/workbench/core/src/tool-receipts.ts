import { SceneProposal } from '@vis/protocol'
import { habitReceiptValue } from './habit-receipt'
import { skillReceiptValue } from './skill-receipt'

/** Preserve reviewable proposals before the adapter truncates its human-readable tool log. */
export function toolReceipts(text: string) {
  try {
    const result: unknown = JSON.parse(text)
    if (result && typeof result === 'object') {
      const { requestId: _requestId, ...proposal } = result as Record<string, unknown>
      const parsed = SceneProposal.safeParse(proposal)
      if (parsed.success) return { sceneProposal: parsed.data }
    }
    const skill = skillReceiptValue(result)
    return 'skillDraft' in skill ? skill : habitReceiptValue(result)
  } catch { /* Other tool output has no review receipt. */ }
  return {}
}
