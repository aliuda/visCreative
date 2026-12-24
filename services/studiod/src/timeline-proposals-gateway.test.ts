// RFC 0058 1.3 through the real gateway: proposal listing, accept validation, review images and Undo Agent edit lineage.
// The picture runner and the source probe are stubbed; everything else (host, flights, sessions, history) is real.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { newId } from '@vis/domain'
import { createMockProvider } from '@vis/generation'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { and, eq, spaceSchema as s, sql } from '@vis/storage'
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

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-timeline-review-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  dispatched = []
  frames.mockReset()
  studiod = await startStudiod({
    dataDir: dir, studiodVersion: '0.0.0-test', runtimes: { codex: fakeRuntime },
    providers: [createMockProvider({ latencyMs: 1 })],
    defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
  })
  spaceId = studiod.spaces.create('Review').spaceId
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
  const pending = new Map<number, (msg: { result?: any; error?: { message: string; data?: { code: string; reason?: string; params?: object } } }) => void>()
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
    const res = await new Promise<{ result?: any; error?: { message: string; data?: { code: string; reason?: string; params?: object } } }>(resolve => {
      pending.set(id, resolve)
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
    if (res.error) throw Object.assign(new Error(res.error.message), { code: res.error.data?.code, reason: res.error.data?.reason, params: res.error.data?.params })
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

/** A UI client, two video sources, an author-created timeline over the first, and one Agent in a live turn */
async function setup() {
  const c = await client({ kind: 'ui', token: readFileSync(studiod.tokenPath, 'utf8') })
  await c.call('events.subscribe', { spaceId })
  const host = studiod.spaces.get(spaceId)!
  const video = async (bytes: string) => {
    const assetVersionId = host.assets.registerVersion(host.db, { staged: await host.assets.stageBytes(Buffer.from(bytes)), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 2000, width: 64, height: 48 }).assetVersionId
    return { assetVersionId, nodeId: host.canvas.apply({ kind: 'user' }, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'v', kind: 'video', content: { assetVersionId } }] }).idMap.v! }
  }
  const shot = await video('shot')
  const other = await video('other')
  const nodeId = host.canvas.apply({ kind: 'user' }, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', content: { timelineFrom: [shot.nodeId] } }] }).idMap.cut!
  const slotId = host.canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.slotId
  const session = await c.call('session.create', { requestId: rid() })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Tighten the cut', refs: [] })
  await until(() => dispatched.some(turn => turn.sessionId === session.sessionId))
  const turn = dispatched.find(turn => turn.sessionId === session.sessionId)!
  const a = await client({ kind: 'agent', token: turn.token })
  const doc = (slot: string) => {
    const row = host.db.select({ current: s.slots.currentRevision }).from(s.slots).where(eq(s.slots.id, slot)).get()!
    return { revision: row.current, doc: host.db.select({ doc: s.slotRevisions.timelineDoc }).from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, slot), eq(s.slotRevisions.revision, row.current))).get()!.doc as any }
  }
  return { c, a, host, nodeId, slotId, sessionId: session.sessionId as string, shot, other, doc }
}

it('filters proposals before the 200-row limit, so an older match is never hidden', async () => {
  const { c, a, host, slotId, sessionId, doc } = await setup()
  try {
    const { revision, doc: current } = doc(slotId)
    const { proposalId } = await a.call('timeline.propose', { requestId: rid(), slotId, baseRevision: revision, summary: 'Older match', doc: current })
    const { sessionId: otherSession } = await c.call('session.create', { requestId: rid() })
    const now = Date.now()
    // 210 newer resolved proposals of another session fill the newest rows of the table
    host.db.insert(s.timelineProposals).values(Array.from({ length: 210 }, (_, i) => ({ id: `timelineProposal_noise_${i}`, slotId, sessionId: otherSession, baseRevision: revision, summary: 'Noise', timelineDoc: current, status: 'rejected' as const, createdAt: now + 1000 + i, resolvedAt: now + 1000 + i, operationId: null }))).run()
    expect((await c.call('timeline.proposal.list', { slotId, open: true })).proposals.map((p: any) => p.id)).toEqual([proposalId])
    expect((await c.call('timeline.proposal.list', { sessionId })).proposals.map((p: any) => p.id)).toEqual([proposalId])
    expect((await c.call('timeline.proposal.list', { slotId })).proposals).toHaveLength(200)
  } finally { c.close(); a.close() }
})

it('refuses review images for a proposal whose timeline was deleted', async () => {
  const { c, a, host, nodeId, slotId, doc } = await setup()
  try {
    const { revision, doc: current } = doc(slotId)
    const { proposalId } = await a.call('timeline.propose', { requestId: rid(), slotId, baseRevision: revision, summary: 'Candidate', doc: current })
    host.canvas.apply({ kind: 'user' }, { requestId: rid(), ops: [{ op: 'node.delete', nodeId }] })
    await expect(c.call('timeline.reviewImages', { proposalId, mode: 'frames', atMs: [0], waitMs: 0 })).rejects.toMatchObject({ code: 'not_found', reason: 'timeline.proposal_not_found' })
    expect(frames).not.toHaveBeenCalled()
  } finally { c.close(); a.close() }
})

