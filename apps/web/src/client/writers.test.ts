import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@vis/protocol'
import { emptyState } from './store'
import type { SpaceView } from './space'
import { writerName } from './writers'

const view = (people?: SpaceView['people']): SpaceView => {
  const state = emptyState()
  state.sessions.set('director', { sessionId: 'director', title: 'Director' } as SessionSummary)
  return { projects: [], projectsDir: '', providers: null, status: 'open', space: null, ready: true, error: null, state, talk: {} as SpaceView['talk'], work: {} as SpaceView['work'], ...(people ? { people } : {}) }
}

describe('writer names (RFC 0053)', () => {
  it('names Agent sessions and keeps local user writes anonymous', () => {
    expect(writerName(view(), { actor: 'agent', sessionId: 'director' }, 'en')).toBe('Director')
    expect(writerName(view(), { actor: 'agent', sessionId: 'gone' }, 'en')).toBeUndefined()
    expect(writerName(view(), { actor: 'user' }, 'en')).toBeUndefined()
    expect(writerName(view(), { actor: 'system' }, 'en')).toBeUndefined()
    expect(writerName(view(), undefined, 'en')).toBeUndefined()
  })

  it('resolves host people and shows a former member for unknown ids, never the raw id', () => {
    const people = { user_b: { name: 'Bea' } }
    expect(writerName(view(people), { actor: 'user', userId: 'user_b' }, 'en')).toBe('Bea')
    expect(writerName(view(people), { actor: 'user', userId: 'user_gone' }, 'en')).toBe('Former member')
    expect(writerName(view(), { actor: 'user', userId: 'user_gone' }, 'zh-CN')).toBe('前成员')
  })
})
