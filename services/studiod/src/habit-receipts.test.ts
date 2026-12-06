import { expect, it } from 'vitest'
import type { HabitDraft } from '@vis/protocol'
import { toolReceipts } from '@vis/workbench-core'

// RFC 0057 Phase 3: adapters keep a Working habit draft's identity next to the visible tool log, apart from skill drafts.
const draft: HabitDraft = { draftId: 'habit-draft', category: 'reporting', text: 'Report in three lines, decisions first', revision: 1, spaceId: 'p', sessionId: 's', createdAt: 1 }

it('keeps a structured habit draft receipt and never mistakes it for a skill draft', () => {
  expect(toolReceipts(JSON.stringify({ draft, location: 'Settings > Working habits' }))).toEqual({ habitDraft: draft })
  expect(toolReceipts(JSON.stringify({ draft, location: 'Settings > My skills' }))).toEqual({})
  expect(toolReceipts(JSON.stringify({ draft: { ...draft, category: 'palette' }, location: 'Settings > Working habits' }))).toEqual({})
  expect(toolReceipts('{')).toEqual({})
})
