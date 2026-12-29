// RFC 0062: Start on a session that is at work takes its task over and lets it go on, without a pause and inside the limits.
import { describe, expect, it, vi } from 'vitest'
import type { HandOverReport, HandOverSummary, NodeView, SessionSummary, WorkItemView } from '@vis/protocol'
import type { ProviderAdapter } from '@vis/generation'
import { eq, spaceSchema as s } from '@vis/storage'
import { author, authorPicture, batchDone, child, command, crash, env, gate, host, imageNow, limits, nextTurn, picture, rid, script, send, summary, useHandOverDaemon, withOlderChild } from './fixtures/hand-over'

vi.mock('./keep-awake', () => ({ createKeepAwake: () => ({ hold: () => {}, release: () => {} }) }))
useHandOverDaemon()

type Author = Awaited<ReturnType<typeof author>>
/** An ordinary session whose Agent works on what the author asked for. */
async function atWork() {
  const c = await author()
  const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await send(c, session.sessionId, 'Make the film')
  return { c, session, ...await nextTurn(session.sessionId) }
}
const start = async (c: Author, sessionId: string, max = limits(5, 5)): Promise<HandOverSummary> => c.call('handOver.start', { requestId: rid(), sessionId, limits: max, working: (await c.call('handOver.plan', { sessionId })).working })
const reportOf = (c: Author, handOverId: string): Promise<HandOverReport> => c.call('handOver.report', { handOverId })
const turnsOf = (sessionId: string) => env.turns.filter(turn => turn.sessionId === sessionId)
const quiet = async () => { await host().sessions.idle(); await host().handOver.watch(); await host().sessions.idle() }
const pending = async (c: Author, sessionId: string) => (await summary(c, sessionId)).pendingApprovals
const approvals = (sessionId: string) => host().db.select().from(s.transcriptEntries).where(eq(s.transcriptEntries.sessionId, sessionId)).all().filter(entry => entry.kind === 'approval').map(entry => entry.payload as Record<string, unknown>)

it('lets the running turn finish, answers what it asks, and gives it one more turn with full access', async () => {
  const w = await atWork()
  const asked = command(w.turn)
  await vi.waitFor(async () => expect(await pending(w.c, w.session.sessionId)).toBe(1))
  expect(await w.c.call('handOver.plan', { sessionId: w.session.sessionId })).toMatchObject({ blocked: null, working: true })
  const started = await start(w.c, w.session.sessionId)
  expect(started).toMatchObject({ status: 'active', awaitingTask: false })

  // Once, not for the rest of the session: that would outlast the hand-over
  expect(await asked).toBe('allow_once')
  expect(await command(w.turn)).toBe('allow_once')
  expect(await pending(w.c, w.session.sessionId)).toBe(0)
  expect(approvals(w.session.sessionId)).toMatchObject([{ status: 'approved', decision: 'allow_once', auto: true }, { status: 'approved', decision: 'allow_once', auto: true }])
  await quiet()
  // The task's message is older than the hand-over, which is no reason to end it
  expect(await reportOf(w.c, started.handOverId)).toMatchObject({ status: 'active' })
  expect((await summary(w.c, w.session.sessionId)).activeTurnId).toBe(w.turn.turnId)

  w.turn.end()
  const next = await nextTurn(w.session.sessionId, 1)
  expect(next.turn).toMatchObject({ handOver: { role: 'lead', limits: limits(5, 5) } })
  expect(next.turn.text).toContain('full access')
  next.turn.end()
  await quiet()
  expect(await reportOf(w.c, started.handOverId)).toMatchObject({ status: 'ended', endReason: 'finished', retries: 0 })
  expect(turnsOf(w.session.sessionId)).toHaveLength(2)
})

it('writes notes to go on that the session list does not show as words of the author', async () => {
  const w = await atWork()
  const row = async () => (await w.c.call('work.list')).items.flatMap((item: WorkItemView) => item.sessions).find((session: { sessionId: string }) => session.sessionId === w.session.sessionId).lastMessage
  const asked = { from: 'user', excerpt: 'Make the film' }
  expect(await row()).toEqual(asked)
  await start(w.c, w.session.sessionId)
  w.turn.end()
  const taken = await nextTurn(w.session.sessionId, 1)
  expect(taken.turn.text).toContain('full access')
  expect(await row()).toEqual(asked)
  // A failed turn is followed by one that goes on, with a note in front of the task
  taken.turn.end('failed')
  const again = await nextTurn(w.session.sessionId, 2)
  expect(again.turn.text).not.toBe('Make the film')
  expect(await row()).toEqual(asked)
  again.turn.end()
  await quiet()
})

