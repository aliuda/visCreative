import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MCP_EDIT_LIMITS, MCP_TOOLS, jsonByteLength } from '@vis/protocol'
import { runCloudMcp, type CloudFetch } from './cloud-mcp'
import { credentialFile, saveCredential, type TokenProtector } from './cloud-credentials'

const GRANT = `mg_${'k'.repeat(26)}`
const OTHER_GRANT = `mg_${'z'.repeat(26)}`
const ORIGIN = 'https://cloud.example'
// Fake canary token; any appearance on an output channel is a leak
const CANARY = `vcm_CANARY${'x'.repeat(37)}`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const cleanup: (() => void)[] = []
afterEach(() => { for (const c of cleanup.splice(0)) c() })

const protector: TokenProtector = { kind: process.platform === 'win32' ? 'dpapi' : 'none', async protect(t) { return Buffer.from(t).toString('base64') }, async unprotect(s) { return Buffer.from(s, 'base64').toString() } }

function config() {
  const dir = mkdtempSync(join(tmpdir(), 'vis-cloud-mcp-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return { env: { XDG_CONFIG_HOME: dir } as Record<string, string | undefined>, store: { protector } }
}

const grantBody = (grantId = GRANT, abilities = ['canvas:read']) => ({ grantId, projectId: 'p_1', projectName: 'Pilot', role: 'viewer', abilities, expiresAt: 1 })
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

type Seen = { url: string; init: RequestInit; body?: any }
function fakeFetch(handler: (seen: Seen, index: number) => Response | Promise<Response>) {
  const seen: Seen[] = []
  const fetch: CloudFetch = async (url, init) => {
    const entry = { url, init, ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) } : {}) }
    seen.push(entry)
    return handler(entry, seen.length - 1)
  }
  return { seen, fetch }
}

async function* lines(messages: object[]) { for (const m of messages) yield `${JSON.stringify(m)}\n` }
const call = (id: number, name: string, args: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })

async function bridge(opts: { args?: string[]; env: Record<string, string | undefined>; store: { protector: TokenProtector }; fetch: CloudFetch; messages?: object[]; secret?: string }) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCloudMcp(opts.args ?? ['--cloud', '--grant', GRANT, '--server', ORIGIN], opts.env, {
    input: lines(opts.messages ?? []), readSecret: async () => opts.secret ?? '', stdout: t => out.push(t), stderr: t => err.push(t), fetch: opts.fetch, store: opts.store,
  })
  const responses = out.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { code, out: out.join(''), err: err.join(''), responses, textOf: (id: number) => JSON.parse(responses.find(r => r.id === id).result.content[0].text) }
}

async function loggedIn(token = CANARY) {
  const c = config()
  await saveCredential({ origin: ORIGIN, grantId: GRANT, token }, { env: c.env, ...c.store })
  return c
}

