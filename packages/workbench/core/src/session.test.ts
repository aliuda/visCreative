import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SkillView } from '@vis/protocol'
import { and, currentSeq, eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { type AgentRuntimePort, type CompactInput, DispatchError, type DispatchInput } from './runtime-port'
import { createSessionService, type SessionService } from './session-service'

let db: SpaceDb
let clock: number
let sessions: SessionService
let runtime: ReturnType<typeof fakeRuntime>

/** Controllable fake runtime: records deliveries and can fail the next readiness or delivery attempt */
function fakeRuntime() {
  const dispatched: DispatchInput[] = []
  const interrupts: { sessionId: string; turnId: string }[] = []
  let readyError: Error | undefined
  let dispatchError: Error | undefined
  let dispatchGate: Promise<void> | undefined
  const port: AgentRuntimePort = {
    async ensureReady() {
      if (readyError) { const e = readyError; readyError = undefined; throw e }
    },
    async dispatchTurn(input) {
      if (dispatchError) { const e = dispatchError; dispatchError = undefined; throw e }
      dispatched.push(input)
      if (dispatchGate) { const gate = dispatchGate; dispatchGate = undefined; await gate }
    },
    async terminateTurn() {},
    async interruptTurn(input) { interrupts.push(input) },
  }
  return {
    port, dispatched, interrupts,
    failReady(e: Error) { readyError = e },
    failDispatch(e: Error) { dispatchError = e },
    /** Hold the next delivery in its startup handshake until the returned function is called */
    holdDispatch() { let release!: () => void; dispatchGate = new Promise(resolve => { release = resolve }); return release },
  }
}

beforeEach(() => {
  db = openSpaceDb(':memory:')
  clock = 1_800_000_000_000
  runtime = fakeRuntime()
  sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock })
  db.insert(s.operations).values({ id: 'op_seed', actorKind: 'user', createdAt: clock }).run()
})

let reqSeq = 0
const req = () => `req_${++reqSeq}`

function newSession() {
  const { sessionId } = sessions.create({ requestId: req(), title: '分镜创作' })
  sessions.resetTitle({ requestId: req(), sessionId })
  return sessionId
}

async function send(sessionId: string, text: string, refs: Parameters<SessionService['sendMessage']>[0]['refs'] = []) {
  const r = sessions.sendMessage({ requestId: req(), sessionId, text, refs })
  await sessions.idle()
  return r
}

function seedTextSlot(id: string, ...bodies: string[]) {
  db.insert(s.nodes).values({ id: `node_${id}`, kind: 'text', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: clock }).run()
  db.insert(s.slots).values({ id: `slot_${id}`, nodeId: `node_${id}`, slotKey: 'main', contentType: 'text' }).run()
  for (const body of bodies) revise(`slot_${id}`, body)
  return { nodeId: `node_${id}`, slotId: `slot_${id}` }
}

function revise(slotId: string, body: string) {
  const slot = db.select().from(s.slots).where(eq(s.slots.id, slotId)).get()!
  db.insert(s.slotRevisions).values({ slotId, revision: slot.currentRevision + 1, textBody: body, operationId: 'op_seed', createdAt: clock }).run()
  db.update(s.slots).set({ currentRevision: slot.currentRevision + 1 }).where(eq(s.slots.id, slotId)).run()
}

const message = (id: string) => db.select().from(s.messages).where(eq(s.messages.id, id)).get()!
const turnOf = (messageId: string) => db.select().from(s.turns).where(eq(s.turns.messageId, messageId)).get()
const session = (id: string) => db.select().from(s.sessions).where(eq(s.sessions.id, id)).get()!
const snapshotOf = (snapshotId: string) => db.select().from(s.snapshotItems).where(eq(s.snapshotItems.snapshotId, snapshotId)).all()
const notices = (sessionId: string) =>
  db.select().from(s.transcriptEntries).where(and(eq(s.transcriptEntries.sessionId, sessionId), eq(s.transcriptEntries.kind, 'notice'))).all()
    .map(n => (n.payload as { code: string }).code)

function endTurn(sessionId: string, messageId: string, status: 'completed' | 'failed' | 'interrupted' = 'completed') {
  sessions.handleAgentEvent({ type: 'turn_ended', sessionId, turnId: turnOf(messageId)!.id, status })
}

describe('Session work-item association', () => {
  it('Create a root work item and session without a canvas frame; retries acquire a slot only once', () => {
    const acquired: string[] = []
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock,
      acquireWorkSlot: id => { acquired.push(id); return true },
    })
    const params = { requestId: req(), title: '分镜创作', agentKind: 'claude' as const }
    const created = sessions.create(params)
    expect(created).toMatchObject({ workItemId: expect.stringMatching(/^work_/) })
    expect(db.select().from(s.workItems).all()).toEqual([expect.objectContaining({
      id: created.workItemId, parentId: null, title: '分镜创作', brief: '', status: 'in_progress',
      agentKind: 'claude', workDir: created.workDir, createdBy: { kind: 'user' },
      revision: 1, waitingSlotSince: null, pendingFeedback: false, activationSeq: expect.any(Number),
    })])
    expect(session(created.sessionId)).toMatchObject({ workItemId: created.workItemId })
    expect(sessions.create(params)).toEqual(created)
    expect(acquired).toEqual([created.workItemId])
    expect(db.select().from(s.sessions).all()).toHaveLength(1)
    expect(db.select().from(s.nodes).all()).toHaveLength(0)
  })

  it('Queue when slots are full and retain drafts; dequeue only after activation', async () => {
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock, acquireWorkSlot: () => false })
    const created = sessions.create({ requestId: req() })
    expect(db.select().from(s.workItems).all()).toEqual([expect.objectContaining({
      id: created.workItemId, status: 'todo', waitingSlotSince: expect.any(Number), activationSeq: null,
    })])
    const queued = await send(created.sessionId, '等待空位')
    expect(queued).toMatchObject({ deliveryState: 'draft', queuePosition: 0 })
    expect(runtime.dispatched).toHaveLength(0)
    db.update(s.workItems).set({ status: 'in_progress', waitingSlotSince: null }).where(eq(s.workItems.id, created.workItemId!)).run()
    sessions.notifyWorkActivated(created.sessionId)
    await sessions.idle()
    expect(runtime.dispatched.map(input => input.text)).toEqual(['等待空位'])
  })

  it('Transaction failure releases the slot without leaving work items or idempotency records', () => {
    const acquired: string[] = []
    const released: string[] = []
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock,
      acquireWorkSlot: id => { acquired.push(id); return true }, releaseWorkSlot: id => { released.push(id) },
    })
    db.$client.exec("CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'creation failed'); END")
    const params = { requestId: req() }
    expect(() => sessions.create(params)).toThrow('creation failed')
    expect(released).toEqual(acquired)
    expect(db.select().from(s.workItems).all()).toHaveLength(0)
    expect(db.select().from(s.idempotencyKeys).all()).toHaveLength(0)
    db.$client.exec('DROP TRIGGER reject_session')
    expect(sessions.create(params).workItemId).toBeTruthy()
  })

  it('Each turn returns parent and unarchived child facts from the database', async () => {
    const parent = sessions.create({ requestId: req() })
    const child = sessions.create({ requestId: req() })
    db.update(s.workItems).set({ parentId: parent.workItemId }).where(eq(s.workItems.id, child.workItemId!)).run()
    await send(parent.sessionId, '查看子项')
    expect(runtime.dispatched.at(-1)!.workContext).toEqual({ workItemId: parent.workItemId, parentId: null, hasChildren: true })
    await send(child.sessionId, '执行工作')
    expect(runtime.dispatched.at(-1)!.workContext).toEqual({ workItemId: child.workItemId, parentId: parent.workItemId, hasChildren: false })
    sessions.handleAgentEvent({ type: 'turn_ended', sessionId: parent.sessionId, turnId: runtime.dispatched[0]!.turnId, status: 'completed' })
    db.update(s.workItems).set({ archivedAt: clock }).where(eq(s.workItems.id, child.workItemId!)).run()
    await send(parent.sessionId, '重新查看子项')
    expect(runtime.dispatched.at(-1)!.workContext).toEqual({ workItemId: parent.workItemId, parentId: null, hasChildren: false })
  })

  it('Lists and update events return workspace membership from the database', () => {
    const created = sessions.create({ requestId: req() })
    expect(sessions.list({}).sessions[0]).toMatchObject({ workItemId: created.workItemId })
    const before = currentSeq(db)
    sessions.rename({ requestId: req(), sessionId: created.sessionId, title: '创作会话' })
    expect(readEventsAfter(db, before)[0]?.payload).toMatchObject({ workItemId: created.workItemId })
  })
})