describe('generation from before', () => {
  it('does not count, and is not bought again while it was still open', async () => {
    const w = await atWork()
    await w.agent.call('generation.submit', picture('finished'))
    await vi.waitFor(async () => expect(host().db.select().from(s.generationJobs).all().map(job => job.status)).toEqual(['succeeded']), { timeout: 5000 })
    env.hold = true
    const { jobId } = await w.agent.call('generation.submit', picture('open'))
    await expect(w.agent.call('generation.submit', picture('Lost'))).resolves.toBeDefined()
    await vi.waitFor(() => expect(host().db.select().from(s.generationJobs).all().map(job => job.status).sort()).toEqual(['running', 'succeeded', 'unknown']), { timeout: 5000 })
    env.sent.length = 0
    const { handOverId } = await start(w.c, w.session.sessionId)

    expect(await w.agent.call('generation.submit', picture('open'))).toMatchObject({ jobId })
    await w.agent.call('generation.submit', picture('Lost'))
    expect((await reportOf(w.c, handOverId)).used).toEqual(limits())
    env.hold = false
    await vi.waitFor(async () => expect((await w.c.call('generation.get', { jobId })).status).toBe('succeeded'), { timeout: 5000 })
    // Also once it has arrived. What was finished before is no obstacle: that is a wish for another one
    expect(await w.agent.call('generation.submit', picture('open'))).toMatchObject({ jobId })
    await w.agent.call('generation.submit', picture('finished'))
    await vi.waitFor(() => expect(env.sent).toEqual(['image:finished']))
    expect((await reportOf(w.c, handOverId)).used).toEqual(limits(1))

    w.turn.end()
    const { turn } = await nextTurn(w.session.sessionId, 1)
    expect(turn.text).toContain(jobId)
  })

  it('is known to a batch: a shot asked for before is left out, also by a batch the author approved', async () => {
    const w = await atWork()
    const { scriptNodeId, shots } = await script(w.c)
    env.hold = true
    const approved = await w.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] })
    await w.c.call('script.batch.approve', { requestId: rid(), batchId: approved.batchId })
    await vi.waitFor(() => expect(env.sent).toEqual(['image:Frame a']))
    const { handOverId } = await start(w.c, w.session.sessionId)
    const batch = await w.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
    expect(batch.shots.map((shot: { shotId: string }) => shot.shotId)).toEqual(shots.slice(1))
    env.hold = false
    await batchDone(w.agent, batch.batchId)
    expect((await batchDone(w.agent, approved.batchId)).status).toBe('succeeded')
    expect(env.sent.sort()).toEqual(['image:Frame a', 'image:Frame b', 'image:Frame c'])
    expect((await reportOf(w.c, handOverId)).used).toEqual(limits(2))
  })
})

describe('generation from before, however the task changes', () => {
  const lost = async (agent: { call(method: string, params: unknown): Promise<{ jobId: string }> }, c: Author) => {
    const { jobId } = await agent.call('generation.submit', picture('Lost'))
    await vi.waitFor(async () => expect((await c.call('generation.get', { jobId })).status).toBe('unknown'), { timeout: 5000 })
    return jobId
  }

  it.each(['by a child that has left', 'in an earlier hand-over', 'by a child of an earlier one', 'in the same moment as Start'])('is not bought again when it was asked for %s', async how => {
    const w = await atWork()
    let agent = w.agent
    let jobId = ''
    if (how === 'in the same moment as Start') {
      env.clock = Date.now()
      jobId = (await agent.call('generation.submit', picture('Lost'))).jobId
      await vi.waitFor(async () => expect((await w.c.call('generation.get', { jobId })).status).toBe('unknown'))
    } else if (how === 'by a child that has left') jobId = await lost((await child(agent, 'Kid')).agent, w.c)
    else {
      const first = await start(w.c, w.session.sessionId)
      jobId = await lost(how === 'in an earlier hand-over' ? agent : (await child(agent, 'Kid')).agent, w.c)
      await w.c.call('handOver.end', { requestId: rid(), handOverId: first.handOverId })
      await send(w.c, w.session.sessionId, 'Go on')
      agent = (await nextTurn(w.session.sessionId, 1)).agent
    }
    const { handOverId } = await start(w.c, w.session.sessionId)
    env.clock = undefined
    if (how === 'by a child that has left') {
      const { workItemId } = (await w.c.call('work.list')).items.find((item: { title: string }) => item.title === 'Kid')
      await w.c.call('work.move', { requestId: rid(), workItemId, status: 'done' })
    }
    expect(await agent.call('generation.submit', picture('Lost'))).toMatchObject({ jobId })
    expect(env.sent).toEqual(['image:Lost'])
    expect((await reportOf(w.c, handOverId)).used).toEqual(limits())
  })

  it('is known to a batch when its node has been unlinked from the shot since', async () => {
    const w = await atWork()
    const { scriptNodeId, shots } = await script(w.c)
    const { idMap } = await w.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'image', shot: { scriptNodeId, shotId: shots[0], role: 'first' } }] })
    const slot = (await w.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === idMap.n).slots[0]
    const { jobId } = await w.agent.call('generation.submit', picture('Lost', { targets: [{ kind: 'slot', slotId: slot.slotId, expectedRevision: slot.revision, outputIndex: 0 }] }))
    await vi.waitFor(async () => expect((await w.c.call('generation.get', { jobId })).status).toBe('unknown'), { timeout: 5000 })
    const { handOverId } = await start(w.c, w.session.sessionId)
    await w.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: idMap.n, shot: null }] })
    await expect(w.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] })).rejects.toMatchObject({ reason: 'handover.already_requested' })
    expect(env.sent).toEqual(['image:Lost'])
    expect((await reportOf(w.c, handOverId)).used).toEqual(limits())
  })

  it('and what the turn asked for after Start are both named in the message that follows it, once each', async () => {
    const w = await atWork()
    env.hold = true
    const before = await w.agent.call('generation.submit', picture('before'))
    await start(w.c, w.session.sessionId)
    const after = await w.agent.call('generation.submit', picture('after'))
    // The first try to send it fails, so it is written twice
    env.refuseStart = 1
    w.turn.end()
    const { turn } = await nextTurn(w.session.sessionId, 1)
    expect(turn.text).toContain('full access')
    for (const { jobId } of [before, after]) expect(turn.text.split(jobId)).toHaveLength(2)
    expect(turn.text).not.toContain('No generation was requested')
  })
})

