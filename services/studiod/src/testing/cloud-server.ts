import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TeamInboxItem } from '@vis/protocol'

/** Local-only device authorization and SSE fixture; never contacts a configured host. */
export async function cloudServer() {
  const token = 'a'.repeat(64)
  const ticket = 'b'.repeat(64)
  let poll = 'authorization_pending'
  let unauthorized = false
  let streamUnauthorized = false
  let streamCount = 0
  let revoked = false
  let revokeStatus = 204
  // Starts at the wall clock so ticket expiry is in the future for clients that check it before use.
  let now = Date.now()
  let heldPoll: (() => void) | undefined
  let pollGate: Promise<void> | undefined
  const requests: { method: string; path: string; body: any; authorized: boolean; listingReviews?: string | undefined }[] = []
  const streams = new Set<ServerResponse>()
  const muted = new Set<string>()
  const items: {
    id: string; kind: TeamInboxItem['kind'] | (string & {}); project?: { id: string; name: string }; team?: { id: string; name: string }
    threadSummary?: string; listingReview?: unknown; count: number; createdAt: string; updatedAt: string; readAt: string | null; doneAt: string | null; deepLink: string
  }[] = [
    { id: 'review', project: { id: 'project', name: 'Film' }, kind: 'review.requested', threadSummary: 'Review the cut', count: 1, createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(), readAt: null, doneAt: null, deepLink: '/projects/project' },
    { id: 'mention', project: { id: 'project', name: 'Film' }, kind: 'comment.mention', threadSummary: 'A comment mentions you', count: 1, createdAt: new Date(2).toISOString(), updatedAt: new Date(2).toISOString(), readAt: null, doneAt: null, deepLink: '/projects/project' },
  ]
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', base)
      const path = url.pathname
      let body = ''
      for await (const chunk of req) body += chunk
      const authorized = req.headers.authorization === `Bearer ${token}`
      const listingReviews = req.headers['x-vis-inbox-listing-reviews']
      requests.push({ method: req.method ?? 'GET', path, body: body ? JSON.parse(body) : {}, authorized, ...(typeof listingReviews === 'string' ? { listingReviews } : {}) })
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      const error = (code: string, status: number) => json({ error: { code, message: token } }, status)
      const strictBody = (keys: string[]) => Object.keys(body ? JSON.parse(body) : {}).every(key => keys.includes(key))
      if (req.headers.cookie) return error('unexpected_cookie', 400)
      if (path === '/v1/auth/device/start') {
        const value = body ? JSON.parse(body) : {}
        if (!strictBody(['deviceName', 'scopes']) || typeof value.deviceName !== 'string' || JSON.stringify(value.scopes) !== JSON.stringify(['canvas:read', 'canvas:write', 'inbox:read'])) return error('invalid_params', 400)
        return json({ deviceCode: 'private-device-code', userCode: 'ABCD', verificationUri: `${base}/verify`, expiresIn: 600, interval: 1 })
      }
      if (path === '/v1/auth/device/poll') {
        if (!strictBody(['deviceCode']) || JSON.parse(body).deviceCode !== 'private-device-code') return error('invalid_params', 400)
        await pollGate
        if (poll !== 'approved') return error(poll, 400)
        return json({ accessToken: token, tokenId: 'device', deviceName: 'visCreative desktop', scopes: ['canvas:read', 'canvas:write', 'inbox:read'] })
      }
      if (!authorized || unauthorized || (path === '/v1/inbox/stream' && streamUnauthorized)) return error('unauthorized', 401)
      if (path === '/v1/auth/device/revoke' && req.method === 'POST') { if (!strictBody([])) return error('invalid_params', 400); revoked = true; res.writeHead(revokeStatus); return res.end() }
      if (path === '/v1/me') return json({ id: 'person', handle: 'author', displayName: 'Author', createdAt: new Date(0).toISOString(), avatarUrl: null, avatarSmallUrl: null, extra: 'ignored' })
      if (path === '/v1/teams') return json({ items: [{ id: 'team', name: 'Studio', kind: 'shared', createdBy: 'person', createdAt: new Date(0).toISOString(), deletedAt: null, membershipVersion: 1, myRole: 'editor', projectCount: 1 }] })
      if (path === '/v1/teams/team/projects') return json({ items: [{ id: 'project', teamId: 'team', name: 'Film', createdBy: 'person', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), deletedAt: null, purgeAfter: null, storageBytes: 0 }], usage: { projectCount: 1, projectLimit: 10 } })
      if (path === '/v1/canvas/tickets') {
        if (!strictBody(['projectId']) || JSON.parse(body).projectId !== 'project') return error('invalid_params', 400)
        return json({ ticket, expiresAt: new Date(now + 60000).toISOString() })
      }
      if (path === '/v1/inbox/stream') {
        streamCount++
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('event: inbox\ndata: {"unreadCount":2,"changedIds":[]}\n\n')
        streams.add(res)
        res.once('close', () => streams.delete(res))
        return
      }
      if (path === '/v1/inbox') {
        if (!['open', 'done'].includes(url.searchParams.get('view') ?? '') || url.searchParams.get('limit') !== '50') return error('invalid_params', 400)
        return json({
          items: items.filter(item => Boolean(item.doneAt) === (url.searchParams.get('view') === 'done')),
          unreadCount: items.filter(item => !item.readAt && !item.doneAt && (item.kind === 'review.requested' || !item.project || !muted.has(item.project.id))).length,
        })
      }
      if (path === '/v1/inbox/muted' && req.method === 'GET') return json({ items: [...muted].map(targetId => ({ targetKind: 'project', targetId })) })
      const value = body ? JSON.parse(body) : {}
      if (path === '/v1/inbox/read-all') { if (body) return error('unexpected_body', 400); items.forEach(item => { item.readAt = new Date(now).toISOString() }) }
      else if (path === '/v1/inbox/muted' && req.method === 'POST') {
        if (!strictBody(['targetKind', 'targetId']) || value.targetKind !== 'project') return error('invalid_params', 400)
        muted.add(value.targetId)
      } else if (path.startsWith('/v1/inbox/muted/project/') && req.method === 'DELETE') muted.delete(decodeURIComponent(path.split('/').at(-1)!))
      else if (/^\/v1\/inbox\/[^/]+\/(?:read|done|undone)$/.test(path)) {
        if (body) return error('unexpected_body', 400)
        const [, , , id, action] = path.split('/')
        const item = items.find(item => item.id === id)
        if (!item) return json({}, 404)
        if (action === 'read') item.readAt = new Date(now).toISOString()
        else item.doneAt = action === 'done' ? new Date(now).toISOString() : null
      } else return error('unavailable', 503)
      res.writeHead(204)
      res.end()
    })().catch(() => { res.writeHead(500); res.end() })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    base, token, ticket, items, requests,
    get streamCount() { return streamCount },
    get activeStreams() { return streams.size },
    get revoked() { return revoked },
    now: () => now,
    advance(ms = 1000) { now += ms },
    approve() { poll = 'approved' },
    resetInbox() { muted.clear(); items.forEach(item => { item.readAt = null; item.doneAt = null }); items[0]!.threadSummary = 'Review the cut' },
    pollResult(result: string) { poll = result },
    holdPoll() { pollGate = new Promise<void>(resolve => { heldPoll = resolve }) },
    releasePoll() { heldPoll?.(); pollGate = undefined },
    expireSession() { unauthorized = true },
    revokeResponse(status: number) { revokeStatus = status },
    rejectStream() { streamUnauthorized = true },
    /** Undoes expireSession and rejectStream, so a later device sign-in gets a working session again */
    restoreSession() { unauthorized = false; streamUnauthorized = false },
    push() { for (const response of streams) response.write('event: inbox\ndata: {"unreadCount":1,"changedIds":["review"]}\n\n') },
    dropStreams() { for (const response of streams) response.end(); streams.clear() },
    async close() {
      heldPoll?.()
      for (const response of streams) response.end()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