describe('Session naming', () => {
  it('Agents can name default and automatic titles; manual names are protected; restoring automatic naming retains the title', () => {
    const sessionId = newSession()
    expect(sessions.list({}).sessions[0]).toMatchObject({ title: '分镜创作', titleSource: 'default' })
    expect(sessions.setTitle(sessionId, { requestId: req(), title: '屋顶海报' })).toEqual({ applied: true, title: '屋顶海报' })
    expect(sessions.setTitle(sessionId, { requestId: req(), title: '屋顶花园海报' })).toEqual({ applied: true, title: '屋顶花园海报' })
    const renamed = sessions.rename({ requestId: req(), sessionId, title: '我的海报' })
    expect(renamed).toMatchObject({ title: '我的海报', titleSource: 'user' })
    const before = currentSeq(db)
    expect(sessions.setTitle(sessionId, { requestId: req(), title: '覆盖标题' })).toEqual({ applied: false, reason: 'user_named', title: '我的海报' })
    expect(currentSeq(db)).toBe(before)
    expect(sessions.resetTitle({ requestId: req(), sessionId })).toMatchObject({ title: '我的海报', titleSource: 'default' })
    expect(sessions.setTitle(sessionId, { requestId: req(), title: '继续创作' })).toEqual({ applied: true, title: '继续创作' })
    expect(session(sessionId)).toMatchObject({ title: '继续创作', titleSource: 'agent' })
    expect(readEventsAfter(db, before).map(e => e.payload)).toEqual([
      expect.objectContaining({ title: '我的海报', titleSource: 'default' }),
      expect.objectContaining({ title: '继续创作', titleSource: 'agent' }),
    ])
  })

  it('All three naming requests are idempotent; reusing requestId across methods or Agent sessions conflicts', () => {
    const sessionId = newSession()
    const named = { requestId: req(), title: '第一版' }
    const first = sessions.setTitle(sessionId, named)
    const renamed = { requestId: req(), sessionId, title: '手动标题' }
    const user = sessions.rename(renamed)
    const reset = { requestId: req(), sessionId }
    const automatic = sessions.resetTitle(reset)
    const before = currentSeq(db)
    expect(sessions.setTitle(sessionId, named)).toEqual(first)
    expect(sessions.rename(renamed)).toEqual(user)
    expect(sessions.resetTitle(reset)).toEqual(automatic)
    expect(currentSeq(db)).toBe(before)
    expect(session(sessionId)).toMatchObject({ title: '手动标题', titleSource: 'default' })
    expect(() => sessions.rename({ ...renamed, title: '不同标题' })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    expect(() => sessions.setTitle(sessionId, { ...named, title: '不同标题' })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    expect(() => sessions.resetTitle({ ...reset, sessionId: newSession() })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    expect(() => sessions.rename({ ...renamed, requestId: reset.requestId })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    expect(() => sessions.setTitle(newSession(), named)).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
  })

  it('Duplicate titles do not update sessions or emit events; manual naming with the same title still enables protection', () => {
    const sessionId = newSession()
    const before = currentSeq(db)
    sessions.setTitle(sessionId, { requestId: req(), title: '分镜创作' })
    expect(currentSeq(db)).toBe(before)
    expect(session(sessionId).titleSource).toBe('default')
    sessions.rename({ requestId: req(), sessionId, title: '分镜创作' })
    expect(currentSeq(db)).toBe(before + 1)
    expect(session(sessionId).titleSource).toBe('user')
    sessions.rename({ requestId: req(), sessionId, title: '分镜创作' })
    expect(currentSeq(db)).toBe(before + 1)
  })

  it('Missing sessions return not_found', () => {
    expect(() => sessions.rename({ requestId: req(), sessionId: 'missing', title: '标题' })).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(() => sessions.resetTitle({ requestId: req(), sessionId: 'missing' })).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(() => sessions.setTitle('missing', { requestId: req(), title: '标题' })).toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it('Read the current title and source at delivery; renaming while queued reaches the next turn', async () => {
    const sessionId = newSession()
    const first = await send(sessionId, '第一轮')
    await send(sessionId, '第二轮')
    sessions.rename({ requestId: req(), sessionId, title: '用户任务名' })
    endTurn(sessionId, first.messageId)
    await sessions.idle()
    expect(runtime.dispatched.map(({ sessionTitle, titleSource }) => ({ sessionTitle, titleSource }))).toEqual([
      { sessionTitle: '分镜创作', titleSource: 'default' },
      { sessionTitle: '用户任务名', titleSource: 'user' },
    ])
  })
})

describe('Sending and queuing', () => {
  it('Idle sessions start immediately: fix snapshot -> deliver -> delivered', async () => {
    const sid = newSession()
    const ref = seedTextSlot('a', '设定 v1')
    const r = await send(sid, '把旁白写得更紧凑', [{ nodeId: ref.nodeId, versionPolicy: 'latest-at-execution' }])
    expect(r.deliveryState).toBe('submitted')
    expect(message(r.messageId).deliveryState).toBe('delivered')

    const turn = turnOf(r.messageId)!
    expect(turn).toMatchObject({ status: 'running', inputSnapshotId: expect.any(String), startedAt: expect.any(Number) })
    expect(runtime.dispatched).toEqual([
      { agentConfig: { model: null, effort: null, serviceTier: null }, sessionId: sid, sessionTitle: '分镜创作', titleSource: 'default', turnId: turn.id, text: '把旁白写得更紧凑', inputSnapshotId: turn.inputSnapshotId, refs: [{ nodeId: ref.nodeId, slotId: ref.slotId, revision: 1 }], resumeId: null, workContext: { workItemId: sessions.list({}).sessions.find(session => session.sessionId === sid)!.workItemId, parentId: null, hasChildren: false } },
    ])
    expect(sessions.getTranscript({ sessionId: sid }).items).toEqual([expect.objectContaining({ kind: 'user', payload: expect.objectContaining({ text: '把旁白写得更紧凑' }) })])
  })

  it('The summary reports when the active turn began and clears it when the turn ends', async () => {
    const sid = newSession()
    const summary = () => sessions.list({}).sessions.find(entry => entry.sessionId === sid)!
    expect(summary().activeTurnStartedAt).toBeNull()
    const first = await send(sid, 'A')
    const startedAt = message(first.messageId).submittedAt
    expect(startedAt).toEqual(expect.any(Number))
    expect(summary()).toMatchObject({ activeTurnId: turnOf(first.messageId)!.id, activeTurnStartedAt: startedAt })
    // A message queued during the turn does not move its start.
    await send(sid, 'B')
    expect(summary().activeTurnStartedAt).toBe(startedAt)
    endTurn(sid, first.messageId)
    await sessions.idle()
    expect(summary().activeTurnStartedAt).toBeGreaterThan(startedAt!)
  })

  it('Retrying the same requestId sends no second message', async () => {
    const sid = newSession()
    const params = { requestId: 'req_dup', sessionId: sid, text: 'hi', refs: [] }
    const a = sessions.sendMessage(params)
    const b = sessions.sendMessage(params)
    await sessions.idle()
    expect(b).toEqual(a)
    expect(db.select().from(s.messages).all()).toHaveLength(1)
    expect(runtime.dispatched).toHaveLength(1)
  })

  it('Queue while the Agent works and dequeue in order after the current turn ends', async () => {
    const sid = newSession()
    const a = await send(sid, 'A')
    const b = await send(sid, 'B')
    const c = await send(sid, 'C')
    expect(b).toMatchObject({ deliveryState: 'draft', queuePosition: 0 })
    expect(c).toMatchObject({ deliveryState: 'draft', queuePosition: 1 })
    expect(runtime.dispatched.map(d => d.text)).toEqual(['A'])

    endTurn(sid, a.messageId)
    await sessions.idle()
    expect(runtime.dispatched.map(d => d.text)).toEqual(['A', 'B'])
    endTurn(sid, b.messageId)
    await sessions.idle()
    expect(runtime.dispatched.map(d => d.text)).toEqual(['A', 'B', 'C'])
  })

  it('Follow the latest version while queued and fix it at execution start; later edits do not affect this turn', async () => {
    const sid = newSession()
    const ref = seedTextSlot('a', 'v1')
    const a = await send(sid, 'A')
    const b = await send(sid, 'B', [{ nodeId: ref.nodeId, versionPolicy: 'latest-at-execution' }])

    revise(ref.slotId, 'v2') // Edit while waiting
    endTurn(sid, a.messageId)
    await sessions.idle()
    revise(ref.slotId, 'v3') // Continue editing during execution

    const snap = turnOf(b.messageId)!.inputSnapshotId!
    expect(snapshotOf(snap)).toEqual([expect.objectContaining({ slotId: ref.slotId, slotRevision: 2 })])
  })

  it('pinned references fix the specified revision; empty slots are targets only and do not enter the snapshot', async () => {
    const sid = newSession()
    const pinned = seedTextSlot('p', 'v1', 'v2', 'v3')
    const empty = seedTextSlot('e')
    const r = await send(sid, 'x', [
      { nodeId: pinned.nodeId, versionPolicy: 'pinned', pinnedRevision: 2 },
      { nodeId: empty.nodeId, versionPolicy: 'latest-at-execution' },
    ])
    expect(runtime.dispatched[0]!.refs).toEqual([
      { nodeId: pinned.nodeId, slotId: pinned.slotId, revision: 2 },
      { nodeId: empty.nodeId, slotId: empty.slotId, revision: null },
    ])
    expect(snapshotOf(turnOf(r.messageId)!.inputSnapshotId!)).toEqual([expect.objectContaining({ slotId: pinned.slotId, slotRevision: 2 })])
  })
})

describe('Failures before and after delivery', () => {
  it('A referenced node deleted while queued prevents delivery and silent asset replacement, notifies the user, and pauses the queue', async () => {
    const sid = newSession()
    const ref = seedTextSlot('a', 'v1')
    const a = await send(sid, 'A')
    const b = await send(sid, 'B', [{ nodeId: ref.nodeId, versionPolicy: 'latest-at-execution' }])
    db.update(s.nodes).set({ deletedAt: clock }).where(eq(s.nodes.id, ref.nodeId)).run()

    endTurn(sid, a.messageId)
    await sessions.idle()
    expect(message(b.messageId).deliveryState).toBe('rejected')
    expect(turnOf(b.messageId)!.status).toBe('failed')
    expect(session(sid).queuePaused).toBe(true)
    expect(notices(sid)).toEqual(['ref_unresolvable'])
    expect(sessions.getTranscript({ sessionId: sid }).items.find(item => item.kind === 'notice')?.payload).toMatchObject({
      code: 'ref_unresolvable', reason: 'session.ref_unresolvable',
      params: { detail: `Referenced node ${ref.nodeId} has been deleted or does not exist` },
      cause: { code: 'not_found', data: { reason: 'session.ref_node_not_found', params: { nodeId: ref.nodeId } } },
    })
    expect(runtime.dispatched).toHaveLength(1)
  })

  it('Agent startup failure marks the message rejected and pauses the queue; resuming processes later drafts', async () => {
    const sid = newSession()
    runtime.failReady(new Error('Cannot find the claude executable'))
    const a = await send(sid, 'A')
    expect(message(a.messageId).deliveryState).toBe('rejected')
    expect(notices(sid)).toEqual(['agent_start_failed'])

    const b = await send(sid, 'B')
    expect(b.deliveryState).toBe('draft')
    sessions.resumeQueue({ requestId: req(), sessionId: sid })
    await sessions.idle()
    expect(runtime.dispatched.map(d => d.text)).toEqual(['B'])
  })

  it('Unknown delivery results are marked unknown without automatic resend; user retry creates a new message and withdraws the original', async () => {
    const sid = newSession()
    runtime.failDispatch(new DispatchError('unknown', 'Delivery timed out'))
    const a = await send(sid, '生成五秒视频')
    expect(message(a.messageId).deliveryState).toBe('unknown')
    expect(turnOf(a.messageId)!.status).toBe('interrupted')
    expect(session(sid).queuePaused).toBe(true)
    expect(runtime.dispatched).toHaveLength(0)

    const retry = sessions.retryMessage({ requestId: req(), messageId: a.messageId })
    await sessions.idle()
    expect(retry).toMatchObject({ withdrawnMessageId: a.messageId, deliveryState: 'submitted' })
    expect(retry.messageId).not.toBe(a.messageId)
    expect(message(a.messageId).deliveryState).toBe('withdrawn')
    expect(message(retry.messageId).deliveryState).toBe('delivered')
    expect(runtime.dispatched.map(d => d.text)).toEqual(['生成五秒视频'])
  })

  it('Only unacknowledged or rejected messages can be retried', async () => {
    const sid = newSession()
    const a = await send(sid, 'A')
    expect(() => sessions.retryMessage({ requestId: req(), messageId: a.messageId })).toThrow(expect.objectContaining({ code: 'busy' }))
  })
})

describe('Stopping and waiting', () => {
  it('After closure, turn completion does not start the next draft; new delivery and resume requests are rejected', async () => {
    const sid = newSession()
    const first = await send(sid, 'A')
    const queued = await send(sid, 'B')
    sessions.dispose()
    endTurn(sid, first.messageId, 'interrupted')
    await sessions.idle()
    expect(runtime.dispatched.map(d => d.text)).toEqual(['A'])
    expect(message(queued.messageId).deliveryState).toBe('draft')
    expect(turnOf(queued.messageId)).toBeUndefined()
    expect(() => sessions.sendMessage({ requestId: req(), sessionId: sid, text: 'C', refs: [] })).toThrow(expect.objectContaining({ code: 'unavailable' }))
    expect(() => sessions.resumeQueue({ requestId: req(), sessionId: sid })).toThrow(expect.objectContaining({ code: 'unavailable' }))
    expect(() => sessions.retryMessage({ requestId: req(), messageId: first.messageId })).toThrow(expect.objectContaining({ code: 'unavailable' }))
  })

  it('Dequeue tasks queued but not yet executed at closure remain drafts', async () => {
    const sid = newSession()
    const queued = sessions.sendMessage({ requestId: req(), sessionId: sid, text: 'A', refs: [] })
    sessions.dispose()
    await sessions.idle()
    expect(runtime.dispatched).toEqual([])
    expect(message(queued.messageId).deliveryState).toBe('draft')
    expect(turnOf(queued.messageId)).toBeUndefined()
  })

  it('Closing while waiting for Agent readiness prevents turn delivery after execution resumes', async () => {
    let ready!: () => void
    let resume!: () => void
    const entered = new Promise<void>(resolve => { ready = resolve })
    const blocked = new Promise<void>(resolve => { resume = resolve })
    runtime.port.ensureReady = async () => { ready(); await blocked }
    const sid = newSession()
    sessions.sendMessage({ requestId: req(), sessionId: sid, text: 'A', refs: [] })
    await entered
    sessions.dispose()
    resume()
    await sessions.idle()
    expect(runtime.dispatched).toEqual([])
  })

  it('Stop verifies the turn, pauses the queue, and retains drafts; completion does not auto-dequeue, but resuming continues', async () => {
    const sid = newSession()
    const a = await send(sid, 'A')
    await send(sid, 'B')
    const turnId = turnOf(a.messageId)!.id

    expect(sessions.isTurnStopping(turnId)).toBe(false)
    await expect(sessions.stop({ requestId: req(), sessionId: sid, turnId: 'turn_stale' })).rejects.toMatchObject({ code: 'busy' })
    const stopping = sessions.stop({ requestId: req(), sessionId: sid, turnId })
    expect(sessions.isTurnStopping(turnId)).toBe(true)
    await stopping
    expect(sessions.isTurnStopping(turnId)).toBe(true)
    expect(runtime.interrupts).toEqual([{ sessionId: sid, turnId }])
    expect(session(sid).queuePaused).toBe(true)

    endTurn(sid, a.messageId, 'interrupted')
    expect(sessions.isTurnStopping(turnId)).toBe(false)
    await sessions.idle()
    expect(runtime.dispatched.map(d => d.text)).toEqual(['A'])

    sessions.resumeQueue({ requestId: req(), sessionId: sid })
    await sessions.idle()
    expect(runtime.dispatched.map(d => d.text)).toEqual(['A', 'B'])
  })

  it('Clearing the queue withdraws only queued user messages, retains work reports, is idempotent by requestId, and updates queue counts', async () => {
    const sid = newSession()
    const a = await send(sid, 'A')
    const b = await send(sid, 'B')
    const c = await send(sid, 'C')
    const summary = () => sessions.list({}).sessions.find(x => x.sessionId === sid)!
    expect(summary().queuedMessageCount).toBe(2)
    await sessions.stop({ requestId: req(), sessionId: sid, turnId: turnOf(a.messageId)!.id })
    endTurn(sid, a.messageId, 'interrupted')
    await sessions.idle()
    // Simulate a work-item report batch waiting in the queue
    db.update(s.messages).set({ workDeliveryId: 'delivery_x' }).where(eq(s.messages.id, c.messageId)).run()

    const before = currentSeq(db)
    const requestId = req()
    const cleared = sessions.clearQueue({ requestId, sessionId: sid })
    expect(cleared).toEqual({ withdrawnMessageIds: [b.messageId] })
    expect(sessions.clearQueue({ requestId, sessionId: sid })).toEqual(cleared)
    const state = (id: string) => db.select().from(s.messages).where(eq(s.messages.id, id)).get()!.deliveryState
    expect(state(b.messageId)).toBe('withdrawn')
    expect(state(c.messageId)).toBe('draft')
    expect(summary()).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    const updates = readEventsAfter(db, before).filter(e => e.type === 'session.updated')
    expect(updates.at(-1)?.payload).toMatchObject({ queuedMessageCount: 1 })
  })

  it('Stopping during delivery handshake resends interruption after runtime acceptance so it is not lost', async () => {
    const sid = newSession()
    const release = runtime.holdDispatch()
    const a = sessions.sendMessage({ requestId: req(), sessionId: sid, text: 'A', refs: [] })
    await expect.poll(() => runtime.dispatched.length).toBe(1)
    const turnId = turnOf(a.messageId)!.id
    await sessions.stop({ requestId: req(), sessionId: sid, turnId })
    expect(runtime.interrupts).toEqual([{ sessionId: sid, turnId }])
    release()
    await sessions.idle()
    expect(runtime.interrupts).toEqual([{ sessionId: sid, turnId }, { sessionId: sid, turnId }])
    endTurn(sid, a.messageId, 'interrupted')
    expect(sessions.list({}).sessions[0]!.activeTurnId).toBeNull()
  })

  it('Do not dequeue while the Agent waits for a user answer', async () => {
    const sid = newSession()
    const a = await send(sid, 'A')
    await send(sid, 'B')
    const turnId = turnOf(a.messageId)!.id
    sessions.handleAgentEvent({ type: 'turn_waiting', sessionId: sid, turnId, waiting: true })
    expect(turnOf(a.messageId)!.status).toBe('waiting_user')
    await sessions.idle()
    expect(runtime.dispatched).toHaveLength(1)
    expect(sessions.list({}).sessions[0]!.activeTurnId).toBe(turnId)
  })
})

describe('Transcript', () => {
  it('Higher revisions replace lower ones and late older revisions are discarded; order follows first creation', async () => {
    const sid = newSession()
    const a = await send(sid, 'A')
    const turnId = turnOf(a.messageId)!.id
    const item = (itemId: string, revision: number, text: string) =>
      sessions.handleAgentEvent({ type: 'item', sessionId: sid, turnId, itemId, revision, kind: 'assistant_text', payload: { text } })
    item('itm_1', 1, '正在')
    item('itm_2', 1, '工具调用')
    item('itm_1', 3, '正在构思四个镜头')
    item('itm_1', 2, '正在构思') // Late arrival

    const items = sessions.getTranscript({ sessionId: sid }).items
    expect(items.map(i => [i.itemId, i.revision, (i.payload as { text?: string }).text])).toEqual([
      [expect.stringMatching(/^user_/), 1, 'A'],
      ['itm_1', 3, '正在构思四个镜头'],
      ['itm_2', 1, '工具调用'],
    ])
  })

  it('records a call made through vis_call as the tool behind it (RFC 0066)', async () => {
    const sid = newSession()
    const a = await send(sid, 'A')
    const turnId = turnOf(a.messageId)!.id
    const item = (itemId: string, kind: 'tool_call' | 'tool_result', payload: unknown) =>
      sessions.handleAgentEvent({ type: 'item', sessionId: sid, turnId, itemId, revision: 1, kind, payload })
    const params = { requestId: 'r1', proposals: [] }
    item('call', 'tool_call', { toolUseId: 'u1', name: 'vis.vis_call', input: { method: 'memory.propose', params } })
    // Only calls are rewritten
    item('result', 'tool_result', { toolUseId: 'u1', name: 'vis.vis_call', text: '{}' })

    const items = sessions.getTranscript({ sessionId: sid }).items
    expect(items.find(i => i.itemId === 'call')!.payload).toEqual({ toolUseId: 'u1', name: 'vis.memory_propose', input: params, via: 'vis_call' })
    expect(items.find(i => i.itemId === 'result')!.payload).toEqual({ toolUseId: 'u1', name: 'vis.vis_call', text: '{}' })
  })

  it('Paginated reads', async () => {
    const sid = newSession()
    for (const t of ['1', '2', '3']) await send(sid, t)
    const last2 = sessions.getTranscript({ sessionId: sid, limit: 2 })
    expect(last2).toMatchObject({ hasMore: true })
    expect(last2.items.map(i => (i.payload as { text: string }).text)).toEqual(['2', '3'])
    const rest = sessions.getTranscript({ sessionId: sid, beforeSeq: last2.items[0]!.createdSeq, limit: 2 })
    expect(rest).toMatchObject({ hasMore: false })
    expect(rest.items.map(i => (i.payload as { text: string }).text)).toEqual(['1'])
  })

  it('Insert a notice on context compaction; record resume id and anchor', async () => {
    const sid = newSession()
    sessions.handleAgentEvent({ type: 'context_compacted', sessionId: sid })
    sessions.handleAgentEvent({ type: 'resume_id', sessionId: sid, resumeId: 'claude-session-1' })
    sessions.handleAgentEvent({ type: 'leaf', sessionId: sid, leafUuid: 'uuid-9' })
    expect(notices(sid)).toEqual(['context_compacted'])
    expect(session(sid)).toMatchObject({ agentResumeId: 'claude-session-1', providerLeafUuid: 'uuid-9' })

    await send(sid, 'A')
    expect(runtime.dispatched[0]!.resumeId).toBe('claude-session-1')
  })
})

describe('Crash recovery', () => {
  it('After restart, interrupt active turns, mark unacknowledged messages unknown, pause the queue, and never resend automatically', async () => {
    const sid = newSession()
    db.insert(s.agentInstances).values({ id: 'ain_1', sessionId: sid, status: 'ready', tokenHash: 'h', startedAt: clock }).run()
    const a = await send(sid, 'A')
    // Simulate B submitted but not yet confirmed delivered at the time of the crash
    const b = await send(sid, 'B')
    db.update(s.messages).set({ deliveryState: 'submitted' }).where(eq(s.messages.id, b.messageId)).run()

    const restarted = createSessionService({ db, runtime: runtime.port, now: () => ++clock })
    restarted.recover()
    expect(turnOf(a.messageId)!.status).toBe('interrupted')
    expect(message(a.messageId).deliveryState).toBe('delivered')
    expect(message(b.messageId).deliveryState).toBe('unknown')
    expect(session(sid).queuePaused).toBe(true)
    expect(db.select().from(s.agentInstances).get()).toMatchObject({ status: 'exited', exitReason: 'studiod_restart' })
    expect(notices(sid)).toEqual(['runtime_restarted'])
    expect(runtime.dispatched).toHaveLength(1)
  })
})

describe('Session model and reasoning effort', () => {
  function options() {
    runtime.port.agentOptions = async () => [
      { id: 'default-model', label: '默认模型', isDefault: true, efforts: [{ id: 'high', label: '高' }], defaultEffort: 'high', serviceTiers: [{ id: 'priority', label: 'Fast' }] },
      { id: 'fast', label: '快', isDefault: false, efforts: [], defaultEffort: null, serviceTiers: [] },
    ]
  }

  it('Validate the model, selected model effort, and default model effort; persist and broadcast', async () => {
    options()
    const sid = newSession()
    expect(sessions.list({}).sessions[0]!.agentConfig).toEqual({ model: null, effort: null, serviceTier: null })
    expect((await sessions.agentOptions({ sessionId: sid })).models).toHaveLength(2)
    for (const config of [{ model: 'missing', effort: null, serviceTier: null }, { model: 'fast', effort: 'high', serviceTier: null }, { model: null, effort: 'max', serviceTier: null }]) {
      await expect(sessions.setAgentConfig({ requestId: req(), sessionId: sid, ...config })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'session.invalid_agent_config', params: {} } })
    }
    const seq = currentSeq(db)
    const updated = await sessions.setAgentConfig({ requestId: req(), sessionId: sid, model: null, effort: 'high', serviceTier: null })
    expect(updated.agentConfig).toEqual({ model: null, effort: 'high', serviceTier: null })
    expect(db.select().from(s.sessions).where(eq(s.sessions.id, sid)).get()!.reasoningEffort).toBe('high')
    expect(readEventsAfter(db, seq).filter(event => event.type === 'session.updated')).toHaveLength(1)
    expect((await sessions.setAgentConfig({ requestId: req(), sessionId: sid, model: 'fast', effort: null, serviceTier: null })).agentConfig).toEqual({ model: 'fast', effort: null, serviceTier: null })
  })

  it('Speed accepts only tiers declared by the selected model or standard speed default, and is passed with the turn', async () => {
    options()
    const sid = newSession()
    // The fast model has no speed tiers; the default model's tier is priority
    for (const config of [{ model: 'fast', serviceTier: 'priority' }, { model: null, serviceTier: 'turbo' }]) {
      await expect(sessions.setAgentConfig({ requestId: req(), sessionId: sid, effort: null, ...config })).rejects.toMatchObject({ code: 'invalid_params', details: { reason: 'session.invalid_agent_config' } })
    }
    expect((await sessions.setAgentConfig({ requestId: req(), sessionId: sid, model: 'fast', effort: null, serviceTier: 'default' })).agentConfig).toEqual({ model: 'fast', effort: null, serviceTier: 'default' })
    const updated = await sessions.setAgentConfig({ requestId: req(), sessionId: sid, model: null, effort: null, serviceTier: 'priority' })
    expect(updated.agentConfig).toEqual({ model: null, effort: null, serviceTier: 'priority' })
    expect(db.select().from(s.sessions).where(eq(s.sessions.id, sid)).get()!.serviceTier).toBe('priority')
    sessions.sendMessage({ requestId: req(), sessionId: sid, text: 'A', refs: [] })
    await sessions.idle()
    expect(runtime.dispatched[0]!.agentConfig).toEqual({ model: null, effort: null, serviceTier: 'priority' })
  })

  it('Idempotent replay does not probe again, still rejects conflicts, and can restore defaults when the Agent is unavailable', async () => {
    options()
    const sid = newSession()
    const params = { requestId: req(), sessionId: sid, model: 'fast', effort: null, serviceTier: null }
    const first = await sessions.setAgentConfig(params)
    const seq = currentSeq(db)
    runtime.port.agentOptions = async () => { throw new Error('Agent is not installed') }
    expect(await sessions.setAgentConfig(params)).toEqual(first)
    expect(currentSeq(db)).toBe(seq)
    await expect(sessions.setAgentConfig({ ...params, model: null })).rejects.toMatchObject({ code: 'idempotency_conflict' })
    await expect(sessions.agentOptions({ sessionId: sid })).rejects.toMatchObject({ code: 'unavailable', message: 'Cannot read the model list: Agent is not installed', details: { reason: 'session.models_unavailable', params: { detail: 'Agent is not installed' } } })
    await expect(sessions.setAgentConfig({ ...params, requestId: req() })).rejects.toMatchObject({ code: 'unavailable' })
    expect((await sessions.setAgentConfig({ requestId: req(), sessionId: sid, model: null, effort: null, serviceTier: null })).agentConfig).toEqual({ model: null, effort: null, serviceTier: null })
  })

  it('Changes during startup affect only the next turn; queued messages read settings when they start', async () => {
    options()
    const sid = newSession()
    let ready!: () => void
    const blocked = new Promise<void>(resolve => { ready = resolve })
    runtime.port.ensureReady = () => blocked
    sessions.sendMessage({ requestId: req(), sessionId: sid, text: 'A', refs: [] })
    await expect.poll(() => sessions.list({}).sessions[0]!.activeTurnId).not.toBeNull()
    await sessions.setAgentConfig({ requestId: req(), sessionId: sid, model: 'fast', effort: null, serviceTier: null })
    sessions.sendMessage({ requestId: req(), sessionId: sid, text: 'B', refs: [] })
    ready()
    await sessions.idle()
    expect(runtime.dispatched[0]!.agentConfig).toEqual({ model: null, effort: null, serviceTier: null })
    sessions.handleAgentEvent({ type: 'turn_ended', sessionId: sid, turnId: runtime.dispatched[0]!.turnId, status: 'completed' })
    await sessions.idle()
    expect(runtime.dispatched[1]!.agentConfig).toEqual({ model: 'fast', effort: null, serviceTier: null })
  })
})

describe('Asset attachments', () => {
  function seedAsset() {
    db.insert(s.blobs).values({ hash: 'a'.repeat(64), byteSize: 1, createdAt: clock }).run()
    db.insert(s.assets).values({ id: 'asset_attachment', kind: 'image', origin: 'import', displayName: '参考.png', createdAt: clock }).run()
    db.insert(s.assetVersions).values({ id: 'av_attachment', assetId: 'asset_attachment', version: 1, blobHash: 'a'.repeat(64), mime: 'image/png', createdAt: clock }).run()
    return { assetVersionId: 'av_attachment' }
  }

  it('Asset metadata and public paths enter user text, original refs stay in the record, and node snapshots remain unchanged', async () => {
    sessions = createSessionService({ db, runtime: runtime.port, assetPath: () => '/project/assets/参考.png', now: () => ++clock })
    const sessionId = newSession()
    const asset = seedAsset()
    const node = { ...seedTextSlot('attachment', '原文'), versionPolicy: 'latest-at-execution' as const }
    await send(sessionId, '参照附件绘制', [asset, node])
    expect(runtime.dispatched[0]!.text).toContain(JSON.stringify({ assetId: 'asset_attachment', assetVersionId: 'av_attachment', kind: 'image', filename: '参考.png', path: '/project/assets/参考.png' }))
    expect(runtime.dispatched[0]!.refs).toEqual([{ nodeId: node.nodeId, slotId: node.slotId, revision: 1 }])
    expect(sessions.getTranscript({ sessionId }).items.find(item => item.kind === 'user')?.payload).toMatchObject({ text: '参照附件绘制', refs: [asset, node] })
  })

  it('Reject assets outside this project before creating a message', () => {
    const sessionId = newSession()
    expect(() => sessions.sendMessage({ requestId: req(), sessionId, text: '附件', refs: [{ assetVersionId: 'av_other_project' }] })).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(db.select().from(s.messages).all()).toHaveLength(0)
  })

  it('Attachment file resolution failure prevents silent delivery', async () => {
    sessions = createSessionService({ db, runtime: runtime.port, assetPath: () => { throw new Error('Attachment file is missing') }, now: () => ++clock })
    const sessionId = newSession()
    const result = await send(sessionId, '附件', [seedAsset()])
    expect(runtime.dispatched).toHaveLength(0)
    expect(message(result.messageId).deliveryState).toBe('rejected')
    expect(notices(sessionId)).toContain('ref_unresolvable')
  })
})

it('reads persisted delivery states on transcript reload, including retained and withdrawn drafts', async () => {
  const sessionId = newSession()
  await send(sessionId, 'Running message')
  const queued = await send(sessionId, 'Retained draft')
  const read = () => sessions.getTranscript({ sessionId }).items.find(item => (item.payload as { messageId?: string }).messageId === queued.messageId)?.payload
  expect(read()).toMatchObject({ text: 'Retained draft', deliveryState: 'draft' })
  sessions.clearQueue({ requestId: req(), sessionId })
  expect(read()).toMatchObject({ text: 'Retained draft', deliveryState: 'withdrawn' })
  expect(sessions.getTranscript({ sessionId }).items.find(item => (item.payload as { text?: string }).text === 'Running message')?.payload).toMatchObject({ deliveryState: 'delivered' })
})

describe('Send now', () => {
  it('moves the selected message next, keeps other drafts in order, and retries never interrupt or deliver twice', async () => {
    const sessionId = newSession()
    const running = await send(sessionId, 'Current turn')
    const first = await send(sessionId, 'First queued')
    const selected = await send(sessionId, 'Send this next')
    const last = await send(sessionId, 'Last queued')
    const params = { requestId: req(), sessionId, messageId: selected.messageId }
    expect(await sessions.sendNow(params)).toEqual({ accepted: true })
    expect(runtime.interrupts).toEqual([{ sessionId, turnId: turnOf(running.messageId)!.id }])
    expect(session(sessionId).queuePaused).toBe(false)
    endTurn(sessionId, running.messageId, 'interrupted')
    await sessions.idle()
    expect(runtime.dispatched.map(input => input.text)).toEqual(['Current turn', 'Send this next'])
    const before = currentSeq(db)
    expect(await sessions.sendNow(params)).toEqual({ accepted: true })
    await sessions.idle()
    expect(currentSeq(db)).toBe(before)
    expect(runtime.interrupts).toHaveLength(1)
    endTurn(sessionId, selected.messageId)
    await sessions.idle()
    expect(runtime.dispatched.at(-1)!.text).toBe('First queued')
    endTurn(sessionId, first.messageId)
    await sessions.idle()
    expect(runtime.dispatched.map(input => input.text)).toEqual(['Current turn', 'Send this next', 'First queued', 'Last queued'])
    expect(message(last.messageId).deliveryState).toBe('delivered')
  })

  it('concurrent request retries share cancellation, and do not dispatch until cancellation finishes', async () => {
    let release!: () => void
    let stops = 0
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock, onStop: () => { stops++; return new Promise<void>(resolve => { release = resolve }) } })
    const sessionId = newSession()
    const running = await send(sessionId, 'Running')
    const selected = await send(sessionId, 'Next')
    const params = { requestId: req(), sessionId, messageId: selected.messageId }
    const a = sessions.sendNow(params)
    const b = sessions.sendNow(params)
    endTurn(sessionId, running.messageId, 'interrupted')
    await sessions.idle()
    expect(runtime.dispatched.map(input => input.text)).toEqual(['Running'])
    expect(stops).toBe(1)
    release()
    expect(await Promise.all([a, b])).toEqual([{ accepted: true }, { accepted: true }])
    await sessions.idle()
    expect(runtime.dispatched.map(input => input.text)).toEqual(['Running', 'Next'])
    expect(runtime.interrupts).toHaveLength(1)
  })

  it('only accepts queued user messages belonging to a session that can run', async () => {
    const sessionId = newSession()
    const running = await send(sessionId, 'Running')
    await expect(sessions.sendNow({ requestId: req(), sessionId, messageId: running.messageId })).rejects.toMatchObject({ code: 'busy' })
    const queued = await send(sessionId, 'Queued')
    const other = newSession()
    await expect(sessions.sendNow({ requestId: req(), sessionId: other, messageId: queued.messageId })).rejects.toMatchObject({ code: 'busy' })
    db.update(s.sessions).set({ archivedAt: clock }).where(eq(s.sessions.id, sessionId)).run()
    await expect(sessions.sendNow({ requestId: req(), sessionId, messageId: queued.messageId })).rejects.toMatchObject({ code: 'busy' })
    expect(runtime.interrupts).toEqual([])
    expect(message(queued.messageId).deliveryState).toBe('draft')
  })
})

it('Send now unpauses an idle session and sends once without stopping; changed retry parameters conflict', async () => {
  const sessionId = newSession()
  db.update(s.sessions).set({ queuePaused: true }).where(eq(s.sessions.id, sessionId)).run()
  const first = await send(sessionId, 'Earlier draft')
  const selected = await send(sessionId, 'Selected idle draft')
  const params = { requestId: req(), sessionId, messageId: selected.messageId }
  await sessions.sendNow(params)
  await sessions.idle()
  expect(runtime.dispatched.map(input => input.text)).toEqual(['Selected idle draft'])
  await sessions.sendNow(params)
  await expect(sessions.sendNow({ ...params, messageId: first.messageId })).rejects.toMatchObject({ code: 'idempotency_conflict' })
  expect(runtime.interrupts).toEqual([])
  expect(runtime.dispatched).toHaveLength(1)
})

describe('Turn context facts', () => {
  /** Reports a conversation id before accepting each turn, as the adapters do; can be told to report a different one once. */
  function conversationRuntime() {
    const dispatched: DispatchInput[] = []
    let count = 0
    let replaced: string | undefined
    let failure: Error | undefined
    let compacting = false
    const port: AgentRuntimePort = {
      async ensureReady() {},
      async dispatchTurn(input) {
        if (failure) { const e = failure; failure = undefined; throw e }
        const resumeId = replaced ?? input.resumeId ?? `conv_${++count}`
        replaced = undefined
        sessions.handleAgentEvent({ type: 'resume_id', sessionId: input.sessionId, resumeId })
        // A compaction can be reported before runTurn records the accepted turn
        if (compacting) { compacting = false; sessions.handleAgentEvent({ type: 'context_compacted', sessionId: input.sessionId }) }
        dispatched.push(input)
      },
      async terminateTurn() {},
      async interruptTurn() {},
    }
    return { port, dispatched, replaceNext(id: string) { replaced = id }, failNext(e: Error) { failure = e }, compactNext() { compacting = true } }
  }

  let dir: string
  let skills: SkillView[]
  let conversations: ReturnType<typeof conversationRuntime>
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-turn-context-'))
    skills = []
    conversations = conversationRuntime()
    sessions = createSessionService({ db, runtime: conversations.port, rootPath: dir, listSkills: () => skills, now: () => ++clock })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** Run one turn to completion (or the given ending) and return whether its facts were omitted. */
  async function turn(sessionId: string, status: 'completed' | 'failed' | 'interrupted' = 'completed') {
    const before = conversations.dispatched.length
    const sent = await send(sessionId, `turn ${before + 1}`)
    expect(conversations.dispatched).toHaveLength(before + 1)
    endTurn(sessionId, sent.messageId, status)
    await sessions.idle()
    return conversations.dispatched.at(-1)!.contextUnchanged ?? false
  }

  it('sends the facts on a fresh conversation and afterwards only when title, children, paths or skills change', async () => {
    const parent = sessions.create({ requestId: req(), title: 'Root' })
    const sid = parent.sessionId
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    expect(await turn(sid)).toBe(true)
    sessions.rename({ requestId: req(), sessionId: sid, title: 'Renamed root' })
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    const child = sessions.create({ requestId: req(), title: 'Child' })
    db.update(s.workItems).set({ parentId: parent.workItemId }).where(eq(s.workItems.id, child.workItemId!)).run()
    expect(await turn(sid)).toBe(false)
    expect(conversations.dispatched.at(-1)!.workContext).toMatchObject({ hasChildren: true })
    expect(await turn(sid)).toBe(true)
    db.update(s.sessions).set({ workDir: join(dir, 'moved') }).where(eq(s.sessions.id, sid)).run()
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    skills = [{ name: 'storyboard', description: 'Plan shots', path: join(dir, 'skills', 'storyboard', 'SKILL.md') }]
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    // Each session tracks its own conversation
    expect(await turn(child.sessionId)).toBe(false)
    expect(await turn(sid)).toBe(true)
  })

  describe('selected skills by name (RFC 0033 step c)', () => {
    const global = (name: string, version: string) => ({ name, description: 'Live', path: join(dir, 'globals', version, name, 'SKILL.md'), scope: 'global' as const })
    const local = (name: string) => ({ name, description: 'Local', path: join(dir, 'skills', name, 'SKILL.md') })
    const ask = (sessionId: string, names: string[]) => sessions.sendMessage({ requestId: req(), sessionId, text: 'go', refs: [], skills: names })
    const last = () => conversations.dispatched.at(-1)!

    it('accepts any spelling of an offered name once, and names the ones that are gone', async () => {
      const sid = sessions.create({ requestId: req(), title: 'Names' }).sessionId
      skills = [global('Calm-Cut', 'v1')]
      ask(sid, ['calm-cut', 'Calm-Cut'])
      await sessions.idle()
      expect(last().skills).toEqual(['Calm-Cut'])
      const other = sessions.create({ requestId: req(), title: 'Gone' }).sessionId
      expect(() => ask(other, ['Calm-Cut', 'gone', 'left'])).toThrowError(expect.objectContaining({ code: 'invalid_params', details: { reason: 'session.skill_not_found', params: { names: 'gone, left' } } }))
      expect(sessions.getTranscript({ sessionId: other }).items).toEqual([])
    })

    it.each(['an override', 'an edit', 'turning it off'])('a message that waited through %s goes out with what the project offers then', async change => {
      const sid = sessions.create({ requestId: req(), title: 'Queue' }).sessionId
      skills = [global('Calm-Cut', 'v1')]
      const first = ask(sid, [])
      await sessions.idle()
      ask(sid, ['Calm-Cut'])
      await sessions.idle()
      expect(conversations.dispatched).toHaveLength(1)
      skills = change === 'an override' ? [local('calm-cut')] : change === 'an edit' ? [global('Calm-Cut', 'v2')] : []
      endTurn(sid, first.messageId, 'completed')
      await sessions.idle()
      expect(conversations.dispatched).toHaveLength(2)
      expect(last().skills).toEqual([change === 'an override' ? 'calm-cut' : 'Calm-Cut'])
      expect(last().projectContext!.skills).toEqual(skills)
      expect(last().contextUnchanged).toBeUndefined()
    })

    it('has files put in place for a dispatch only, and an unchanged Global skill is not described twice', async () => {
      const calls: boolean[] = []
      sessions = createSessionService({ db, runtime: conversations.port, rootPath: dir, listSkills: options => { calls.push(options?.dispatch === true); return [global('Calm-Cut', 'v1')] }, now: () => ++clock })
      const sid = sessions.create({ requestId: req(), title: 'Files' }).sessionId
      const sent = ask(sid, ['Calm-Cut'])
      expect(calls).toEqual([false])
      await sessions.idle()
      expect(calls).toEqual([false, true])
      endTurn(sid, sent.messageId, 'completed')
      await sessions.idle()
      expect(await turn(sid)).toBe(true)
    })
  })

  it('falls back to the full facts after compaction, a replaced conversation, a failed, cut-off or undelivered turn, and a restart', async () => {
    const sid = sessions.create({ requestId: req(), title: 'Fallbacks' }).sessionId
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    sessions.handleAgentEvent({ type: 'context_compacted', sessionId: sid })
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    // Compaction reported during the dispatch handshake must not be overwritten by that turn's acceptance
    conversations.compactNext()
    expect(await turn(sid)).toBe(true)
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    // The adapter started a new conversation for a turn that omitted the facts (resume refused)
    conversations.replaceNext('conv_replaced')
    expect(await turn(sid)).toBe(true)
    expect(session(sid).agentResumeId).toBe('conv_replaced')
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
    expect(await turn(sid, 'failed')).toBe(true)
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid, 'interrupted')).toBe(true)
    expect(await turn(sid)).toBe(false)
    conversations.failNext(new DispatchError('unknown', 'Delivery timed out'))
    const unknown = await send(sid, 'maybe delivered')
    expect(message(unknown.messageId).deliveryState).toBe('unknown')
    const retried = sessions.retryMessage({ requestId: req(), messageId: unknown.messageId })
    await sessions.idle()
    expect(conversations.dispatched.at(-1)!.text).toBe('maybe delivered')
    expect(conversations.dispatched.at(-1)!.contextUnchanged).toBeUndefined()
    endTurn(sid, retried.messageId)
    await sessions.idle()
    expect(await turn(sid)).toBe(true)
    sessions.dispose()
    await sessions.idle()
    sessions = createSessionService({ db, runtime: conversations.port, rootPath: dir, listSkills: () => skills, now: () => ++clock })
    expect(await turn(sid)).toBe(false)
    expect(await turn(sid)).toBe(true)
  })
})

