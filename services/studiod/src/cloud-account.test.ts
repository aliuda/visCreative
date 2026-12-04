import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cloud } from '@vis/protocol'
import { CloudAccount, readBoundedText } from './cloud-account'
import { createMemorySecretStore, type SecretStore } from './secret-store'
import { cloudServer } from './testing/cloud-server'
import { prepareAgentCli } from './agent-cli'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let server: Awaited<ReturnType<typeof cloudServer>>
let account: CloudAccount
let store: SecretStore
let events: string[]
beforeEach(async () => {
  server = await cloudServer()
  store = createMemorySecretStore()
  events = []
  account = new CloudAccount({ apiBase: server.base, secrets: store, now: server.now, reconnectMs: 10 })
  account.subscribe(event => events.push(event))
  await account.initialize()
})
afterEach(async () => { await account.close(); await server.close(); vi.restoreAllMocks(); vi.useRealTimers() })

async function signIn() {
  const result = await account.call('cloud.signInStart', {})
  expect(result).toMatchObject({ userCode: 'ABCD', verificationUri: `${server.base}/verify` })
  server.advance()
  server.approve()
  expect(await account.call('cloud.signInPoll', {})).toEqual({ status: 'approved' })
}

it('does no credential or network work when unconfigured, and warns without rejected URL data', async () => {
  const get = vi.fn()
  const request = vi.fn()
  const warning = vi.fn()
  const disabled = new CloudAccount({ secrets: { ...store, get }, fetch: request })
  await disabled.initialize()
  expect(await disabled.call('cloud.status', {})).toEqual({ configured: false, signedIn: false })
  await expect(disabled.call('cloud.signInStart', {})).rejects.toMatchObject({ code: 'unavailable' })
  expect(get).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  const invalid = new CloudAccount({ apiBase: 'http://user:password@example.com', secrets: store, onWarning: warning })
  expect(await invalid.call('cloud.status', {})).toEqual({ configured: false, signedIn: false, warning: 'cloud.invalid_base' })
  expect(JSON.stringify(warning.mock.calls)).not.toMatch(/password|example\.com/)
  await disabled.close()
  await invalid.close()
})

it('approves device sign-in, restores secure credentials, lists team projects, exchanges a ticket and revokes on sign-out', async () => {
  const set = vi.spyOn(store, 'set')
  await signIn()
  expect(await account.call('cloud.status', {})).toEqual({ configured: true, signedIn: true, user: { id: 'person', name: 'Author' } })
  expect(set).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/), server.token)
  const projects = [{ id: 'project', name: 'Film', teamId: 'team', teamName: 'Studio', role: 'editor' }]
  const legacyResult = cloud.listProjects.result.omit({ teams: true })
  expect(legacyResult.parse(await account.call('cloud.listProjects', {}))).toEqual({ projects })
  expect(legacyResult.parse(await account.call('cloud.listProjects', { includeTeams: false }))).toEqual({ projects })
  expect(await account.call('cloud.listProjects', { includeTeams: true })).toEqual({
    projects, teams: [{ id: 'team', name: 'Studio', role: 'editor', writable: true }],
  })
  expect(await account.call('cloud.canvasTicket', { projectId: 'project' })).toEqual({ ticket: server.ticket, webSocketUrl: `${server.base.replace('http:', 'ws:')}/v1/canvas/ws`, expiresAt: server.now() + 60000 })
  expect(server.requests.find(request => request.path === '/v1/canvas/tickets')).toMatchObject({ method: 'POST', body: { projectId: 'project' }, authorized: true })
  await account.close()
  account = new CloudAccount({ apiBase: server.base, secrets: store })
  await account.initialize()
  await vi.waitFor(async () => expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', true))
  await account.call('cloud.signOut', {})
  expect(server.revoked).toBe(true)
  expect(await store.has(set.mock.calls[0]![0])).toBe(false)
  expect(await account.call('cloud.status', {})).toEqual({ configured: true, signedIn: false })
})

