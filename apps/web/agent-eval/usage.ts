import { TurnUsage, type SpaceEvent } from '@vis/protocol'

export type UsageTotals = {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  uncachedInputTokens: number
  outputTokens: number
  /** Null when a turn that reported usage left this optional count out: an unreported count is not zero. */
  reasoningOutputTokens: number | null
  totalTokens: number
  /** Null for the same reason as `reasoningOutputTokens`. */
  modelCalls: number | null
  /** Input with cache writes at 1.25 and cached reads at 0.1 of an uncached token. */
  weightedInput01: number
  /** The same with cached reads at 0.5. */
  weightedInput05: number
}

export type ScenarioUsage = {
  /** Every completed turn of every session reported usage, and there was one. The totals mean nothing otherwise. */
  complete: boolean
  /** Completed turns without valid usage. */
  missingTurns: string[]
  /** Turns that failed, were interrupted or never ended, and reported nothing. The totals leave them out. */
  unreportedTurns: string[]
  partial: boolean
  totals: UsageTotals
}

const terminal = ['completed', 'failed', 'interrupted']

/**
 * Token usage of a scenario from the project's events, so child sessions count too (RFC 0066 Phase 2). A turn's usage
 * arrives with the event that ends it.
 */
export function extractTurnUsage(events: readonly SpaceEvent[]): { turns: Map<string, TurnUsage>; summary: ScenarioUsage } {
  const last = new Map<string, { status: string; usage?: unknown }>()
  for (const event of events) {
    if (event.type !== 'turn.stateChanged') continue
    const { turnId, status, usage } = event.payload as { turnId: string; status: string; usage?: unknown }
    // A late non-terminal event never reopens an ended turn
    if (terminal.includes(status) || !terminal.includes(last.get(turnId)?.status ?? '')) last.set(turnId, { status, usage })
  }

  const turns = new Map<string, TurnUsage>()
  const missingTurns: string[] = []
  const unreportedTurns: string[] = []
  let completed = 0
  for (const [turnId, { status, usage }] of last) {
    if (status === 'completed') completed++
    const parsed = terminal.includes(status) ? TurnUsage.safeParse(usage) : undefined
    if (parsed?.success) turns.set(turnId, parsed.data)
    else (status === 'completed' ? missingTurns : unreportedTurns).push(turnId)
  }

  const reported = [...turns.values()]
  const sum = (value: (usage: TurnUsage) => number) => reported.reduce((total, usage) => total + value(usage), 0)
  const optional = (key: 'modelCalls' | 'reasoningOutputTokens') => reported.length && reported.every(usage => usage[key] !== undefined) ? sum(usage => usage[key]!) : null
  const uncached = (usage: TurnUsage) => Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteInputTokens)
  const weighted = (cachedWeight: number) => sum(usage => uncached(usage) + 1.25 * usage.cacheWriteInputTokens + cachedWeight * usage.cachedInputTokens)

  return {
    turns,
    summary: {
      complete: completed > 0 && missingTurns.length === 0,
      missingTurns,
      unreportedTurns,
      partial: reported.some(usage => usage.partial === true),
      totals: {
        inputTokens: sum(usage => usage.inputTokens),
        cachedInputTokens: sum(usage => usage.cachedInputTokens),
        cacheWriteInputTokens: sum(usage => usage.cacheWriteInputTokens),
        uncachedInputTokens: sum(uncached),
        outputTokens: sum(usage => usage.outputTokens),
        reasoningOutputTokens: optional('reasoningOutputTokens'),
        totalTokens: sum(usage => usage.totalTokens),
        modelCalls: optional('modelCalls'),
        weightedInput01: weighted(0.1),
        weightedInput05: weighted(0.5),
      },
    },
  }
}