describe('Compacting on request', () => {
  let compacted: CompactInput[]
  beforeEach(() => {
    compacted = []
    runtime.port.compactSession = async input => { compacted.push(input) }
  })
  /** One finished turn with a native conversation to compact */
  async function talked() {
    const sid = newSession()
    const first = await send(sid, 'A')
    sessions.handleAgentEvent({ type: 'resume_id', sessionId: sid, resumeId: 'thr_1' })
    endTurn(sid, first.messageId)
    await sessions.idle()
    return sid
  }
  const summary = (sessionId: string) => sessions.list({}).sessions.find(entry => entry.sessionId === sessionId)!
  const reason = (run: () => unknown) => { try { run() } catch (error) { return (error as { details?: { reason?: string } }).details?.reason } return undefined }
  const end = (sessionId: string, turnId: string, status: 'completed' | 'failed' | 'interrupted', detail?: string) => sessions.handleAgentEvent({ type: 'turn_ended', sessionId, turnId, status, ...(detail ? { detail } : {}) })
  const noticeCodes = (sessionId: string) => sessions.getTranscript({ sessionId }).items.filter(entry => entry.kind === 'notice').map(entry => (entry.payload as { code: string }).code)

  it('runs as a turn of its own, keeps the transcript, and is idempotent by requestId', async () => {
    const sid = await talked()
    const before = sessions.getTranscript({ sessionId: sid }).items
    const params = { requestId: req(), sessionId: sid }
    const { turnId } = sessions.compact(params)
    expect(sessions.compact(params)).toEqual({ turnId })
    await sessions.idle()
    expect(compacted).toEqual([expect.objectContaining({ sessionId: sid, turnId, resumeId: 'thr_1' })])
    expect(runtime.dispatched).toHaveLength(1)
    expect(summary(sid)).toMatchObject({ activeTurnId: turnId, activeCommand: 'compact', activeTurnStartedAt: expect.any(Number) })
    sessions.handleAgentEvent({ type: 'context_compacted', sessionId: sid })
    end(sid, turnId, 'completed')
    expect(summary(sid)).toMatchObject({ activeTurnId: null, activeCommand: null })
    const after = sessions.getTranscript({ sessionId: sid }).items
    expect(after.slice(0, before.length)).toEqual(before)
    expect(after.slice(before.length).map(entry => entry.payload)).toEqual([expect.objectContaining({ text: '/compact', command: 'compact' }), expect.objectContaining({ code: 'context_compacted' })])
  })

  it('refuses while busy, with nothing to compact, or for an Agent that cannot, and then writes nothing', async () => {
    const fresh = newSession()
    expect(reason(() => sessions.compact({ requestId: req(), sessionId: fresh }))).toBe('session.compact_empty')
    const sid = await talked()
    const count = () => db.select().from(s.messages).all().length
    await send(sid, 'B')
    const messages = count()
    expect(reason(() => sessions.compact({ requestId: req(), sessionId: sid }))).toBe('session.compact_busy')
    delete runtime.port.compactSession
    expect(reason(() => sessions.compact({ requestId: req(), sessionId: sid }))).toBe('session.compact_unsupported')
    expect(count()).toBe(messages)
    expect(compacted).toEqual([])
  })

  it.each(['prepared', 'active'] as const)('refuses in a session with a hand-over that is %s, and works again after it, lifting no hold', async status => {
    const sid = await talked()
    db.insert(s.handOvers).values({ id: 'ho_1', leadSessionId: sid, sessionIds: [sid], status, limits: { image: 1, video: 0, audio: 0 }, startSeq: 0, startedAt: clock }).run()
    if (status === 'active') db.update(s.sessions).set({ handOverId: 'ho_1' }).where(eq(s.sessions.id, sid)).run()
    expect(reason(() => sessions.compact({ requestId: req(), sessionId: sid }))).toBe('session.compact_handed_over')
    expect(compacted).toEqual([])

    db.update(s.handOvers).set({ status: 'ended', endReason: 'author' }).where(eq(s.handOvers.id, 'ho_1')).run()
    db.update(s.sessions).set({ held: true }).where(eq(s.sessions.id, sid)).run()
    const { turnId } = sessions.compact({ requestId: req(), sessionId: sid })
    await sessions.idle()
    end(sid, turnId, 'completed')
    await sessions.idle()
    expect(compacted).toHaveLength(1)
    expect(db.select().from(s.sessions).where(eq(s.sessions.id, sid)).get()!.held).toBe(true)
  })

  it('messages sent meanwhile wait and go out afterwards, also when the compaction fails', async () => {
    const sid = await talked()
    const { turnId } = sessions.compact({ requestId: req(), sessionId: sid })
    const queued = await send(sid, 'B')
    expect(message(queued.messageId).deliveryState).toBe('draft')
    end(sid, turnId, 'failed', 'The model service is unavailable')
    await sessions.idle()
    expect(runtime.dispatched.map(input => input.text)).toEqual(['A', 'B'])
    expect(sessions.getTranscript({ sessionId: sid }).items.find(entry => entry.kind === 'notice')!.payload).toMatchObject({ code: 'compact_failed', reason: 'session.compact_failed', params: { detail: 'The model service is unavailable' } })
  })

  it('leaves a paused queue paused with its drafts unsent', async () => {
    const sid = await talked()
    const running = await send(sid, 'B')
    const held = await send(sid, 'C')
    await sessions.stop({ requestId: req(), sessionId: sid, turnId: turnOf(running.messageId)!.id })
    end(sid, turnOf(running.messageId)!.id, 'interrupted')
    const { turnId } = sessions.compact({ requestId: req(), sessionId: sid })
    await sessions.idle()
    end(sid, turnId, 'completed')
    await sessions.idle()
    expect(summary(sid).queuePaused).toBe(true)
    expect(message(held.messageId).deliveryState).toBe('draft')
  })

  it('stopping it cancels none of the session\'s other work, and a restart neither repeats nor retries it', async () => {
    const onStop = vi.fn()
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock, onStop })
    const sid = await talked()
    const first = sessions.compact({ requestId: req(), sessionId: sid })
    await sessions.idle()
    await sessions.stop({ requestId: req(), sessionId: sid, turnId: first.turnId })
    end(sid, first.turnId, 'interrupted')
    expect(onStop).not.toHaveBeenCalled()
    expect(noticeCodes(sid)).toEqual(['compact_stopped'])

    const second = sessions.compact({ requestId: req(), sessionId: sid })
    await sessions.idle()
    sessions.dispose()
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock })
    sessions.recover()
    await sessions.idle()
    expect(compacted).toHaveLength(2)
    const row = db.select().from(s.turns).where(eq(s.turns.id, second.turnId)).get()!
    expect(row.status).toBe('interrupted')
    expect(reason(() => sessions.retryMessage({ requestId: req(), messageId: row.messageId }))).toBe('session.message_not_retryable')
  })

  it('a compaction that fails is not reported as a failure of the work item', async () => {
    const onWorkFailure = vi.fn()
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock, onWorkFailure })
    const sid = await talked()
    onWorkFailure.mockClear()
    runtime.port.compactSession = async () => { throw new Error('Codex startup failed: gone') }
    const { turnId } = sessions.compact({ requestId: req(), sessionId: sid })
    await sessions.idle()
    expect(db.select().from(s.turns).where(eq(s.turns.id, turnId)).get()!.status).toBe('failed')
    expect(onWorkFailure).not.toHaveBeenCalled()
  })
})