it('lists every cloud membership for upload even when there are no live projects', async () => {
  await account.close()
  const deletedAt = new Date(server.now()).toISOString()
  const replies = new Map<string, unknown>([
    ['/v1/teams', { items: [
      { id: 'personal', name: 'Personal', myRole: 'owner', kind: 'personal', projectCount: 0, deletedAt: null },
      { id: 'studio', name: 'Studio', myRole: 'admin', kind: 'shared', projectCount: 0, deletedAt: null },
      { id: 'review', name: 'Review', myRole: 'reviewer', kind: 'shared', projectCount: 0, deletedAt: null },
      { id: 'view', name: 'Read only', myRole: 'viewer', kind: 'shared', projectCount: 0, deletedAt: null },
      { id: 'deleted', name: 'Deleted', myRole: 'owner', kind: 'shared', projectCount: 0, deletedAt },
    ] }],
    ['/v1/teams/personal/projects', { items: [], usage: { projectCount: 0, projectLimit: 10, storageBytes: 0, storageReservedBytes: 4, storageLimitBytes: 200 } }],
    ['/v1/teams/studio/projects', { items: [{ id: 'old', name: 'Old', deletedAt }], usage: { projectCount: 1, projectLimit: 10, storageBytes: null, storageReservedBytes: null, storageLimitBytes: null } }],
    ['/v1/teams/review/projects', { items: [] }],
    ['/v1/teams/view/projects', { items: [] }],
  ])
  const paths: string[] = []
  const request: typeof fetch = (input, init) => {
    const path = new URL(String(input)).pathname
    if (!path.startsWith('/v1/teams')) return fetch(input, init)
    paths.push(path)
    return Promise.resolve(replies.has(path) ? Response.json(replies.get(path)) : new Response(null, { status: 404 }))
  }
  account = new CloudAccount({ apiBase: server.base, secrets: store, now: server.now, fetch: request })
  await account.initialize()
  await signIn()
  expect(await account.call('cloud.listProjects', { includeTeams: true })).toEqual({
    projects: [],
    teams: [
      { id: 'personal', name: 'Personal', role: 'owner', writable: true, storage: { usedBytes: 0, reservedBytes: 4, limitBytes: 200 } },
      { id: 'studio', name: 'Studio', role: 'admin', writable: true, storage: { usedBytes: null, reservedBytes: null, limitBytes: null } },
      { id: 'review', name: 'Review', role: 'reviewer', writable: false },
      { id: 'view', name: 'Read only', role: 'viewer', writable: false },
      { id: 'deleted', name: 'Deleted', role: 'owner', writable: false },
    ],
  })
  expect(paths).toEqual([...replies.keys()])
})

it('keeps credentials scoped to the configured host', async () => {
  await signIn()
  const other = new CloudAccount({ apiBase: `${server.base}/other`, secrets: store })
  await other.initialize()
  expect(await other.call('cloud.status', {})).toHaveProperty('signedIn', false)
  await other.close()
})

it.each([401, 404, 405])('keeps local sign-out successful when optional revocation returns %s', async status => {
  const set = vi.spyOn(store, 'set')
  await signIn()
  server.revokeResponse(status)
  expect(await account.call('cloud.signOut', {})).toEqual({})
  expect(await store.has(set.mock.calls[0]![0])).toBe(false)
  expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', false)
  expect(server.requests.some(request => request.path.startsWith('/v1/me/devices'))).toBe(false)
})

it('normalizes project-free team notifications and RFC 3339 read/done timestamps', async () => {
  server.items.push({
    id: 'invitation', kind: 'team.invitation', team: { id: 'team', name: 'Studio' }, count: 1,
    createdAt: '2026-11-28T12:00:00Z', updatedAt: '2026-11-28T12:00:00Z', readAt: null, doneAt: null, deepLink: '/teams',
  })
  await signIn()
  const view = await account.call('teamInbox.list', { filter: 'all' })
  expect(view.items.find(item => item.id === 'invitation')).toEqual({
    id: 'invitation', kind: 'team.invitation', teamName: 'Studio', createdAt: Date.parse('2026-11-28T12:00:00Z'), read: false, done: false,
  })
  await account.call('teamInbox.setDone', { id: 'invitation', done: true })
  expect((await account.call('teamInbox.list', { filter: 'done' })).items.find(item => item.id === 'invitation')?.done).toBe(true)
})