it('reports a source that disappeared before accept as proposal_invalid and keeps the proposal pending', async () => {
  const { c, a, host, slotId, other, doc } = await setup()
  try {
    const { revision, doc: current } = doc(slotId)
    // The candidate cuts to the second source, which the live timeline does not use
    const candidate = structuredClone(current)
    const clip = candidate.tracks.flatMap((track: any) => track.clips ?? []).find((clip: any) => clip.source)
    clip.source = { nodeId: other.nodeId, assetVersionId: other.assetVersionId }
    const { proposalId } = await a.call('timeline.propose', { requestId: rid(), slotId, baseRevision: revision, summary: 'Use the other take', doc: candidate })
    // A tombstoned node stays a valid pin, so the source is lost outright: its asset version row is gone
    host.db.run(sql`PRAGMA foreign_keys = OFF`)
    try { host.db.delete(s.assetVersions).where(eq(s.assetVersions.id, other.assetVersionId)).run() }
    finally { host.db.run(sql`PRAGMA foreign_keys = ON`) }
    expect(doc(slotId).revision).toBe(revision)
    await expect(c.call('timeline.proposal.resolve', { requestId: rid(), proposalId, action: 'accept', expectedRevision: revision }))
      .rejects.toMatchObject({ code: 'invalid_params', reason: 'timeline.proposal_invalid', params: { issues: 1 } })
    expect(doc(slotId).revision).toBe(revision)
    expect((await c.call('timeline.proposal.list', { slotId })).proposals).toMatchObject([{ id: proposalId, status: 'pending' }])
  } finally { c.close(); a.close() }
})

it('keeps a rev-1 Agent timeline revertable after the author undoes its removal', async () => {
  const { c, a, shot } = await setup()
  try {
    const created = await a.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'agentCut', kind: 'timeline', content: { timelineFrom: [shot.nodeId] } }] })
    const nodeId = created.idMap.agentCut
    const slotId = (await c.call('canvas.get', { nodeIds: [nodeId] })).nodes[0].slots[0].slotId
    const [edit] = (await c.call('timeline.agentEdits', { slotId })).edits
    expect(edit).toMatchObject({ firstRevision: 1, revert: { status: 'available', removesTimeline: true } })

    expect(await c.call('timeline.revertAgentEdit', { requestId: rid(), slotId, operationId: edit.operationId, expectedRevision: 1 })).toEqual({ removedNodeId: nodeId })
    await expect(c.call('timeline.revertAgentEdit', { requestId: rid(), slotId, operationId: edit.operationId, expectedRevision: 1 })).rejects.toMatchObject({ code: 'not_found', reason: 'canvas.slot_not_found' })

    // The author's Ctrl+Z restores the node; the row comes back with its original availability
    expect(await c.call('canvas.undo', { requestId: rid() })).toMatchObject({ description: expect.stringContaining('Undo Agent edit') })
    expect((await c.call('canvas.get', { nodeIds: [nodeId] })).nodes).toHaveLength(1)
    expect((await c.call('timeline.agentEdits', { slotId })).edits).toMatchObject([{ operationId: edit.operationId, revert: { status: 'available', removesTimeline: true } }])
    expect(await c.call('timeline.revertAgentEdit', { requestId: rid(), slotId, operationId: edit.operationId, expectedRevision: 1 })).toEqual({ removedNodeId: nodeId })
  } finally { c.close(); a.close() }
})

it('hides the card of one Agent edit for the author only, without touching the edit', async () => {
  const { c, a, shot } = await setup()
  try {
    const created = await a.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'agentCut', kind: 'timeline', content: { timelineFrom: [shot.nodeId] } }] })
    const slotId = (await c.call('canvas.get', { nodeIds: [created.idMap.agentCut] })).nodes[0].slots[0].slotId
    const [edit] = (await c.call('timeline.agentEdits', { slotId })).edits
    expect(edit.hidden).toBeUndefined()
    const target = { slotId, operationId: edit.operationId }
    await expect(a.call('timeline.hideAgentEdit', target)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(c.call('timeline.hideAgentEdit', { slotId, operationId: 'missing' })).rejects.toMatchObject({ code: 'not_found' })
    expect(await c.call('timeline.hideAgentEdit', target)).toEqual({ ok: true })
    expect(await c.call('timeline.hideAgentEdit', target)).toEqual({ ok: true })
    // Still listed with the same undo, so the editor's Review panel keeps offering it
    expect((await c.call('timeline.agentEdits', { slotId })).edits).toEqual([{ ...edit, hidden: true }])
  } finally { c.close(); a.close() }
})