describe('Turn usage', () => {
  const usage = { source: 'app-server' as const, inputTokens: 120, cachedInputTokens: 80, cacheWriteInputTokens: 0, outputTokens: 30, totalTokens: 150, modelCalls: 2 }
  const states = (turnId: string) => readEventsAfter(db, 0, 1000).filter(event => event.type === 'turn.stateChanged' && event.entityId === turnId).map(event => event.payload)

  it('stores the reported usage once, on the event that ends the turn', async () => {
    const sid = newSession()
    const sent = await send(sid, 'A')
    const turnId = turnOf(sent.messageId)!.id
    const ended = { type: 'turn_ended' as const, sessionId: sid, turnId, status: 'completed' as const, usage }
    sessions.handleAgentEvent(ended)
    sessions.handleAgentEvent(ended)
    expect(states(turnId)).toEqual([{ turnId, status: 'running' }, { turnId, status: 'completed', usage }])
  })

  it.each([
    ['absent', undefined],
    ['malformed', { ...usage, inputTokens: -1 }],
  ])('keeps the ending payload unchanged when usage is %s', async (_, reported) => {
    const sid = newSession()
    const sent = await send(sid, 'A')
    const turnId = turnOf(sent.messageId)!.id
    sessions.handleAgentEvent({ type: 'turn_ended', sessionId: sid, turnId, status: 'failed', ...(reported ? { usage: reported } : {}) })
    expect(states(turnId).at(-1)).toStrictEqual({ turnId, status: 'failed' })
  })
})