const at = '2026-12-01T09:00:00Z'
const listingRow = (id: string, kind: string, listingReview?: unknown) => ({
  id, kind, count: 1, createdAt: at, updatedAt: at, readAt: null, doneAt: null, deepLink: 'https://evil.example/steal?token=1', ...(listingReview ? { listingReview } : {}),
})
const review = { listingId: 'listing', contentHash: 'hash', listingKind: 'skill', name: { zh: '分镜', en: 'Storyboard' }, versionLabel: '1.2.0' }

it('opts in to listing reviews, skips unknown kinds and pins click-through to fixed pages on the API origin', async () => {
  server.items.push(
    listingRow('submitted', 'listing.review_submitted', { ...review, reviewState: 'pending', extra: 'dropped' }),
    listingRow('decided', 'listing.review_decided', { ...review, reviewState: 'rejected', reason: '<img src=x onerror=alert(1)>' }),
    listingRow('bare', 'listing.review_decided'),
    listingRow('future', 'template.review_future'),
  )
  await signIn()
  await vi.waitFor(() => expect(server.activeStreams).toBe(1))
  const view = await account.call('teamInbox.list', { filter: 'all' })
  expect(view.items.map(item => item.id).sort()).toEqual(['bare', 'decided', 'mention', 'review', 'submitted'])
  const byId = new Map(view.items.map(item => [item.id, item]))
  expect(byId.get('submitted')).toEqual({
    id: 'submitted', kind: 'listing.review_submitted', listingReview: { ...review, reviewState: 'pending' },
    url: `${server.base}/admin/review`, createdAt: Date.parse(at), read: false, done: false,
  })
  expect(byId.get('decided')).toMatchObject({ url: `${server.base}/account/published`, listingReview: { reviewState: 'rejected', reason: '<img src=x onerror=alert(1)>' } })
  expect(byId.get('bare')).toEqual({ id: 'bare', kind: 'listing.review_decided', url: `${server.base}/account/published`, createdAt: Date.parse(at), read: false, done: false })
  expect(byId.get('review')).not.toHaveProperty('url')
  await account.call('teamInbox.markRead', { id: 'submitted' })
  await account.call('teamInbox.setDone', { id: 'submitted', done: true })
  await account.call('teamInbox.setDone', { id: 'submitted', done: false })
  await account.call('teamInbox.markAllRead', {})
  await account.call('teamInbox.setProjectMuted', { projectId: 'project', muted: true })
  const inbox = server.requests.filter(request => request.path.startsWith('/v1/inbox') && !request.path.startsWith('/v1/inbox/muted'))
  expect(inbox.map(request => request.path)).toEqual(expect.arrayContaining([
    '/v1/inbox', '/v1/inbox/stream', '/v1/inbox/submitted/read', '/v1/inbox/submitted/done', '/v1/inbox/submitted/undone', '/v1/inbox/read-all',
  ]))
  expect(inbox.every(request => request.listingReviews === '1')).toBe(true)
  expect(server.requests.filter(request => request.path.startsWith('/v1/inbox/muted')).every(request => request.listingReviews === undefined)).toBe(true)
})

it.each([
  ['a malformed known listing row', listingRow('bad', 'listing.review_decided', { ...review, reviewState: 'maybe' })],
  ['a submission carrying a rejection reason', listingRow('bad', 'listing.review_submitted', { ...review, reviewState: 'rejected', reason: 'No' })],
  ['an approved decision carrying a reason', listingRow('bad', 'listing.review_decided', { ...review, reviewState: 'approved', reason: 'No' })],
  ['a listing row without a display name', listingRow('bad', 'listing.review_submitted', { ...review, name: undefined, reviewState: 'pending' })],
  ['a listing row attached to a project', { ...listingRow('bad', 'listing.review_submitted'), project: { id: 'project', name: 'Film' } }],
  ['a non-string kind', listingRow('bad', 7 as unknown as string)],
])('fails the page on %s', async (_name, row) => {
  server.items.push(row)
  await signIn()
  await expect(account.call('teamInbox.list', { filter: 'all' })).rejects.toMatchObject({ details: { reason: 'cloud.request_failed' } })
})