describe('vis mcp --cloud', () => {
  it('sends only bearer requests to fixed paths on the configured origin, with no cookie and redirects refused', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(({ url, body }) => url.endsWith('/grant') ? json(200, grantBody())
      : json(200, { result: { items: [], }, requestId: body.requestId }))
    const run = await bridge({ ...c, fetch, messages: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, call(2, 'nodes_list', { limit: 5 })] })
    expect(run.code).toBe(0)
    // A read-only grant lists the ten reads, the two comment reads, asset_preview and the two memory reads, never comment,
    // edit or upload tools
    expect(run.responses.find(r => r.id === 1).result.tools).toHaveLength(15)
    expect(seen.map(s => `${s.init.method} ${s.url}`)).toEqual([`GET ${ORIGIN}/v1/canvas/mcp/grant`, `POST ${ORIGIN}/v1/canvas/mcp/call`])
    for (const { init } of seen) {
      expect(init.redirect).toBe('error')
      const headers = init.headers as Record<string, string>
      expect(headers.authorization).toBe(`Bearer ${CANARY}`)
      expect(Object.keys(headers).map(k => k.toLowerCase())).not.toContain('cookie')
    }
    expect(seen[1]!.body).toMatchObject({ tool: 'nodes_list', arguments: { limit: 5 }, requestId: expect.stringMatching(UUID) })
    expect(run.textOf(2)).toEqual({ items: [], requestId: seen[1]!.body.requestId })
  })

  it('refuses to start when the server reports another grant, and sends no tool call', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(() => json(200, grantBody(OTHER_GRANT)))
    const run = await bridge({ ...c, fetch, messages: [call(1, 'project_info', {})] })
    expect(run.code).toBe(1)
    expect(run.err).toContain('different grant')
    expect(run.out).toBe('')
    expect(seen).toHaveLength(1)
  })

  it('re-checks the grant after a 401, retries with the same requestId, and stops sending after a mismatch', async () => {
    const c = await loggedIn()
    const unauthorized = () => json(401, { error: { code: 'access_ended', message: 'no', reason: 'cloud.access_ended' } })
    const recovering = fakeFetch(({ url, body }, i) => {
      if (url.endsWith('/grant')) return json(200, grantBody())
      if (i === 1) return unauthorized()
      return json(200, { result: { versions: [], hasMore: false }, requestId: body.requestId })
    })
    const run = await bridge({ ...c, fetch: recovering.fetch, messages: [call(1, 'slot_history', { slotId: 's' })] })
    expect(run.textOf(1)).toMatchObject({ versions: [], hasMore: false })
    expect(recovering.seen.map(s => s.url.split('/').pop())).toEqual(['grant', 'call', 'grant', 'call'])
    expect(recovering.seen[1]!.body.requestId).toBe(recovering.seen[3]!.body.requestId)

    // The re-check finds another grant: the call fails and later calls never reach the network
    let grants = 0
    const switched = fakeFetch(({ url }) => url.endsWith('/grant') ? json(200, grantBody(++grants > 1 ? OTHER_GRANT : GRANT)) : unauthorized())
    const halted = await bridge({ ...c, fetch: switched.fetch, messages: [call(1, 'slot_history', { slotId: 's' })] })
    expect(halted.textOf(1).error).toMatchObject({ code: 'forbidden', reason: 'cloud.grant_mismatch' })
    expect(switched.seen.map(s => s.url.split('/').pop())).toEqual(['grant', 'call', 'grant'])
  })

  it('sends nothing more once a grant mismatch has halted the bridge', async () => {
    const c = await loggedIn()
    let grants = 0
    const { seen, fetch } = fakeFetch(async ({ url }) => {
      if (url.endsWith('/grant')) return json(200, grantBody(++grants > 1 ? OTHER_GRANT : GRANT))
      return json(401, { error: { code: 'access_ended', message: 'no', reason: 'cloud.access_ended' } })
    })
    // The second call is only sent after the first has settled, so it sees the halted state
    async function* sequential() {
      yield `${JSON.stringify(call(1, 'slot_history', { slotId: 's' }))}\n`
      while (seen.length < 3) await new Promise(resolve => setTimeout(resolve, 5))
      await new Promise(resolve => setTimeout(resolve, 20))
      yield `${JSON.stringify(call(2, 'nodes_list', {}))}\n`
    }
    const out: string[] = []
    const code = await runCloudMcp(['--cloud', '--grant', GRANT, '--server', ORIGIN], c.env, {
      input: sequential(), readSecret: async () => '', stdout: t => out.push(t), stderr: () => {}, fetch, store: c.store,
    })
    expect(code).toBe(0)
    const second = out.join('').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(r => r.id === 2)
    expect(JSON.parse(second.result.content[0].text).error).toMatchObject({ reason: 'cloud.grant_mismatch' })
    expect(seen).toHaveLength(3)
  })

  it('refuses injected projectId/spaceId/actor arguments and unknown tools locally, with no network call (N8, N9)', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(() => json(200, grantBody()))
    const run = await bridge({ ...c, fetch, messages: [
      call(1, 'nodes_list', { projectId: 'p_other' }), call(2, 'node_get', { nodeId: 'n', spaceId: 's' }),
      call(3, 'changes_since', { afterSeq: 0, actor: { kind: 'user' } }), call(4, 'canvas_apply', {}),
    ] })
    for (const id of [1, 2, 3]) expect(run.textOf(id).error).toMatchObject({ code: 'invalid_params' })
    expect(run.textOf(4).error).toMatchObject({ code: 'invalid_params', reason: 'cloud.method_unknown' })
    expect(seen).toHaveLength(1)
  })

  it('never emits the token on stdout, stderr or tool results, even when the server or network echo it', async () => {
    const c = await loggedIn()
    const { fetch } = fakeFetch(({ url }, i) => {
      if (url.endsWith('/grant')) return json(200, grantBody())
      if (i === 1) return json(403, { error: { code: 'role_forbidden', message: `denied for Bearer ${CANARY}`, reason: 'cloud.role_forbidden' } })
      if (i === 2) throw new TypeError(`fetch failed ${CANARY}`, { cause: new Error(CANARY) })
      return json(200, { result: { items: [{ assetId: 'a', kind: 'image', origin: 'import', displayName: CANARY.slice(0, 40), archived: false, revision: 1, createdAt: 1 }] }, requestId: 'wrong' })
    })
    const run = await bridge({ ...c, fetch, messages: [call(1, 'project_info', {}), call(2, 'assets_list', {}), call(3, 'assets_list', {})] })
    expect(run.textOf(1).error).toMatchObject({ code: 'role_forbidden', reason: 'cloud.role_forbidden' })
    expect(run.textOf(2).error).toMatchObject({ reason: 'cloud.unavailable' })
    expect(run.textOf(3).error).toMatchObject({ reason: 'cloud.unavailable' })
    for (const channel of [run.out, run.err]) expect(channel).not.toContain('CANARY')

    const failed = await bridge({ ...c, fetch: async () => { throw new Error(`boom ${CANARY}`) } })
    expect(failed.code).toBe(1)
    expect(failed.err + failed.out).not.toContain('CANARY')
  })

  it('logs in from stdin only, after the server confirms the grant, and never accepts the token in argv', async () => {
    const c = config()
    const { seen, fetch } = fakeFetch(() => json(200, grantBody()))
    const login = await bridge({ ...c, fetch, args: ['--cloud', 'login', '--grant', GRANT, '--server', 'HTTPS://Cloud.Example'], secret: `${CANARY}\n` })
    expect(login.code).toBe(0)
    expect(seen[0]!.url).toBe(`${ORIGIN}/v1/canvas/mcp/grant`)
    expect(login.err + login.out).not.toContain('CANARY')

    const argv = await bridge({ ...c, fetch, args: ['--cloud', 'login', '--grant', GRANT, '--server', ORIGIN, CANARY] })
    expect(argv.code).toBe(2)
    expect(argv.err).not.toContain('CANARY')

    const mismatch = await bridge({ ...config(), fetch: fakeFetch(() => json(200, grantBody(OTHER_GRANT))).fetch, args: ['--cloud', 'login', '--grant', GRANT, '--server', ORIGIN], secret: CANARY })
    expect(mismatch.code).toBe(1)
  })

  it('logout revokes on the server and removes only the matching record', async () => {
    const c = await loggedIn()
    const other = 'https://other.example'
    await saveCredential({ origin: other, grantId: GRANT, token: `vcm_${'o'.repeat(43)}` }, { env: c.env, ...c.store })
    const { seen, fetch } = fakeFetch(({ url }) => url.endsWith('/grant') ? json(200, grantBody()) : new Response(null, { status: 204 }))
    const run = await bridge({ ...c, fetch, args: ['--cloud', 'logout', '--grant', GRANT, '--server', ORIGIN] })
    expect(run.code).toBe(0)
    expect(seen.map(s => `${s.init.method} ${s.url}`)).toEqual([`GET ${ORIGIN}/v1/canvas/mcp/grant`, `POST ${ORIGIN}/v1/canvas/mcp/revoke`])
    expect(seen[1]!.body).toEqual({ grantId: GRANT })
    const { existsSync } = await import('node:fs')
    expect(existsSync(credentialFile(ORIGIN, GRANT, c.env))).toBe(false)
    expect(existsSync(credentialFile(other, GRANT, c.env))).toBe(true)
  })

  it('does not follow a real redirect to another origin (N44)', async () => {
    let otherHits = 0
    const other = await listen((_req, res) => { otherHits++; res.end('{}') })
    const redirecting = await listen((_req, res) => { res.writeHead(302, { location: `${other.origin}/v1/canvas/mcp/grant` }).end() })
    const c = config()
    await saveCredential({ origin: redirecting.origin, grantId: GRANT, token: CANARY }, { env: c.env, ...c.store })
    // Real fetch: the redirect must fail inside fetch itself
    const out: string[] = []
    const err: string[] = []
    const code = await runCloudMcp(['--cloud', '--dev', '--grant', GRANT, '--server', redirecting.origin], c.env, {
      input: lines([]), readSecret: async () => '', stdout: t => out.push(t), stderr: t => err.push(t), store: c.store,
    })
    expect(code).toBe(1)
    expect(err.join('')).toContain('redirect')
    expect(otherHits).toBe(0)
    expect(out.join('') + err.join('')).not.toContain('CANARY')
  })
})