it('still treats other author changes after a restored revert as changes', async () => {
  const { c, a, shot } = await setup()
  try {
    const created = await a.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'agentCut', kind: 'timeline', content: { timelineFrom: [shot.nodeId] } }] })
    const nodeId = created.idMap.agentCut
    const slotId = (await c.call('canvas.get', { nodeIds: [nodeId] })).nodes[0].slots[0].slotId
    const [edit] = (await c.call('timeline.agentEdits', { slotId })).edits
    await c.call('timeline.revertAgentEdit', { requestId: rid(), slotId, operationId: edit.operationId, expectedRevision: 1 })
    await c.call('canvas.undo', { requestId: rid() })
    await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.layout', nodeId, x: 400, y: 300 }] })
    expect((await c.call('timeline.agentEdits', { slotId })).edits).toMatchObject([{ operationId: edit.operationId, revert: { status: 'unavailable', reason: 'changed_since' } }])
  } finally { c.close(); a.close() }
})

it('cancels a review render when the UI connection closes', async () => {
  const { c, a, slotId } = await setup()
  try {
    const signals: AbortSignal[] = []
    frames.mockImplementation(async run => {
      signals.push(run.signal)
      return await new Promise((_, reject) => run.signal.addEventListener('abort', () => reject(run.signal.reason), { once: true }))
    })
    expect(await c.call('timeline.reviewImages', { slotId, revision: 1, mode: 'frames', atMs: [0], waitMs: 0 })).toMatchObject({ status: 'pending' })
    await until(() => signals.length === 1)
    expect(signals[0]!.aborted).toBe(false)
    c.close()
    await until(() => signals[0]!.aborted)
    expect(signals[0]!.reason).toMatchObject({ details: { reason: 'media.cancelled' } })
  } finally { c.close(); a.close() }
})

it('lets an Agent read and cite the author\'s review notes but never write one (RFC 0058 2.6)', async () => {
  const { c, a, host, slotId, sessionId, doc } = await setup()
  const notices = () => host.db.select().from(s.transcriptEntries).where(and(eq(s.transcriptEntries.sessionId, sessionId), eq(s.transcriptEntries.kind, 'notice'))).all()
  try {
    const { thread } = await c.call('timeline.comment.create', { requestId: rid(), slotId, timeMs: 700, body: 'Hold this longer' })
    // The author's own reads never add the notice
    expect((await c.call('timeline.comment.list', { slotId })).threads).toEqual([thread])
    expect(notices()).toHaveLength(0)
    expect(await a.call('timeline.comment.list', { slotId })).toMatchObject({ status: 'ready', revision: doc(slotId).revision, threads: [thread] })
    await a.call('timeline.comment.list', { slotId })
    expect(notices()).toHaveLength(1)

    const { threadId } = thread
    for (const [method, params] of [
      ['timeline.comment.create', { slotId, timeMs: 0, body: 'x' }], ['timeline.comment.edit', { threadId, expectedRevision: 1, body: 'x' }],
      ['timeline.comment.setResolved', { threadId, expectedRevision: 1, resolved: true }], ['timeline.comment.delete', { threadId, expectedRevision: 1 }],
    ] as const) await expect(a.call(method, { requestId: rid(), ...params }), method).rejects.toMatchObject({ code: 'forbidden', reason: 'runtime.caller_forbidden' })

    const { revision, doc: current } = doc(slotId)
    const propose = (commentThreadIds?: string[]) => a.call('timeline.propose', { requestId: rid(), slotId, baseRevision: revision, summary: 'Held the shot', doc: current, ...(commentThreadIds ? { commentThreadIds } : {}) })
    await expect(propose(['missing'])).rejects.toMatchObject({ code: 'not_found', reason: 'timeline.comment_not_found', params: { threadId: 'missing' } })
    expect((await c.call('timeline.proposal.list', { slotId })).proposals).toEqual([])
    const { proposalId } = await propose([threadId])
    expect((await c.call('timeline.proposal.list', { slotId, open: true })).proposals).toMatchObject([{ id: proposalId, commentThreadIds: [threadId] }])

    // The author deletes the note: the proposal still reads, still names it, and can still be accepted
    await c.call('timeline.comment.delete', { requestId: rid(), threadId, expectedRevision: 1 })
    expect((await c.call('timeline.proposal.get', { proposalId })).proposal.commentThreadIds).toEqual([threadId])
    expect((await c.call('timeline.proposal.resolve', { requestId: rid(), proposalId, action: 'accept', expectedRevision: revision })).proposal).toMatchObject({ status: 'accepted', commentThreadIds: [threadId] })
  } finally { c.close(); a.close() }
})