it('enforces the polling interval, shares concurrent polls and obeys slow_down', async () => {
  await account.call('cloud.signInStart', {})
  expect(await account.call('cloud.signInPoll', {})).toMatchObject({ status: 'pending', intervalMs: 1000 })
  expect(server.requests.filter(request => request.path.endsWith('/poll'))).toHaveLength(0)
  server.advance()
  server.pollResult('slow_down')
  expect(await account.call('cloud.signInPoll', {})).toMatchObject({ status: 'slow_down', intervalMs: 6000 })
  server.advance(6000)
  server.holdPoll()
  const first = account.call('cloud.signInPoll', {})
  const second = account.call('cloud.signInPoll', {})
  await vi.waitFor(() => expect(server.requests.filter(request => request.path.endsWith('/poll'))).toHaveLength(2))
  server.releasePoll()
  expect(await first).toEqual(await second)
})

it.each([['access_denied', 'denied'], ['expired_token', 'expired'], ['invalid_grant', 'expired']] as const)('handles %s without storing a credential', async (error, status) => {
  const set = vi.spyOn(store, 'set')
  await account.call('cloud.signInStart', {})
  server.advance()
  server.pollResult(error)
  expect(await account.call('cloud.signInPoll', {})).toEqual({ status })
  expect(set).not.toHaveBeenCalled()
  expect(await account.call('cloud.signInPoll', {})).toEqual({ status })
})

it('expires locally and cancellation prevents an in-flight approval from restoring a session', async () => {
  await account.call('cloud.signInStart', {})
  server.advance(600001)
  expect(await account.call('cloud.signInPoll', {})).toEqual({ status: 'expired' })
  await account.call('cloud.signInStart', {})
  server.advance()
  server.approve()
  server.holdPoll()
  const poll = account.call('cloud.signInPoll', {}).catch(() => undefined)
  await vi.waitFor(() => expect(server.requests.some(request => request.path.endsWith('/poll'))).toBe(true))
  await account.call('cloud.signInCancel', {})
  server.releasePoll()
  await poll
  expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', false)
  expect(await account.call('cloud.signInPoll', {})).toEqual({ status: 'cancelled' })
})

it('keeps a concurrent credential write from resurrecting a signed-out session', async () => {
  const original = store.set.bind(store)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const set = vi.spyOn(store, 'set').mockImplementation(async (id, token) => { await gate; await original(id, token) })
  await account.call('cloud.signInStart', {})
  server.advance()
  server.approve()
  const poll = account.call('cloud.signInPoll', {})
  await vi.waitFor(() => expect(set).toHaveBeenCalled())
  const signOut = account.call('cloud.signOut', {})
  release()
  await Promise.all([poll, signOut])
  expect(await store.has(set.mock.calls[0]![0])).toBe(false)
  expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', false)
})

it('cancels pending SSE reads when shutdown overlaps sign-out across repeated sessions', async () => {
  for (let index = 0; index < 3; index++) {
    await signIn()
    await vi.waitFor(() => expect(server.activeStreams).toBeGreaterThan(0))
    server.push()
    const signOut = account.call('cloud.signOut', {})
    await account.close()
    await signOut
    account = new CloudAccount({ apiBase: server.base, secrets: store, now: server.now, reconnectMs: 10 })
    await account.initialize()
  }
})

it('still attempts host revocation when secure credential deletion fails', async () => {
  await signIn()
  vi.spyOn(store, 'delete').mockRejectedValue(new Error(server.token))
  const result = await account.call('cloud.signOut', {}).catch(error => error)
  expect(result.message).not.toContain(server.token)
  expect(result.details.reason).toBe('cloud.credentials_unavailable')
  expect(server.revoked).toBe(true)
  expect(await account.call('cloud.status', {})).toMatchObject({ signedIn: false, warning: 'cloud.credentials_unavailable' })
})