describe('vis mcp --cloud, round 2', () => {
  const logoutArgs = ['--cloud', 'logout', '--grant', GRANT, '--server', ORIGIN]
  const fileExists = (env: Record<string, string | undefined>) => existsSync(credentialFile(ORIGIN, GRANT, env))
  const unauthorized = () => json(401, { error: { code: 'access_ended', message: 'no', reason: 'cloud.access_ended' } })

  it('logout aborts on a grant mismatch, still self-revokes after a 403, and keeps the credential on an unconfirmed 2xx', async () => {
    const mismatch = await loggedIn()
    const wrong = fakeFetch(() => json(200, grantBody(OTHER_GRANT)))
    expect((await bridge({ ...mismatch, fetch: wrong.fetch, args: logoutArgs })).code).toBe(1)
    expect(wrong.seen.map(s => s.url.split('/').pop())).toEqual(['grant'])
    expect(fileExists(mismatch.env)).toBe(true)

    const narrowed = await loggedIn()
    const forbidden = fakeFetch(({ url }) => url.endsWith('/grant')
      ? json(403, { error: { code: 'role_forbidden', message: 'no read', reason: 'cloud.role_forbidden' } })
      : json(200, { revoked: true }))
    expect((await bridge({ ...narrowed, fetch: forbidden.fetch, args: logoutArgs })).code).toBe(0)
    expect(forbidden.seen[1]!.body).toEqual({ grantId: GRANT })
    expect(fileExists(narrowed.env)).toBe(false)

    for (const reply of [
      () => new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      () => json(200, { revoked: false }),
      () => json(200, { revoked: true, extra: 1 }),
      () => new Response(JSON.stringify({ revoked: true }), { status: 200, headers: { 'content-type': 'text/plain' } }),
      () => json(202, { revoked: true }),
    ]) {
      const kept = await loggedIn()
      const { fetch } = fakeFetch(({ url }) => url.endsWith('/grant') ? json(200, grantBody()) : reply())
      const run = await bridge({ ...kept, fetch, args: logoutArgs })
      expect(run.code).toBe(1)
      expect(run.err).toContain('did not confirm')
      expect(fileExists(kept.env)).toBe(true)
    }
  })

  it('after a 401, sends no call until a grant check succeeds; a 503 check leaves the bridge unverified', async () => {
    const c = await loggedIn()
    let grants = 0
    const { seen, fetch } = fakeFetch(({ url, body }, i) => {
      if (url.endsWith('/grant')) return ++grants === 2 ? json(503, { error: { code: 'unavailable', message: 'busy' } }) : json(200, grantBody())
      if (i === 1) return unauthorized()
      return json(200, { result: { versions: [], hasMore: false }, requestId: body.requestId })
    })
    async function* sequential() {
      yield `${JSON.stringify(call(1, 'slot_history', { slotId: 's' }))}\n`
      while (seen.length < 3) await new Promise(resolve => setTimeout(resolve, 5))
      await new Promise(resolve => setTimeout(resolve, 20))
      yield `${JSON.stringify(call(2, 'slot_history', { slotId: 's' }))}\n`
    }
    const out: string[] = []
    await runCloudMcp(['--cloud', '--grant', GRANT, '--server', ORIGIN], c.env, { input: sequential(), readSecret: async () => '', stdout: t => out.push(t), stderr: () => {}, fetch, store: c.store })
    const replies = out.join('').split('\n').filter(Boolean).map(l => JSON.parse(l))
    expect(JSON.parse(replies.find(r => r.id === 1).result.content[0].text).error).toMatchObject({ code: 'unavailable' })
    expect(JSON.parse(replies.find(r => r.id === 2).result.content[0].text)).toMatchObject({ hasMore: false })
    // Startup grant, the 401 call, the failed check, then a fresh check before the second call
    expect(seen.map(s => s.url.split('/').pop())).toEqual(['grant', 'call', 'grant', 'grant', 'call'])
  })

  it('concurrent calls after a 401 share one grant check', async () => {
    const c = await loggedIn()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let grants = 0
    const refused = new Set<string>()
    const { seen, fetch } = fakeFetch(async ({ url, body }) => {
      if (url.endsWith('/grant')) {
        if (++grants > 1) await gate
        return json(200, grantBody())
      }
      if (!refused.has(body.requestId)) {
        refused.add(body.requestId)
        if (refused.size === 2) setTimeout(release, 20)
        return unauthorized()
      }
      return json(200, { result: { versions: [], hasMore: false }, requestId: body.requestId })
    })
    const run = await bridge({ ...c, fetch, messages: [call(1, 'slot_history', { slotId: 's' }), call(2, 'slot_history', { slotId: 's' })] })
    expect(run.textOf(1)).toMatchObject({ hasMore: false })
    expect(run.textOf(2)).toMatchObject({ hasMore: false })
    // One at startup and one shared by both retries
    expect(seen.filter(s => s.url.endsWith('/grant'))).toHaveLength(2)
  })

  it('streams bodies and cancels at each tool cap', async () => {
    const c = await loggedIn()
    let pulled = 0
    let cancelled = false
    const endless = () => new Response(new ReadableStream({
      pull(controller) { pulled++; controller.enqueue(new Uint8Array(4096).fill(32)) },
      cancel() { cancelled = true },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const history = (requestId: string) => json(200, { result: { versions: Array.from({ length: 200 }, (_, i) => ({ revision: i + 1, createdAt: 1, actor: 'user', bytes: 1 })), hasMore: false }, requestId })
    const { fetch } = fakeFetch(({ url, body }, i) => url.endsWith('/grant') ? json(200, grantBody()) : i === 1 ? endless() : history(body.requestId))
    const run = await bridge({ ...c, fetch, messages: [call(1, 'nodes_list', {}), call(2, 'slot_history', { slotId: 's' })] })
    expect(run.textOf(1).error).toMatchObject({ reason: 'cloud.response_too_large' })
    expect(cancelled).toBe(true)
    // The 64 KiB cap plus the envelope: the stream stops within a few chunks of it
    expect(pulled * 4096).toBeLessThan(MCP_TOOLS.nodes_list.cap + 4 * 4096)
    // About 11 KB of history would fit a 64 KiB tool but is past slot_history's 8 KiB cap
    expect(run.textOf(2).error).toMatchObject({ reason: 'cloud.response_too_large' })
  })

  it('scrubs only the active token, leaving unrelated vcm_ lookalikes in author text and request IDs', async () => {
    const c = await loggedIn()
    const lookalike = `vcm_${'L'.repeat(43)}`
    const { fetch } = fakeFetch(({ url, body }) => url.endsWith('/grant') ? json(200, grantBody())
      : json(200, { result: { items: [{ entityId: 'e', kind: 'prop', name: 'Lamp', description: `note ${lookalike} and ${CANARY}`, revision: 1, updatedAt: 1 }] }, requestId: body.requestId }))
    const run = await bridge({ ...c, fetch, messages: [{ ...call(7, 'entities_list', {}), id: lookalike }] })
    expect(run.responses[0].id).toBe(lookalike)
    expect(run.responses[0].result.content[0].text).toContain(`note ${lookalike} and [redacted]`)
    expect(run.out).not.toContain(CANARY)
  })
})

describe('vis mcp --cloud, round 3', () => {
  it('re-checks the grant after a 401 whose body breaks or overflows while streaming', async () => {
    const broken = () => new ReadableStream({ pull(controller) { controller.error(new Error('connection reset')) } })
    const endless = () => new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(4096).fill(32)) } })
    for (const body of [broken, endless]) {
      const c = await loggedIn()
      const { seen, fetch } = fakeFetch(({ url, body: sent }, i) => {
        if (url.endsWith('/grant')) return json(200, grantBody())
        if (i === 1) return new Response(body(), { status: 401, headers: { 'content-type': 'application/json' } })
        return json(200, { result: { versions: [], hasMore: false }, requestId: sent.requestId })
      })
      const run = await bridge({ ...c, fetch, messages: [call(1, 'slot_history', { slotId: 's' })] })
      expect(run.textOf(1)).toMatchObject({ versions: [], hasMore: false })
      expect(seen.map(s => s.url.split('/').pop()), body.name).toEqual(['grant', 'call', 'grant', 'call'])
    }
  })

  it('reports a schema-valid result just past its tool cap as too large', async () => {
    const c = await loggedIn()
    const base = { kind: 'text', slotId: 's', revision: 1, contentType: 'text', totalBytes: 70_000, offset: 0, text: '' }
    // Over 64 KiB by a little, so the body still fits the transport allowance and only the tool cap catches it
    const result = { ...base, text: 'x'.repeat(MCP_TOOLS.slot_read.cap - jsonByteLength(base) + 100) }
    const { fetch } = fakeFetch(({ url, body }) => url.endsWith('/grant') ? json(200, grantBody()) : json(200, { result, requestId: body.requestId }))
    const run = await bridge({ ...c, fetch, messages: [call(1, 'slot_read', { slotId: 's' })] })
    expect(jsonByteLength(result)).toBeGreaterThan(MCP_TOOLS.slot_read.cap)
    expect(run.textOf(1).error).toMatchObject({ code: 'content_too_large', reason: 'cloud.response_too_large' })
  })
})

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server: Server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => server.close())
  const { port } = server.address() as { port: number }
  return { origin: `http://127.0.0.1:${port}` }
}

