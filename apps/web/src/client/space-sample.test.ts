import type { MethodResult } from '@vis/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectRpc, RpcError } from './rpc'
import { isSampleOpen, openSpace } from './space'

vi.mock('./rpc', async original => ({ ...await original<typeof import('./rpc')>(), connectRpc: vi.fn() }))

type Onboarding = MethodResult<'onboarding.get'>
const project = (spaceId: string) => ({ spaceId, name: spaceId, rootPath: `/${spaceId}`, createdAt: 1, kind: 'project' as const })

/** A connection to a daemon that is only as much of one as a first run needs. */
function connect(options: { projects?: string[]; status?: Onboarding['state']['status']; search?: string } = {}) {
  const daemon = {
    projects: options.projects ?? [], live: true,
    state: { version: 1, revision: 1, status: options.status ?? 'unseen', step: 1, completedSteps: [], sampleSpaceId: null, sampleUmbrellaAssetVersionId: null, seeded: false, skippedSetup: false, reason: 'first_run', updatedAt: 1 } as Onboarding['state'],
  }
  const replaced = vi.fn()
  vi.stubGlobal('location', { search: options.search ?? '', href: `http://localhost/${options.search ?? ''}`, protocol: 'http:', host: 'localhost' })
  vi.stubGlobal('history', { replaceState: replaced })
  const stored = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) })
  const snapshot = () => ({ state: daemon.state, sampleSpace: daemon.state.sampleSpaceId ? project(daemon.state.sampleSpaceId) : null })
  const call = vi.fn(async (method: string, params?: any): Promise<unknown> => {
    if (method === 'space.list') return { spaces: daemon.projects.map(project), projectsDir: '/projects' }
    if (method === 'onboarding.get') return { ...snapshot(), readiness: { provider: 'missing', agent: 'unknown', targetProviderId: null } }
    if (method === 'onboarding.openSample') {
      if (params.expectedRevision !== daemon.state.revision) throw new RpcError('revision_conflict', 'moved on')
      if (!daemon.state.sampleSpaceId) daemon.state = { ...daemon.state, revision: daemon.state.revision + 1, status: daemon.state.status === 'unseen' ? 'in_progress' : daemon.state.status, sampleSpaceId: 'sample', seeded: true }
      return snapshot()
    }
    if (method === 'events.subscribe') return { reset: true, snapshot: { nodes: [], sessions: [], activeJobs: [], workItems: [] }, seq: 1 }
    if (method === 'providers.list') return { providers: [], defaults: {}, limits: {} }
    if (method === 'agents.list') return { agents: [] }
    if (method === 'work.inbox') return { groups: [], counts: { unread: 0, unresolved: 0, bySpace: [] } }
    if (method === 'work.slots') return { used: 0, bySpace: [], queue: [] }
    throw new Error(`unexpected method ${method}`)
  })
  let handlers!: Parameters<typeof connectRpc>[0]
  vi.mocked(connectRpc).mockImplementation(options => { handlers = options; return { call, close: vi.fn() } as ReturnType<typeof connectRpc> })
  const conn = openSpace('token', () => 'en')
  handlers.onOpen()
  const calls = (method: string) => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params)
  return { conn, daemon, calls, stored, replaced, reopen: () => handlers.onOpen(), notify: (method: string, params: unknown) => handlers.onNotification(method, params) }
}
const ready = (conn: ReturnType<typeof connect>['conn'], spaceId: string) => vi.waitFor(() => expect([conn.getView().space?.spaceId, conn.getView().ready]).toEqual([spaceId, true]))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('the starter sample in a window (RFC 0064)', () => {
  it('opens on a first run by itself and leaves no trace in the browser', async () => {
    const { conn, calls, stored, replaced } = connect()
    await ready(conn, 'sample')
    expect(calls('onboarding.openSample')).toEqual([{ locale: 'en', expectedRevision: 1 }])
    expect(isSampleOpen(conn.getView())).toBe(true)
    expect(conn.getView().projects).toEqual([])
    expect(stored.get('vis.project')).toBeUndefined()
    expect(replaced).not.toHaveBeenCalled()
  })

  it.each(['completed', 'dismissed'] as const)('does not open once the guide is %s', async status => {
    const { conn, calls } = connect({ status })
    await vi.waitFor(() => expect(conn.getView().error).toEqual({ kind: 'empty' }))
    expect(calls('onboarding.openSample')).toEqual([])
  })

  it('gives way to any real project', async () => {
    const { conn, calls } = connect({ projects: ['real'], search: '?space=sample' })
    await ready(conn, 'real')
    expect(calls('onboarding.openSample')).toEqual([])
  })

  it('reads again when another window was first', async () => {
    const { conn, daemon, calls } = connect()
    // Moves on between this window's read and its request
    daemon.state = { ...daemon.state }
    const before = daemon.state
    queueMicrotask(() => { daemon.state = { ...before, revision: 4, status: 'in_progress', sampleSpaceId: 'sample', seeded: true } })
    await ready(conn, 'sample')
    expect(calls('onboarding.openSample').at(-1)).toEqual({ locale: 'en', expectedRevision: 4 })
  })

  it('survives a project list without it and a dropped connection', async () => {
    const { conn, daemon, calls, reopen, notify } = connect()
    await ready(conn, 'sample')
    daemon.projects = ['real']
    notify('events.spacesChanged', {})
    await vi.waitFor(() => expect(conn.getView().projects).toHaveLength(1))
    expect(conn.getView().space?.spaceId).toBe('sample')
    const before = calls('events.subscribe').length
    reopen()
    await vi.waitFor(() => expect(calls('events.subscribe').slice(before)).toEqual([{ spaceId: 'sample', afterSeq: 1 }]))
    expect(conn.getView().space?.spaceId).toBe('sample')
  })

  it.each([['told', false], ['found out after a reconnect', true]])('leaves for a real project when the sample is gone: %s', async (_name, dropped) => {
    const { conn, daemon, reopen, notify, stored } = connect()
    await ready(conn, 'sample')
    daemon.projects = ['real']
    daemon.state = { ...daemon.state, revision: 9, status: 'dismissed', sampleSpaceId: null, seeded: false }
    if (dropped) reopen()
    else notify('events.onboardingChanged', { revision: 9 })
    await ready(conn, 'real')
    expect(isSampleOpen(conn.getView())).toBe(false)
    expect(stored.get('vis.project')).toBe('real')
  })

  it('opens again on request and never replaces the remembered project', async () => {
    const { conn, stored, replaced } = connect({ projects: ['real'], status: 'completed' })
    await ready(conn, 'real')
    replaced.mockClear()
    await conn.openSample!()
    await ready(conn, 'sample')
    expect(conn.getView().onboarding?.state.status).toBe('completed')
    expect(stored.get('vis.project')).toBe('real')
    expect(replaced).not.toHaveBeenCalled()
    await conn.selectProject('real')
    await ready(conn, 'real')
  })
})