it('streams invalidations, reconnects, and applies read, done, all-read and mute without hiding review requests', async () => {
  await signIn()
  await vi.waitFor(() => expect(server.activeStreams).toBe(1))
  events.length = 0
  server.push()
  await vi.waitFor(() => expect(events).toContain('teamInbox.changed'))
  expect(await account.call('teamInbox.list', {})).toHaveProperty('unreadCount', 2)
  await account.call('teamInbox.setProjectMuted', { projectId: 'project', muted: true })
  const muted = await account.call('teamInbox.list', {})
  expect(muted.items.map(item => item.id)).toEqual(['review'])
  expect(muted.unreadCount).toBe(1)
  await account.call('teamInbox.markRead', { id: 'review' })
  expect(await account.call('teamInbox.list', {})).toHaveProperty('unreadCount', 0)
  await account.call('teamInbox.setDone', { id: 'review', done: true })
  expect((await account.call('teamInbox.list', { filter: 'done' })).items).toHaveLength(1)
  await account.call('teamInbox.setDone', { id: 'review', done: false })
  await account.call('teamInbox.setProjectMuted', { projectId: 'project', muted: false })
  await account.call('teamInbox.markAllRead', {})
  expect((await account.call('teamInbox.list', { filter: 'all' })).items.every(item => item.read)).toBe(true)
  server.dropStreams()
  await vi.waitFor(() => expect(server.streamCount).toBeGreaterThan(1))
})

it.each(['request', 'stream'] as const)('clears credentials and stops SSE after a %s 401', async source => {
  const set = vi.spyOn(store, 'set')
  await signIn()
  await vi.waitFor(() => expect(server.streamCount).toBe(1))
  if (source === 'request') {
    server.expireSession()
    await expect(account.call('teamInbox.list', {})).rejects.toMatchObject({ code: 'unavailable' })
  } else {
    server.rejectStream()
    server.dropStreams()
  }
  await vi.waitFor(async () => expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', false))
  expect(await store.has(set.mock.calls[0]![0])).toBe(false)
  await vi.waitFor(() => expect(server.activeStreams).toBe(0))
  const count = server.requests.filter(request => request.path === '/v1/inbox/stream').length
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(server.requests.filter(request => request.path === '/v1/inbox/stream')).toHaveLength(count)
})

it('sanitizes transport, validation and credential-store failures without logging secrets', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await signIn()
  server.expireSession()
  const failure = await account.call('cloud.listProjects', {}).catch(value => value)
  expect(JSON.stringify(failure)).not.toContain(server.token)
  expect(failure.message).not.toContain(server.token)
  vi.spyOn(store, 'set').mockRejectedValue(new Error(server.token))
  await account.call('cloud.signInStart', {})
  server.advance()
  const storageFailure = await account.call('cloud.signInPoll', {}).catch(value => value)
  expect(storageFailure.message).not.toContain(server.token)
  expect(JSON.stringify([error.mock.calls, warn.mock.calls, log.mock.calls])).not.toContain(server.token)
})

