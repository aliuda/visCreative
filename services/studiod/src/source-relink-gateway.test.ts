// RFC 0058 2.4 through the real gateway: the five methods work for the author and refuse an Agent in a live turn, and
// closing the connection stops its scan. The three file readers are stubbed; everything else is real.
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { findMediaFiles, hashFile, readSourceFacts } from '@vis/assets'
import { newId } from '@vis/domain'
import { createMockProvider } from '@vis/generation'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { eq, readEventsAfter, spaceSchema as s } from '@vis/storage'
import type { DispatchInput } from '@vis/workbench-core'
import { issueAgentToken } from './auth'
import type { AgentRuntimeFactory } from './space-host'
import { startStudiod, type Studiod } from './studiod'

vi.mock('@vis/assets', async original => ({
  ...await original<typeof import('@vis/assets')>(), findMediaFiles: vi.fn(), readSourceFacts: vi.fn(), hashFile: vi.fn(),
}))

let dir: string
let studiod: Studiod
let spaceId: string
let dispatched: (DispatchInput & { token: string })[]
let req = 0
const rid = () => `req_${++req}`

const fakeRuntime: AgentRuntimeFactory = ({ spaceId, db }) => ({
  async ensureReady() {},
  async dispatchTurn(input) {
    const { token, tokenHash } = issueAgentToken(spaceId)
    const instanceId = newId('agentInstance')
    db.insert(s.agentInstances).values({ id: instanceId, sessionId: input.sessionId, status: 'ready', tokenHash, startedAt: Date.now() }).run()
    db.update(s.turns).set({ instanceId }).where(eq(s.turns.id, input.turnId)).run()
    dispatched.push({ ...input, token })
  },
  async terminateTurn() {}, async interruptTurn() {},
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-relink-gateway-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  dispatched = []
  vi.mocked(findMediaFiles).mockReset().mockResolvedValue({ files: [], truncated: false })
  vi.mocked(readSourceFacts).mockReset().mockResolvedValue({ kind: 'video', durationMs: 2000, startTimecode: '' })
  vi.mocked(hashFile).mockReset().mockImplementation(async path => createHash('sha256').update(readFileSync(path)).digest('hex'))
  studiod = await startStudiod({
    dataDir: dir, studiodVersion: '0.0.0-test', runtimes: { codex: fakeRuntime },
    providers: [createMockProvider({ latencyMs: 1 })],
    defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
  })
  spaceId = studiod.spaces.create('Relink').spaceId
})
afterEach(async () => {
  await studiod.stop('user_quit')
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

type Reply = { result?: any; error?: { message: string; data?: { code: string; reason?: string; params?: object } } }
async function client(credential: object) {
  const socket = connect(studiod.socketPath)
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setEncoding('utf8')
  const pending = new Map<number, (msg: Reply) => void>()
  let buffer = ''
  let nextId = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const msg = JSON.parse(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      if ('id' in msg) pending.get(msg.id)?.(msg)
    }
  })
  const call = async (method: string, params: unknown = {}) => {
    const id = ++nextId
    const res = await new Promise<Reply>(resolve => {
      pending.set(id, resolve)
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
    if (res.error) throw Object.assign(new Error(res.error.message), { code: res.error.data?.code, reason: res.error.data?.reason, params: res.error.data?.params })
    return res.result
  }
  await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential })
  return { call, close: () => socket.destroy() }
}

/** A UI client, a video whose file is gone and a copy of it on the author's disk */
async function setup() {
  const c = await client({ kind: 'ui', token: readFileSync(studiod.tokenPath, 'utf8') })
  await c.call('events.subscribe', { spaceId })
  const host = studiod.spaces.get(spaceId)!
  const staged = await host.assets.stageBytes(Buffer.from('shot'))
  const { assetVersionId } = host.assets.registerVersion(host.db, { staged, kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 2000, sourceFilename: 'A001.mp4', startTimecode: '' })
  const blob = host.assets.blobPath(staged.hash)
  rmSync(blob)
  const path = join(dir, 'copy.mp4')
  writeFileSync(path, 'shot')
  const requests = {
    'media.sourceStatus': { assetVersionIds: [assetVersionId] },
    'media.relinkScan': { assetVersionIds: [assetVersionId], paths: [dir] },
    'media.restoreSource': { requestId: rid(), assetVersionId, path },
    'media.proxyStatus': { assetVersionIds: [assetVersionId] },
    'media.proxyClear': {},
  }
  return { c, host, assetVersionId, blob, path, requests }
}

it('refuses an Agent in a live turn on all five methods, which read and change nothing', async () => {
  const { c, host, blob, requests } = await setup()
  const { sessionId } = await c.call('session.create', { requestId: rid() })
  await c.call('session.sendMessage', { requestId: rid(), sessionId, text: 'Relink the lost shot', refs: [] })
  await expect.poll(() => dispatched.length).toBe(1)
  const a = await client({ kind: 'agent', token: dispatched[0]!.token })
  try {
    // The connection itself works, so each refusal is about the method
    await expect(a.call('canvas.get', {})).resolves.toBeDefined()
    for (const [method, params] of Object.entries(requests)) {
      await expect(a.call(method, params), method).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.caller_forbidden', params: { method, caller: 'agent' } })
    }
    for (const reader of [findMediaFiles, hashFile, readSourceFacts]) expect(reader).not.toHaveBeenCalled()
    expect(existsSync(blob)).toBe(false)
    expect(readEventsAfter(host.db, 0).some(event => event.type === 'media.sourceRestored')).toBe(false)
  } finally { a.close(); c.close() }
})

it('serves the author: status, scan, restore and proxies', async () => {
  const { c, host, assetVersionId, path, requests } = await setup()
  vi.mocked(findMediaFiles).mockResolvedValue({ files: [{ path, name: 'copy.mp4', size: 4 }], truncated: false })
  try {
    expect(await c.call('media.sourceStatus', requests['media.sourceStatus'])).toMatchObject({ sources: [{ assetVersionId, state: 'missing', name: 'A001.mp4' }] })
    expect(await c.call('media.relinkScan', requests['media.relinkScan'])).toMatchObject({ status: 'ready', matches: [{ state: 'exact', candidates: [{ from: { type: 'file', path } }] }] })
    expect(await c.call('media.restoreSource', requests['media.restoreSource'])).toEqual({ assetVersionIds: [assetVersionId] })
    expect(await c.call('media.sourceStatus', requests['media.sourceStatus'])).toMatchObject({ sources: [{ state: 'online' }] })
    expect(readEventsAfter(host.db, 0).filter(event => event.type === 'media.sourceRestored')).toMatchObject([{ payload: { assetVersionIds: [assetVersionId] } }])
    expect(await c.call('media.proxyStatus', requests['media.proxyStatus'])).toEqual({ proxies: [{ assetVersionId, state: 'none', ranges: [], bytes: 0 }] })
    expect(await c.call('media.proxyClear', {})).toEqual({ freedBytes: 0 })
  } finally { c.close() }
})

it('stops a scan when the connection that asked for it closes', async () => {
  const { c, requests } = await setup()
  let signal: AbortSignal | undefined
  vi.mocked(findMediaFiles).mockImplementation((_paths, opts) => new Promise((_, reject) => {
    signal = opts.signal
    opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true })
  }))
  try {
    expect(await c.call('media.relinkScan', { ...requests['media.relinkScan'], waitMs: 0 })).toMatchObject({ status: 'pending' })
    // The reply can arrive while the scan is still checking which sources are offline.
    await expect.poll(() => signal?.aborted).toBe(false)
  } finally { c.close() }
  await expect.poll(() => signal?.aborted).toBe(true)
})