describe('vis mcp --cloud, C2 comments and edits', () => {
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const names = (run: Awaited<ReturnType<typeof bridge>>, id = 1) => run.responses.find(r => r.id === id).result.tools.map((tool: { name: string }) => tool.name)
  const editResult = (requestId: string) => ({ result: { operationId: 'op_1', idMap: { 'tmp-a': 'nd_1' }, slotRevisions: { sl_1: 1 }, eventSeq: 7 }, requestId })

  it('lists comment and edit tools only for the abilities the grant has, refreshed after a 401 re-check', async () => {
    const c = await loggedIn()
    const editor = await bridge({ ...c, fetch: fakeFetch(() => json(200, grantBody(GRANT, ['canvas:read', 'canvas:comment', 'canvas:write']))).fetch, messages: [list] })
    expect(names(editor)).toEqual(expect.arrayContaining(['comments_list', 'comment_thread_read', 'comment_create', 'comment_reply', 'canvas_edit']))
    expect(names(editor)).toHaveLength(18)
    const commenter = await bridge({ ...c, fetch: fakeFetch(() => json(200, grantBody(GRANT, ['canvas:read', 'canvas:comment']))).fetch, messages: [list] })
    expect(names(commenter)).toContain('comment_reply')
    expect(names(commenter)).not.toContain('canvas_edit')

    // The role was narrowed: the next 401 re-check drops canvas_edit from the listing
    let grants = 0
    const narrowed = fakeFetch(({ url, body }, i) => {
      if (url.endsWith('/grant')) return json(200, grantBody(GRANT, ++grants > 1 ? ['canvas:read'] : ['canvas:read', 'canvas:write']))
      if (i === 1) return json(401, { error: { code: 'access_ended', message: 'no', reason: 'cloud.access_ended' } })
      return json(200, { result: { versions: [], hasMore: false }, requestId: body.requestId })
    })
    async function* sequential() {
      yield `${JSON.stringify(list)}\n`
      yield `${JSON.stringify(call(2, 'slot_history', { slotId: 's' }))}\n`
      while (narrowed.seen.length < 4) await new Promise(resolve => setTimeout(resolve, 5))
      await new Promise(resolve => setTimeout(resolve, 20))
      yield `${JSON.stringify({ ...list, id: 3 })}\n`
    }
    const out: string[] = []
    await runCloudMcp(['--cloud', '--grant', GRANT, '--server', ORIGIN], c.env, { input: sequential(), readSecret: async () => '', stdout: t => out.push(t), stderr: () => {}, fetch: narrowed.fetch, store: c.store })
    const responses = out.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
    const listed = (id: number) => responses.find(r => r.id === id).result.tools.map((tool: { name: string }) => tool.name)
    expect(listed(1)).toContain('canvas_edit')
    expect(listed(3)).not.toContain('canvas_edit')
  })

  it('sends a caller requestId on the envelope only and echoes it; a missing one becomes a UUID', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(({ url, body }) => url.endsWith('/grant') ? json(200, grantBody(GRANT, ['canvas:read', 'canvas:comment', 'canvas:write']))
      : body.tool === 'canvas_edit' ? json(200, editResult(body.requestId)) : json(200, { result: { threadId: 'th_1', commentId: 'cm_1' }, requestId: body.requestId }))
    const op = { op: 'node.create', tempId: 'tmp-a', kind: 'text', x: 0, y: 0, content: { text: 'draft' } }
    const run = await bridge({ ...c, fetch, messages: [
      call(1, 'canvas_edit', { requestId: 'retry-me', description: 'Draft', ops: [op] }),
      call(2, 'comment_reply', { threadId: 'th_1', body: 'Done' }),
    ] })
    const edit = seen.find(s => s.body?.tool === 'canvas_edit')!
    const reply = seen.find(s => s.body?.tool === 'comment_reply')!
    expect(edit.body).toEqual({ tool: 'canvas_edit', requestId: 'retry-me', arguments: { description: 'Draft', ops: [op] } })
    expect(run.textOf(1)).toMatchObject({ operationId: 'op_1', requestId: 'retry-me' })
    expect(reply.body.requestId).toMatch(UUID)
    expect(reply.body.arguments).toEqual({ threadId: 'th_1', body: 'Done' })
    expect(run.textOf(2)).toEqual({ threadId: 'th_1', commentId: 'cm_1', requestId: reply.body.requestId })
  })

  it('refuses a forbidden op or an oversized batch as op_forbidden locally, naming the op, with no network call (N18)', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(() => json(200, grantBody(GRANT, ['canvas:read', 'canvas:write'])))
    const create = { op: 'node.create', tempId: 'tmp-a', kind: 'text', x: 0, y: 0 }
    const run = await bridge({ ...c, fetch, messages: [
      call(1, 'canvas_edit', { requestId: 'r1', ops: [{ op: 'node.delete', nodeId: 'nd_1' }] }),
      call(2, 'canvas_edit', { ops: [{ ...create, prompt: 'p' }] }),
      call(3, 'canvas_edit', { ops: Array.from({ length: 21 }, () => ({ op: 'slot.clear', slotId: 's', expectedRevision: 1 })) }),
      call(4, 'canvas_edit', { ops: [{ op: 'slot.setText', slotId: 's', body: 'x'.repeat(300 * 1024), expectedRevision: 1 }] }),
    ] })
    expect(run.textOf(1)).toMatchObject({ requestId: 'r1', error: { code: 'forbidden', reason: 'cloud.op_forbidden', params: { op: 'node.delete', reason: 'variant' } } })
    expect(run.textOf(2).error).toMatchObject({ reason: 'cloud.op_forbidden', params: { op: 'node.create', field: 'prompt' } })
    expect(run.textOf(3).error).toMatchObject({ reason: 'cloud.op_forbidden', params: { reason: 'too_many_ops' } })
    expect(run.textOf(4).error).toMatchObject({ code: 'content_too_large', reason: 'cloud.request_too_large' })
    expect(seen).toHaveLength(1)
  })

  it('measures the size cap on the final POST body, envelope included (R1 P2)', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(() => json(200, grantBody(GRANT, ['canvas:read', 'canvas:write'])))
    const text = (tempId: string, body: string) => ({ op: 'node.create', tempId, kind: 'text', x: 0, y: 0, content: { text: body } })
    const full = [0, 1, 2].map(i => text(`tmp-${i}`, 'x'.repeat(64 * 1024)))
    const base = { requestId: 'r-envelope', ops: [...full, text('tmp-3', '')] }
    // The arguments sit 5 bytes under the cap; wrapping them as { tool, arguments, requestId } passes it
    const pad = MCP_EDIT_LIMITS.requestBytes - 5 - jsonByteLength(base)
    const args = { ...base, ops: [...full, text('tmp-3', 'x'.repeat(pad))] }
    expect(jsonByteLength(args)).toBe(MCP_EDIT_LIMITS.requestBytes - 5)
    const run = await bridge({ ...c, fetch, messages: [call(1, 'canvas_edit', args)] })
    expect(run.textOf(1)).toMatchObject({ requestId: 'r-envelope', error: { code: 'content_too_large', reason: 'cloud.request_too_large' } })
    expect(seen).toHaveLength(1)
  })

  it('passes a server content_protected refusal through with its params', async () => {
    const c = await loggedIn()
    const { fetch } = fakeFetch(({ url }) => url.endsWith('/grant') ? json(200, grantBody(GRANT, ['canvas:read', 'canvas:write']))
      : json(403, { error: { code: 'forbidden', message: 'Content protected', reason: 'cloud.content_protected', params: { rule: 'ownership', slotId: 'sl_1' } } }))
    const run = await bridge({ ...c, fetch, messages: [call(1, 'canvas_edit', { requestId: 'r2', ops: [{ op: 'slot.clear', slotId: 'sl_1', expectedRevision: 1 }] })] })
    expect(run.textOf(1)).toMatchObject({ requestId: 'r2', error: { code: 'forbidden', reason: 'cloud.content_protected', params: { rule: 'ownership', slotId: 'sl_1' } } })
  })
})