it('removes cloud configuration from Agent environments on every platform', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-cloud-env-'))
  try {
    const prepared = prepareAgentCli(dir, dir, { PATH: process.env.PATH, VIS_CLOUD_API_BASE: server.base, vis_cloud_api_base: server.base })
    expect(Object.keys(prepared.env).some(key => key.toUpperCase() === 'VIS_CLOUD_API_BASE')).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it.each(['cancel', 'restart'] as const)('removes credentials written after sign-in %s before releasing the store queue', async action => {
  const original = store.set.bind(store)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const set = vi.spyOn(store, 'set').mockImplementation(async (key, token) => { await gate; await original(key, token) })
  await account.call('cloud.signInStart', {})
  server.advance()
  server.approve()
  const poll = account.call('cloud.signInPoll', {})
  await vi.waitFor(() => expect(set).toHaveBeenCalled())
  const next = action === 'cancel' ? account.call('cloud.signInCancel', {}) : account.call('cloud.signInStart', {})
  release()
  await next
  expect(await poll).toEqual({ status: 'cancelled' })
  expect(await store.has(set.mock.calls[0]![0])).toBe(false)
  expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', false)
})

it('cancels an approval during profile loading and fences its late failure from a newer session', async () => {
  await account.close()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let held = false
  let profiles = 0
  account = new CloudAccount({ apiBase: server.base, secrets: store, now: server.now, fetch: async (input, init) => {
    const response = await fetch(input, init)
    if (String(input).endsWith('/me') && ++profiles === 1) { held = true; await gate }
    return response
  } })
  await account.initialize()
  await account.call('cloud.signInStart', {})
  server.advance()
  server.approve()
  const old = account.call('cloud.signInPoll', {})
  await vi.waitFor(() => expect(held).toBe(true))
  await account.call('cloud.signInCancel', {})
  expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', false)
  await account.call('cloud.signInStart', {})
  server.advance()
  expect(await account.call('cloud.signInPoll', {})).toEqual({ status: 'approved' })
  release()
  expect(await old).toEqual({ status: 'cancelled' })
  expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', true)
})

it('restores credentials without waiting for the network and recovers after an offline profile read', async () => {
  const set = vi.spyOn(store, 'set')
  await signIn()
  await account.close()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let offline = true
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/me') && offline) { await gate; throw new Error('Offline') }
    return fetch(input, init)
  })
  account = new CloudAccount({ apiBase: server.base, secrets: store, fetch: request })
  await account.initialize()
  expect(request).toHaveBeenCalled()
  expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', false)
  release()
  await vi.waitFor(() => expect(request.mock.results[0]?.type).toBe('return'))
  expect(await store.has(set.mock.calls[0]![0])).toBe(true)
  offline = false
  await vi.waitFor(async () => expect(await account.call('cloud.status', {})).toHaveProperty('signedIn', true))
  expect(await store.has(set.mock.calls[0]![0])).toBe(true)
})

it('normalizes multiline summaries and omits empty summaries without breaking the inbox', async () => {
  server.items[0]!.threadSummary = '  First line\r\n\tSecond\x00 line\x7f  '
  server.items[1]!.threadSummary = '\r\n\t\x00 '
  await signIn()
  const view = await account.call('teamInbox.list', {})
  expect(view.items[0]?.title).toBe('First line Second line')
  expect(view.items[1]).not.toHaveProperty('title')
})

it('stops device polling after a terminal credential write failure', async () => {
  vi.spyOn(store, 'set').mockRejectedValue(new Error(server.token))
  await account.call('cloud.signInStart', {})
  server.advance()
  server.approve()
  await expect(account.call('cloud.signInPoll', {})).rejects.toMatchObject({ details: { reason: 'cloud.credentials_unavailable' } })
  expect(await account.call('cloud.signInPoll', {})).toEqual({ status: 'cancelled' })
  expect(server.requests.filter(request => request.path.endsWith('/poll'))).toHaveLength(1)
})

it('preserves sanitized credential cleanup errors from authenticated requests', async () => {
  await signIn()
  await vi.waitFor(() => expect(server.activeStreams).toBe(1))
  vi.spyOn(store, 'delete').mockRejectedValue(new Error(server.token))
  server.expireSession()
  await expect(account.call('cloud.listProjects', {})).rejects.toMatchObject({ details: { reason: 'cloud.credentials_unavailable' } })
})