it('delivers to the target as it is now when a request is repeated while the service is being prepared', async () => {
  const w = await atWork()
  await start(w.c, w.session.sessionId)
  const mine = await authorPicture(w.c, 'mine')
  const { idMap } = await w.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'image' }] })
  const slot = async () => (await w.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === idMap.n).slots[0]
  const ask = async () => { const { slotId, revision } = await slot(); return w.agent.call('generation.submit', picture('same', { targets: [{ kind: 'slot', slotId, expectedRevision: revision, outputIndex: 0 }] })) }
  const { submit } = env.vendor
  let reached!: () => void, go!: () => void
  const preparing = new Promise<void>(resolve => { reached = resolve }), ready = new Promise<void>(resolve => { go = resolve })
  Object.assign(env.vendor, { marksSending: true, submit: (async (request, options) => { reached(); await ready; options.sending!(); return submit(request, options) }) satisfies ProviderAdapter['submit'] })
  env.sent.length = 0
  const first = await ask()
  await preparing
  const { slotId, revision } = await slot()
  await w.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setAsset', slotId, expectedRevision: revision, assetVersionId: mine.assetVersionId }] })
  expect(await ask()).toMatchObject({ jobId: first.jobId, bindings: [{ target: { expectedRevision: revision + 1 } }] })
  go()
  await vi.waitFor(async () => expect((await w.c.call('generation.get', { jobId: first.jobId })).outputs[0]?.delivery.status).toBe('delivered'), { timeout: 5000 })
  expect(env.sent).toEqual(['image:same'])
})

describe('cards that wait at that moment', () => {
  it.each(['the same turn', 'the next turn'])('answers a repeated batch request from %s with the batch that had waited', async when => {
    const w = await atWork()
    const { scriptNodeId, shots } = await script(w.c)
    const params = { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] }
    const { batchId } = await w.agent.call('script.batch.start', params)
    await start(w.c, w.session.sessionId)
    let { agent } = w
    if (when === 'the next turn') { w.turn.end(); agent = (await nextTurn(w.session.sessionId, 1)).agent }
    expect(await agent.call('script.batch.start', params)).toMatchObject({ batchId })
    await expect(agent.call('script.batch.start', { ...params, shotIds: [shots[1]] })).rejects.toMatchObject({ code: 'idempotency_conflict' })
  })

  it('refuses a question that offers only a lasting yes, and shows it as refused', async () => {
    const w = await atWork()
    const asked = w.turn.requestApproval({ sessionId: w.turn.sessionId, turnId: w.turn.turnId, kind: 'command', summary: 'make film', detail: 'make film', lastingOnly: true })
    const { handOverId } = await start(w.c, w.session.sessionId)
    expect(await asked).toBe('deny')
    expect(approvals(w.session.sessionId)).toMatchObject([{ status: 'denied' }])
    expect(await reportOf(w.c, handOverId)).toMatchObject({ refused: 1, refusals: [{ reason: 'handover.always_only', subject: 'make film' }] })
  })

  it('runs a batch that fits, as the Agent’s, and counts it', async () => {
    const w = await atWork()
    const { scriptNodeId, shots } = await script(w.c)
    const { batchId } = await w.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
    const mine = await authorPicture(w.c, 'mine', { scriptNodeId, shotId: shots[1]! })
    env.sent.length = 0
    const { handOverId } = await start(w.c, w.session.sessionId, limits(2))
    expect((await batchDone(w.agent, batchId)).status).toBe('succeeded')
    // The shot the author has set since is theirs, as in any other batch of a hand-over
    expect(env.sent.sort()).toEqual(['image:Frame a', 'image:Frame c'])
    const report = await reportOf(w.c, handOverId)
    expect(report).toMatchObject({ used: limits(2), leftAlone: [{ nodeId: mine.nodeId }], refusals: [] })
    expect(approvals(w.session.sessionId)).toMatchObject([{ kind: 'generation_batch', status: 'approved' }])
    expect(await pending(w.c, w.session.sessionId)).toBe(0)
  })

  it('refuses one that does not fit as a whole and lists it, while the next one still may', async () => {
    const w = await atWork()
    const { scriptNodeId, shots } = await script(w.c)
    const big = await w.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
    const small = await w.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[2]] })
    const { handOverId } = await start(w.c, w.session.sessionId, limits(2))
    expect((await w.c.call('script.batch.get', { batchId: big.batchId })).status).toBe('rejected')
    expect((await batchDone(w.agent, small.batchId)).status).toBe('succeeded')
    expect(env.sent).toEqual(['image:Frame c'])
    expect(await reportOf(w.c, handOverId)).toMatchObject({ used: limits(1), refusals: [{ reason: 'handover.limit', subject: 'script.batch.start', count: 1, params: { requested: 3, limit: 2 } }] })
    expect(approvals(w.session.sessionId).map(card => card.status)).toEqual(['denied', 'approved'])
  })

  it('leaves a request to delete a manuscript with the author', async () => {
    const w = await atWork()
    const { idMap } = await w.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', title: 'Mine', content: { text: 'x' } }] })
    await w.agent.call('text.requestDelete', { requestId: rid(), nodeId: idMap.n, expectedRevision: 1 })
    await start(w.c, w.session.sessionId)
    await quiet()
    expect(approvals(w.session.sessionId)).toMatchObject([{ kind: 'text_delete', status: 'pending' }])
    expect((await w.c.call('canvas.get')).nodes.map((node: NodeView) => node.title)).toEqual(['Mine'])
  })

  it('leaves a request to delete work with the author', async () => {
    const w = await atWork()
    const kid = await child(w.agent, 'Kid')
    await w.agent.call('work.requestDelete', { requestId: rid(), workItemIds: [kid.workItemId] })
    const { handOverId } = await start(w.c, w.session.sessionId)
    await quiet()
    expect((await w.c.call('work.get', { workItemId: kid.workItemId })).item.archivedAt ?? null).toBeNull()
    expect(approvals(w.session.sessionId).map(card => card.status)).toEqual(['pending'])
    expect((await reportOf(w.c, handOverId)).status).toBe('active')
  })
})