describe('vis mcp --cloud, C3b exports', () => {
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const names = (run: Awaited<ReturnType<typeof bridge>>, id = 1): string[] => run.responses.find(r => r.id === id).result.tools.map((tool: { name: string }) => tool.name)
  const EDITOR = ['canvas:read', 'canvas:comment', 'canvas:write']
  const EXPORTER = [...EDITOR, 'canvas:export']
  const EXPORT_ID = 'e'.repeat(64)
  const START = { nodeId: 'nd_1', slotId: 'sl_1', expectedRevision: 3 }
  const UNAVAILABLE = { code: 'unavailable', message: 'The cloud service is unavailable. Try again later.', reason: 'cloud.unavailable' }
  // Fake canaries standing for what must never reach the agent: a staging path, a human session, a media link, upstream text
  const LEAKS = ['/srv/staging/op_canary', 'sess_CANARY_human', 'https://media.example/download?ticket=CANARY', 'ffmpeg CANARY stderr']
  const leaks = (text: string) => [CANARY, ...LEAKS].filter(leak => text.includes(leak))

  /** Feeds the calls one at a time, so each reply index is known, and returns every response by ID. */
  async function sequence(c: Awaited<ReturnType<typeof loggedIn>>, fetch: CloudFetch, messages: (object | (() => Promise<void>))[]) {
    async function* input() {
      for (const message of messages) {
        if (typeof message === 'function') await message()
        else yield `${JSON.stringify(message)}\n`
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    const out: string[] = []
    const err: string[] = []
    await runCloudMcp(['--cloud', '--grant', GRANT, '--server', ORIGIN], c.env, { input: input(), readSecret: async () => '', stdout: t => out.push(t), stderr: t => err.push(t), fetch, store: c.store })
    const responses = out.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
    return {
      all: out.join('') + err.join(''),
      listed: (id: number): string[] => responses.find(r => r.id === id).result.tools.map((tool: { name: string }) => tool.name),
      textOf: (id: number) => JSON.parse(responses.find(r => r.id === id).result.content[0].text),
    }
  }

  it('lists both export tools only for a grant with canvas:export', async () => {
    const c = await loggedIn()
    const editor = await bridge({ ...c, fetch: fakeFetch(() => json(200, grantBody(GRANT, EDITOR))).fetch, messages: [list] })
    expect(names(editor)).not.toContain('asset_export')
    expect(names(editor)).not.toContain('export_status')
    const exporter = await bridge({ ...c, fetch: fakeFetch(() => json(200, grantBody(GRANT, EXPORTER))).fetch, messages: [list] })
    expect(names(exporter).filter(name => name.includes('export'))).toEqual(['asset_export', 'export_status'])
    expect(names(exporter)).toHaveLength(names(editor).length + 2)
  })

  it('forwards an export start with its requestId on the envelope, and a missing one becomes a UUID', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(({ url, body }) => url.endsWith('/grant') ? json(200, grantBody(GRANT, EXPORTER))
      : json(200, { result: { exportId: EXPORT_ID, status: 'queued' }, requestId: body.requestId }))
    const run = await bridge({ ...c, fetch, messages: [call(1, 'asset_export', { ...START, requestId: 'export-1' }), call(2, 'asset_export', START)] })
    const sent = seen.filter(s => s.body?.tool === 'asset_export')
    const first = sent.find(s => s.body.requestId === 'export-1')!
    const second = sent.find(s => s.body.requestId !== 'export-1')!
    expect(first.body).toEqual({ tool: 'asset_export', arguments: START, requestId: 'export-1' })
    expect(run.textOf(1)).toEqual({ exportId: EXPORT_ID, status: 'queued', requestId: 'export-1' })
    expect(second.body.requestId).toMatch(UUID)
    expect(run.textOf(2).requestId).toBe(second.body.requestId)
  })

  it('replaces an invalid offered requestId with a fresh UUID, never echoes it, and names no field it was sent', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(() => json(200, grantBody(GRANT, EXPORTER)))
    const badIds = [LEAKS[0]!, LEAKS[1]! + '.x', 'a b', 'é', 'x'.repeat(129), '']
    const run = await bridge({ ...c, fetch, messages: [
      ...badIds.map((requestId, i) => call(i + 1, 'asset_export', { ...START, requestId })),
      call(10, 'asset_export', { ...START, format: 'mov', [LEAKS[1]!]: 1 }),
      call(11, 'export_status', { exportId: LEAKS[2] }),
      call(12, 'export_status', { exportId: EXPORT_ID, requestId: 'a/b' }),
    ] })
    for (const id of [...badIds.map((_, i) => i + 1), 10, 11, 12]) {
      const answer = run.textOf(id)
      expect(answer.error, String(id)).toEqual({ code: 'invalid_params', message: 'The export arguments are invalid.' })
      expect(answer.requestId, String(id)).toMatch(UUID)
    }
    expect(seen).toHaveLength(1)
    expect(leaks(run.out + run.err)).toEqual([])
    expect(run.out).not.toContain('format')
  })

  it('words every export refusal as fixed text and passes only the params its reason allows', async () => {
    const c = await loggedIn()
    // Identifier-shaped canaries pass the code and reason alphabets, so only an allowlist keeps them out
    const CODE_CANARY = 'leak_canary_code'
    const REASON_CANARY = 'cloud.leak_canary_reason'
    const refusal = (status: number, reason: string, params: Record<string, unknown>, code = 'conflict') =>
      json(status, { error: { code, message: `Refused: ${LEAKS.join(' ')} ${CANARY}`, reason, params } })
    const answers: Record<string, (requestId: string) => Response> = {
      daily: () => refusal(409, 'cloud.mcp_export_daily', { limit: 3, retryAfterMs: 1000, path: LEAKS[0], sessionId: LEAKS[1] }),
      open: () => refusal(409, 'cloud.mcp_export_open', { exportId: EXPORT_ID, url: LEAKS[2] }),
      role: () => refusal(403, 'cloud.role_forbidden', { needed: CANARY }),
      stale: () => refusal(409, 'cloud.revision_conflict', { revision: 4 }),
      mismatch: () => refusal(409, 'cloud.request_mismatch', {}),
      unknown: () => refusal(404, 'cloud.not_found', { exportId: EXPORT_ID, detail: LEAKS[3] }),
      canaryBoth: () => refusal(409, REASON_CANARY, { exportId: EXPORT_ID }, CODE_CANARY),
      canaryCode: () => refusal(409, 'cloud.mcp_export_open', { exportId: EXPORT_ID }, CODE_CANARY),
      canaryGeneric: () => refusal(409, 'cloud.request_failed', {}, CODE_CANARY),
      notFound: () => refusal(404, 'cloud.request_failed', { detail: LEAKS[3] }, 'not_found'),
      shed: () => refusal(429, 'cloud.rate_limited', { scope: 'shed', retryAfterMs: 10_000 }, 'busy'),
      broken: () => new Response(`Internal error ${LEAKS[0]}`, { status: 500 }),
      linked: requestId => json(200, { result: { exportId: EXPORT_ID, status: 'queued', url: LEAKS[2] }, requestId }),
    }
    const { fetch } = fakeFetch(({ url, body }) => url.endsWith('/grant') ? json(200, grantBody(GRANT, EXPORTER)) : answers[body.requestId]!(body.requestId))
    const keys = Object.keys(answers)
    const run = await bridge({ ...c, fetch, messages: keys.map((requestId, i) => call(i + 1, 'asset_export', { ...START, requestId })) })
    const answer = (key: string) => run.textOf(keys.indexOf(key) + 1)
    expect(answer('daily').error).toEqual({ code: 'quota_exceeded', message: 'This grant has used its 3 exports for today (UTC).', reason: 'cloud.mcp_export_daily', params: { limit: 3, retryAfterMs: 1000 } })
    expect(answer('open').error).toEqual({ code: 'busy', message: 'This grant already has an unfinished export.', reason: 'cloud.mcp_export_open', params: { exportId: EXPORT_ID } })
    expect(answer('role').error).toEqual({ code: 'forbidden', message: 'This grant cannot export.', reason: 'cloud.role_forbidden' })
    expect(answer('stale').error).toEqual({ code: 'conflict', message: 'The timeline changed. Read it again and use its current revision.', reason: 'cloud.revision_conflict' })
    expect(answer('mismatch').error).toEqual({ code: 'conflict', message: 'This requestId was used for a different export.', reason: 'cloud.request_mismatch' })
    // A reply outside the tables collapses to one fixed pair: none of the server's code, reason, text or params passes
    const FALLBACK = { code: 'unavailable', message: 'The export request was refused.', reason: 'cloud.request_failed' }
    expect(answer('unknown').error).toEqual(FALLBACK)
    expect(answer('canaryBoth').error).toEqual(FALLBACK)
    expect(answer('canaryGeneric').error).toEqual(FALLBACK)
    // A table reason takes the table's code, whatever code came with it
    expect(answer('canaryCode').error).toEqual({ code: 'busy', message: 'This grant already has an unfinished export.', reason: 'cloud.mcp_export_open', params: { exportId: EXPORT_ID } })
    expect(answer('notFound').error).toEqual({ code: 'not_found', message: 'No export or timeline with these IDs is available to this grant.', reason: 'cloud.request_failed' })
    expect(answer('shed').error).toEqual({ code: 'rate_limited', message: 'Too many requests. Wait and try again.', reason: 'cloud.rate_limited', params: { retryAfterMs: 10_000 } })
    for (const canary of [CODE_CANARY, REASON_CANARY, 'cloud.not_found']) expect(run.out + run.err, canary).not.toContain(canary)
    expect(answer('broken').error).toEqual(UNAVAILABLE)
    expect(answer('linked').error).toEqual(UNAVAILABLE)
    for (const key of keys) expect(answer(key).requestId, key).toBe(key)
    expect(leaks(run.out + run.err)).toEqual([])
  })

  it('reports export_status as IDs and state only, and refuses a reply carrying anything else', async () => {
    const c = await loggedIn()
    const NODE = 'node_01JF0000000000000000000000'
    const VERSION = 'astv_01JF0000000000000000000000'
    const replies = [
      { exportId: EXPORT_ID, status: 'succeeded', assetVersionId: VERSION, nodeId: NODE },
      { exportId: EXPORT_ID, status: 'failed', reason: 'cloud.export_quota', params: { usedMinutes: 60, limitMinutes: 60 } },
      { exportId: EXPORT_ID, status: 'succeeded', assetVersionId: VERSION, nodeId: NODE, downloadUrl: LEAKS[2] },
      { exportId: EXPORT_ID, status: 'failed', reason: 'cloud.export_failed', params: { detail: LEAKS[3] } },
      { exportId: EXPORT_ID, status: 'cancelled' },
    ]
    const { fetch } = fakeFetch(({ url, body }, i) => url.endsWith('/grant') ? json(200, grantBody(GRANT, EXPORTER)) : json(200, { result: replies[i - 1], requestId: body.requestId }))
    const run = await sequence(c, fetch, replies.map((_, i) => call(i + 1, 'export_status', { exportId: EXPORT_ID })))
    expect(run.textOf(1)).toEqual({ ...replies[0], requestId: expect.stringMatching(UUID) })
    expect(run.textOf(2)).toEqual({ ...replies[1], requestId: expect.stringMatching(UUID) })
    expect(run.textOf(3).error).toEqual(UNAVAILABLE)
    expect(run.textOf(4).error).toEqual(UNAVAILABLE)
    // An ended export with no reason is malformed: Rust always names one (§3.4)
    expect(run.textOf(5).error).toEqual(UNAVAILABLE)
    expect(leaks(run.all)).toEqual([])
  })

  it('keeps polling export_status through a drain after the listing drops it, while a fresh bridge never lists it', async () => {
    const c = await loggedIn()
    let grants = 0
    const drained = fakeFetch(({ url, body }, i) => {
      // Rust removed effective export during the drain; the bridge learns it from the 401 re-check
      if (url.endsWith('/grant')) return json(200, grantBody(GRANT, ++grants > 1 ? EDITOR : EXPORTER))
      if (i === 1) return json(401, { error: { code: 'access_ended', message: 'no', reason: 'cloud.access_ended' } })
      return json(200, { result: { exportId: EXPORT_ID, status: 'running' }, requestId: body.requestId })
    })
    const run = await sequence(c, drained.fetch, [
      list, call(2, 'export_status', { exportId: EXPORT_ID }),
      async () => { while (drained.seen.length < 4) await new Promise(resolve => setTimeout(resolve, 5)) },
      { ...list, id: 3 }, call(4, 'export_status', { exportId: EXPORT_ID }),
    ])
    expect(run.listed(1)).toContain('export_status')
    expect(run.listed(3)).not.toContain('export_status')
    expect(run.textOf(2)).toMatchObject({ exportId: EXPORT_ID, status: 'running' })
    expect(run.textOf(4)).toMatchObject({ exportId: EXPORT_ID, status: 'running' })
    expect(drained.seen.filter(s => s.body?.tool === 'export_status')).toHaveLength(3)
    // A bridge started after the drain lists neither tool
    const fresh = await bridge({ ...c, fetch: fakeFetch(() => json(200, grantBody(GRANT, EDITOR))).fetch, messages: [list] })
    expect(names(fresh).filter(name => name.includes('export'))).toEqual([])
  })
})