it.each(['start', 'poll'] as const)('enforces the streaming byte limit on device %s responses', async path => {
  await account.close()
  const cancel = vi.fn()
  let reads = 0
  account = new CloudAccount({ apiBase: server.base, secrets: store, now: server.now, fetch: async (input, init) => {
    if (String(input).endsWith(`/${path}`)) return new Response(new ReadableStream<Uint8Array>({
      pull(controller) { reads++; controller.enqueue(new Uint8Array(8192)) },
      cancel,
    }, { highWaterMark: 0 }))
    return fetch(input, init)
  } })
  await account.initialize()
  if (path === 'poll') {
    await account.call('cloud.signInStart', {})
    server.advance()
  }
  await expect(account.call(path === 'start' ? 'cloud.signInStart' : 'cloud.signInPoll', {})).rejects.toMatchObject({ details: { reason: 'cloud.request_failed' } })
  expect(reads).toBe((path === 'start' ? 2 * 1024 * 1024 : 64 * 1024) / 8192 + 1)
  expect(cancel).toHaveBeenCalledOnce()
})

it.each([64 * 1024, 2 * 1024 * 1024])('cancels oversized UTF-8 responses at %s bytes without draining them', async limit => {
  let reads = 0
  const cancel = vi.fn()
  const chunk = new TextEncoder().encode('é'.repeat(4096))
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { reads++; controller.enqueue(chunk) },
    cancel,
  }, { highWaterMark: 0 })
  await expect(readBoundedText(new Response(body), limit)).rejects.toMatchObject({ details: { reason: 'cloud.request_failed' } })
  expect(reads).toBe(limit / chunk.byteLength + 1)
  expect(cancel).toHaveBeenCalledOnce()
})

it('decodes bounded UTF-8 across chunks', async () => {
  const encoded = new TextEncoder().encode('é')
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoded.slice(0, 1)); controller.enqueue(encoded.slice(1)); controller.close() } })
  expect(await readBoundedText(new Response(body), 2)).toBe('é')
})

it.each(['.', '..', 'a/b', 'a\\b'])('rejects remote team identifiers before constructing a path: %s', async id => {
  await account.close()
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => String(input).endsWith('/teams')
    ? Response.json({ items: [{ id, name: 'Studio', myRole: 'editor' }] })
    : fetch(input, init))
  account = new CloudAccount({ apiBase: server.base, secrets: store, now: server.now, fetch: request })
  await account.initialize()
  await signIn()
  await expect(account.call('cloud.listProjects', {})).rejects.toMatchObject({ details: { reason: 'cloud.request_failed' } })
  expect(request.mock.calls.some(([input]) => String(input).endsWith('/projects'))).toBe(false)
})

it.each(['http://localhost/verify', 'https://example.com/verify?code=%00', 'https://example.com/verify#bad\\path'])('rejects unsafe sign-in URLs without exposing their content: %s', async verificationUri => {
  const other = new CloudAccount({ apiBase: 'https://api.example.com', secrets: store, fetch: vi.fn(async () => Response.json({
    deviceCode: 'device', userCode: 'ABCD', verificationUri, expiresIn: 600, interval: 1,
  })) })
  try {
    await expect(other.call('cloud.signInStart', {})).rejects.toMatchObject({ details: { reason: 'cloud.request_failed' } })
  } finally { await other.close() }
})

it('does not duplicate initial SSE invalidation or reset reconnect backoff for empty frames', async () => {
  await account.close()
  const times: number[] = []
  account = new CloudAccount({ apiBase: server.base, secrets: store, now: server.now, reconnectMs: 100, fetch: async (input, init) => {
    if (String(input).endsWith('/stream')) {
      times.push(Date.now())
      return new Response('event: inbox\ndata: {"unreadCount":2,"changedIds":[]}\n\nevent: other\ndata: {}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return fetch(input, init)
  } })
  account.subscribe(event => events.push(event))
  await account.initialize()
  vi.useFakeTimers()
  await signIn()
  await vi.advanceTimersByTimeAsync(0)
  const initial = events.filter(event => event === 'teamInbox.changed').length
  await vi.advanceTimersByTimeAsync(100)
  expect(times).toHaveLength(2)
  expect(events.filter(event => event === 'teamInbox.changed')).toHaveLength(initial + 1)
  await vi.advanceTimersByTimeAsync(199)
  expect(times).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(times).toHaveLength(3)
  expect(times[2]! - times[1]!).toBe(200)
})