describe('messages that wait', () => {
  it('run after the note, with full access', async () => {
    const w = await atWork()
    await send(w.c, w.session.sessionId, 'Then the trailer')
    await start(w.c, w.session.sessionId)
    w.turn.end()
    const note = await nextTurn(w.session.sessionId, 1)
    expect(note.turn.text).toContain('full access')
    note.turn.end()
    expect((await nextTurn(w.session.sessionId, 2)).turn).toMatchObject({ text: 'Then the trailer', handOver: { role: 'lead' } })
  })

  it('are the task in a queue that stood still, which goes on without a note', async () => {
    const w = await atWork()
    await send(w.c, w.session.sessionId, 'Then the trailer')
    await w.c.call('session.stop', { requestId: rid(), sessionId: w.session.sessionId, turnId: w.turn.turnId })
    await host().sessions.idle()
    const { handOverId, awaitingTask } = await start(w.c, w.session.sessionId)
    expect(awaitingTask).toBe(false)
    const { turn } = await nextTurn(w.session.sessionId, 1)
    expect(turn).toMatchObject({ text: 'Then the trailer', handOver: { role: 'lead' } })
    turn.end()
    await quiet()
    expect(await reportOf(w.c, handOverId)).toMatchObject({ status: 'ended', endReason: 'finished' })
  })
})

