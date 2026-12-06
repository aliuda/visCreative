import type { HabitDraft, MethodResult, TranscriptItem } from '@vis/protocol'
import { HabitDraft as DraftSchema } from '@vis/protocol'
import { describeError, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useState } from 'react'
import { habitCategoryMessages, habitDraftMessages } from './messages'

// RFC 0057 Phase 3: an Agent's Working habit draft, reviewed and saved only in Settings > Working habits.
export type HabitDraftHost = {
  state(draftId: string): Promise<MethodResult<'habit.draftState'>>
  subscribe(listener: () => void): () => void
  review(draftId: string): void
}

const LOCATION = 'Settings > Working habits'

/** Cards come from actual receipts; whether the draft is still open is read live, never from the transcript. */
export function habitDraftResults(items: TranscriptItem[]): Map<string, HabitDraft> {
  const last = new Map<string, { itemId: string; draft: HabitDraft }>()
  for (const item of items) {
    if (item.kind !== 'tool_result') continue
    const payload = item.payload as { text?: unknown; isError?: boolean; habitDraft?: unknown } | null
    if (payload?.isError) continue
    const structured = DraftSchema.safeParse(payload?.habitDraft)
    if (structured.success) { last.set(structured.data.draftId, { itemId: item.itemId, draft: structured.data }); continue }
    if (typeof payload?.text !== 'string') continue
    try {
      const result = JSON.parse(payload.text)
      if (result?.location !== LOCATION) continue
      const parsed = DraftSchema.safeParse(result.draft)
      if (parsed.success) last.set(parsed.data.draftId, { itemId: item.itemId, draft: parsed.data })
    } catch { /* Non-JSON receipts do not propose a habit. */ }
  }
  return new Map([...last.values()].map(({ itemId, draft }) => [itemId, draft]))
}

/**
 * A compact card: the draft's words and its live state. Saving or discarding happens in Settings, where the author can
 * reword it first; the card only opens that page on this draft.
 */
export function HabitDraftCard({ draft, host }: { draft: HabitDraft; host?: HabitDraftHost | undefined }) {
  const m = useMessages(habitDraftMessages)
  const categories = useMessages(habitCategoryMessages)
  const { locale } = useLocale()
  const [state, setState] = useState<MethodResult<'habit.draftState'> | null>(null)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    if (!host) return
    let current = true
    let generation = 0
    const refresh = () => {
      const attempt = ++generation
      void host.state(draft.draftId).then(value => { if (current && attempt === generation) { setState(value); setError(null) } }, cause => { if (current && attempt === generation) setError(cause) })
    }
    refresh()
    const unsubscribe = host.subscribe(refresh)
    return () => { current = false; unsubscribe() }
  }, [host, draft.draftId])
  const value = state?.draft ?? draft
  return <article className="vis-habit-draft-card" aria-label={m.title}>
    <header>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4.5h10M3 8h7M3 11.5h5" /></svg>
      <strong>{m.title}</strong>
      <small>{categories[value.category]}</small>
    </header>
    <p>{value.text}</p>
    {state?.status === 'saved' ? <span role="status">{m.saved}</span>
      : state?.status === 'discarded' ? <span role="status">{m.discarded}</span>
      : <div>
        <span className="vis-habit-draft-note">{m.note}</span>
        <button type="button" disabled={!host || !state} aria-label={m.reviewLabel} onClick={() => host?.review(draft.draftId)}>{m.review}</button>
      </div>}
    {error ? <p role="alert">{describeError(error, locale)}</p> : null}
  </article>
}
