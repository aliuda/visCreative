import { afterEach, expect, it, vi } from 'vitest'
import type { CloudStatus, TeamInboxItem, TeamInboxView } from '@vis/protocol'
import { CloudConnection, TEAM_INBOX_PAGE, teamInboxVisible, teamUnreadCount, type CloudHost } from './cloud-connection'

const connections: CloudConnection[] = []
afterEach(() => { connections.splice(0).forEach(connection => connection.dispose()); vi.useRealTimers() })
function fixture(status: CloudStatus = { configured: false, signedIn: false }) {
  const inbox: TeamInboxView = { items: [], unreadCount: 0, mutedProjectIds: [] }
  const call = vi.fn(async (method: string): Promise<unknown> => {
    switch (method) {
      case 'cloud.status': return status
      case 'cloud.listProjects': return { projects: [{ id: 'project', name: 'Film', teamId: 'team', teamName: 'Studio', role: 'editor' }] }
      case 'teamInbox.list': return inbox
      case 'cloud.signInStart': return { userCode: 'ABCD', verificationUri: 'https://example.com/verify', expiresAt: Date.now() + 600000, intervalMs: 1000 }
      case 'cloud.signInPoll': return { status: 'approved' }
      case 'cloud.signOut': status = { configured: true, signedIn: false }; return {}
      case 'cloud.canvasTicket': return { ticket: 'once', webSocketUrl: 'wss://example.com/v1/canvas/ws', expiresAt: 600000 }
      default: return {}
    }
  })
  const openExternal = vi.fn()
  const openCanvas = vi.fn()
  const openCanvasFailed = vi.fn()
  const connection = new CloudConnection({ call, openExternal, openCanvas, openCanvasFailed } as CloudHost)
  connections.push(connection)
  return { connection, call, openExternal, openCanvas, openCanvasFailed, inbox, setStatus(next: CloudStatus) { status = next } }
}
it('defaults to hidden and reads only status for an unconfigured host', async () => {
  const { connection, call } = fixture()
  expect(connection.getSnapshot().status.configured).toBe(false)
  await connection.refresh()
  expect(call.mock.calls).toEqual([['cloud.status', {}]])
  expect(connection.getSnapshot().projects).toEqual([])
})
it('loads cloud projects and team inbox separately and rereads after relevant notifications only', async () => {
  const { connection, call } = fixture({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  expect(connection.getSnapshot().projects[0]?.teamName).toBe('Studio')
  expect(call.mock.calls).toContainEqual(['teamInbox.list', { filter: 'all' }])
  call.mockClear()
  connection.notify('events.workInboxChanged')
  expect(call).not.toHaveBeenCalled()
  connection.notify('teamInbox.changed')
  await connection.refresh()
  expect(call.mock.calls.some(([method]) => method === 'teamInbox.list')).toBe(true)
})
it('polls device approval, exposes only a verification URL, and opens one-use canvas tickets', async () => {
  vi.useFakeTimers()
  const { connection, call, openExternal, openCanvas, setStatus } = fixture({ configured: true, signedIn: false })
  await connection.refresh()
  await connection.signIn()
  connection.openVerification()
  expect(openExternal).toHaveBeenCalledWith('https://example.com/verify')
  expect(call.mock.calls.some(([method]) => method === 'cloud.signInPoll')).toBe(false)
  setStatus({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await vi.advanceTimersByTimeAsync(1000)
  expect(connection.getSnapshot().status.signedIn).toBe(true)
  expect(connection.getSnapshot().signIn).toBeUndefined()
  await connection.openProject('project')
  expect(call.mock.calls).toContainEqual(['cloud.canvasTicket', { projectId: 'project' }])
  expect(openCanvas).toHaveBeenCalledExactlyOnceWith({ ticket: 'once', webSocketUrl: 'wss://example.com/v1/canvas/ws', expiresAt: 600000 }, 'project')
  expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/verify')
})
it('cancels device polling and clears cloud data on sign-out', async () => {
  vi.useFakeTimers()
  const { connection, call, setStatus } = fixture({ configured: true, signedIn: false })
  await connection.refresh()
  await connection.signIn()
  await connection.cancelSignIn()
  await vi.advanceTimersByTimeAsync(2000)
  expect(call.mock.calls.some(([method]) => method === 'cloud.signInPoll')).toBe(false)
  setStatus({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  await connection.signOut()
  expect(connection.getSnapshot()).toMatchObject({ status: { signedIn: false }, projects: [], inbox: { items: [] }, signOutRequested: true })
  // Signing in again clears it, so a later revocation is not mistaken for the author's own Sign out.
  setStatus({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  expect(connection.getSnapshot().signOutRequested).toBe(false)
})
it('tells an account lost in the background apart from pressing Sign out (W3-QA-01)', async () => {
  const { connection, setStatus } = fixture({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  // A device revoked on the web: the next status read finds the account gone without the author asking.
  setStatus({ configured: true, signedIn: false })
  await connection.refresh()
  expect(connection.getSnapshot()).toMatchObject({ status: { signedIn: false }, projects: [], inbox: { items: [], unreadCount: 0 } })
  expect(connection.getSnapshot().signOutRequested).not.toBe(true)
})
it('counts unread Team notifications the way the list shows them', () => {
  const item = (id: string, patch: Partial<TeamInboxItem> = {}): TeamInboxItem => ({ id, projectId: 'muted', projectName: 'Muted', kind: 'comment.mention', createdAt: 1, read: false, done: false, ...patch })
  // Without muted projects the host's count is authoritative, also beyond the first page.
  expect(teamUnreadCount({ items: [item('a')], unreadCount: 7, mutedProjectIds: [] })).toBe(7)
  // A muted project's mention is hidden and not counted; a review request there stays visible and counts.
  const inbox = { items: [item('mention'), item('review', { kind: 'review.requested' }), item('team', { projectId: undefined, kind: 'team.invitation' }), item('done', { projectId: 'other', done: true }), item('read', { projectId: 'other', read: true })], unreadCount: 4, mutedProjectIds: ['muted'] }
  expect(inbox.items.filter(entry => teamInboxVisible(entry, inbox.mutedProjectIds)).map(entry => entry.id)).toEqual(['review', 'team', 'done', 'read'])
  expect(teamUnreadCount(inbox)).toBe(2)
  expect(teamUnreadCount({ items: [item('mention')], unreadCount: 1, mutedProjectIds: ['muted'] })).toBe(0)
  // A full page of open notifications may not be all of them; then the count never drops below the host's.
  const page = Array.from({ length: TEAM_INBOX_PAGE }, (_, index) => item(`p${index}`, { projectId: 'other', read: index > 0 }))
  expect(teamUnreadCount({ items: page, unreadCount: 9, mutedProjectIds: ['muted'] })).toBe(9)
})
it('routes team actions through their own methods and refreshes after each action', async () => {
  const { connection, call } = fixture({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  await connection.markRead('notice')
  await connection.setDone('notice', true)
  await connection.setDone('notice', false)
  await connection.setProjectMuted('project', true)
  await connection.markAllRead()
  for (const entry of [
    ['teamInbox.markRead', { id: 'notice' }], ['teamInbox.setDone', { id: 'notice', done: true }],
    ['teamInbox.setDone', { id: 'notice', done: false }], ['teamInbox.setProjectMuted', { projectId: 'project', muted: true }],
    ['teamInbox.markAllRead', {}],
  ]) expect(call.mock.calls).toContainEqual(entry)
  expect(call.mock.calls.some(([method]) => method.startsWith('work.'))).toBe(false)
})
it('shows a generic failure and releases pending polling when disposed', async () => {
  vi.useFakeTimers()
  const { connection, call } = fixture({ configured: true, signedIn: false })
  await connection.refresh()
  await connection.signIn()
  connection.dispose()
  await vi.advanceTimersByTimeAsync(2000)
  expect(call.mock.calls.some(([method]) => method === 'cloud.signInPoll')).toBe(false)
  const other = fixture()
  other.call.mockRejectedValueOnce(new Error('Transport failed'))
  await other.connection.refresh()
  expect(other.connection.getSnapshot().failed).toBe(true)
})

it('clears a stale failure after a successful signed-out refresh', async () => {
  const { connection, call } = fixture({ configured: true, signedIn: false })
  call.mockRejectedValueOnce(new Error('Offline'))
  await connection.refresh()
  expect(connection.getSnapshot().failed).toBe(true)
  await connection.refresh()
  expect(connection.getSnapshot().failed).toBe(false)
})

it('never opens an unsafe verification destination even if UI state is modified', async () => {
  vi.useFakeTimers()
  const { connection, openExternal } = fixture({ configured: true, signedIn: false })
  await connection.signIn()
  connection.getSnapshot().signIn!.verificationUri = 'javascript:alert(1)'
  connection.openVerification()
  expect(openExternal).not.toHaveBeenCalled()
})

it('expires before a poll interval or retry can pass the local deadline', async () => {
  vi.useFakeTimers()
  const { connection, call } = fixture({ configured: true, signedIn: false })
  call.mockResolvedValueOnce({ userCode: 'ABCD', verificationUri: 'https://example.com/verify', expiresAt: Date.now() + 500, intervalMs: 1000 })
  await connection.signIn()
  await vi.advanceTimersByTimeAsync(500)
  expect(connection.getSnapshot()).toMatchObject({ signIn: undefined, pollStatus: 'expired' })
  expect(call.mock.calls.some(([method]) => method === 'cloud.signInPoll')).toBe(false)
})

it('stops polling on terminal credential failures', async () => {
  vi.useFakeTimers()
  const { connection, call } = fixture({ configured: true, signedIn: false })
  await connection.signIn()
  call.mockRejectedValueOnce(Object.assign(new Error('Credential storage unavailable'), { data: { reason: 'cloud.credentials_unavailable' } }))
  await vi.advanceTimersByTimeAsync(1000)
  expect(connection.getSnapshot()).toMatchObject({ signIn: undefined, failed: true, pollStatus: 'cancelled' })
  await vi.advanceTimersByTimeAsync(10000)
  expect(call.mock.calls.filter(([method]) => method === 'cloud.signInPoll')).toHaveLength(1)
})

it('clears a transient polling failure after recovering to pending and respects expiry on retry', async () => {
  vi.useFakeTimers()
  const { connection, call } = fixture({ configured: true, signedIn: false })
  await connection.signIn()
  call.mockRejectedValueOnce(new Error('Offline'))
  await vi.advanceTimersByTimeAsync(1000)
  expect(connection.getSnapshot().failed).toBe(true)
  call.mockResolvedValueOnce({ status: 'pending', intervalMs: 1000 })
  await vi.advanceTimersByTimeAsync(5000)
  expect(connection.getSnapshot()).toMatchObject({ failed: false, pollStatus: 'pending' })
  call.mockRejectedValueOnce(new Error('Offline'))
  connection.getSnapshot().signIn!.expiresAt = Date.now() + 1500
  await vi.advanceTimersByTimeAsync(1000)
  await vi.advanceTimersByTimeAsync(500)
  expect(connection.getSnapshot()).toMatchObject({ failed: false, signIn: undefined, pollStatus: 'expired' })
})

function deferredTicket(call: ReturnType<typeof fixture>['call']) {
  const base = call.getMockImplementation()!
  let resolve!: (value: unknown) => void
  let reject!: (error: unknown) => void
  call.mockImplementation(async (method: string) => method === 'cloud.canvasTicket'
    ? new Promise((ok, fail) => { resolve = ok; reject = fail })
    : base(method))
  return {
    resolve: () => resolve({ ticket: 'once', webSocketUrl: 'wss://example.com/v1/canvas/ws', expiresAt: 600000 }),
    reject: (error: unknown) => reject(error),
  }
}
it('drops a ticket that arrives after the account was found signed out', async () => {
  const { connection, call, openCanvas, setStatus } = fixture({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  const ticket = deferredTicket(call)
  const opening = connection.openProject('project')
  await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === 'cloud.canvasTicket')).toBe(true))
  // A 401 elsewhere ends the session while the ticket request is still in flight.
  setStatus({ configured: true, signedIn: false })
  await connection.refresh()
  ticket.resolve()
  await expect(opening).resolves.toBe('cancelled')
  expect(openCanvas).not.toHaveBeenCalled()
})
it('drops a ticket that arrives after the author went back to local work or the connection was disposed', async () => {
  const { connection, call, openCanvas } = fixture({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  let ticket = deferredTicket(call)
  let opening = connection.openProject('project')
  await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === 'cloud.canvasTicket')).toBe(true))
  connection.cancelOpen()
  ticket.resolve()
  await expect(opening).resolves.toBe('cancelled')
  call.mockClear()
  ticket = deferredTicket(call)
  opening = connection.openProject('project')
  await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === 'cloud.canvasTicket')).toBe(true))
  connection.dispose()
  ticket.resolve()
  await expect(opening).resolves.toBe('cancelled')
  expect(openCanvas).not.toHaveBeenCalled()
})
it('reports a ticket failure to the host unless the open was cancelled', async () => {
  const { connection, call, openCanvas, openCanvasFailed } = fixture({ configured: true, signedIn: true, user: { id: 'user', name: 'Author' } })
  await connection.refresh()
  let ticket = deferredTicket(call)
  let opening = connection.openProject('project')
  await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === 'cloud.canvasTicket')).toBe(true))
  const error = new Error('denied')
  ticket.reject(error)
  await expect(opening).resolves.toBe('failed')
  expect(openCanvasFailed).toHaveBeenCalledExactlyOnceWith('project', error)
  expect(connection.getSnapshot().failed).toBe(true)
  call.mockClear()
  ticket = deferredTicket(call)
  opening = connection.openProject('project')
  await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === 'cloud.canvasTicket')).toBe(true))
  connection.cancelOpen()
  ticket.reject(error)
  await expect(opening).resolves.toBe('failed')
  expect(openCanvasFailed).toHaveBeenCalledOnce()
  expect(openCanvas).not.toHaveBeenCalled()
})
