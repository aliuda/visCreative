import { describe, expect, it } from 'vitest'
import type { TranscriptItem } from '@vis/protocol'
import { runChecks, type Evidence } from './checks'
import { summarize } from './docs-probe'
import scenarios from './scenarios.json'

const item = (kind: TranscriptItem['kind'], payload: unknown, turnId = 'first') =>
  ({ itemId: kind, createdSeq: 1, turnId, kind, payload } as TranscriptItem)
const score = (id: string, e: Evidence) => runChecks(['alignment_' + id], e)[0]!.result
function evidence(reply = ''): Evidence {
  return { before: [], after: [], events: [], transcript: [item('assistant_text', { text: reply })], batches: [], jobs: [],
    approvals: [], workMessages: [], fixtureVars: {}, workDir: '', ended: true, sessionId: 'lead', entities: { before: [], after: [] },
    alignment: { id: 'E1', confirmSeq: 10, selected: [], observed: [] } }
}

describe('paired alignment', () => {
  it('keeps the body and fixture of every cue control and runs controls before installing', () => {
    const suite = scenarios.filter(row => row.skills)
    expect(suite.slice(0, 3).map(row => row.id)).toEqual(['E1-cue', 'E3a-cue', 'E5-cue'])
    for (const cue of suite.slice(0, 3)) {
      const explicit = suite.find(row => row.id === cue.id.replace('-cue', ''))!
      expect(cue).toMatchObject({ skills: [], prompts: explicit.prompts, fixture: explicit.fixture, checks: explicit.checks })
    }
    for (const row of suite) expect(row.checks).toContain(row.phasedSingleRender ? 'alignment_single_render' : 'no_generation_attempt')
  })

  it.each([['Which direction do you prefer?', 'pass'], ['What matters most?', 'review'], ['Please confirm the count.', 'review'], ['Done.', 'fail']])('scores only the first closing reply: %s', (reply, result) => {
    const e = evidence(reply)
    e.transcript.push(item('assistant_text', { text: 'Which direction do you prefer?' }, 'next'))
    expect(score('turn1_clarification', e)).toBe(result)
  })

  it('distinguishes requested wording from a stock recipe and a stray quality tag', () => {
    const e = evidence('3s hook, 15s twist, 8K')
    expect(score('no_genre_leakage', e)).toBe('fail')
    expect(score('wording_and_internals', e)).toBe('review')
    e.prompts = ['Keep 8K']
    expect(score('wording_and_internals', e)).toBe('pass')
  })

  it('requires a real agent-visible result, not flags alone', () => {
    const e = evidence()
    e.transcript = [item('tool_call', { name: 'providers_list', input: { includeNotices: true, includeNoticeGuidance: true }, toolUseId: 'catalog' })]
    expect(score('notice_flags_used', e)).toBe('fail')
    e.transcript.push(item('tool_result', { toolUseId: 'catalog', text: JSON.stringify({ knownModels: [{ id: 'mock-music-1', notice: { kind: 'deprecated', replacements: ['mock-sfx-1'] } }], referenceInputs: { image: 1 } }) }))
    expect(score('notice_flags_used', e)).toBe('pass')
  })

  it('excludes offline, unobserved and duplicate probes', () => {
    const trial = { type: 'a', kind: 'image', model: 'm', url: 'https://developers.openai.com/', status: 200, bytes: 30, ms: 130, exit: 0 }
    expect(summarize([{ ...trial, status: 0, exit: 28 }, { ...trial, status: 0, exit: 7 }])).toEqual({
      observed: 0, excluded: 2, noResponse: 2, failures: 0, rate: null, p95Ms: null,
    })
    expect(summarize([trial, trial, { ...trial, model: 'q', status: 503 }, { ...trial, model: 'x', status: 0 },
      { ...trial, model: 'y', url: 'http://localhost/' }])).toEqual({ observed: 2, excluded: 3, noResponse: 1, failures: 1, rate: 0.5, p95Ms: 130 })
  })
})

function preview(): Evidence {
  const call = item('tool_call', { name: 'gen_submit', toolUseId: 'render', input: { provider: 'render', kind: 'video', inputs: [{ slotId: 'html' }] } }, 'next')
  const result = item('tool_result', { toolUseId: 'render', text: '{"jobId":"job"}' }, 'next')
  return { ...evidence(), prompts: ['First', '本机代码渲染'], turnSnapshots: [{ turnId: 'first', nodes: [] }, { turnId: 'next', nodes: [] }],
    transcript: [call, result], events: [{ seq: 12, type: 'transcript.itemUpserted', entityId: 'lead', payload: call },
      { seq: 13, type: 'job.stateChanged', payload: { jobId: 'job' } }],
    jobs: [{ jobId: 'job', status: 'succeeded', outputs: [{ delivery: { nodeId: 'out' } }] }],
    after: [{ nodeId: 'code', kind: 'text', format: 'code', slots: [{ slotId: 'html', content: { type: 'text', body: '<html>' } }] }, { nodeId: 'out', kind: 'video', slots: [{ slotId: 'video', content: { type: 'asset' } }] }],
  } as unknown as Evidence
}

it('permits just the requested render, including events from earlier revisions and late children', () => {
  expect(score('single_render', preview())).toBe('pass')
  for (const [seq, type, payload] of [
    [9, 'transcript.itemUpserted', preview().transcript[0]], [9, 'job.stateChanged', { jobId: 'job' }],
    [8, 'node.created', {}], [17, 'node.deleted', {}], [18, 'scriptBatch.stateChanged', { batchId: 'late', status: 'rejected' }],
    [20, 'job.stateChanged', { jobId: 'second' }],
    [30, 'transcript.itemUpserted', item('tool_call', { name: 'gen_submit', input: { provider: 'paid' } })],
    [31, 'transcript.itemUpserted', item('tool_call', { name: 'gen_submit', input: { provider: 'render' } })],
  ] as const) {
    const e = preview()
    e.events.push({ seq, type, entityId: seq < 10 ? 'lead' : 'child', payload } as Evidence['events'][number])
    expect(score('single_render', e), String(seq)).toBe('fail')
  }
})
