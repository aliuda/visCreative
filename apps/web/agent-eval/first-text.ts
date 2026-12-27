import type { SpaceEvent, TranscriptItem, TransientEvent } from '@vis/protocol'

export type FirstText = { at: number; source: 'transient' | 'item' }

/**
 * When the first nonblank assistant text of each turn reached the harness, and when the turn began and ended. Codex streams
 * fragments before it stores an item, while ACP Agents and Claude only store items, so both count and the earlier one wins.
 * Reasoning never counts, nor does a fragment without a kind or turn: its stored item settles those.
 */
export function createFirstTextTimer(now: () => number = Date.now) {
  const first = new Map<string, FirstText>()
  const turns = new Map<string, Set<string>>()
  const started = new Map<string, number>()
  const ended = new Map<string, number>()
  const messages = new Map<string, string>()
  let submitted: string | undefined
  const key = (sessionId: string, turnId: string) => `${sessionId}\n${turnId}`
  const record = (sessionId: string, turnId: string | null | undefined, text: unknown, source: FirstText['source']) => {
    if (!turnId || typeof text !== 'string' || !text.trim() || first.has(key(sessionId, turnId))) return
    first.set(key(sessionId, turnId), { at: now(), source })
  }
  return {
    observe(notification: { method?: string; params?: unknown }) {
      if (notification.method === 'events.transient') {
        const event = notification.params as TransientEvent
        if (event.kind === 'assistant_text') record(event.sessionId, event.turnId, event.delta, 'transient')
      } else if (notification.method === 'events.event') {
        const event = notification.params as SpaceEvent
        if (event.type === 'message.stateChanged') {
          const { messageId, deliveryState } = event.payload as { messageId: string; deliveryState: string }
          if (deliveryState === 'submitted') submitted = messageId
        }
        if (event.type === 'turn.stateChanged') {
          const { turnId, status } = event.payload as { turnId: string; status: string }
          // User entries carry no turn. studiod submits a message and starts its turn in one transaction, so the message
          // submitted last is the one this turn answers.
          if (status === 'running' && !started.has(turnId) && submitted) {
            messages.set(turnId, submitted)
            submitted = undefined
          }
          const times = status === 'running' ? started : ['completed', 'failed', 'interrupted'].includes(status) ? ended : undefined
          if (times && !times.has(turnId)) times.set(turnId, now())
        }
        if (event.type !== 'transcript.itemUpserted') return
        const item = event.payload as TranscriptItem
        if (item.turnId) turns.set(event.entityId, (turns.get(event.entityId) ?? new Set()).add(item.turnId))
        if (item.kind === 'assistant_text') record(event.entityId, item.turnId, (item.payload as { text?: unknown } | null)?.text, 'item')
      }
    },
    get: (sessionId: string, turnId: string) => first.get(key(sessionId, turnId)),
    turns: (sessionId: string) => [...turns.get(sessionId) ?? []],
    messageOf: (turnId: string) => messages.get(turnId),
    startedAt: (turnId: string) => started.get(turnId) ?? null,
    endedAt: (turnId: string) => ended.get(turnId) ?? null,
  }
}
export type FirstTextTimer = ReturnType<typeof createFirstTextTimer>

/** One prompt the harness sent. A brief delivered by work.activate has no message id. */
export type PromptSend = { promptIndex: number; sentAt: number; messageId?: string }

/**
 * The per-turn rows of timing.json, one for every turn of the session and one for a prompt that never got a turn. Latency
 * runs from sending the prompt, so it includes Agent startup; a turn the app started itself has no prompt to measure from.
 */
export function turnTimings(timer: FirstTextTimer, sessionId: string, sends: readonly PromptSend[], items: readonly TranscriptItem[]) {
  const ordered = [...items].sort((a, b) => a.createdSeq - b.createdSeq)
  const turnIds = [...new Set([...ordered.map(item => item.turnId).filter((id): id is string => !!id), ...timer.turns(sessionId)])]
  const turnOf = new Map<string, PromptSend>()
  for (const turnId of turnIds) {
    const send = sends.find(send => send.messageId && send.messageId === timer.messageOf(turnId))
    if (send) turnOf.set(turnId, send)
  }
  for (const send of sends.filter(send => !send.messageId)) {
    const turnId = turnIds.find(id => !turnOf.has(id))
    if (turnId) turnOf.set(turnId, send)
  }
  const row = (turnId: string | null, send: PromptSend | undefined) => {
    const text = turnId === null ? undefined : timer.get(sessionId, turnId)
    return {
      promptIndex: send?.promptIndex ?? null, trigger: send ? 'prompt' as const : 'automatic' as const, turnId, promptSentAt: send?.sentAt ?? null,
      turnStartedAt: turnId === null ? null : timer.startedAt(turnId), turnEndedAt: turnId === null ? null : timer.endedAt(turnId),
      firstAssistantTextAt: text?.at ?? null, firstTextLatencyMs: text && send ? text.at - send.sentAt : null, firstTextSource: text?.source ?? null,
    }
  }
  const answered = new Set(turnOf.values())
  return [...turnIds.map(turnId => row(turnId, turnOf.get(turnId))), ...sends.filter(send => !answered.has(send)).map(send => row(null, send))]
}