describe('children', () => {
  it('that work make an idle lead a running task; every open one joins and counts, with full access from its next turn', async () => {
    const w = await atWork()
    const [busy, idle, done] = [await child(w.agent, 'Busy'), await child(w.agent, 'Idle'), await child(w.agent, 'Done')]
    for (const kid of [idle, done]) await w.c.call('session.stop', { requestId: rid(), sessionId: kid.sessionId, turnId: kid.turn.turnId })
    await w.c.call('work.move', { requestId: rid(), workItemId: done.workItemId, status: 'done' })
    w.turn.end()
    await host().sessions.idle()
    const { handOverId } = await start(w.c, w.session.sessionId, limits(1))
    const belongs = (sessionId: string) => host().db.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()!.handOverId === handOverId
    expect([busy, idle, done].map(kid => belongs(kid.sessionId))).toEqual([true, true, false])
    await quiet()
    expect((await reportOf(w.c, handOverId)).status).toBe('active')
    // Nothing to tell the lead: the child's report is its next message
    expect(turnsOf(w.session.sessionId)).toHaveLength(1)

    await busy.agent.call('generation.submit', picture('one'))
    await expect(busy.agent.call('generation.submit', picture('two'))).rejects.toMatchObject({ reason: 'handover.limit' })
    await busy.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Which one?' })
    const lead = await nextTurn(w.session.sessionId, 1)
    expect(lead.turn).toMatchObject({ handOver: { role: 'lead' }, text: expect.stringContaining('Which one?') })
    await lead.agent.call('work.reply', { requestId: rid(), workItemId: busy.workItemId, body: 'The first' })
    busy.turn.end()
    const again = await nextTurn(busy.sessionId, 1)
    expect(again.turn).toMatchObject({ handOver: { role: 'child' } })
    await again.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Done' })
    again.turn.end()
    lead.turn.end()
    ;(await nextTurn(w.session.sessionId, 2)).turn.end()
    await vi.waitFor(async () => { await quiet(); expect(await reportOf(w.c, handOverId)).toMatchObject({ status: 'ended', endReason: 'finished', used: limits(1) }) }, { timeout: 5000 })
  })

  it.each(['finished', 'stopped'])('that the author takes away leave nothing to do, although the last turn of the lead was %s before Start', async how => {
    const w = await atWork()
    const kid = await child(w.agent, 'Kid')
    // Even in the same moment
    env.clock = Date.now()
    if (how === 'finished') w.turn.end()
    else await w.c.call('session.stop', { requestId: rid(), sessionId: w.session.sessionId, turnId: w.turn.turnId })
    await host().sessions.idle()
    const { handOverId } = await start(w.c, w.session.sessionId)
    env.clock = undefined
    await quiet()
    expect((await reportOf(w.c, handOverId)).status).toBe('active')
    await w.c.call('work.move', { requestId: rid(), workItemId: kid.workItemId, status: 'done' })
    await quiet()
    expect(await reportOf(w.c, handOverId)).toMatchObject({ status: 'ended', endReason: 'finished' })
    expect(turnsOf(w.session.sessionId)).toHaveLength(1)
  })

  it('that are idle do not join an idle start, and are not its task', async () => {
    const { c, session, old } = await withOlderChild()
    expect(await c.call('handOver.plan', { sessionId: session.sessionId })).toMatchObject({ blocked: null, working: false })
    expect(await start(c, session.sessionId)).toMatchObject({ awaitingTask: true })
    await quiet()
    expect(host().db.select().from(s.sessions).where(eq(s.sessions.id, old.sessionId)).get()!.handOverId).toBeNull()
    expect(turnsOf(session.sessionId)).toHaveLength(1)
  })

  it('that an earlier hand-over left on hold do not join', async () => {
    const w = await atWork()
    const kid = await child(w.agent, 'Kid')
    const first = await start(w.c, w.session.sessionId)
    await w.c.call('handOver.end', { requestId: rid(), handOverId: first.handOverId })
    await send(w.c, w.session.sessionId, 'Go on')
    const lead = await nextTurn(w.session.sessionId, 1)
    const second = await start(w.c, w.session.sessionId)
    await expect(lead.agent.call('work.reply', { requestId: rid(), workItemId: kid.workItemId, body: 'Go on' })).rejects.toMatchObject({ reason: 'handover.held' })
    lead.turn.end()
    ;(await nextTurn(w.session.sessionId, 2)).turn.end()
    await quiet()
    expect(await reportOf(w.c, second.handOverId)).toMatchObject({ status: 'ended', endReason: 'finished' })
    expect(turnsOf(kid.sessionId)).toHaveLength(1)
  })
})

