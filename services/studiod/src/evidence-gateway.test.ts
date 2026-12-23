// RFC 0058 1.1/1.2 through the real gateway: callers, turns, the delivery recheck, the notice and shutdown order.
// The picture runner and the source probe are stubbed; everything else (host, flights, cache, sessions) is real.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { analyzeShots, extractShotKeyframes } from '@vis/assets'
import { newId } from '@vis/domain'
import { createMockProvider } from '@vis/generation'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { and, eq, spaceSchema as s } from '@vis/storage'
import type { DispatchInput } from '@vis/workbench-core'
import { issueAgentToken } from './auth'
import * as filesystem from './filesystem'
import { createInspectCache } from './inspect-cache'
import { inspectFrames } from './inspect-picture'
import type { AgentRuntimeFactory } from './space-host'
import { startStudiod, type Studiod } from './studiod'

// Tests hold the source probe to keep an export running
const probeGate = vi.hoisted(() => ({ wait: Promise.resolve() as Promise<void> }))
vi.mock('./inspect-cache', { spy: true })
vi.mock('./inspect-picture', () => ({ inspectFrames: vi.fn(), inspectSheet: vi.fn() }))
vi.mock('@vis/assets', async original => ({
  ...await original<typeof import('@vis/assets')>(),
  analyzeShots: vi.fn(), extractShotKeyframes: vi.fn(),
  probeTimelineSource: async () => {
    await probeGate.wait
    return { video: { codec: 'h264', width: 64, height: 48, pixelFormat: 'yuv420p', frameRate: '30/1', timeBase: '1/15360' } }
  },
}))
const frames = vi.mocked(inspectFrames)
const detector = vi.mocked(analyzeShots)
const keyframes = vi.mocked(extractShotKeyframes)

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
  detector.mockReset()
  keyframes.mockReset()
  vi.mocked(createInspectCache).mockClear()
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
  const events: { method: string; params: unknown }[] = []
  let buffer = ''
  let nextId = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const msg = JSON.parse(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      if ('id' in msg) pending.get(msg.id)?.(msg)
      else events.push(msg)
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
  return { call, events, close: () => socket.destroy() }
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
  const clip = { nodeId: source, slotId: host.canvas.get({ nodeIds: [source] }).nodes[0]!.slots[0]!.slotId }
  return { c, host, nodeId, slotId, agents, notices, source, shot, clip }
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

it('keeps editable timeline exports UI-only: Agents cannot start one and see its task as unknown (RFC 0058 1.4)', async () => {
  const { c, nodeId, slotId, agents: [a] } = await setup()
  const target = mkdtempSync(join(tmpdir(), 'vis-evidence-export-'))
  try {
    const request = { requestId: rid(), nodeId, slotId, expectedRevision: 1, format: 'otio', targetDir: target, copyMedia: true, referenceRender: false, locale: 'en' }
    await expect(a!.a.call('timeline.exportInterchange', request)).rejects.toMatchObject({ code: 'forbidden' })
    // The project and data folders are refused before a task exists
    await expect(c.call('timeline.exportInterchange', { ...request, targetDir: dir })).rejects.toMatchObject({ code: 'invalid_params', reason: 'interchange.target_inside_app' })
    const task = await c.call('timeline.exportInterchange', request)
    expect(task).toMatchObject({ operation: 'timeline.exportInterchange' })
    const done = await c.call('media.get', { taskId: task.taskId, waitMs: 10_000 })
    expect(done.status, JSON.stringify(done.error)).toBe('succeeded')
    // The bundle lands in the canonical target (macOS /var symlink, Windows 8.3 short names resolved)
    expect(dirname(done.interchange.bundleDir)).toBe(realpathSync.native(target))
    // Exactly the error an unknown task ID gets, with or without a wait
    const unknown = await a!.a.call('media.get', { taskId: 'media_unknown' }).catch((error: unknown) => error)
    for (const waitMs of [undefined, 5000]) {
      const hidden = await a!.a.call('media.get', { taskId: task.taskId, ...(waitMs ? { waitMs } : {}) }).catch((error: unknown) => error)
      expect(hidden).toMatchObject({ code: 'not_found', reason: 'media.task_not_found' })
      expect({ ...(hidden as object), message: (hidden as Error).message }).toEqual({ ...(unknown as object), message: (unknown as Error).message })
    }
  } finally {
    c.close(); a!.a.close()
    rmSync(target, { recursive: true, force: true })
  }
})

it('answers an Agent waiting on a running editable export at once, as for an unknown task (RFC 0058 1.4)', async () => {
  const { c, nodeId, slotId, agents: [a] } = await setup()
  const target = mkdtempSync(join(tmpdir(), 'vis-evidence-export-'))
  let release!: () => void
  probeGate.wait = new Promise<void>(resolve => { release = resolve })
  try {
    const task = await c.call('timeline.exportInterchange', { requestId: rid(), nodeId, slotId, expectedRevision: 1, format: 'otio', targetDir: target, copyMedia: true, referenceRender: false, locale: 'en' })
    expect((await c.call('media.get', { taskId: task.taskId })).status).toBe('running')
    const started = Date.now()
    const hidden = await a!.a.call('media.get', { taskId: task.taskId, waitMs: 5000 }).catch((error: unknown) => error)
    expect(hidden).toMatchObject({ code: 'not_found', reason: 'media.task_not_found' })
    // Neither the task's end nor the wait: the hidden task never reaches the Agent's waitMs
    expect(Date.now() - started).toBeLessThan(500)
    expect((await c.call('media.get', { taskId: task.taskId })).status).toBe('running')
    release()
    expect((await c.call('media.get', { taskId: task.taskId, waitMs: 10_000 })).status).toBe('succeeded')
  } finally {
    release?.()
    probeGate.wait = Promise.resolve()
    c.close(); a!.a.close()
    rmSync(target, { recursive: true, force: true })
  }
})

it('opens the folder of a succeeded editable export by task ID only, for the author (RFC 0058 1.4)', async () => {
  const { c, host, nodeId, slotId, agents: [a] } = await setup()
  const target = mkdtempSync(join(tmpdir(), 'vis-evidence-export-'))
  const reveal = vi.spyOn(filesystem, 'reveal').mockImplementation(async path => ({ ok: true, path, revealed: false }))
  let release!: () => void
  probeGate.wait = new Promise<void>(resolve => { release = resolve })
  try {
    const task = await c.call('timeline.exportInterchange', { requestId: rid(), nodeId, slotId, expectedRevision: 1, format: 'otio', targetDir: target, copyMedia: true, referenceRender: false, locale: 'en' })
    await expect(c.call('fs.reveal', { mediaTaskId: task.taskId })).rejects.toMatchObject({ code: 'invalid_params', reason: 'interchange.not_finished' })
    release()
    const done = await c.call('media.get', { taskId: task.taskId, waitMs: 10_000 })
    expect(done.status, JSON.stringify(done.error)).toBe('succeeded')
    expect(await c.call('fs.reveal', { mediaTaskId: task.taskId })).toEqual({ ok: true, path: done.interchange.bundleDir, revealed: false })
    expect(await c.call('fs.reveal', { spaceId, mediaTaskId: task.taskId })).toMatchObject({ path: done.interchange.bundleDir })
    expect(reveal).toHaveBeenLastCalledWith(done.interchange.bundleDir, { open: true })
    // Agents cannot call it at all
    await expect(a!.a.call('fs.reveal', { mediaTaskId: task.taskId })).rejects.toMatchObject({ code: 'forbidden' })
    // Other media tasks and unknown IDs name no folder
    host.db.insert(s.mediaTasks).values({
      id: 'media_render', requestId: 'render', status: 'failed', operation: 'timeline.export', nodeId, slotId, expectedRevision: 1, sourceLayoutRevision: 1,
      sourceAssetVersionId: null, sessionId: null, params: {}, createdAt: 1, updatedAt: 1,
    }).run()
    await expect(c.call('fs.reveal', { mediaTaskId: 'media_render' })).rejects.toMatchObject({ code: 'not_found', reason: 'media.task_not_found' })
    await expect(c.call('fs.reveal', { mediaTaskId: 'media_unknown' })).rejects.toMatchObject({ code: 'not_found' })
    // A folder the author moved away is reported, not opened
    rmSync(done.interchange.bundleDir, { recursive: true, force: true })
    await expect(c.call('fs.reveal', { mediaTaskId: task.taskId })).rejects.toMatchObject({ code: 'not_found', reason: 'interchange.folder_missing' })
    expect(reveal).toHaveBeenCalledTimes(2)
  } finally {
    release?.()
    probeGate.wait = Promise.resolve()
    reveal.mockRestore()
    c.close(); a!.a.close()
    rmSync(target, { recursive: true, force: true })
  }
})

const analysis = { durationMs: 2000, unavailable: [], truncated: false, shots: [0, 1000].map(startMs => ({ startMs, endMs: startMs + 1000, keyframeMs: startMs + 500, blackMs: 0, blur: 1, shakePercent: 0 })) }

it('serves shots with keyframe paths to the Agent and without them to the UI, from the one inspection cache (RFC 0058 2.2)', async () => {
  const { c, clip, agents: [a], notices } = await setup()
  try {
    detector.mockResolvedValue(analysis)
    keyframes.mockImplementation(async (_path, atMs, { dir }) => atMs.map((ms, i) => { writeFileSync(join(dir, `${i}.jpg`), String(ms)); return `${i}.jpg` }))
    const request = { operation: 'video.shots', ...clip, params: { keyframes: true } }
    const fromUi = await c.call('media.analyze', request)
    expect(fromUi).toMatchObject({ status: 'ready', shots: [{ flags: [] }, { flags: [] }] })
    expect(JSON.stringify(fromUi)).not.toContain('keyframePath')
    expect(keyframes).not.toHaveBeenCalled()
    expect(notices(a!.sessionId)).toHaveLength(0)
    const fromAgent = await a!.a.call('media.analyze', request)
    for (const shot of fromAgent.shots) expect(existsSync(shot.keyframePath)).toBe(true)
    await a!.a.call('media.analyze', request)
    expect(notices(a!.sessionId)).toHaveLength(1)
    expect(detector).toHaveBeenCalledTimes(1)
    expect(createInspectCache).toHaveBeenCalledTimes(1)
  } finally { c.close(); a!.a.close() }
})

it('withholds shots and search results from a turn that ended while the call waited', async () => {
  const { c, host, clip, agents: [a], notices } = await setup()
  try {
    let finish!: () => void
    detector.mockReturnValue(new Promise(resolve => { finish = () => resolve(analysis) }))
    const waiting = a!.a.call('media.analyze', { operation: 'video.shots', ...clip }).catch((error: unknown) => error)
    await until(() => detector.mock.calls.length === 1)
    await c.call('session.stop', { requestId: rid(), sessionId: a!.sessionId, turnId: a!.turnId })
    finish()
    expect(await waiting).toMatchObject({ code: 'forbidden', reason: 'runtime.turn_inactive' })
    const search = vi.spyOn(host.mediaSearch, 'search')
    await expect(a!.a.call('media.search', { query: 'pier' })).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.turn_inactive' })
    expect(search).not.toHaveBeenCalled()
    expect(notices(a!.sessionId)).toHaveLength(0)
  } finally { c.close(); a!.a.close() }
})

it("takes the label's writer from the connection, protects the author's edit and tells the UI (RFC 0058 2.2)", async () => {
  const { c, host, shot, agents: [a] } = await setup()
  try {
    const before = host.canvas.get({}).nodes
    const { labels: [label] } = await a!.a.call('media.labelShots', { requestId: rid(), assetVersionId: shot, ops: [{ op: 'add', startMs: 0, endMs: 1000, text: 'Gulls' }] })
    expect(label).toMatchObject({ editedBy: 'agent', revision: 1 })
    await until(() => JSON.stringify(c.events).includes('media.labelsChanged'))
    const update = (text: string, expectedRevision: number) => ({ requestId: rid(), assetVersionId: shot, ops: [{ op: 'update', labelId: label.labelId, expectedRevision, text }] })
    // A caller cannot name itself the author
    await expect(a!.a.call('media.labelShots', { ...update('x', 1), actor: 'user' })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await c.call('media.labelShots', update('Terns', 1))).toMatchObject({ labels: [{ editedBy: 'user', revision: 2 }] })
    for (const revision of [1, 2]) await expect(a!.a.call('media.labelShots', update('Gulls', revision))).rejects.toMatchObject({ code: 'forbidden', reason: 'media.label_author_owned' })
    expect(await c.call('media.shotLabels', { assetVersionId: shot })).toMatchObject({ labels: [{ text: 'Terns' }] })
    await expect(a!.a.call('media.shotLabels', { assetVersionId: shot })).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.caller_forbidden' })
    expect(host.canvas.get({}).nodes).toEqual(before)
    await c.call('session.stop', { requestId: rid(), sessionId: a!.sessionId, turnId: a!.turnId })
    await expect(a!.a.call('media.labelShots', { requestId: rid(), assetVersionId: shot, ops: [{ op: 'add', startMs: 1000, endMs: 2000, text: 'Late' }] })).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.turn_inactive' })
  } finally { c.close(); a!.a.close() }
})

it('searches this project only and gives the first-use notice once, to Agents (RFC 0058 2.2)', async () => {
  const { c, shot, clip, agents: [a], notices } = await setup()
  try {
    await c.call('media.labelShots', { requestId: rid(), assetVersionId: shot, ops: [{ op: 'add', startMs: 0, endMs: 1000, text: 'Gulls over the pier' }] })
    const found = { status: 'ready', truncated: false, hits: [{ kind: 'label', assetVersionId: shot, ...clip, snippet: 'Gulls over the pier' }] }
    expect(await c.call('media.search', { query: 'the pier' })).toMatchObject(found)
    expect(notices(a!.sessionId)).toHaveLength(0)
    expect(await a!.a.call('media.search', { query: 'the pier' })).toMatchObject(found)
    await a!.a.call('media.search', { query: 'nothing like it' })
    expect(notices(a!.sessionId)).toHaveLength(1)
    await expect(a!.a.call('media.search', { query: 'the pier', spaceId: 'space_other' })).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.agent_project_forbidden' })
  } finally { c.close(); a!.a.close() }
})
