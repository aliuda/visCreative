import { describe, expect, it, vi } from 'vitest'
import type { CloudCanvasEnd, CloudCanvasTarget, SpaceConnection, SpaceView } from '../client/space'
import { createBrowserSession } from './session'

// W4 §6.4: R17 ticket from the site cookie, the ticket only inside runtime.hello, a fresh ticket and snapshot on every
// reconnect, everything dropped on access end, and reload-required on a product commit mismatch.

const COMMIT = 'a'.repeat(40)

function fakeConnection(target: CloudCanvasTarget) {
  const listeners = new Set<() => void>()
  let view = { ready: false, status: 'connecting' } as Partial<SpaceView> as SpaceView
  const conn = {
    target,
    getView: () => view,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    close: vi.fn(),
    end: vi.fn(),
    set(patch: Partial<SpaceView>) { view = { ...view, ...patch }; for (const listener of listeners) listener() },
    ended(reason: CloudCanvasEnd) { this.set({ cloudEnded: reason, status: 'closed' }) },
  }
  return conn
}

function setup(options: { responses?: Array<() => Response>; buildCommit?: string } = {}) {
  const responses = [...(options.responses ?? [])]
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const next = responses.shift()
    return next ? next() : Response.json({ ticket: `ticket-${fetch.mock.calls.length}`, expiresAt: '2030-01-01T00:00:00Z' })
  })
  const connections: ReturnType<typeof fakeConnection>[] = []
  const open = vi.fn((_token: string, _locale: unknown, target?: CloudCanvasTarget) => {
    const conn = fakeConnection(target!)
    connections.push(conn)
    return conn as unknown as SpaceConnection
  })
  const timers: Array<() => void> = []
  const onConnection = vi.fn()
  const onReloadRequired = vi.fn()
  const session = createBrowserSession({
    projectId: 'project_1', getLocale: () => 'en', buildCommit: options.buildCommit, fetch, open: open as never,
    setTimeout: callback => { timers.push(callback); return timers.length }, clearTimeout: () => {},
    online: () => true, location: { protocol: 'https:', host: 'site.example' }, onConnection, onReloadRequired,
  })
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
  const runTimers = async () => { for (const timer of timers.splice(0)) timer(); await flush() }
  return { session, fetch, open, connections, onConnection, onReloadRequired, flush, runTimers }
}

describe('createBrowserSession', () => {
  it('asks the site for a ticket with the session cookie and spends it only inside runtime.hello', async () => {
    const { session, fetch, open, connections, flush } = setup()
    session.start()
    await flush()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('/v1/canvas/tickets')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: JSON.stringify({ projectId: 'project_1' }) })
    expect(open).toHaveBeenCalledTimes(1)
    const target = connections[0]!.target
    expect(target.webSocketUrl).toBe('wss://site.example/v1/canvas/ws')
    expect(target.ticket).toBe('ticket-1')
    expect(target.project.spaceId).toBe('project_1')
  })

  it('goes live with the first snapshot and reconnects with a fresh ticket and snapshot', async () => {
    const { session, fetch, connections, onConnection, flush, runTimers } = setup()
    session.start()
    await flush()
    connections[0]!.set({ ready: true, status: 'open' })
    expect(session.getState().connection).toBe('live')
    connections[0]!.ended('disconnected')
    expect(session.getState().connection).toBe('reconnecting')
    await runTimers()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(connections).toHaveLength(2)
    expect(connections[0]!.close).toHaveBeenCalled()
    expect(connections[1]!.target.ticket).toBe('ticket-2')
    expect(session.getState().conn).toBe(connections[1])
    connections[1]!.set({ ready: true, status: 'open' })
    expect(onConnection.mock.calls.map(call => call[0])).toEqual(['live', 'reconnecting', 'live'])
  })

  it('retries a failing ticket request and reports offline when the browser is', async () => {
    const { session, fetch, flush, runTimers } = setup({ responses: [() => new Response('', { status: 502 })] })
    session.start()
    await flush()
    expect(session.getState()).toMatchObject({ connection: 'reconnecting', conn: null })
    await runTimers()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(session.getState().conn).not.toBeNull()
  })

  it('drops every connection and its data when the host ends access', async () => {
    const { session, connections, onConnection, flush, runTimers, fetch } = setup()
    session.start()
    await flush()
    connections[0]!.set({ ready: true, status: 'open' })
    connections[0]!.ended('access_ended')
    expect(session.getState()).toEqual({ conn: null, connection: 'ended', pending: false, reason: 'cloud.access_ended' })
    expect(connections[0]!.close).toHaveBeenCalled()
    expect(onConnection).toHaveBeenLastCalledWith('ended', 'cloud.access_ended')
    await runTimers()
    session.reconnect()
    await flush()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([401, 403, 404])('ends without a socket when the ticket is refused with %i', async status => {
    const { session, open, flush } = setup({ responses: [() => Response.json({ error: { code: 'role_forbidden', message: 'no', reason: 'cloud.role_forbidden' } }, { status })] })
    session.start()
    await flush()
    expect(open).not.toHaveBeenCalled()
    expect(session.getState()).toEqual({ conn: null, connection: 'ended', pending: false, reason: 'cloud.access_ended' })
  })

  it('asks for a fresh ticket instead of ending access when the socket reports a sign-out', async () => {
    const { session, connections, fetch, flush, runTimers } = setup()
    session.start()
    await flush()
    connections[0]!.set({ ready: true, status: 'open' })
    connections[0]!.ended('signed_out')
    expect(session.getState().connection).toBe('reconnecting')
    await runTimers()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('lets the author reconnect during the backoff wait, but not twice while a ticket is in flight', async () => {
    let release!: () => void
    const { session, connections, fetch, flush } = setup()
    session.start()
    await flush()
    connections[0]!.set({ ready: true, status: 'open' })
    connections[0]!.ended('disconnected')
    expect(session.getState()).toMatchObject({ connection: 'reconnecting', pending: false })
    fetch.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(Response.json({ ticket: 'late', expiresAt: '2030-01-01T00:00:00Z' })) }))
    session.reconnect()
    expect(session.getState().pending).toBe(true)
    session.reconnect()
    expect(fetch).toHaveBeenCalledTimes(2)
    release()
    await flush()
    expect(session.getState()).toMatchObject({ pending: false, conn: connections[1] })
  })

  it('asks for a reload once when the host runs another product commit', async () => {
    const { session, connections, onReloadRequired, flush } = setup({ buildCommit: COMMIT })
    session.start()
    await flush()
    connections[0]!.set({ ready: true, status: 'open', productCommit: 'b'.repeat(40) })
    connections[0]!.set({ status: 'open' })
    expect(onReloadRequired).toHaveBeenCalledTimes(1)
  })

  it('stays quiet when the commits match or the build commit is unknown', async () => {
    for (const buildCommit of [COMMIT, undefined]) {
      const { session, connections, onReloadRequired, flush } = setup(buildCommit ? { buildCommit } : {})
      session.start()
      await flush()
      connections[0]!.set({ ready: true, status: 'open', productCommit: COMMIT })
      if (!buildCommit) connections[0]!.set({ productCommit: 'c'.repeat(40) })
      expect(onReloadRequired).not.toHaveBeenCalled()
    }
  })

  it('closes everything when disposed', async () => {
    const { session, connections, flush } = setup()
    session.start()
    await flush()
    session.dispose()
    expect(connections[0]!.close).toHaveBeenCalled()
    expect(session.getState().conn).toBeNull()
  })
})
