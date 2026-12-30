import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserContext } from 'playwright-core'
import { build } from 'vite'
import { vi } from 'vitest'
import { PROTOCOL_VERSION, type NodeView, type TimelineDoc } from '../../../packages/protocol/src/index'

// The website reduced to what usage data on the hosted canvas needs (RFC 0063 Phase 1b): the page that embeds the real
// production bundle, tickets, and POST /v1/app-events answered as the website's RFC C020 describes it.

const web = fileURLToPath(new URL('../', import.meta.url))
export const COMMIT = '0123456789abcdef0123456789abcdef01234567'
// A short fragment of the project ID must never occur in a random event UUID.
export const PROJECT = 'p'.repeat(64)
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'none'"
const cut: TimelineDoc = { version: 1, tracks: [{ id: 'main', kind: 'video', muted: false, volume: 1, clips: [
  { id: 'clip-1', source: { nodeId: 'image', assetVersionId: 'av_still' }, startMs: 0, inMs: 0, outMs: 20_000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
] }] }
const NODES = [
  { nodeId: 'note', kind: 'text', title: 'Harbour notes', x: 120, y: 160, w: 280, h: 200, z: 1, layoutRevision: 1, slots: [{ slotId: 's-note', slotKey: 'main', contentType: 'text', revision: 1, content: { type: 'text', body: 'The fog lifts at dawn.' } }] },
  { nodeId: 'cut', kind: 'timeline', title: 'Rough cut', x: 460, y: 160, w: 360, h: 220, z: 2, layoutRevision: 1, slots: [{ slotId: 's-cut', slotKey: 'main', contentType: 'timeline', revision: 3, content: { type: 'timeline', doc: cut } }] },
] as unknown as NodeView[]

export type AppRequest = { sender: Record<string, unknown>; rows: Record<string, unknown>[]; headers: IncomingHttpHeaders }

/** The production build with the configuration that ships; `env` holds what a release build of the site would set. */
export async function buildHostedBundle(out: string, env: Record<string, string>) {
  for (const [name, value] of Object.entries({ VIS_BROWSER_HOST_OUT_DIR: out, NODE_ENV: 'production', ...env })) vi.stubEnv(name, value)
  try { await build({ configFile: join(web, 'vite.browser-host.config.ts'), root: join(web, 'src/browser-host'), logLevel: 'error' }) }
  finally { vi.unstubAllEnvs() }
}

export async function hostedSite(bundle: () => string) {
  const appRequests: AppRequest[] = []
  const state = {
    ticketStatus: 200,
    /** Answer to POST /v1/app-events; undefined stores every row */
    answer: undefined as ((request: AppRequest) => { status: number; body?: string } | 'hang' | undefined) | undefined,
  }
  const missing: string[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://site')
    if (url.pathname === '/project' || url.pathname === '/desktop') {
      const locale = url.searchParams.get('locale') ?? 'en'
      // The site's session cookie, which no usage data request may carry
      res.writeHead(200, { 'Content-Type': TYPES['.html']!, 'Set-Cookie': 'session=private; Path=/; HttpOnly' })
      return res.end(`<!doctype html><title>Parent</title><style>html,body{margin:0;height:100%;background:#0b0b0b}iframe{display:block;width:100%;height:100vh;border:0}</style>${url.pathname === '/desktop' ? '<script src="/desktop.js"></script>' : ''}<iframe id="canvas" src="/canvas-app/${COMMIT}/index.html#project=${PROJECT}&locale=${locale}"></iframe>`)
    }
    if (url.pathname === '/desktop.js') { res.writeHead(200, { 'Content-Type': TYPES['.js']! }); return res.end('window.visDesktop = {}') }
    const app = `/canvas-app/${COMMIT}/`
    if (url.pathname.startsWith(app)) {
      const root = bundle()
      const file = normalize(join(root, url.pathname.slice(app.length) || 'index.html'))
      if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Security-Policy': CSP })
      return void createReadStream(file).pipe(res)
    }
    if (url.pathname === '/v1/canvas/tickets') {
      res.writeHead(state.ticketStatus, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify(state.ticketStatus === 200 ? { ticket: 'ticket', expiresAt: Date.now() + 60_000 } : { error: { code: 'forbidden', message: 'No access' } }))
    }
    if (url.pathname === '/v1/app-events' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      return void req.on('end', () => {
        const request = { ...JSON.parse(Buffer.concat(chunks).toString('utf8')), headers: req.headers } as AppRequest
        appRequests.push(request)
        const answer = state.answer?.(request)
        if (answer === 'hang') return
        res.writeHead(answer?.status ?? 200, { 'Content-Type': 'application/json' })
        res.end(answer ? answer.body : JSON.stringify({ results: request.rows.map((_, index) => ({ index, status: 'stored' })) }))
      })
    }
    if (url.pathname.startsWith('/v1/canvas/projects/') && url.pathname.includes('av_still')) {
      res.writeHead(200, { 'Content-Type': TYPES['.svg']! })
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#31465a"/><circle cx="470" cy="120" r="46" fill="#e2b96f"/><path d="M0 260 150 190 300 250 460 180 640 250V360H0Z" fill="#1c2a38"/></svg>')
    }
    if (url.pathname === '/favicon.ico' || url.pathname.startsWith('/v1/canvas/projects/')) { res.writeHead(204); return res.end() }
    missing.push(url.pathname)
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, appRequests, missing, state,
    rows: (name?: string) => appRequests.flatMap(request => request.rows).filter(row => !name || row.event_name === name),
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}
export type HostedSite = Awaited<ReturnType<typeof hostedSite>>

/** The canvas socket. `exportError` is what a timeline export ends with; none means it succeeds. */
export async function routeHostedCanvas(context: BrowserContext, options: { exportError?: { code: string; message: string } } = {}) {
  await context.routeWebSocket(/\/v1\/canvas\/ws$/, route => {
    route.onMessage(message => {
      const request = JSON.parse(String(message))
      const reply = (result: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
      const task = (status: string) => ({ taskId: 'task', status, operation: 'timeline.export', nodeId: 'cut', slotId: 's-cut', createdAt: 1 })
      if (request.method === 'runtime.hello') return reply({ protocolVersion: PROTOCOL_VERSION, studiodVersion: 'mock-cloud', runtimeEpoch: 'epoch', capabilities: { collaboration: true, role: 'editor', write: true, exportReady: true, assetUpload: true }, people: { alice: { name: 'Alice' } }, userId: 'alice', host: { mediaKey: 'key', productCommit: COMMIT } })
      if (request.method === 'events.subscribe') return reply({ reset: true, seq: 1, snapshot: { nodes: NODES, sessions: [], activeJobs: [], workItems: [] } })
      if (request.method === 'media.process') return reply(task('running'))
      if (request.method === 'media.get') return reply(options.exportError ? { ...task('failed'), error: options.exportError } : { ...task('succeeded'), nodeIds: [], assetVersionIds: [] })
      if (request.method === 'comment.list') return reply({ threads: [] })
      if (request.method === 'font.list') return reply({ fonts: [] })
      return reply({ versions: [], items: [], models: [], hasMore: false, threads: [], reviews: [], facets: { categories: [], tags: [] } })
    })
  })
}
