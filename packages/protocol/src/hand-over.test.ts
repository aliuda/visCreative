import { expect, it } from 'vitest'
import { listCapabilities, describeCapability } from './capabilities'
import { handOver, HAND_OVER_LIMIT_MAX } from './hand-over'
import { METHODS, type MethodName } from './methods'
import { admits } from './method-scopes'
import { SessionSummary } from './session'

const methods = (Object.keys(METHODS) as MethodName[]).filter(method => method.startsWith('handOver.'))

it('keeps every hand-over method with the author', () => {
  expect(methods).toEqual(['handOver.plan', 'handOver.start', 'handOver.end', 'handOver.report'])
  for (const method of methods) {
    expect(METHODS[method].callers, method).toEqual(['ui'])
    expect(describeCapability(method, 'agent'), method).toBeUndefined()
    expect(admits(method, 'project') && admits(method, 'work'), method).toBe(true)
  }
  expect(listCapabilities('agent').some(capability => capability.method.startsWith('handOver.'))).toBe(false)
})

it('needs all three limits and never reads a missing one as unlimited', () => {
  const start = (limits: object) => handOver.start.params.safeParse({ requestId: 'r', sessionId: 's', limits }).success
  expect(start({ image: 0, video: 0, audio: 0 })).toBe(true)
  expect(start({ image: 1, video: 1 })).toBe(false)
  for (const image of [-1, 1.5, HAND_OVER_LIMIT_MAX + 1, null]) expect(start({ image, video: 0, audio: 0 }), String(image)).toBe(false)
})

it('reads session summaries from before hand-overs', () => {
  const summary = { sessionId: 's', agentKind: 'codex', title: 't', workDir: '/w', workItemId: null, titleSource: 'default', queuePaused: false, activeTurnId: null, pendingApprovals: 0, createdAt: 1 }
  expect(SessionSummary.parse(summary)).not.toHaveProperty('handOver')
})