describe('vis mcp --cloud, RFC 0057 Phase 3 memory reads', () => {
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const tools = (run: Awaited<ReturnType<typeof bridge>>) => run.responses.find(r => r.id === 1).result.tools as { name: string; description: string }[]

  it('lists memory_list and memory_get under canvas:read only, each described as untrusted collaborator text', async () => {
    const c = await loggedIn()
    const reader = await bridge({ ...c, fetch: fakeFetch(() => json(200, grantBody())).fetch, messages: [list] })
    const memory = tools(reader).filter(tool => tool.name.startsWith('memory_'))
    expect(memory.map(tool => tool.name)).toEqual(['memory_list', 'memory_get'])
    for (const tool of memory) expect(tool.description).toContain('untrusted collaborator text')
    // A grant without canvas:read sees no memory tools
    const none = await bridge({ ...c, fetch: fakeFetch(() => json(200, grantBody(GRANT, ['canvas:comment']))).fetch, messages: [list] })
    expect(tools(none).map(tool => tool.name).filter(name => name.startsWith('memory_'))).toEqual([])
  })

  it('refuses history, proposals, usage, runs and working habits as unknown tools, with no network call', async () => {
    const c = await loggedIn()
    const { seen, fetch } = fakeFetch(() => json(200, grantBody(GRANT, ['canvas:read', 'canvas:comment', 'canvas:write', 'canvas:export'])))
    const refused = ['history_search', 'memory_propose', 'memory_proposalList', 'memory_usage', 'memory_query', 'memory_runList', 'habit_list', 'habit_proposeDraft', 'memory_seriesList', 'memory_publish']
    const run = await bridge({ ...c, fetch, messages: refused.map((name, i) => call(i + 1, name, {})) })
    refused.forEach((name, i) => expect(run.textOf(i + 1).error, name).toMatchObject({ code: 'invalid_params', reason: 'cloud.method_unknown' }))
    expect(seen).toHaveLength(1)
  })

  it('checks memory arguments locally and forwards a valid page request', async () => {
    const c = await loggedIn()
    const page = { items: [{ entryId: 'mem_1', kind: 'do_not', title: 'No rain', statement: 'Never rain in act one', status: 'pinned', stale: false }] }
    const { seen, fetch } = fakeFetch(({ url, body }) => url.endsWith('/grant') ? json(200, grantBody()) : json(200, { result: page, requestId: body.requestId }))
    const run = await bridge({ ...c, fetch, messages: [
      call(1, 'memory_list', { limit: 101 }), call(2, 'memory_list', { kind: 'style' }), call(3, 'memory_get', { entryId: 'mem_1', spaceId: 's' }),
      call(4, 'memory_list', { limit: 10, kind: 'do_not' }),
    ] })
    for (const id of [1, 2, 3]) expect(run.textOf(id).error).toMatchObject({ code: 'invalid_params' })
    expect(seen.map(s => s.url.split('/').pop())).toEqual(['grant', 'call'])
    expect(seen[1]!.body).toMatchObject({ tool: 'memory_list', arguments: { limit: 10, kind: 'do_not' } })
    expect(run.textOf(4)).toMatchObject(page)
  })

  it('refuses a memory reply past its tool cap or outside its schema', async () => {
    const c = await loggedIn()
    const detail = { entryId: 'mem_1', kind: 'decision_log', title: 'T', statement: 'S', rationale: '', rejectedOptions: [], status: 'active', stale: false, anchors: [], truncated: false }
    const items = Array.from({ length: 100 }, (_, i) => ({ entryId: `mem_${i}`, kind: 'do_not', title: 't'.repeat(100), statement: 's'.repeat(300), status: 'active', stale: false }))
    const { fetch } = fakeFetch(({ url, body }) => {
      if (url.endsWith('/grant')) return json(200, grantBody())
      if (body.tool === 'memory_list') return json(200, { result: { items }, requestId: body.requestId })
      // A server that adds the proposal queue to an entry is refused, not passed through
      return json(200, { result: { ...detail, proposals: [] }, requestId: body.requestId })
    })
    const run = await bridge({ ...c, fetch, messages: [call(1, 'memory_list', { limit: 100 }), call(2, 'memory_get', { entryId: 'mem_1' })] })
    expect(jsonByteLength({ items })).toBeGreaterThan(MCP_TOOLS.memory_list.cap)
    expect(run.textOf(1).error).toMatchObject({ reason: 'cloud.response_too_large' })
    expect(run.textOf(2).error).toBeTruthy()
    expect(JSON.stringify(run.textOf(2))).not.toContain('proposals')
  })
})
