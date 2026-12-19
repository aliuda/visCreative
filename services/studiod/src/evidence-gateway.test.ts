// RFC 0058 1.1/1.2 through the real gateway: callers, turns, the delivery recheck, the notice and shutdown order.
// The picture runner and the source probe are stubbed; everything else (host, flights, cache, sessions) is real.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { newId } from '@vis/domain'
import { createMockProvider } from '@vis/generation'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { and, eq, spaceSchema as s } from '@vis/storage'
import type { DispatchInput } from '@vis/workbench-core'
import { issueAgentToken } from './auth'
import { inspectFrames } from './inspect-picture'
import type { AgentRuntimeFactory } from './space-host'
import { startStudiod, type Studiod } from './studiod'

vi.mock('./inspect-picture', () => ({ inspectFrames: vi.fn(), inspectSheet: vi.fn() }))
vi.mock('@vis/assets', async original => ({
  ...await original<typeof import('@vis/assets')>(),
  probeTimelineSource: async () => ({ video: { codec: 'h264', width: 64, height: 48, pixelFormat: 'yuv420p', frameRate: '30/1', timeBase: '1/15360' } }),
}))
const frames = vi.mocked(inspectFrames)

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

const start = () => startStudiod({
  dataDir: dir, studiodVersion: '0.0.0-test', runtimes: { codex: fakeRuntime },
  providers: [createMockProvider({ latencyMs: 1 })],
  defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-evidence-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  dispatched = []
  frames.mockReset()
  studiod = await start()
  spaceId = studiod.spaces.create('Evidence').spaceId
})
afterEach(async () => {
  await studiod.stop('user_quit')
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

async function client(credential: object) {
  const socket = connect(studiod.socketPath)
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setEncoding('utf8')
  const pending = new Map<number, (msg: { result?: any; error?: { message: string; data?: { code: string; reason?: string } } }) => void>()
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
    const res = await new Promise<{ result?: any; error?: { message: string; data?: { code: string; reason?: string } } }>(resolve => {
      pending.set(id, resolve)
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
    if (res.error) throw Object.assign(new Error(res.error.message), { code: res.error.data?.code, reason: res.error.data?.reason })
    return res.result
  }
  await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential })
  return { call, close: () => socket.destroy() }
}

const until = async (check: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting')
    await new Promise(r => setTimeout(r, 10))
  }
}

async function setup(sessions = 1) {
  const c = await client({ kind: 'ui', token: readFileSync(studiod.tokenPath, 'utf8') })
  await c.call('events.subscribe', { spaceId })
  const host = studiod.spaces.get(spaceId)!
  const shot = host.assets.registerVersion(host.db, { staged: await host.assets.stageBytes(Buffer.from('shot')), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 2000, width: 64, height: 48 }).assetVersionId
  const source = host.canvas.apply({ kind: 'user' }, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'shot', kind: 'video', content: { assetVersionId: shot } }] }).idMap.shot!
  const nodeId = host.canvas.apply({ kind: 'user' }, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', content: { timelineFrom: [source] } }] }).idMap.cut!
  const slotId = host.canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.slotId
  const agents = []
  for (let i = 0; i < sessions; i++) {
    const session = await c.call('session.create', { requestId: rid() })
    await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Check the cut', refs: [] })
    await until(() => dispatched.some(turn => turn.sessionId === session.sessionId))
    const turn = dispatched.find(turn => turn.sessionId === session.sessionId)!
    agents.push({ a: await client({ kind: 'agent', token: turn.token }), sessionId: session.sessionId as string, turnId: turn.turnId })
  }
  const notices = (sessionId: string) => host.db.select({ payload: s.transcriptEntries.payload }).from(s.transcriptEntries)
    .where(and(eq(s.transcriptEntries.sessionId, sessionId), eq(s.transcriptEntries.kind, 'notice'))).all()
    .filter(row => (row.payload as { code?: string }).code === 'agent_evidence_shared')
  return { c, host, nodeId, slotId, agents, notices, source }
}

/** A frames runner the test releases; it reports the signal it ran under */
function gatedFrames() {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const signals: AbortSignal[] = []
  frames.mockImplementation(async (run, nominal) => {
    signals.push(run.signal)
    await Promise.race([gate, new Promise((_, reject) => run.signal.addEventListener('abort', () => reject(run.signal.reason), { once: true }))])
    return new Map(nominal.map(index => [index, { frameIndex: index, frameStartMs: Math.round(index * 1000 / 30), path: `/cache/${index}.jpg`, width: 64, height: 48 }]))
  })
  return { release, signals }
}