describe('the end', () => {
  it('stops the turn that was running, and the note does not go out', async () => {
    const w = await atWork()
    const { handOverId } = await start(w.c, w.session.sessionId)
    await w.c.call('handOver.end', { requestId: rid(), handOverId })
    await quiet()
    expect(await summary(w.c, w.session.sessionId)).toMatchObject({ activeTurnId: null, queuedMessageCount: 0, handOver: { status: 'ended' } })
    expect(turnsOf(w.session.sessionId)).toHaveLength(1)
  })

  it.each(['asked to get ready', 'given the message'] as const)('takes the message back that was to go out again when the Agent failed as it was %s', async when => {
    const w = await atWork()
    const { handOverId } = await start(w.c, w.session.sessionId)
    const held = gate(when === 'given the message' ? 'dispatch' : 'ready')
    w.turn.end()
    await held.reached
    const { db } = host(), transaction = db.transaction.bind(db)
    // The moment after the message was queued again and before its turn starts
    let image: Buffer | undefined
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((...args: Parameters<typeof transaction>) => {
      const result = transaction(...args)
      if (!image && !db.$client.inTransaction && db.select().from(s.handOvers).get()!.retries === 1 && db.select().from(s.messages).all().some(message => message.deliveryState === 'draft')) image = db.$client.serialize()
      return result
    }) as typeof db.transaction)
    held.refuse()
    await host().sessions.idle()
    spy.mockRestore()
    const c = await crash(image!)
    await quiet()
    expect(await reportOf(c, handOverId)).toMatchObject({ endReason: 'restarted' })
    expect((await summary(c, w.session.sessionId)).queuedMessageCount).toBe(0)
    const turns = turnsOf(w.session.sessionId).length
    await send(c, w.session.sessionId, 'New work')
    expect((await nextTurn(w.session.sessionId, turns)).turn.text).toBe('New work')
  })

  it('leaves no way to send its message again by Retry', async () => {
    const w = await atWork()
    const { handOverId } = await start(w.c, w.session.sessionId)
    // Both tries fail, which ends it, and the page offers Retry on the message
    env.refuseStart = 2
    w.turn.end()
    await vi.waitFor(async () => { await quiet(); expect(await reportOf(w.c, handOverId)).toMatchObject({ endReason: 'errors' }) })
    const { id } = host().db.select().from(s.messages).all().find(message => message.deliveryState === 'rejected')!
    await expect(w.c.call('session.retryMessage', { requestId: rid(), messageId: id })).rejects.toMatchObject({ reason: 'session.message_not_retryable' })
    await quiet()
    expect(turnsOf(w.session.sessionId)).toHaveLength(1)
  })

  it('comes with a crash right after Start too, and nothing goes on', async () => {
    const w = await atWork()
    await send(w.c, w.session.sessionId, 'Then the trailer')
    const { handOverId } = await start(w.c, w.session.sessionId)
    const c = await crash(imageNow())
    await quiet()
    expect(await reportOf(c, handOverId)).toMatchObject({ status: 'ended', endReason: 'restarted' })
    expect(turnsOf(w.session.sessionId)).toHaveLength(1)
    expect(await summary(c, w.session.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
  })

  it('does not come with a first failure: one message lets the task go on, not two', async () => {
    const w = await atWork()
    const { handOverId } = await start(w.c, w.session.sessionId)
    w.turn.end('failed')
    const next = await nextTurn(w.session.sessionId, 1)
    expect(next.turn.text).toContain('ended with an error')
    expect(next.turn).toMatchObject({ handOver: { role: 'lead' } })
    next.turn.end()
    await quiet()
    expect(turnsOf(w.session.sessionId)).toHaveLength(2)
    expect(await reportOf(w.c, handOverId)).toMatchObject({ status: 'ended', endReason: 'finished', retries: 1 })
  })
})

describe('a button of the page on a session that waits for its task', () => {
  it('gives it the task, inside the limits, and is still no quote of the author', async () => {
    const c = await author()
    const { sessionId }: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    const { handOverId } = await start(c, sessionId, limits(0))
    const { messageId } = await send(c, sessionId, 'Adapt this chapter', { source: 'task' })
    const { turn, agent } = await nextTurn(sessionId)
    expect(turn).toMatchObject({ handOver: { role: 'lead' } })
    await expect(agent.call('generation.submit', picture('x'))).rejects.toMatchObject({ reason: 'handover.limit' })
    expect((await summary(c, sessionId)).handOver).toMatchObject({ handOverId, awaitingTask: false })
    expect(host().db.select().from(s.messages).where(eq(s.messages.id, messageId)).get()).toMatchObject({ authorSent: true, authorInput: false })
  })

})

describe('the memory organizer', () => {
  /** What the page does when the author presses Organize. */
  async function organize(c: Author, sessionId: string) {
    await c.call('memory.setSession', { requestId: rid(), sessionId })
    const run = await c.call('memory.runStart', { requestId: rid(), sessionId, scope: { kind: 'project' }, budget: { maxItems: 2, maxChars: 60_000 } })
    const message = { requestId: `memory-message-${run.runId}`, sessionId, text: 'Organize', refs: [], source: 'task' }
    return { run, message, send: () => c.call('session.sendMessage', message) }
  }
  const refused = { code: 'busy', reason: 'memory.session_handed_over' }
  const idle = async () => {
    const c = await author()
    return { c, session: await c.call('session.create', { requestId: rid(), agentKind: 'codex' }) as SessionSummary }
  }

  it.each(['waits for its task', 'runs', 'has ended'])('does not start in a session whose hand-over %s, and starts in another one', async how => {
    const { c, session } = await idle()
    const { handOverId } = await start(c, session.sessionId)
    if (how !== 'waits for its task') { await send(c, session.sessionId, 'The task'); await nextTurn(session.sessionId) }
    if (how === 'has ended') { await send(c, session.sessionId, 'Later'); await c.call('handOver.end', { requestId: rid(), handOverId }) }
    await quiet()
    const before = turnsOf(session.sessionId).length
    await expect(organize(c, session.sessionId)).rejects.toMatchObject(refused)
    await quiet()
    expect(turnsOf(session.sessionId)).toHaveLength(before)
    expect((await c.call('memory.runList', {})).runs).toEqual([])
    // What waits there is still on hold
    if (how === 'has ended') expect(await summary(c, session.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    const other: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    await (await organize(c, other.sessionId)).send()
    expect((await nextTurn(other.sessionId)).turn).not.toHaveProperty('handOver')
  })

  it('is asked again when its message arrives: Start may have come first', async () => {
    const { c, session } = await idle()
    const { send: sendIt } = await organize(c, session.sessionId)
    await start(c, session.sessionId)
    await expect(sendIt()).rejects.toMatchObject(refused)
    await quiet()
    expect(turnsOf(session.sessionId)).toHaveLength(0)
    expect(host().db.select().from(s.messages).all()).toEqual([])
  })

  it('does not go out again by Retry in a hand-over', async () => {
    const { c, session } = await idle()
    env.refuseStart = 1
    const { messageId } = await (await organize(c, session.sessionId)).send()
    await quiet()
    await start(c, session.sessionId)
    await expect(c.call('session.retryMessage', { requestId: rid(), messageId })).rejects.toMatchObject(refused)
    expect(turnsOf(session.sessionId)).toHaveLength(0)
  })

  it('does not start by itself in a session that is prepared', async () => {
    const { c, session } = await idle()
    host().db.update(s.sessions).set({ agentModel: 'model-a' }).where(eq(s.sessions.id, session.sessionId)).run()
    await c.call('memory.setSession', { requestId: rid(), sessionId: session.sessionId })
    await c.call('memory.setAutoOrganize', { requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', everyDone: 1, budget: { maxItems: 50, maxChars: 10_000 } } })
    const { item } = await c.call('work.create', { requestId: rid(), title: 'Else' })
    const { handOverId } = await start(c, session.sessionId)
    await c.call('work.move', { requestId: rid(), workItemId: item.workItemId, status: 'done' })
    expect(host().autoOrganize(() => true)).toBeNull()
    await c.call('handOver.end', { requestId: rid(), handOverId })
    // It was due all the time
    await vi.waitFor(() => { host().autoOrganize(() => true); expect(turnsOf(session.sessionId)).toHaveLength(1) }, { timeout: 5000 })
  })

  it.each(['works', 'gets ready', 'waits for its turn', 'waits to go out again'])('keeps Start off its session while it %s, and gets no answers', async how => {
    const w = await atWork()
    if (how !== 'waits for its turn') { w.turn.end(); await host().sessions.idle() }
    const organizing = await organize(w.c, w.session.sessionId)
    const held = how === 'gets ready' ? gate('ready') : undefined
    if (how === 'waits to go out again') env.refuseStart = 1
    const { messageId } = await organizing.send()
    if (held) await held.reached
    else await host().sessions.idle()
    if (how === 'waits to go out again') {
      // Behind an ordinary turn
      await send(w.c, w.session.sessionId, 'Go on')
      await w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.session.sessionId })
      await nextTurn(w.session.sessionId, 1)
      await w.c.call('session.retryMessage', { requestId: rid(), messageId })
    }
    expect(await w.c.call('handOver.plan', { sessionId: w.session.sessionId })).toMatchObject({ blocked: 'session_busy' })
    await expect(start(w.c, w.session.sessionId)).rejects.toMatchObject({ reason: 'handover.session_busy' })
    expect(host().db.select().from(s.handOvers).all()).toEqual([])
    if (how === 'works') {
      const asked = command(turnsOf(w.session.sessionId)[1]!)
      await vi.waitFor(async () => expect(await pending(w.c, w.session.sessionId)).toBe(1))
      await w.c.call('session.stop', { requestId: rid(), sessionId: w.session.sessionId, turnId: turnsOf(w.session.sessionId)[1]!.turnId })
      expect(await asked).toBe('deny')
    }
    held?.open()
  })

  it.each(['the session', 'a child'])('is kept off while %s compacts its context, which is no task to take over', async who => {
    const w = await atWork()
    const working = who === 'a child' ? (await child(w.agent, 'Captions')).turn : w.turn
    if (who === 'a child') { w.turn.end(); await host().sessions.idle() }
    const { messageId } = host().db.select().from(s.turns).where(eq(s.turns.id, working.turnId)).get()!
    host().db.update(s.messages).set({ command: 'compact' }).where(eq(s.messages.id, messageId)).run()
    expect(await w.c.call('handOver.plan', { sessionId: w.session.sessionId })).toMatchObject({ blocked: 'session_busy' })
    await expect(start(w.c, w.session.sessionId)).rejects.toMatchObject({ reason: 'handover.session_busy' })
    expect(host().db.select().from(s.handOvers).all()).toEqual([])
  })

  it('that works in a child is not taken over with the others', async () => {
    const w = await atWork()
    const [kid, organizing] = [await child(w.agent, 'Kid'), await child(w.agent, 'Memory')]
    await (await organize(w.c, organizing.sessionId)).send()
    organizing.turn.end()
    const memory = await nextTurn(organizing.sessionId, 1)
    const { handOverId } = await start(w.c, w.session.sessionId)
    const belongs = (id: string) => host().db.select().from(s.sessions).where(eq(s.sessions.id, id)).get()!.handOverId === handOverId
    expect([kid, organizing].map(({ sessionId }) => belongs(sessionId))).toEqual([true, false])
    const asked = command(memory.turn)
    await vi.waitFor(async () => expect(await pending(w.c, organizing.sessionId)).toBe(1))
    await w.c.call('handOver.end', { requestId: rid(), handOverId })
    expect(await pending(w.c, organizing.sessionId)).toBe(1)
    memory.turn.end()
    expect(await asked).toBe('deny')
  })
})

/** A second session of the same workspace, as the data allows it. */
async function sibling(c: Author, of: SessionSummary): Promise<SessionSummary> {
  const { workItemId, workDir, createdAt } = host().db.select().from(s.sessions).where(eq(s.sessions.id, of.sessionId)).get()!
  host().db.insert(s.sessions).values({ id: 'ses_second', workItemId, workDir, title: 'Second', agentKind: 'codex', createdAt: createdAt + 1 }).run()
  return summary(c, 'ses_second')
}

it('does not take a child out of another hand-over that runs', async () => {
  const w = await atWork()
  const first = await start(w.c, w.session.sessionId, limits(0))
  const kid = await child(w.agent, 'Kid')
  const second = await start(w.c, (await sibling(w.c, w.session)).sessionId, limits(1))
  expect(second).toMatchObject({ awaitingTask: true })
  await expect(kid.agent.call('generation.submit', picture('one'))).rejects.toMatchObject({ reason: 'handover.limit' })
  await w.c.call('handOver.end', { requestId: rid(), handOverId: first.handOverId })
  await quiet()
  expect(await summary(w.c, kid.sessionId)).toMatchObject({ activeTurnId: null })
  expect(host().db.select().from(s.sessions).where(eq(s.sessions.id, kid.sessionId)).get()).toMatchObject({ held: true, handOverId: first.handOverId })
})

it('does not take a request of another session in the same workspace for its own', async () => {
  const w = await atWork()
  const other = await sibling(w.c, w.session)
  await send(w.c, other.sessionId, 'Something else')
  const { jobId } = await (await nextTurn(other.sessionId)).agent.call('generation.submit', picture('Lost'))
  await vi.waitFor(async () => expect((await w.c.call('generation.get', { jobId })).status).toBe('unknown'), { timeout: 5000 })
  const { handOverId } = await start(w.c, w.session.sessionId)
  expect((await w.agent.call('generation.submit', picture('Lost'))).jobId).not.toBe(jobId)
  expect((await reportOf(w.c, handOverId)).used).toEqual(limits(1))
})

it.each(['by typing', 'in a report'])('sends the author’s text again whole, whatever it says about generation (%s)', async how => {
  const text = 'Make the film\n\nGeneration so far: nothing.\n\nThese generation jobs already exist. Do not make any videos.'
  const c = await author()
  const { sessionId }: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await start(c, sessionId)
  await send(c, sessionId, how === 'by typing' ? text : 'The task')
  let lead = await nextTurn(sessionId)
  if (how === 'in a report') {
    const kid = await child(lead.agent, 'Kid')
    await kid.agent.call('work.report', { requestId: rid(), kind: 'question', body: text })
    lead.turn.end()
    lead = await nextTurn(sessionId, 1)
  }
  const { jobId } = await lead.agent.call('generation.submit', picture('one'))
  lead.turn.end('failed')
  const again = await nextTurn(sessionId, how === 'by typing' ? 1 : 2)
  expect(again.turn.text).toContain(text)
  // The app's own list comes after it, and once
  expect(again.turn.text.split(jobId)).toHaveLength(2)
  expect(again.turn.text.indexOf(jobId)).toBeGreaterThan(again.turn.text.indexOf(text))
})

it('reports only what was changed after Start', async () => {
  const w = await atWork()
  const note = (title: string) => w.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', title, content: { text: 'x' } }] })
  await note('Before')
  const { handOverId } = await start(w.c, w.session.sessionId)
  await note('After')
  expect((await reportOf(w.c, handOverId)).changes.map(change => change.title)).toEqual(['After'])
  expect((await w.c.call('canvas.get')).nodes.map((node: NodeView) => node.title).sort()).toEqual(['After', 'Before'])
})

describe('Start does what the dialog said, or nothing', () => {
  const rows = () => host().db.select().from(s.handOvers).all()
  const ask = (c: Author, sessionId: string, extra: object) => c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(0), ...extra })

  it('refuses when a session that was idle has got a task', async () => {
    const w = await withOlderChild(), { sessionId } = w.session
    expect((await w.c.call('handOver.plan', { sessionId })).working).toBe(false)
    await w.wake()
    await expect(ask(w.c, sessionId, { working: false })).rejects.toMatchObject({ code: 'busy', reason: 'handover.changed' })
    expect(rows()).toEqual([])
    expect((await summary(w.c, sessionId)).handOver).toBeUndefined()
    // The new plan says so, and the same button then takes the task over
    expect((await w.c.call('handOver.plan', { sessionId })).working).toBe(true)
    expect(await ask(w.c, sessionId, { working: true })).toMatchObject({ awaitingTask: false })
  })

  it('refuses when the task it would have taken over has ended, and starts nothing', async () => {
    const w = await atWork(), { sessionId } = w.session
    w.turn.end()
    await quiet()
    await expect(ask(w.c, sessionId, { working: true })).rejects.toMatchObject({ code: 'busy', reason: 'handover.changed' })
    expect(rows()).toEqual([])
    expect(turnsOf(sessionId)).toHaveLength(1)
    expect(await ask(w.c, sessionId, { working: false })).toMatchObject({ awaitingTask: true })
  })

  it('answers the same request again with the hand-over it began, whatever has changed since', async () => {
    const w = await atWork(), { sessionId } = w.session
    const params = { requestId: rid(), sessionId, limits: limits(0), working: true }
    const first = await w.c.call('handOver.start', params)
    w.turn.end()
    await quiet()
    expect(await w.c.call('handOver.start', params)).toMatchObject({ handOverId: first.handOverId })
    expect(rows()).toHaveLength(1)
  })

  it('refuses a page from before the app was updated, in words, at work and idle', async () => {
    const w = await atWork(), { sessionId } = w.session
    await expect(ask(w.c, sessionId, {})).rejects.toMatchObject({ reason: 'handover.page_outdated', message: expect.stringContaining('Reload') })
    w.turn.end()
    await quiet()
    await expect(ask(w.c, sessionId, {})).rejects.toMatchObject({ reason: 'handover.page_outdated' })
    expect(rows()).toEqual([])
  })
})
