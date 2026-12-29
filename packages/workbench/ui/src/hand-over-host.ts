import type { HandOverLimits, HandOverPlan, HandOverReport, HandOverSummary, HandOverWaiting } from '@vis/protocol'

/**
 * RFC 0062: what the app gives the session panel for hand-overs. Live numbers come from SessionSummary.handOver instead.
 * The object is renewed only when the project's open suggestions change: the report card then reads its report again.
 */
export type HandOverHost = {
  plan(sessionId: string): Promise<HandOverPlan>
  /** working: what the plan said. Pass the same requestId when the author retries with nothing changed */
  start(sessionId: string, limits: HandOverLimits, working: boolean, requestId: string): Promise<HandOverSummary>
  end(handOverId: string, requestId: string): Promise<HandOverSummary>
  report(handOverId: string): Promise<HandOverReport>
  /** Shows a node from the report on the canvas */
  locate(nodeId: string): void
  /** Whether that node is still there to go to */
  exists(nodeId: string): boolean
  /** Opens the view where a suggestion is decided. Undefined when there is none, and the card then offers no button. */
  review(item: HandOverWaiting): (() => void) | undefined
  /** The small preview of a picture; clips have a poster instead */
  thumbnailUrl(assetVersionId: string): string
}