it('serves agents in a live turn only, and names a bad source choice', async () => {
  const { c, nodeId, slotId, agents: [first] } = await setup()
  try {
    gatedFrames().release()
    await expect(c.call('timeline.inspect', { mode: 'frames', nodeId, slotId, atMs: [0] })).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.caller_forbidden' })
    await expect(first!.a.call('timeline.inspect', { mode: 'frames', nodeId, slotId, snapshotId: 'snap_x', atMs: [0] })).rejects.toMatchObject({ code: 'invalid_params', reason: 'timeline.inspect_source' })
    await expect(first!.a.call('timeline.inspect', { mode: 'sheet', nodeId, slotId, atMs: [0] })).rejects.toMatchObject({ code: 'invalid_params', reason: 'runtime.invalid_params' })
    expect(await first!.a.call('timeline.inspect', { mode: 'frames', nodeId, slotId, atMs: [0] })).toMatchObject({ status: 'ready', frames: [{ frameIndex: 0 }] })
    await c.call('session.stop', { requestId: rid(), sessionId: first!.sessionId, turnId: first!.turnId })
    await expect(first!.a.call('timeline.inspect', { mode: 'frames', nodeId, slotId, atMs: [0] })).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.turn_inactive' })
  } finally { c.close(); first!.a.close() }
})

it('delivers to the session still in its turn: a stopped session gets no result and no notice', async () => {
  const { c, nodeId, slotId, agents: [a, b], notices } = await setup(2)
  try {
    const { release, signals } = gatedFrames()
    const request = { mode: 'frames', nodeId, slotId, atMs: [100], waitMs: 5000 }
    const fromA = a!.a.call('timeline.inspect', request).then(value => ({ value }), error => ({ error }))
    const fromB = b!.a.call('timeline.inspect', request)
    await until(() => signals.length === 1)
    await c.call('session.stop', { requestId: rid(), sessionId: a!.sessionId, turnId: a!.turnId })
    // B still owns the run, so it keeps going.
    expect(signals[0]!.aborted).toBe(false)
    release()
    expect(await fromB).toMatchObject({ status: 'ready', source: { nodeId, slotId, revision: 1 }, frames: [{ atMs: 100, frameIndex: 3 }] })
    expect(await fromA).toMatchObject({ error: { code: 'forbidden', reason: 'runtime.turn_inactive' } })
    expect(frames).toHaveBeenCalledTimes(1)
    expect(notices(a!.sessionId)).toHaveLength(0)
    expect(notices(b!.sessionId)).toMatchObject([{ payload: {
      message: expect.stringMatching(/model provider.*this computer.*OpenAI/),
    } }])
    // Once per session, and only for ready results.
    gatedFrames().release()
    await b!.a.call('timeline.inspect', { ...request, atMs: [200] })
    expect(notices(b!.sessionId)).toHaveLength(1)
  } finally { c.close(); a!.a.close(); b!.a.close() }
})

it('writes no notice for a pending answer, and stopping the only owner aborts its run', async () => {
  const { c, nodeId, slotId, agents: [a], notices } = await setup()
  try {
    const { signals } = gatedFrames()
    expect(await a!.a.call('timeline.inspect', { mode: 'frames', nodeId, slotId, atMs: [0], waitMs: 0 })).toMatchObject({ status: 'pending', source: { revision: 1 }, retryAfterMs: 2000 })
    await until(() => signals.length === 1)
    expect(notices(a!.sessionId)).toHaveLength(0)
    await c.call('session.stop', { requestId: rid(), sessionId: a!.sessionId, turnId: a!.turnId })
    await until(() => signals[0]!.aborted)
    expect(signals[0]!.reason).toMatchObject({ details: { reason: 'media.cancelled' } })
  } finally { c.close(); a!.a.close() }
})

it('waits for running flights before the project database closes', async () => {
  const { c, nodeId, slotId, agents: [a], host } = await setup()
  let readAfterAbort: unknown
  frames.mockImplementation(async run => {
    await new Promise(resolve => run.signal.addEventListener('abort', resolve, { once: true }))
    // A run may still read the database while it winds down after the abort.
    await new Promise(resolve => setTimeout(resolve, 50))
    readAfterAbort = (() => { try { return host.db.select().from(s.slots).all().length } catch (error) { return error } })()
    throw run.signal.reason
  })
  try {
    await a!.a.call('timeline.inspect', { mode: 'frames', nodeId, slotId, atMs: [0], waitMs: 0 })
    await until(() => frames.mock.calls.length === 1)
  } finally { c.close(); a!.a.close() }
  await studiod.stop('user_quit')
  expect(readAfterAbort).toEqual(expect.any(Number))
  studiod = await start()
})

it('routes beats and transcripts to their runners after authorizing the sound source', async () => {
  const { c, host, source, agents: [a] } = await setup()
  try {
    const sourceSlot = host.canvas.get({ nodeIds: [source] }).nodes[0]!.slots[0]!.slotId
    for (const operation of ['audio.beats', 'speech.transcript']) {
      await expect(a!.a.call('media.analyze', { operation, nodeId: source, slotId: sourceSlot, params: { cursor: 'stale.0' } })).rejects.toMatchObject({ code: 'invalid_params', reason: 'media.cursor_stale' })
      await expect(c.call('media.analyze', { operation, nodeId: source, slotId: sourceSlot, params: { cursor: 'stale.0', range: { startMs: 0, endMs: 1000 } } })).rejects.toMatchObject({ code: 'invalid_params', reason: 'media.cursor_stale' })
      // A slot the source does not hold is refused before any runner.
      await expect(a!.a.call('media.analyze', { operation, nodeId: source, slotId: sourceSlot, assetVersionId: 'version_other' })).rejects.toMatchObject({ code: 'not_found' })
    }
  } finally { c.close(); a!.a.close() }
})
