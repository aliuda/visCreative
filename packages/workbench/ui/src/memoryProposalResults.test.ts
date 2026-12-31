import { describe, expect, it } from 'vitest'
import { unwrapVisCall, type MemoryProposalView, type TranscriptItem } from '@vis/protocol'
import { decidableInChat, memoryProposalResults } from './MemoryProposalCard'
import { workTranscript } from './workBlocks'

const item = (itemId: string, kind: TranscriptItem['kind'], payload: unknown): TranscriptItem => ({ itemId, revision: 1, turnId: 't', kind, payload, createdAt: 1, updatedAt: 1, createdSeq: 1 })
const call = (id: string, name = 'mcp__vis__memory_propose') => item(`${id}-call`, 'tool_call', { name, toolUseId: id })
const result = (id: string, text: string, isError = false) => item(`${id}-result`, 'tool_result', { text, isError, toolUseId: id })
const receipt = JSON.stringify({ proposals: [{ proposalId: 'mprop_1', status: 'pending', endorsed: false }] })

describe('memory proposal receipts (RFC 0057)', () => {
  it('closes the turn with the card, after the work that followed the suggestion and the reply', () => {
    const items = [call('c1'), result('c1', receipt), call('c2', 'mcp__vis__canvas_get'), result('c2', '{}'), item('reply', 'assistant_text', { text: 'Noted the rule' }), { ...item('next', 'user', { text: 'Thanks' }), turnId: null }]
    expect([...memoryProposalResults(items)]).toEqual([['c1-result', { proposalIds: ['mprop_1'] }]])
    expect(workTranscript(items).map(group => group.kind)).toEqual(['work', 'item', 'memoryProposal', 'item'])
    // While the turn still runs, the card stays right below the running block
    const running = workTranscript(items.slice(0, 4), undefined, 't')
    expect(running.map(group => group.kind)).toEqual(['work', 'memoryProposal'])
    expect(running[0]).toMatchObject({ active: true })
  })
  it.each(['vis.vis_call', 'mcp__vis__vis_call'])('makes the card for a suggestion sent through %s, as it was recorded', name => {
    const sent = item('c1-call', 'tool_call', unwrapVisCall({ name, toolUseId: 'c1', input: { method: 'memory.propose', params: {} } }))
    expect([...memoryProposalResults([sent, result('c1', receipt)])]).toEqual([['c1-result', { proposalIds: ['mprop_1'] }]])
  })
  it('decides only a new entry in the chat; changes, conflicts and guarded entries go to the Memory tab', () => {
    const base = { proposalId: 'p', sessionId: 's', action: 'create', reason: 'r', status: 'pending', endorsements: 0, needsRecheck: false, createdAt: 1, entry: { kind: 'do_not', title: 'T', statement: 'S' } } as unknown as MemoryProposalView
    expect(decidableInChat(base)).toBe(true)
    for (const change of [{ status: 'conflict' }, { action: 'update' }, { action: 'supersede' }, { needsRecheck: true }, { reviewOnly: true }, { status: 'accepted' }]) expect(decidableInChat({ ...base, ...change } as MemoryProposalView)).toBe(false)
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
