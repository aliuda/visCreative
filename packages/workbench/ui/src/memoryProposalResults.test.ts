import { describe, expect, it } from 'vitest'
import type { TranscriptItem } from '@vis/protocol'
import { memoryProposalResults } from './MemoryProposalLine'
import { workTranscript } from './workBlocks'

const item = (itemId: string, kind: TranscriptItem['kind'], payload: unknown): TranscriptItem => ({ itemId, revision: 1, turnId: 't', kind, payload, createdAt: 1, updatedAt: 1, createdSeq: 1 })
const call = (id: string, name = 'mcp__vis__memory_propose') => item(`${id}-call`, 'tool_call', { name, toolUseId: id })
const result = (id: string, text: string, isError = false) => item(`${id}-result`, 'tool_result', { text, isError, toolUseId: id })
const receipt = JSON.stringify({ proposals: [{ proposalId: 'mprop_1', status: 'pending', endorsed: false }] })

describe('memory proposal receipts (RFC 0057)', () => {
  it('turns a successful memory.propose receipt into one compact line between the work and the reply', () => {
    const items = [call('c1'), result('c1', receipt), item('reply', 'assistant_text', { text: 'Noted the rule' })]
    expect([...memoryProposalResults(items)]).toEqual([['c1-result', { proposalIds: ['mprop_1'] }]])
    expect(workTranscript(items).map(group => group.kind)).toEqual(['work', 'memoryProposal', 'item'])
  })
  it('ignores errors, other tools and receipts that name no proposal', () => {
    const items = [
      call('error'), result('error', receipt, true),
      call('other', 'mcp__vis__canvas_get'), result('other', receipt),
      call('bad'), result('bad', 'memory.proposal_limit'),
      call('empty'), result('empty', JSON.stringify({ proposals: [] })),
    ]
    expect(memoryProposalResults(items).size).toBe(0)
  })
})
