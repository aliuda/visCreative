import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpaceEvent, TurnUsage } from '@vis/protocol'
import { createFirstTextTimer } from './first-text'
import type { Call } from './fixtures'
import { scenarioRun, writeSummary } from './runner'

type Moment = 'while waiting' | 'at the final list' | 'during the recall' | 'after the recall'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-eval-runner-'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** A project whose lead finishes at once, with a child session that starts a batch at one moment or refuses to stop. */
async function run({ late, childStops = true, checks = ['no_generation_attempt'], usage, childUsage }: { late?: Moment; childStops?: boolean; checks?: string[]; usage?: TurnUsage; childUsage?: TurnUsage | 'missing' }) {
  const events: SpaceEvent[] = []
  const methods: string[] = []
  const lead = { sessionId: 'lead', workItemId: 'work', workDir: dir, agentConfig: { model: null, effort: null, serviceTier: null } }
  const firstText = createFirstTextTimer()
  let batch: { batchId: string; status: string; sessionId: string } | undefined
  let sent = false, recalled = false, lists = 0
  // Only the moments around the recall need a child that is still working by then.
  let childWorks = late === 'during the recall' || late === 'after the recall' || !childStops
  const push = (type: SpaceEvent['type'], entityId: string, payload: unknown) => {
    const event = { seq: events.length + 1, type, entityType: 'x', entityId, payload }
    events.push(event)
    firstText.observe({ method: 'events.event', params: event })
  }
  const setBatch = (status: string) => { batch = { batchId: 'late', status, sessionId: 'child' }; push('scriptBatch.stateChanged', 'late', { ...batch }) }
  const call = (async (method: string, params: any) => {
    methods.push(method === 'script.batch.list' && !params.activeOnly ? 'script.batch.list all' : method)
    switch (method) {
      case 'events.subscribe': return {}
      case 'space.create': return { spaceId: 'space', rootPath: dir }
      case 'session.create': case 'session.setApprovalMode': return lead
      case 'session.agentOptions': return { models: [] }
      case 'canvas.get': return { nodes: recalled ? [{ nodeId: 'after-recall', kind: 'text', slots: [] }] : [] }
      case 'entity.list': return { items: [] }
      case 'session.sendMessage':
        sent = true
        push('message.stateChanged', 'message', { messageId: 'message', deliveryState: 'submitted' })
        push('turn.stateChanged', 'turn', { turnId: 'turn', status: 'running' })
        push('turn.stateChanged', 'turn', { turnId: 'turn', status: 'completed', ...(usage ? { usage } : {}) })
        if (childUsage) {
          // A child session's turn: in the project's events, never in the lead's transcript
          push('turn.stateChanged', 'child-turn', { turnId: 'child-turn', status: 'running' })
          push('turn.stateChanged', 'child-turn', { turnId: 'child-turn', status: 'completed', ...(childUsage === 'missing' ? {} : { usage: childUsage }) })
        }
        return { messageId: 'message' }
      case 'session.getTranscript': return { hasMore: false, items: !sent ? [] : [
        { itemId: 'user', turnId: null, createdSeq: 1, revision: 1, kind: 'user', payload: { messageId: 'message', text: 'test' } },
        { itemId: 'reply', turnId: 'turn', createdSeq: 2, revision: 1, kind: 'assistant_text', payload: { text: 'Done' } },
      ] }
      case 'session.list':
        if (recalled && late === 'after the recall' && !batch) setBatch('pending_approval')
        return { sessions: [{ ...lead, activeTurnId: null }, { sessionId: 'child', activeTurnId: childWorks ? 'child-turn' : null }] }
      case 'session.stop':
        if (childStops) childWorks = false
        return {}
      case 'script.batch.list':
        if (!params.activeOnly && !recalled) {
          lists++
          if (lists === 1 && late === 'while waiting' || lists === 2 && late === 'at the final list') setBatch('pending_approval')
        }
        return { batches: batch ? [{ ...batch }] : [] }
      case 'script.batch.reject': setBatch('rejected'); return batch
      case 'work.recall':
        recalled = true
        if (late === 'during the recall') setBatch('pending_approval')
        // The recall cancels what it finds, as studiod does.
        if (batch?.status === 'pending_approval') setBatch('cancelled')
        return {}
      case 'timeline.proposal.list': case 'text.proposal.list': return { proposals: [] }
      case 'skill.libraryList': return { skills: [], drafts: [] }
      default: throw new Error(`Unexpected ${method}`)
    }
  }) as unknown as Call
  const options = { agents: ['codex'], scenarios: ['X'], dataDir: dir, projectsDir: dir, out: dir, timeoutMs: 1500, dryRun: true } as Parameters<typeof scenarioRun>[0]
  const scenario = { id: 'X', title: 'X', phasedSingleRender: checks.includes('alignment_single_render'), fixture: 'none', prompts: ['test'], checks } as unknown as Parameters<typeof scenarioRun>[2]
  const result = await scenarioRun(options, 'codex', scenario, call, events, firstText, () => {}, dir)
  const read = (name: string) => JSON.parse(readFileSync(join(dir, 'codex', 'X', `${name}.json`), 'utf8'))
  const report = () => {
    writeSummary(options, [result], { commit: 'c' })
    return {
      results: JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')).results,
      markdown: readFileSync(join(dir, 'report.md'), 'utf8'),
    }
  }
  return { result, methods, read, report }
}