describe('Optional turn measurements', () => {
  const usage = { source: 'acp' as const, inputTokens: 4, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2, totalTokens: 6 }
  const states = (id: string) => readEventsAfter(db, 0, 1000).filter(e => e.type === 'turn.stateChanged' && e.entityId === id).map(e => e.payload)
  let enabled: boolean
  const speeds = vi.fn()
  beforeEach(() => {
    sessions.dispose()
    enabled = true
    speeds.mockClear()
    vi.useFakeTimers()
    sessions = createSessionService({ db, runtime: runtime.port, now: () => ++clock, isSpeedMonitorActive: () => enabled, onTurnSpeed: speeds })
  })
  afterEach(() => {
    sessions.dispose()
    vi.useRealTimers()
  })

  it('creates one clock per monitored dispatch and never adds timing for an unmeasured turn', async () => {
    const sessionId = newSession()
    enabled = false
    await send(sessionId, 'first')
    const first = runtime.dispatched[0]!
    expect(first).not.toHaveProperty('clock')
    enabled = true
    sessions.handleAgentEvent({ type: 'turn_ended', sessionId, turnId: first.turnId, status: 'completed', timing: { activeMs: 500 } })
    expect(states(first.turnId).at(-1)).not.toHaveProperty('timing')
    await send(sessionId, 'second')
    const second = runtime.dispatched[1]!
    second.clock!.start()
    vi.advanceTimersByTime(1000)
    sessions.stopSpeedMonitoring()
    expect(second.clock!.close('completed')).toBeUndefined()
    sessions.handleAgentEvent({ type: 'turn_ended', sessionId, turnId: second.turnId, status: 'completed', timing: { activeMs: 500 } })
    expect(states(second.turnId).at(-1)).not.toHaveProperty('timing')
    await send(sessionId, 'third')
    expect(runtime.dispatched[2]!.clock).toBeDefined()
    expect(runtime.dispatched[2]!.clock).not.toBe(second.clock)
  })

  it('pauses from pending insertion to final resolution, preserving the start across running transitions', async () => {
    const sessionId = newSession()
    await send(sessionId, 'test')
    const { turnId, clock: meter } = runtime.dispatched[0]!
    const ask = (detail: string) => sessions.requestApproval({ sessionId, turnId, kind: 'command', summary: 'Operation', detail })
    const respond = (index: number) => {
      const approvalId = sessions.getTranscript({ sessionId }).items.filter(item => item.kind === 'approval')[index]!.itemId
      sessions.respondApproval({ requestId: req(), approvalId, decision: 'allow_session' })
    }
    const pause = vi.spyOn(meter!, 'pause')
    vi.advanceTimersByTime(5500)
    meter!.start()
    vi.advanceTimersByTime(100)
    meter!.text('one')
    vi.advanceTimersByTime(250)
    meter!.text('two')
    vi.advanceTimersByTime(250)
    meter!.text('three')
    expect(speeds).toHaveBeenCalledTimes(1)
    const first = ask('one')
    expect(speeds).toHaveBeenLastCalledWith({ sessionId, turnId, live: null, firstOutputMs: 100 })
    vi.advanceTimersByTime(100)
    meter!.pause('tool:a')
    const second = ask('two')
    vi.advanceTimersByTime(300)
    respond(0)
    meter!.resume('tool:a')
    vi.advanceTimersByTime(500)
    respond(1)
    await Promise.all([first, second])
    await expect(ask('two')).resolves.toBe('allow_session')
    expect(pause).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(400)
    const close = vi.spyOn(meter!, 'close')
    const timing = meter!.close('completed')!
    expect(timing).toEqual({ activeMs: 1000, firstOutputMs: 100 })
    const event = { type: 'turn_ended' as const, sessionId, turnId, status: 'completed' as const, usage, timing }
    sessions.handleAgentEvent(event)
    sessions.handleAgentEvent(event)
    expect(close).toHaveBeenCalledTimes(1)
    expect(states(turnId)).toEqual([
      { turnId, status: 'running' }, { turnId, status: 'waiting_user' }, { turnId, status: 'running' },
      { sessionId, turnId, status: 'completed', usage, timing },
    ])
  })

  it('releases expired pauses and closes before delivering an interruption to the runtime', async () => {
    const sessionId = newSession()
    await send(sessionId, 'test')
    const { turnId, clock: meter } = runtime.dispatched[0]!
    meter!.start()
    const resume = vi.spyOn(meter!, 'resume')
    const expired = sessions.requestApproval({ sessionId, turnId, kind: 'other', summary: 'Operation', detail: 'test' })
    vi.advanceTimersByTime(600_000)
    await expect(expired).resolves.toBe('deny')
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^approval:/))
    vi.advanceTimersByTime(500)
    runtime.port.interruptTurn = async () => { expect(meter!.close('completed')).toBeUndefined() }
    await sessions.stop({ requestId: req(), sessionId, turnId })
    sessions.handleAgentEvent({ type: 'turn_ended', sessionId, turnId, status: 'interrupted', timing: { activeMs: 200 } })
    expect(states(turnId).at(-1)).not.toHaveProperty('timing')
  })

  it('stores only independently valid terminal records', async () => {
    const sessionId = newSession()
    for (const [status, reported, timing, expected] of [
      ['completed', { ...usage, inputTokens: -1 }, { activeMs: 7 }, { timing: { activeMs: 7 } }],
      ['completed', usage, { activeMs: 0 }, { usage }],
      ['completed', usage, {}, { usage }],
      ['failed', usage, { firstOutputMs: 0 }, { usage }],
    ] as const) {
      await send(sessionId, 'test')
      const { turnId } = runtime.dispatched.at(-1)!
      sessions.handleAgentEvent({ type: 'turn_ended', sessionId, turnId, status, usage: reported, timing })
      expect(states(turnId).at(-1)).toEqual({ sessionId, turnId, status, ...expected })
    }
  })
})
