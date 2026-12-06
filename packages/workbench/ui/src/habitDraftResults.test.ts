import { describe, expect, it } from 'vitest'
import type { HabitDraft, TranscriptItem } from '@vis/protocol'
import { habitDraftResults } from './HabitDraftCard'
import { workTranscript } from './workBlocks'

const draft: HabitDraft = { draftId: 'habit-draft', category: 'reporting', text: 'Report in three lines, decisions first', revision: 1, spaceId: 'p', sessionId: 's', createdAt: 1 }
const item = (itemId: string, kind: TranscriptItem['kind'], payload: unknown): TranscriptItem => ({ itemId, revision: 1, turnId: 't', kind, payload, createdAt: 1, updatedAt: 1, createdSeq: 1 })
const receipt = (id: string) => item(id, 'tool_result', { text: JSON.stringify({ draft, location: 'Settings > Working habits' }) })

describe('working habit draft receipts', () => {
  it('derives one card from the last receipt and places it between the work and the reply', () => {
    const items = [item('call', 'tool_call', { tool: 'habit.proposeDraft', input: { category: draft.category } }), receipt('first'), receipt('last'), item('reply', 'assistant_text', { text: 'The draft is in Settings' })]
    expect([...habitDraftResults(items).keys()]).toEqual(['last'])
    expect(workTranscript(items).map(group => group.kind)).toEqual(['work', 'habitDraft', 'item'])
    expect(workTranscript(items)[1]).toEqual({ kind: 'habitDraft', draft })
  })
  it('reads the structured receipt when the visible log was cut', () => {
    const cut = item('cut', 'tool_result', { text: '{"draft":{"draftId":"habit-dr', habitDraft: draft })
    expect(habitDraftResults([cut]).get('cut')).toEqual(draft)
  })
  it('omits errors, malformed content, skill drafts and unrelated results', () => {
    expect(habitDraftResults([
      item('bad', 'tool_result', { text: '{' }),
      item('unrelated', 'tool_result', { text: JSON.stringify({ draft }) }),
      item('skill', 'tool_result', { text: JSON.stringify({ draft, location: 'Settings > My skills' }) }),
      item('error', 'tool_result', { isError: true, text: JSON.stringify({ draft, location: 'Settings > Working habits' }) }),
    ]).size).toBe(0)
  })
})