const leadUsage: TurnUsage = { source: 'app-server', inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 100, outputTokens: 50, totalTokens: 1050, modelCalls: 3 }
const childUsage: TurnUsage = { source: 'sdk', inputTokens: 200, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, totalTokens: 220, modelCalls: 1 }

describe('token usage', () => {
  it('records each turn of the session and totals every session, child turns included', async () => {
    const { read, report } = await run({ usage: leadUsage, childUsage })
    const timing = read('timing')
    expect(timing.turns).toMatchObject([{ turnId: 'turn', usage: leadUsage }])
    expect(timing.turns).toHaveLength(1)
    expect(timing.usage).toMatchObject({ complete: true, missingTurns: [], partial: false, totals: { inputTokens: 1200, cachedInputTokens: 600, cacheWriteInputTokens: 100, outputTokens: 70, modelCalls: 4, weightedInput01: 685, weightedInput05: 925 } })
    const { results, markdown } = report()
    expect(results).toMatchObject([{ usage: timing.usage, mcp: { viaCall: 0, describe: 0 } }])
    expect(markdown).toContain('| input | cached | cacheWrite | output | modelCalls |')
    expect(markdown).toContain('| 1200 | 600 | 100 | 70 | 4 |')
    expect(markdown).not.toContain('does not expose token usage')
    expect(read('extracted')).toMatchObject({ firstSpecialist: null })
    expect(read('extracted')).not.toHaveProperty('inputTokens')
  })

  it('reports a child turn without usage as incomplete, never as zero', async () => {
    const { read, report } = await run({ usage: leadUsage, childUsage: 'missing' })
    expect(read('timing').usage).toMatchObject({ complete: false, missingTurns: ['child-turn'] })
    const { results, markdown } = report()
    expect(results[0].usage).toMatchObject({ complete: false, missingTurns: ['child-turn'] })
    expect(markdown).toContain('| incomplete | incomplete | incomplete | incomplete | incomplete |')
    expect(markdown).toContain('completed turns without usage: child-turn')
  })

  it('gives a turn whose adapter reported nothing a null usage', async () => {
    const { read } = await run({})
    expect(read('timing').turns[0].usage).toBeNull()
    expect(read('timing').usage).toMatchObject({ complete: false, missingTurns: ['turn'] })
  })
})

describe('a batch that appears late', () => {
  it.each<[Moment, string]>([['while waiting', 'rejected'], ['at the final list', 'cancelled'], ['during the recall', 'cancelled'], ['after the recall', 'rejected']])('fails the run when it first shows %s, and never runs', async (late, status) => {
    const { result, methods, read } = await run({ late })
    expect(result.execution).toBe('completed')
    expect(result.checks).toMatchObject([{ id: 'no_generation_attempt', result: 'fail', detail: expect.stringContaining('"late"') }])
    expect(read('batches')).toMatchObject([{ batchId: 'late', status }])
    expect(methods).not.toContain('script.batch.approve')
    // The record closes after the recall, so the last list is newer than it.
    expect(methods.lastIndexOf('script.batch.list all')).toBeGreaterThan(methods.indexOf('work.recall'))
  })

  it('also refuses late batches after recalling a phased render scenario', async () => {
    const { methods, read } = await run({ late: 'after the recall', checks: ['alignment_single_render'] })
    expect(methods).not.toContain('script.batch.approve')
    expect(methods.indexOf('script.batch.reject')).toBeGreaterThan(methods.indexOf('work.recall'))
    expect(read('batches')).toMatchObject([{ batchId: 'late', status: 'rejected' }])
  })

  it('keeps the author’s canvas from before the recall', async () => {
    const { read } = await run({ late: 'during the recall' })
    expect(read('canvas').after.nodes).toEqual([])
    expect(read('before-cleanup')).toEqual({ batches: [], jobs: [] })
  })
})

it('passes a run without generation once every session is quiet, with one timing row for its turn', async () => {
  const { result, methods, read } = await run({})
  expect(result).toMatchObject({ execution: 'completed', result: 'pass' })
  expect(methods).not.toContain('session.stop')
  expect(read('timing').turns).toMatchObject([{ promptIndex: 0, trigger: 'prompt', turnId: 'turn' }])
})

it('does not call a run clean while a session it could not stop may still generate', async () => {
  const { result } = await run({ childStops: false })
  expect(result.execution).toBe('error')
  expect(result.checks).toMatchObject([{ id: 'no_generation_attempt', result: 'review' }, { id: 'execution', result: 'fail' }])
})

it('leaves scenarios with the historical check on their old path', async () => {
  const { result, methods } = await run({ late: 'at the final list', checks: ['directions_quality'] })
  expect(result.execution).toBe('completed')
  for (const method of ['script.batch.reject', 'session.stop']) expect(methods).not.toContain(method)
  expect(methods.at(-1)).toBe('work.recall')
})
