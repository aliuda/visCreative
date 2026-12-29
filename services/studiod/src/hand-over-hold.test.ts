// RFC 0062: once a hand-over has ended, or a child has left it, nothing that belonged to it starts, sends or spends until
// the author acts on it. Every end is tried against everything in the app that starts work by itself.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeView, SessionSummary, WorkStatus } from '@vis/protocol'
import { eq, spaceSchema as s } from '@vis/storage'
import {
  author, batchDone, child, client, crash, env, gate, handedOver, host, imageAtClose, imageNow, limits, nextTurn, picture, rid, script, send, summary, useHandOverDaemon, withOlderChild,
} from './fixtures/hand-over'
import { unwatchTurns, watchTurns } from './fixtures/hand-over-turns'

vi.mock('./keep-awake', () => ({ createKeepAwake: () => ({ hold: () => {}, release: () => {} }) }))
useHandOverDaemon()

/** For what comes by itself. On a loaded Windows runner one call can take longer than the default second of vi.waitFor. */
const SOON = { timeout: 5000 }

// The one rule behind all of this, checked on every turn any test here starts: its session was not on hold
let held: string[] = []
const recordTurns = () => {
  const { db } = host()
  db.$client.function('vis_test_held', { directOnly: false }, (id: unknown) => { held.push(String(id)); return null })
  db.$client.exec(`create temp trigger if not exists turn_while_held after insert on main.turns
    when (select held from main.sessions where id = new.session_id) begin select vis_test_held(new.id); end`)
}
beforeEach(() => { held = []; recordTurns() })
afterEach(() => { expect(held).toEqual([]) })

type World = Awaited<ReturnType<typeof running>>
async function running(max = limits(5)) {
  // A child from before the hand-over is no part of it; what it writes waits for the lead meanwhile
  const { c, session, old, wake } = await withOlderChild()
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: max, working: false })
  await send(c, session.sessionId, 'The task')
  const lead = await nextTurn(session.sessionId, 1)
  await wake()
  const kid = await child(lead.agent, 'Kid')
  return { c, session, old, handOverId, lead, kid, spent: 0, opened: () => {}, image: imageAtClose() }
}
const report = (w: Pick<World, 'c' | 'handOverId'>) => w.c.call('handOver.report', { handOverId: w.handOverId })
const turnRows = () => host().db.select().from(s.turns).all()
const move = (w: World, workItemId: string, status: WorkStatus) => w.c.call('work.move', { requestId: rid(), workItemId, status })
const restart = async (w: World, image: Buffer) => { w.opened(); w.c = await crash(image); recordTurns() }
const itemOf = (w: World, who: 'lead' | 'kid') => who === 'lead' ? w.session.workItemId! : w.kid.workItemId
const sessionOf = (w: World, who: 'lead' | 'kid') => who === 'lead' ? w.session.sessionId : w.kid.sessionId

/** The author takes one work item out of the task. Approval needs a report first, and reopening is an act that starts work again. */
const TAKEN = {
  'to do': (w: World, id: string) => move(w, id, 'todo'),
  done: (w: World, id: string) => move(w, id, 'done'),
  recalled: (w: World, id: string) => w.c.call('work.recall', { requestId: rid(), workItemId: id }),
  'under another item': async (w: World, id: string) => {
    const other: SessionSummary = await w.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    // An item with children cannot be moved below another one
    if (id === w.session.workItemId) for (const kid of [w.kid, w.old]) await w.c.call('work.reparent', { requestId: rid(), workItemId: kid.workItemId, parentId: null })
    await w.c.call('work.reparent', { requestId: rid(), workItemId: id, parentId: other.workItemId })
  },
  'sent to review': (w: World, id: string) => w.c.call('work.submitReview', { requestId: rid(), workItemId: id }),
  deleted: (w: World, id: string) => w.c.call('work.delete', { requestId: rid(), workItemId: id }),
}
type Taken = keyof typeof TAKEN

type End = { who: 'lead' | 'kid'; reason: string | null; run(w: World): Promise<unknown> }
/** Ends whatever turn this session has now, also one that a restart gave it. */
async function endTurn(w: World, sessionId: string) {
  await host().sessions.idle()
  const { activeTurnId } = await summary(w.c, sessionId)
  env.turns.find(turn => turn.turnId === activeTurnId)?.end()
  await host().sessions.idle()
}
/** The child reports, and the lead has read it. */
async function finish(w: World) {
  if ((await summary(w.c, w.kid.sessionId)).activeTurnId) await w.kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Done' })
  await endTurn(w, w.kid.sessionId)
  await endTurn(w, w.session.sessionId)
  await endTurn(w, w.session.sessionId)
  await host().handOver.watch()
}
const ENDS = {
  End: { who: 'lead', reason: 'author', run: w => w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId }) },
  Stop: { who: 'lead', reason: 'author', run: async w => w.c.call('session.stop', { requestId: rid(), sessionId: w.session.sessionId, turnId: (await summary(w.c, w.session.sessionId)).activeTurnId }) },
  finished: { who: 'lead', reason: 'finished', run: finish },
  errors: { who: 'lead', reason: 'errors', run: async w => {
    const before = env.turns.filter(turn => turn.sessionId === w.session.sessionId).length
    w.lead.turn.end('failed')
    ;(await nextTurn(w.session.sessionId, before)).turn.end('failed')
    await host().sessions.idle()
  } },
  restart: { who: 'lead', reason: 'restarted', run: w => restart(w, imageNow()) },
  ...Object.fromEntries((Object.keys(TAKEN) as Taken[]).map(how => [`lead ${how}`, { who: 'lead', reason: 'author', run: w => TAKEN[how](w, w.session.workItemId!) }])) as Record<`lead ${Taken}`, End>,
  ...Object.fromEntries((Object.keys(TAKEN) as Taken[]).map(how => [`child ${how}`, { who: 'kid', reason: null, run: w => TAKEN[how](w, w.kid.workItemId) }])) as Record<`child ${Taken}`, End>,
} satisfies Record<string, End>
type EndName = keyof typeof ENDS
/** Every way to end one, and the same with a crash after the commit, before any Agent was stopped. */
const LEAD: EndName[] = ['End', 'Stop', 'errors', 'restart', 'lead done']
const KID: EndName[] = ['child done']
const LEADS_TAKEN = (Object.keys(TAKEN) as Taken[]).map(how => `lead ${how}` as const), KIDS_TAKEN = (Object.keys(TAKEN) as Taken[]).map(how => `child ${how}` as const)
const CRASHED: EndName[] = ['End', 'finished', 'errors', 'lead done', 'child done']

type Start = {
  /** Sets it up while the hand-over runs. What it returns lets it happen, after the end. */
  arm(w: World, end: EndName): Promise<(w: World) => Promise<unknown> | unknown>
  ends: EndName[]
  crashed?: EndName[]
  /** The end waits for an Agent that this holds back */
  during?: true
  /** What is true afterwards besides that nothing started */
  then?(w: World, end: EndName): Promise<void>
}
const drafts = async (w: World, end: EndName) => {
  await w.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Old question' })
  // The lead would go on with a message of the author, so it cannot be waiting once the task has finished
  if (end !== 'finished') await send(w.c, w.session.sessionId, 'Later')
  if (end !== 'finished') await send(w.c, w.kid.sessionId, 'Later')
}
/** The author wants the child's work changed while no slot is free: their feedback waits. */
async function waitForSlot(w: World) {
  await w.kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Review me' })
  w.kid.turn.end()
  await host().sessions.idle()
  await w.c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: env.studiod.spaces.workSlots.view().bySpace.find(row => row.spaceId === env.spaceId)!.used })
  expect((await w.c.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'reject', feedback: 'Draw it again' })).queued).toBe(true)
}
const starts: Record<string, Start> = {
  'the next message that waits': { arm: async (w, end) => { await drafts(w, end); return () => {} }, ends: [...LEAD, 'finished', ...KID] },
  'a message that never reached the Agent': { arm: async (w, end) => {
    if (end === 'child done') await send(w.c, w.kid.sessionId, 'More')
    else await w.kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Report' })
    const held = gate('ready')
    ;(end === 'child done' ? w.kid : w.lead).turn.end()
    await held.reached
    return () => held.refuse()
  }, ends: ['End', 'Stop', 'lead done', ...KID] },
  'the message of Send now': { arm: async (w, end) => {
    const target = end === 'child done' ? w.kid.sessionId : w.session.sessionId
    const { messageId } = await send(w.c, target, 'Now')
    const held = gate('interrupt')
    const now = w.c.call('session.sendNow', { requestId: rid(), sessionId: target, messageId }).catch(() => {})
    await held.reached
    return async () => { held.open(); await now }
  }, ends: ['End', 'lead done', ...KID] },
  'a restart': { arm: async (w, end) => {
    await drafts(w, end)
    return w => restart(w, w.image.read())
  }, ends: ['End', 'Stop', 'finished', 'errors', ...LEADS_TAKEN, ...KIDS_TAKEN] },
  'a freed slot': { arm: async w => {
    await waitForSlot(w)
    return async w => { await w.c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 32 }); env.studiod.spaces.workSlots.drain() }
  }, ends: ['End', 'Stop', 'errors', 'restart', ...LEADS_TAKEN.filter(end => end !== 'lead under another item'), 'child done', 'child recalled', 'child under another item', 'child deleted'], crashed: ['End', 'lead done', 'child done'] },
  'other work that changes': { arm: async (w, end) => {
    await drafts(w, end)
    return w => w.c.call('work.create', { requestId: rid(), title: 'Something else' })
  }, ends: [...LEAD, 'finished', ...KID], crashed: ['End', 'child done'] },
  'news about a stopped Agent': { arm: async w => {
    const held = gate('interrupt')
    return async () => { held.open(); w.kid.turn.end('failed') }
  }, ends: ['errors', 'lead to do', 'child to do', 'child under another item'] },
  'the memory organizer': { arm: async w => {
    host().db.update(s.sessions).set({ agentModel: 'model-a' }).where(eq(s.sessions.id, w.session.sessionId)).run()
    await w.c.call('memory.setSession', { requestId: rid(), sessionId: w.session.sessionId })
    await w.c.call('memory.setAutoOrganize', { requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', everyDone: 1, budget: { maxItems: 50, maxChars: 10_000 } } })
    const { item: { workItemId } } = await w.c.call('work.create', { requestId: rid(), title: 'Something else' })
    return async w => {
      await move(w, workItemId, 'done')
      await endTurn(w, w.old.sessionId)
      expect(host().autoOrganize(() => true)).toBeNull()
    }
  }, ends: ['End', 'Stop', 'errors', 'finished', 'restart'], crashed: ['End'] },
  'an Agent that was just starting': { arm: async (w, end) => {
    const target = end === 'child done' ? w.kid : w.lead
    await send(w.c, target.turn.sessionId, 'More')
    const held = gate('dispatch')
    target.turn.end()
    await held.reached
    const before = env.turns.length
    return async () => {
      held.open()
      await vi.waitFor(() => expect(env.turns.length).toBeGreaterThan(before), SOON)
      // Even if it got the message, it reaches nothing
      const { token } = env.turns.at(-1)!
      await expect(client({ kind: 'agent', token }).then(late => late.call('generation.submit', picture('late')))).rejects.toThrow()
    }
  }, ends: ['End', 'Stop', 'lead done', ...KID] },
  'calls of an Agent that is being stopped': { arm: async (w, end) => {
    const held = gate('interrupt')
    return async () => {
      const { agent } = end === 'child done' ? w.kid : w.lead
      for (const [method, params] of [['generation.submit', picture('late')], ['work.dispatch', { requestId: rid(), title: 'Late', brief: 'x', agentKind: 'codex' }]] as const) await expect(agent.call(method, params)).rejects.toThrow()
      held.open()
    }
  }, during: true, ends: ['End', 'Stop', 'lead done', ...KID] },
  'a paid job that waits': { arm: async (w, end) => {
    env.hold = true
    // Three jobs of the author take every place at the service
    for (let n = 0; n < 3; n++) await w.c.call('generation.submit', picture(`Block ${n}`))
    await vi.waitFor(() => expect(env.sent).toHaveLength(3), SOON)
    await (end === 'child done' ? w.kid : w.lead).agent.call('generation.submit', picture('waits'))
    return () => { env.hold = false }
  }, ends: [...LEAD, ...KID], crashed: ['End', 'child done'] },
  'the next step of a batch': { arm: async (w, end) => {
    const { scriptNodeId } = await script(w.c)
    env.hold = true
    for (let n = 0; n < 2; n++) await w.c.call('generation.submit', picture(`Block ${n}`))
    const { batchId } = await (end === 'child done' ? w.kid : w.lead).agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
    await vi.waitFor(() => expect(env.sent).toHaveLength(3), SOON)
    w.spent = 1
    return async w => { env.hold = false; await batchDone(w.c, batchId) }
  }, ends: [...LEAD, ...KID], crashed: ['End', 'child done'] },
  'a local render': { arm: async (w, end) => {
    const { agent } = end === 'child done' ? w.kid : w.lead
    await agent.call('generation.submit', picture('plate'))
    w.spent = 1
    const main = async () => { const node: NodeView = (await w.c.call('canvas.get')).nodes[0]; return { nodeId: node.nodeId, ...node.slots.find(slot => slot.slotKey === 'main')! } }
    await vi.waitFor(async () => expect((await main()).content.type).toBe('asset'), SOON)
    let asked = 0, open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    env.processing = async () => { asked++; await gate }
    // The app waits for this before it can stop
    w.opened = open
    const { nodeId, slotId, revision } = await main()
    const { taskId } = await agent.call('media.process', { requestId: rid(), operation: 'image.crop', nodeId, slotId, expectedRevision: revision, params: { x: 0, y: 0, w: 1, h: 1 } })
    await vi.waitFor(() => expect(asked).toBe(1), SOON)
    return async w => {
      open()
      await vi.waitFor(async () => expect((await w.c.call('media.get', { taskId })).status).toBe('failed'), SOON)
      expect(asked).toBe(1)
    }
  }, ends: [...LEAD, ...KID], crashed: ['End', 'child done'] },
}

async function tryCell(name: EndName, start: Start, crashed: boolean) {
  const end: End = ENDS[name], w = await running()
  const fire = await start.arm(w, name)
  const before = turnRows().map(turn => turn.id)
  const ended = end.run(w)
  if (!start.during) await ended
  // An end that has returned is stored, so it is read once. Waiting would also accept one that only the watch timer brought.
  if (crashed) await restart(w, w.image.read())
  else if (end.reason === 'restarted') { /* the restart itself ended it */ }
  else if (!start.during) expect((await report(w)).status).toBe(end.reason ? 'ended' : 'active')
  else await vi.waitFor(async () => expect((await report(w)).status).toBe(end.reason ? 'ended' : 'active'), SOON)
  if (end.reason) expect((await report(w)).endReason).toBe(end.reason)
  const members = end.reason ? [w.session.sessionId, w.kid.sessionId] : [sessionOf(w, end.who)]
  // Everything since the end was stored counts, whatever session it is in, and also what a restart started before this line.
  // Only the older child is no part of it, and the rest of the task when a child has left.
  const known = new Set(end.reason === 'restarted' ? before : w.image.turns())
  const others = new Set([w.old.sessionId, ...end.reason ? [] : [w.session.sessionId]])
  const sent = env.sent.length
  await fire(w)
  await ended
  await host().sessions.idle()
  await host().handOver.watch()
  await host().generation.pump()
  await host().sessions.idle()
  expect(turnRows().filter(turn => !known.has(turn.id) && !others.has(turn.sessionId)).map(turn => [turn.sessionId === w.session.sessionId ? 'lead' : turn.sessionId === w.kid.sessionId ? 'kid' : 'other', turn.status])).toEqual([])
  // Still on hold, not only quiet
  expect(members.map(isHeld)).toEqual(members.map(() => true))
  expect(env.sent.slice(sent)).toEqual([])
  expect((await report(w)).used).toEqual(limits(w.spent))
  await start.then?.(w, name)
}

for (const [name, start] of Object.entries(starts)) describe(name, () => {
  it.each(start.ends)('does not start anything after: %s', async end => { await tryCell(end, start, false) })
  if (start.crashed) it.each(start.crashed)('does not start anything after: %s, and a crash before the Agents were stopped', async end => { await tryCell(end, start, true) })
})

const isHeld = (sessionId: string) => host().db.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()!.held
const turnsOf = (sessionId: string) => turnRows().filter(turn => turn.sessionId === sessionId).length
const quiet = async () => { await host().sessions.idle(); await host().handOver.watch(); await host().sessions.idle() }

it.each(['End', 'a move of the lead', 'a crash'] as const)('takes back the message that lets a failed turn go on, and starts nothing: %s', async how => {
  const w = await running()
  // In one step: the message is queued, and its turn has not begun
  w.lead.turn.end('failed')
  const image = imageNow()
  if (how === 'End') await host().handOver.end({ requestId: rid(), handOverId: w.handOverId })
  if (how === 'a move of the lead') host().work.move({ requestId: rid(), workItemId: w.session.workItemId!, status: 'todo' })
  if (how === 'a crash') await restart(w, image)
  const turns = turnsOf(w.session.sessionId)
  await quiet()
  expect(await report(w)).toMatchObject({ status: 'ended', retries: 1 })
  expect(turnsOf(w.session.sessionId)).toBe(turns)
  expect(await summary(w.c, w.session.sessionId)).toMatchObject({ queuedMessageCount: 0, activeTurnId: null })
})

it.each(['End', 'Stop', 'finished', 'errors', 'restart', ...LEADS_TAKEN.filter(end => end !== 'lead deleted' && end !== 'lead under another item')] as EndName[])('keeps what an older child wrote in sight, and sends it once when the author goes on, after: %s', async end => {
  const w = await running(), { sessionId } = w.session
  await w.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Old question' })
  await ENDS[end].run(w)
  expect((await report(w)).status).toBe('ended')
  await quiet()
  const asked = () => env.turns.filter(turn => turn.sessionId === sessionId && turn.text.includes('Old question'))
  expect(asked()).toEqual([])
  // Done work is archived, and the page can still open it
  const { sessions } = await w.c.call('session.list', { includeArchived: true })
  expect(sessions.find((item: SessionSummary) => item.sessionId === sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
  // The button in the queue: Continue, or Reopen work and send where the work is not in progress
  const { status } = (await w.c.call('work.get', { workItemId: w.session.workItemId })).item
  await (status === 'in_progress' ? w.c.call('session.resumeQueue', { requestId: rid(), sessionId }) : w.c.call('work.reopen', { requestId: rid(), workItemId: w.session.workItemId, resumeSessionId: sessionId }))
  await vi.waitFor(() => expect(asked()).toHaveLength(1), SOON)
  expect(asked()[0]).not.toHaveProperty('handOver')
  await quiet()
  asked()[0]!.end()
  await quiet()
  expect(asked()).toHaveLength(1)
  expect(await summary(w.c, sessionId)).toMatchObject({ queuePaused: false, queuedMessageCount: 0 })
})

describe('a hand-over that waits for its task', () => {
  /** An older child has asked something since Start, or before it. */
  async function prepared(before?: (w: Awaited<ReturnType<typeof withOlderChild>>) => Promise<unknown>, asks = true) {
    const w = await withOlderChild()
    await before?.(w)
    const turns = turnsOf(w.session.sessionId)
    const { handOverId, awaitingTask } = await w.c.call('handOver.start', { requestId: rid(), sessionId: w.session.sessionId, limits: limits(0), working: false })
    expect(awaitingTask).toBe(true)
    if (asks) {
      await w.wake()
      await w.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Old question' })
    }
    await quiet()
    expect(turnsOf(w.session.sessionId)).toBe(turns)
    return { ...w, handOverId }
  }
  type Prepared = Awaited<ReturnType<typeof prepared>>
  const ends: Record<string, (p: Prepared) => Promise<unknown>> = {
    End: p => p.c.call('handOver.end', { requestId: rid(), handOverId: p.handOverId }),
    'a move': async p => {
      await p.c.call('work.move', { requestId: rid(), workItemId: p.session.workItemId, status: 'done' })
      await p.c.call('work.move', { requestId: rid(), workItemId: p.session.workItemId, status: 'in_progress' })
    },
    'a restart': async p => { p.c = await crash(imageNow()); recordTurns() },
  }
  const asked = (p: Prepared) => env.turns.filter(turn => turn.sessionId === p.session.sessionId && turn.text.includes('Old question'))

  it.each(Object.keys(ends))('hands what waited to an ordinary turn, once, after %s without a task', async how => {
    const p = await prepared()
    await ends[how]!(p)
    await quiet()
    expect(asked(p)).toHaveLength(1)
    expect(asked(p)[0]).not.toHaveProperty('handOver')
    expect(isHeld(p.session.sessionId)).toBe(false)
    asked(p)[0]!.end()
    await quiet()
    expect(turnsOf(p.session.sessionId)).toBe(2)
  })
  it.each(['End', 'a move', 'a restart'])('keeps a task that had no turn yet waiting after %s, with what waited before it', async how => {
    const p = await prepared()
    // Stored, and everything after the commit is still to come
    const sent = host().sessions.sendMessage({ requestId: rid(), sessionId: p.session.sessionId, text: 'The task', refs: [] })
    expect(sent.deliveryState).toBe('submitted')
    // Called here and not through the gateway, so the end is stored before that turn can start
    if (how === 'End') await host().handOver.end({ requestId: rid(), handOverId: p.handOverId })
    else if (how === 'a move') host().work.move({ requestId: rid(), workItemId: p.session.workItemId!, status: 'done' })
    else await ends[how]!(p)
    await quiet()
    expect(turnsOf(p.session.sessionId)).toBe(1)
    expect(isHeld(p.session.sessionId)).toBe(true)
    if (how === 'a move') return
    expect(await summary(p.c, p.session.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1, activeTurnId: null })
    const before = env.turns.length
    await p.c.call('session.resumeQueue', { requestId: rid(), sessionId: p.session.sessionId })
    await vi.waitFor(() => expect(env.turns).toHaveLength(before + 1), SOON)
    const turn = env.turns.at(-1)!
    expect(turn).toMatchObject({ sessionId: p.session.sessionId, text: 'The task' })
    expect(turn).not.toHaveProperty('handOver')
    turn.end()
    await quiet()
    expect(asked(p)).toHaveLength(1)
  })
  it('never keeps the task behind a queue the author had paused', async () => {
    const p = await prepared(async w => {
      await send(w.c, w.session.sessionId, 'Wait')
      await w.c.call('session.stop', { requestId: rid(), sessionId: w.session.sessionId, turnId: (await nextTurn(w.session.sessionId, 1)).turn.turnId })
      await host().sessions.idle()
    })
    expect((await summary(p.c, p.session.sessionId)).queuePaused).toBe(true)
    // A button of the page sends it as it is; only the message box resumes the queue first
    await send(p.c, p.session.sessionId, 'Break it into shots', { source: 'task' })
    expect((await nextTurn(p.session.sessionId, 2)).turn).toMatchObject({ text: 'Break it into shots', handOver: { role: 'lead' } })
  })
  it('lets the author’s task go before mail they retried, and counts on neither until then', async () => {
    const p = await prepared(async w => {
      await w.wake()
      env.refuseStart = 2
      await w.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Lost question' })
      w.old.turn.end()
      await quiet()
    }, false)
    const turns = turnsOf(p.session.sessionId)
    const lost = host().db.select().from(s.messages).all().find(message => message.sessionId === p.session.sessionId && message.deliveryState === 'rejected' && message.text.includes('Lost question'))!
    await p.c.call('session.retryMessage', { requestId: rid(), messageId: lost.id })
    await quiet()
    expect(turnsOf(p.session.sessionId)).toBe(turns)
    expect(await summary(p.c, p.session.sessionId)).toMatchObject({ queuedMessageCount: 0, handOver: { awaitingTask: true } })
    // Work elsewhere that waits for a slot must not count on this session to give its own back
    expect(host().work.goesOn(p.session.workItemId!)).toBe(false)
    await send(p.c, p.session.sessionId, 'The task')
    expect((await nextTurn(p.session.sessionId, 1)).turn).toMatchObject({ text: 'The task', handOver: { role: 'lead' } })
  })
})

describe('a brief of top-level work that waits when it is handed over', () => {
  it.each(['stopped, then a restart', 'started again on the board, then stopped'])('is the task that goes on (%s)', async how => {
    let c = await author()
    const { item: { workItemId } } = await c.call('work.create', { requestId: rid(), title: 'Cover', brief: 'Paint eight illustrations' })
    const start = () => c.call('work.move', { requestId: rid(), workItemId, status: 'in_progress', agentKind: 'codex' })
    const sessionId = (await start()).item.sessions[0].sessionId as string
    const first = await nextTurn(sessionId)
    if (how.startsWith('started')) { await c.call('work.move', { requestId: rid(), workItemId, status: 'todo' }); await start() }
    await c.call('session.stop', { requestId: rid(), sessionId, turnId: first.turn.turnId })
    await quiet()
    if (how.startsWith('stopped')) { c = await crash(imageNow()); recordTurns(); await quiet() }
    expect(await summary(c, sessionId)).toMatchObject({ queuedMessageCount: 1, queuedMailOnly: true })
    expect((await c.call('handOver.plan', { sessionId })).working).toBe(true)
    const { handOverId, awaitingTask } = await c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(0), working: true })
    expect(awaitingTask).toBe(false)
    const { turn, agent } = await nextTurn(sessionId, 1)
    expect(turn).toMatchObject({ text: expect.stringContaining('Paint eight illustrations'), handOver: { role: 'lead' } })
    await expect(agent.call('generation.submit', picture('x'))).rejects.toMatchObject({ reason: 'handover.limit' })
    await send(c, sessionId, 'Only describe the lighting')
    await c.call('handOver.end', { requestId: rid(), handOverId })
    await quiet()
    expect(env.sent).toEqual([])
    expect(turnsOf(sessionId)).toBe(2)
    expect(await summary(c, sessionId)).toMatchObject({ activeTurnId: null, queuePaused: true, queuedMessageCount: 1 })
  })
})

describe('what lifts it', () => {
  /** Both have a message of the author that waits, and the hand-over is over. */
  async function ended() {
    const w = await running()
    await w.kid.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Which one?' })
    const { messageId } = await send(w.c, w.session.sessionId, 'Later')
    await send(w.c, w.kid.sessionId, 'Later')
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    expect([isHeld(w.session.sessionId), isHeld(w.kid.sessionId)]).toEqual([true, true])
    return { ...w, messageId }
  }
  type Ended = Awaited<ReturnType<typeof ended>>
  const lead: Record<string, (w: Ended) => unknown> = {
    'a message': w => send(w.c, w.session.sessionId, 'Go on'),
    'a button of the page that sends a task': w => send(w.c, w.session.sessionId, 'Adapt this chapter', { source: 'task' }),
    'Send now': w => w.c.call('session.sendNow', { requestId: rid(), sessionId: w.session.sessionId, messageId: w.messageId }),
    Continue: w => w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.session.sessionId }),
    'a retried message': w => {
      const { messageId } = turnRows().find(turn => turn.id === w.lead.turn.turnId)!
      host().db.update(s.messages).set({ deliveryState: 'unknown' }).where(eq(s.messages.id, messageId)).run()
      return w.c.call('session.retryMessage', { requestId: rid(), messageId })
    },
    'a move back to In progress': async w => { await move(w, w.session.workItemId!, 'todo'); await move(w, w.session.workItemId!, 'in_progress') },
    'reopening it': async w => { await move(w, w.session.workItemId!, 'done'); await w.c.call('work.reopen', { requestId: rid(), workItemId: w.session.workItemId, note: 'Go on' }) },
    'reopening it with what waits': async w => { await move(w, w.session.workItemId!, 'done'); await w.c.call('work.reopen', { requestId: rid(), workItemId: w.session.workItemId, resumeSessionId: w.session.sessionId }) },
  }
  it.each(Object.keys(lead))('on the lead: %s', async how => {
    const w = await ended(), turns = turnsOf(w.session.sessionId)
    await lead[how]!(w)
    await vi.waitFor(() => expect(turnsOf(w.session.sessionId)).toBe(turns + 1), SOON)
    // Only what they acted on
    expect([isHeld(w.session.sessionId), isHeld(w.kid.sessionId)]).toEqual([false, true])
  })

  const kid: Record<string, (w: Ended) => unknown> = {
    'feedback on its work': async w => { await w.c.call('work.submitReview', { requestId: rid(), workItemId: w.kid.workItemId }); await w.c.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'reject', feedback: 'Again' }) },
    'starting it again': async w => { await move(w, w.kid.workItemId, 'todo'); await w.c.call('work.activate', { requestId: rid(), workItemId: w.kid.workItemId }) },
    'a reply': w => w.c.call('work.reply', { requestId: rid(), workItemId: w.kid.workItemId, body: 'The first' }),
  }
  it.each(Object.keys(kid))('on a child: %s', async how => {
    const w = await ended(), turns = turnsOf(w.kid.sessionId)
    await kid[how]!(w)
    await vi.waitFor(() => expect(turnsOf(w.kid.sessionId)).toBe(turns + 1), SOON)
    expect([isHeld(w.session.sessionId), isHeld(w.kid.sessionId)]).toEqual([true, false])
  })

  // Every caller of releaseHold is in one of the two lists above, or is Start. The same request again is no new act.
  it.each([...Object.keys(lead).map(how => ['lead', how] as const), ...Object.keys(kid).map(how => ['kid', how] as const)])('not the same request once more, after a later hand-over has ended (%s: %s)', async (who, how) => {
    const w = await ended()
    const calls: [string, unknown][] = []
    const c = { ...w.c, call: (method: string, params: unknown = {}) => { calls.push([method, params]); return w.c.call(method, params) } }
    const target = who === 'lead' ? w.session.sessionId : w.kid.sessionId, turns = turnsOf(target)
    await (who === 'lead' ? lead : kid)[how]!({ ...w, c })
    await vi.waitFor(() => expect(turnsOf(target)).toBe(turns + 1), SOON)
    await host().sessions.idle()
    const params = { requestId: rid(), sessionId: w.session.sessionId, limits: limits(0), working: true }
    const { handOverId } = await w.c.call('handOver.start', params)
    await host().sessions.idle()
    await send(w.c, w.session.sessionId, 'Waits')
    await send(w.c, w.kid.sessionId, 'Waits')
    await w.c.call('handOver.end', { requestId: rid(), handOverId })
    await quiet()
    const before = turnRows().length
    expect(isHeld(target)).toBe(true)
    for (const [method, again] of [...calls, ['handOver.start', params]] as const) await w.c.call(method, again).catch(() => {})
    await quiet()
    expect(isHeld(target)).toBe(true)
    expect(turnRows()).toHaveLength(before)
  })

  it.each(['a rejection without feedback', 'a move from review to In progress', 'Continue when nothing waits'])('not %s, which asks for nothing', async how => {
    const w = await running()
    const waits = how !== 'Continue when nothing waits'
    if (waits) await send(w.c, w.kid.sessionId, 'Later')
    await w.kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Report' })
    w.kid.turn.end()
    await host().sessions.idle()
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    if (how === 'a rejection without feedback') await w.c.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'reject' })
    else if (how === 'Continue when nothing waits') await w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.kid.sessionId })
    else await move(w, w.kid.workItemId, 'in_progress')
    await quiet()
    expect(isHeld(w.kid.sessionId)).toBe(true)
    expect(turnsOf(w.kid.sessionId)).toBe(1)
    if (!waits) return
    // It waits in sight, and Continue is there for it
    expect(await summary(w.c, w.kid.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    await w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.kid.sessionId })
    expect((await nextTurn(w.kid.sessionId, 1)).turn.text).toBe('Later')
  })

  it.each([['the lead', 'typed', { text: 'My answer' }], ['the lead', 'by a button', { text: 'My answer', source: 'task' }], ['a child', 'as a reply', {}], ['a child', 'as feedback', {}]] as const)('and what the author said reaches %s (%s)', async (who, how, message) => {
    const w = await ended()
    const target = who === 'the lead' ? w.session.sessionId : w.kid.sessionId
    if (who === 'the lead') await w.c.call('session.sendMessage', { requestId: rid(), sessionId: target, refs: [], ...message })
    else if (how === 'as a reply') await w.c.call('work.reply', { requestId: rid(), workItemId: w.kid.workItemId, body: 'My answer' })
    else {
      await w.c.call('work.submitReview', { requestId: rid(), workItemId: w.kid.workItemId })
      await w.c.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'reject', feedback: 'My answer' })
    }
    await vi.waitFor(async () => {
      await endTurn(w, target)
      expect(env.turns.some(turn => turn.sessionId === target && turn.text.includes('My answer'))).toBe(true)
    }, SOON)
  })

  it.each(['during the hand-over', 'before it'])('a reply to a child that the author had stopped %s', async when => {
    const w = await running()
    const stop = () => w.c.call('session.stop', { requestId: rid(), sessionId: w.kid.sessionId, turnId: w.kid.turn.turnId })
    await w.kid.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Which one?' })
    if (when === 'during the hand-over') await stop()
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    if (when === 'before it') host().db.update(s.sessions).set({ queuePaused: true }).where(eq(s.sessions.id, w.kid.sessionId)).run()
    await w.c.call('work.reply', { requestId: rid(), workItemId: w.kid.workItemId, body: 'The first' })
    expect((await nextTurn(w.kid.sessionId, 1)).turn.text).toContain('The first')
  })

  it.each([['In review', false], ['To do', false], ['To do', true]])('a reply stays in sight where the child cannot run yet, and goes out once by the button above the conversation (%s, with a typed message: %s)', async (where, typed) => {
    const w = await running()
    await w.kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Report' })
    w.kid.turn.end()
    await host().sessions.idle()
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    if (where === 'To do') await move(w, w.kid.workItemId, 'todo')
    await w.c.call('work.reply', { requestId: rid(), workItemId: w.kid.workItemId, body: 'One more thing' })
    if (typed) await send(w.c, w.kid.sessionId, 'And in blue')
    await quiet()
    expect(await summary(w.c, w.kid.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    expect(turnsOf(w.kid.sessionId)).toBe(1)
    await w.c.call('work.reopen', { requestId: rid(), workItemId: w.kid.workItemId, resumeSessionId: w.kid.sessionId })
    await w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.kid.sessionId })
    const texts = () => env.turns.filter(turn => turn.sessionId === w.kid.sessionId).map(turn => turn.text)
    await vi.waitFor(async () => { await endTurn(w, w.kid.sessionId); expect(texts()).toHaveLength(typed ? 3 : 2) }, SOON)
    await endTurn(w, w.kid.sessionId)
    expect(texts().filter(text => text.includes('One more thing'))).toHaveLength(1)
    expect(texts().filter(text => text.includes('Do it'))).toHaveLength(1)
  })

  it.each(['a rejection without feedback', 'a move from review to In progress'])('not reopening a session where nothing waits, although %s waited for a slot', async how => {
    const w = await running()
    await w.kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Report' })
    w.kid.turn.end()
    await host().sessions.idle()
    await w.c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 1 })
    if (how === 'a rejection without feedback') await w.c.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'reject' })
    else await move(w, w.kid.workItemId, 'in_progress')
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    expect(await summary(w.c, w.kid.sessionId)).toMatchObject({ queuedMessageCount: 0 })
    await expect(w.c.call('work.reopen', { requestId: rid(), workItemId: w.kid.workItemId, resumeSessionId: w.kid.sessionId })).rejects.toMatchObject({ reason: 'work.queued_message_required' })
    expect(isHeld(w.kid.sessionId)).toBe(true)
  })

  it('not a message of spaces, while one with something attached goes out', async () => {
    const w = await ended()
    const blank = { requestId: rid(), sessionId: w.session.sessionId, text: ' \n  ', refs: [] as object[] }
    await expect(w.c.call('session.sendMessage', blank)).rejects.toMatchObject({ code: 'invalid_params' })
    await quiet()
    expect(isHeld(w.session.sessionId)).toBe(true)
    const { idMap } = await w.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', content: { text: 'x' } }] })
    await w.c.call('session.sendMessage', { ...blank, refs: [{ nodeId: idMap.n, versionPolicy: 'latest-at-execution' }] })
    expect(isHeld(w.session.sessionId)).toBe(false)
  })

  const other: Record<string, (w: Ended) => unknown> = {
    'another permission mode': w => w.c.call('session.setApprovalMode', { requestId: rid(), sessionId: w.session.sessionId, mode: 'auto' }),
    'another name': w => w.c.call('session.rename', { requestId: rid(), sessionId: w.session.sessionId, title: 'Another' }),
    'work on another item': w => w.c.call('work.reply', { requestId: rid(), workItemId: w.old.workItemId, body: 'Go on' }),
    'an edit on the canvas': w => w.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', content: { text: 'x' } }] }),
  }
  it.each(Object.keys(other))('not: %s', async how => {
    const w = await ended(), turns = [turnsOf(w.session.sessionId), turnsOf(w.kid.sessionId)]
    await other[how]!(w)
    await quiet()
    expect([isHeld(w.session.sessionId), isHeld(w.kid.sessionId)]).toEqual([true, true])
    expect([turnsOf(w.session.sessionId), turnsOf(w.kid.sessionId)]).toEqual(turns)
  })

  // While it runs: which of the acts that take a child out also ask for work
  it.each([['to do', true], ['done', true], ['recalled', true], ['under another item', true], ['sent to review', true], ['deleted', true]] as const)('a child taken out of the task (%s) waits for the author', async (how, expected) => {
    const w = await running()
    await TAKEN[how](w, w.kid.workItemId)
    expect(isHeld(w.kid.sessionId)).toBe(expected)
    expect((await report(w)).status).toBe('active')
  })
  it.each(['approved', 'moved back to In progress', 'rejected without feedback', 'reopened'] as const)('a child that is %s', async how => {
    const w = await running()
    if (how === 'reopened') w.kid = await child(w.lead.agent, 'Reviewed by the lead', { reviewBy: 'parent' })
    await w.kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Report' })
    w.kid.turn.end()
    await host().sessions.idle()
    if (how === 'reopened') {
      // The lead's own approval keeps it in the task
      w.lead.turn.end()
      const { agent } = await nextTurn(w.session.sessionId, 2)
      await agent.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'approve' })
      await w.c.call('work.reopen', { requestId: rid(), workItemId: w.kid.workItemId, note: 'Once more' })
    } else if (how === 'approved') await w.c.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'approve' })
    else if (how === 'rejected without feedback') await w.c.call('work.review', { requestId: rid(), workItemId: w.kid.workItemId, decision: 'reject' })
    else await move(w, w.kid.workItemId, 'in_progress')
    // Rejecting without a word does not take it out of the task, and it was not on hold
    expect(isHeld(w.kid.sessionId)).toBe(how === 'approved' || how === 'moved back to In progress')
    if (how === 'reopened') expect((await nextTurn(w.kid.sessionId, 1)).turn).not.toHaveProperty('handOver')
    expect((await report(w)).status).toBe('active')
  })
})

describe('the first brief', () => {
  const texts = (sessionId: string) => env.turns.filter(turn => turn.sessionId === sessionId).map(turn => turn.text)
  /** Every turn it takes until nothing waits. */
  async function drain(c: World['c'], sessionId: string) {
    for (let turns = -1; turns !== texts(sessionId).length;) {
      turns = texts(sessionId).length
      await host().sessions.idle()
      const { activeTurnId } = await summary(c, sessionId)
      env.turns.find(turn => turn.turnId === activeTurnId)?.end()
      await host().sessions.idle()
    }
  }
  /** The end of a turn changes the revision as well. */
  const describeWork = (c: World['c'], workItemId: string) => vi.waitFor(async () => c.call('work.update', { requestId: rid(), workItemId, brief: 'Only the original photo', expectedRevision: (await c.call('work.get', { workItemId })).item.revision }), SOON)
  /** The task once, the follow-up once, and never the follow-up alone first. */
  function inOrder(sessionId: string, followUp = 'Use a blue border') {
    const all = texts(sessionId)
    expect(all.filter(text => text.includes('Only the original photo'))).toHaveLength(1)
    expect(all.filter(text => text.includes(followUp))).toHaveLength(1)
    expect(all.findIndex(text => text.includes('Only the original photo'))).toBe(0)
  }
  async function dispatched(when: 'before the hand-over' | 'during it' | 'while no slot was free') {
    const c = await author()
    const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    await send(c, session.sessionId, 'Plan')
    const lead = await nextTurn(session.sessionId)
    const params = { requestId: rid(), title: 'Cover', brief: 'Only the original photo', agentKind: 'codex' }
    const start = async () => (await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: limits(0), working: true })).handOverId
    let handOverId = when === 'during it' ? await start() : ''
    if (when === 'while no slot was free') await c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 1 })
    const { item, queued } = await (when === 'while no slot was free' ? c.call('work.dispatch', { ...params, parentId: session.workItemId }) : lead.agent.call('work.dispatch', { ...params, activate: false }))
    expect(queued).toBe(when === 'while no slot was free')
    handOverId ||= await start()
    await c.call('handOver.end', { requestId: rid(), handOverId })
    await host().sessions.idle()
    const sessionId = item.sessions[0].sessionId as string
    expect(isHeld(sessionId)).toBe(true)
    return { c, sessionId, workItemId: item.workItemId as string }
  }

  it.each([['before the hand-over', ''], ['during it', ''], ['while no slot was free', ''], ['before the hand-over', 'and again waits for a slot'], ['before the hand-over', 'and the app restarts'], ['while no slot was free', 'and again waits for a slot, and the app restarts']] as const)('comes before a message typed to a child that was dispatched %s, by the button above the conversation %s', async (when, then) => {
    const k = await dispatched(when)
    let { c } = k
    await send(c, k.sessionId, 'Use a blue border')
    await c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: then.includes('slot') ? 1 : 32 })
    if (then === 'and the app restarts') { c = await crash(imageNow()); recordTurns() }
    const { queued } = await c.call('work.reopen', { requestId: rid(), workItemId: k.workItemId, resumeSessionId: k.sessionId })
    await c.call('session.resumeQueue', { requestId: rid(), sessionId: k.sessionId })
    expect(queued).toBe(then.includes('slot'))
    if (then.endsWith('slot, and the app restarts')) { c = await crash(imageNow()); recordTurns() }
    if (queued) { await c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 32 }); env.studiod.spaces.workSlots.drain() }
    await nextTurn(k.sessionId)
    await drain(c, k.sessionId)
    inOrder(k.sessionId)
  })

  it.each(['the reply that waits', 'feedback', 'a move from review and a message', 'starting it on the board'])('comes with %s too, whatever starts the child', async how => {
    const { c, sessionId, workItemId } = await dispatched('before the hand-over')
    const say = { requestId: rid(), workItemId }
    if (how === 'the reply that waits') {
      await c.call('work.reply', { ...say, body: 'Use a blue border' })
      await c.call('work.reopen', { requestId: rid(), workItemId, resumeSessionId: sessionId })
    } else if (how === 'starting it on the board') {
      await send(c, sessionId, 'Use a blue border')
      await c.call('work.activate', say)
    } else {
      await c.call('work.move', { ...say, status: 'in_review' })
      if (how === 'feedback') await c.call('work.review', { requestId: rid(), workItemId, decision: 'reject', feedback: 'Use a blue border' })
      else {
        await c.call('work.move', { requestId: rid(), workItemId, status: 'in_progress' })
        await quiet()
        // The move alone still starts nothing
        expect(texts(sessionId)).toEqual([])
        await send(c, sessionId, 'Use a blue border')
      }
    }
    await nextTurn(sessionId)
    await drain(c, sessionId)
    inOrder(sessionId)
  })

  it('stays first when the Agent could not start with it and something was typed meanwhile', async () => {
    const { c, sessionId, workItemId } = await dispatched('before the hand-over')
    const starting = gate('ready')
    await c.call('work.activate', { requestId: rid(), workItemId })
    await starting.reached
    await send(c, sessionId, 'Use a blue border')
    starting.refuse()
    await nextTurn(sessionId)
    await drain(c, sessionId)
    inOrder(sessionId)
  })

  it('is not written twice while it waits, nor again once the child has had it', async () => {
    const w = await running()
    // Its brief waits for the end of a start that the author's End overtakes
    const starting = gate('ready')
    const { item } = await w.lead.agent.call('work.dispatch', { requestId: rid(), title: 'Cover', brief: 'Only the original photo', agentKind: 'codex' })
    const sessionId = item.sessions[0].sessionId as string
    await starting.reached
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    starting.refuse()
    await quiet()
    await move(w, item.workItemId, 'todo')
    await w.c.call('work.activate', { requestId: rid(), workItemId: item.workItemId })
    await send(w.c, sessionId, 'Use a blue border')
    await nextTurn(sessionId)
    await drain(w.c, sessionId)
    inOrder(sessionId)
    // In another hand-over, which it joins while the lead works
    const leads = texts(w.session.sessionId).length
    await send(w.c, w.session.sessionId, 'Next')
    await nextTurn(w.session.sessionId, leads)
    const { handOverId } = await w.c.call('handOver.start', { requestId: rid(), sessionId: w.session.sessionId, limits: limits(0), working: true })
    await w.c.call('handOver.end', { requestId: rid(), handOverId })
    await move(w, item.workItemId, 'todo')
    expect(isHeld(sessionId)).toBe(true)
    await send(w.c, sessionId, 'Now in green')
    await w.c.call('work.reopen', { requestId: rid(), workItemId: item.workItemId, resumeSessionId: sessionId })
    await drain(w.c, sessionId)
    expect(texts(sessionId).at(-1)).toBe('Now in green')
    inOrder(sessionId)
  })

  it('is not made of a description the author adds to a child that has begun', async () => {
    const c = await author()
    const parent: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    await c.call('work.reparent', { requestId: rid(), workItemId: session.workItemId, parentId: parent.workItemId })
    await send(c, session.sessionId, 'Hello')
    ;(await nextTurn(session.sessionId)).turn.end()
    await host().sessions.idle()
    await describeWork(c, session.workItemId!)
    await send(c, session.sessionId, 'Go on')
    expect((await nextTurn(session.sessionId, 1)).turn.text).toBe('Go on')
    await drain(c, session.sessionId)
    expect(texts(session.sessionId).join()).not.toContain('Only the original photo')
  })

  /** Top-level work with a description, whose session has never had a turn. */
  async function untouchedRoot(how: string) {
    const c = await author()
    const brief = 'Only the original photo'
    let sessionId: string
    if (how === 'moved back from review') {
      const { item: { workItemId } } = await c.call('work.create', { requestId: rid(), title: 'Cover', brief })
      await c.call('work.move', { requestId: rid(), workItemId, status: 'in_review' })
      sessionId = (await c.call('work.move', { requestId: rid(), workItemId, status: 'in_progress', agentKind: 'codex' })).item.sessions[0].sessionId
    } else if (how === 'a child until then') {
      const parent: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
      const { item: { workItemId, sessions } } = await c.call('work.dispatch', { requestId: rid(), parentId: parent.workItemId, title: 'Cover', brief, agentKind: 'codex', activate: false })
      for (const status of ['in_review', 'in_progress']) await c.call('work.move', { requestId: rid(), workItemId, status })
      await c.call('work.reparent', { requestId: rid(), workItemId, parentId: null })
      sessionId = sessions[0].sessionId
    } else {
      const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
      await describeWork(c, session.workItemId!)
      sessionId = session.sessionId
    }
    await quiet()
    expect(texts(sessionId)).toEqual([])
    return { c, sessionId }
  }
  const ROOTS = ['moved back from review', 'a child until then', 'described before its first turn']
  it.each(ROOTS)('does not go before the task of top-level work that is handed over (%s)', async how => {
    const { c, sessionId } = await untouchedRoot(how)
    const { handOverId, awaitingTask } = await c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(0), working: false })
    expect(awaitingTask).toBe(true)
    await send(c, sessionId, 'Use a blue border')
    const { turn, agent } = await nextTurn(sessionId)
    expect(turn).toMatchObject({ text: 'Use a blue border', handOver: { role: 'lead' } })
    await expect(agent.call('generation.submit', picture('x'))).rejects.toMatchObject({ reason: 'handover.limit' })
    await c.call('handOver.end', { requestId: rid(), handOverId })
    await quiet()
    expect(await summary(c, sessionId)).toMatchObject({ activeTurnId: null, queuedMessageCount: 0 })
    expect(env.sent).toEqual([])
    expect(texts(sessionId)).toEqual(['Use a blue border'])
  })
  it.each(ROOTS)('is not added to what the author types to ordinary top-level work (%s)', async how => {
    const { c, sessionId } = await untouchedRoot(how)
    await send(c, sessionId, 'Use a blue border')
    await nextTurn(sessionId)
    await drain(c, sessionId)
    expect(texts(sessionId)).toEqual(['Use a blue border'])
  })
})

describe('work that waits for a slot', () => {
  /** Runs something as if the page had this project open. */
  async function inProject<T>(spaceId: string, run: () => Promise<T>) {
    const before = env.spaceId
    env.spaceId = spaceId
    try { return await run() } finally { env.spaceId = before }
  }
  /** Every slot is taken: by the lead, by its older child and by an independent session at work. */
  async function full(holderSpace = env.spaceId) {
    const holder = await inProject(holderSpace, async () => {
      const c = await author()
      const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
      await send(c, session.sessionId, 'Other work')
      return { c, session, ...await nextTurn(session.sessionId) }
    })
    const w = await running()
    await endTurn(w, w.old.sessionId)
    await waitForSlot(w)
    await endTurn(w, w.session.sessionId)
    await endTurn(w, w.session.sessionId)
    await quiet()
    return { w, holder, withHolder: <T>(run: () => Promise<T>) => inProject(holderSpace, run) }
  }
  const slots = () => env.studiod.spaces.workSlots

  it('ends a blocked hand-over even while a different project has an active turn', async () => {
    const { w } = await full(env.studiod.spaces.create('Another film').spaceId)
    expect(await report(w)).toMatchObject({ status: 'ended', endReason: 'no_slot' })
    expect(turnsOf(w.kid.sessionId)).toBe(1)
  })

  it('keeps the hand-over open while somebody who has one works, and runs in it once one is free', async () => {
    const { w, holder, withHolder } = await full()
    expect((await report(w)).status).toBe('active')
    await withHolder(() => holder.c.call('work.move', { requestId: rid(), workItemId: holder.session.workItemId, status: 'done' }))
    slots().drain()
    const { turn } = await nextTurn(w.kid.sessionId, 1)
    expect(turn.text).toContain('Draw it again')
    expect(turn.handOver).toMatchObject({ role: 'child' })
  })

  it.each(['is done', 'fails', 'is stopped', 'cannot go on'])('ends the hand-over when the last one working in this project %s', async how => {
    const { w, holder, withHolder } = await full()
    expect((await report(w)).status).toBe('active')
    if (how === 'cannot go on') {
      // Messages that will not start by themselves free no slot either
      await withHolder(async () => {
        await send(holder.c, holder.session.sessionId, 'Later')
        host().db.update(s.sessions).set({ queuePaused: true }).where(eq(s.sessions.id, holder.session.sessionId)).run()
      })
      holder.turn.end()
    } else if (how === 'is stopped') await holder.c.call('session.stop', { requestId: rid(), sessionId: holder.session.sessionId, turnId: holder.turn.turnId })
    else holder.turn.end(how === 'fails' ? 'failed' : 'completed')
    await withHolder(() => host().sessions.idle())
    await quiet()
    const ended = await report(w)
    expect(ended).toMatchObject({ status: 'ended', endReason: 'no_slot' })
    expect(ended.waiting[0]).toMatchObject({ kind: 'unstarted' })
    // A slot that frees up later starts nothing
    await w.c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 32 })
    slots().drain()
    await quiet()
    expect(turnsOf(w.kid.sessionId)).toBe(1)
    // The feedback is still there when the author starts it
    await w.c.call('work.activate', { requestId: rid(), workItemId: w.kid.workItemId })
    expect((await nextTurn(w.kid.sessionId, 1)).turn.text).toContain('Draw it again')
  })

  it.each([[false, false], [true, false], [false, true]])('goes on with the feedback, once and without the first brief, by the button above the conversation (no slot free yet: %s, after a message typed there: %s)', async (full, typed) => {
    const w = await running()
    await endTurn(w, w.old.sessionId)
    await waitForSlot(w)
    await endTurn(w, w.session.sessionId)
    await endTurn(w, w.session.sessionId)
    await vi.waitFor(async () => { await quiet(); expect((await report(w)).endReason).toBe('no_slot') }, SOON)
    if (!full) await w.c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 32 })
    if (typed) {
      // What the message box calls. The work is not in progress, so it waits like the feedback.
      await w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.kid.sessionId })
      await send(w.c, w.kid.sessionId, 'And in blue')
      await quiet()
      expect(await summary(w.c, w.kid.sessionId)).toMatchObject({ queuePaused: true })
      expect(turnsOf(w.kid.sessionId)).toBe(1)
    }
    // What “Reopen and send” calls
    await w.c.call('work.reopen', { requestId: rid(), workItemId: w.kid.workItemId, resumeSessionId: w.kid.sessionId })
    await w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.kid.sessionId })
    if (full) {
      await quiet()
      expect(turnsOf(w.kid.sessionId)).toBe(1)
      await w.c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 32 })
      slots().drain()
    }
    if (typed) {
      const message = await nextTurn(w.kid.sessionId, 1)
      expect(message.turn.text).toBe('And in blue')
      message.turn.end()
    }
    const { turn } = await nextTurn(w.kid.sessionId, typed ? 2 : 1)
    expect(turn.text).toContain('Draw it again')
    turn.end()
    await quiet()
    expect(env.turns.filter(turn => turn.sessionId === w.kid.sessionId && turn.text.includes('Draw it again'))).toHaveLength(1)
    expect(env.turns.filter(turn => turn.sessionId === w.kid.sessionId && turn.text.includes('Do it'))).toHaveLength(1)
  })

  it('starts the work instead when the last one who works is deleted', async () => {
    const { w, holder, withHolder } = await full()
    await withHolder(() => holder.c.call('work.delete', { requestId: rid(), workItemId: holder.session.workItemId }))
    slots().drain()
    expect((await nextTurn(w.kid.sessionId, 1)).turn.handOver).toMatchObject({ role: 'child' })
  })
})

describe('other Agents and other sessions', () => {
  it('refuses a lead that wants to go on with a held child, and tells it what to do instead; a new hand-over is not kept open by it', async () => {
    const w = await running()
    await send(w.c, w.kid.sessionId, 'Later')
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    await send(w.c, w.session.sessionId, 'Go on')
    const ordinary = await nextTurn(w.session.sessionId, 2)
    await expect(ordinary.agent.call('work.reply', { requestId: rid(), workItemId: w.kid.workItemId, body: 'Go on' })).rejects.toMatchObject({ reason: 'handover.held', message: expect.stringContaining('dispatch a new child') })
    ordinary.turn.end()
    // Otherwise it would be a task that still runs
    await w.c.call('session.stop', { requestId: rid(), sessionId: w.old.sessionId, turnId: w.old.turn.turnId })
    await host().sessions.idle()

    const { handOverId } = await w.c.call('handOver.start', { requestId: rid(), sessionId: w.session.sessionId, limits: limits(1), working: false })
    await send(w.c, w.session.sessionId, 'Another task')
    const lead = await nextTurn(w.session.sessionId, 3)
    await expect(lead.agent.call('work.reply', { requestId: rid(), workItemId: w.kid.workItemId, body: 'Go on' })).rejects.toMatchObject({ reason: 'handover.held' })
    lead.turn.end()
    await quiet()
    expect(await report({ c: w.c, handOverId })).toMatchObject({ status: 'ended', endReason: 'finished' })
    expect(turnsOf(w.kid.sessionId)).toBe(1)
  })

  it.each([false, true])('does not wake another session with news about a lead that was moved below it (crash: %s)', async crashed => {
    const c = await author()
    const parent: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    const h = await handedOver()
    const image = imageAtClose()
    await h.c.call('work.reparent', { requestId: rid(), workItemId: h.session.workItemId, parentId: parent.workItemId })
    const now = crashed ? await crash(image.read()) : h.c
    await quiet()
    expect(turnsOf(parent.sessionId)).toBe(0)
    expect(turnsOf(h.session.sessionId)).toBe(1)
    expect((await summary(now, parent.sessionId)).queuedMessageCount).toBe(0)
  })

  it.each(['while the task runs', 'after the end'])('sends what a child had written to the author, not to the parent it is moved under %s', async when => {
    const w = await running(limits(0))
    const parent: SessionSummary = await w.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    const sister = await child(w.lead.agent, 'Sister')
    await w.kid.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Can you draw this?' })
    await sister.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'And mine?' })
    if (when === 'after the end') await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    await w.c.call('work.reparent', { requestId: rid(), workItemId: w.kid.workItemId, parentId: parent.workItemId })
    await quiet()
    expect(turnsOf(parent.sessionId)).toBe(0)
    const mail = () => host().db.select().from(s.workMessages).all().filter(message => message.kind === 'question').map(message => [message.body, message.to, message.targetSessionId])
    expect(mail()).toEqual([['Can you draw this?', 'user', null], ['And mine?', 'parent', w.session.sessionId]])
    // The other child's report is still delivered where it belongs
    if (when === 'after the end') await w.c.call('session.resumeQueue', { requestId: rid(), sessionId: w.session.sessionId })
    else w.lead.turn.end()
    const { turn } = await nextTurn(w.session.sessionId, 2)
    expect(turn.text).toContain('And mine?')
    expect(turn.text).not.toContain('Can you draw this?')
  })

  it('tells the page at once when mail reaches a session on hold', async () => {
    const w = await running()
    await finish(w)
    expect(await report(w)).toMatchObject({ endReason: 'finished' })
    expect(await summary(w.c, w.session.sessionId)).toMatchObject({ queuePaused: false, queuedMessageCount: 0 })
    const events = () => host().db.select().from(s.events).all().filter(event => event.type === 'session.updated' && event.entityId === w.session.sessionId)
    const before = events().length
    await w.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Late question' })
    expect(events().slice(before).map(event => event.payload)).toContainEqual(expect.objectContaining({ queuePaused: true, queuedMessageCount: 1 }))
    // Also when it goes to another session, and when it comes back
    const last = () => events().at(-1)!.payload
    const parent: SessionSummary = await w.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    await w.c.call('work.reparent', { requestId: rid(), workItemId: w.old.workItemId, parentId: null })
    expect(last()).toMatchObject({ queuePaused: false, queuedMessageCount: 0 })
    await w.c.call('work.reparent', { requestId: rid(), workItemId: w.old.workItemId, parentId: parent.workItemId })
    await w.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Another question' })
    await w.c.call('work.reparent', { requestId: rid(), workItemId: w.old.workItemId, parentId: w.session.workItemId })
    expect(last()).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
  })

  it('shows a former lead the hand-over it is in now, and its own report after that', async () => {
    const h = await handedOver(limits(0))
    h.turn.end()
    await quiet()
    const c = await author()
    const parent: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    await c.call('work.reparent', { requestId: rid(), workItemId: h.session.workItemId, parentId: parent.workItemId })
    await send(c, h.session.sessionId, 'Now for them')
    const { turn } = await nextTurn(h.session.sessionId, 1)
    const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId: parent.sessionId, limits: limits(0), working: true })
    expect((await summary(c, h.session.sessionId)).handOver).toMatchObject({ handOverId, leadSessionId: parent.sessionId, status: 'active' })
    expect(await h.report()).toMatchObject({ handOverId: h.handOverId, endReason: 'finished' })
    turn.end()
    await c.call('handOver.end', { requestId: rid(), handOverId })
    expect((await summary(c, h.session.sessionId)).handOver).toMatchObject({ handOverId: h.handOverId, status: 'ended' })
  })

  it('may finish beside a child the author stopped, whose message stays in sight', async () => {
    const w = await running()
    await send(w.c, w.kid.sessionId, 'Later')
    await w.c.call('session.stop', { requestId: rid(), sessionId: w.kid.sessionId, turnId: w.kid.turn.turnId })
    await endTurn(w, w.session.sessionId)
    await vi.waitFor(async () => { await endTurn(w, w.session.sessionId); await quiet(); expect(await report(w)).toMatchObject({ endReason: 'finished' }) }, SOON)
    expect(isHeld(w.kid.sessionId)).toBe(true)
    expect(await summary(w.c, w.kid.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    expect(turnsOf(w.kid.sessionId)).toBe(1)
  })

  it('keeps a message that a button of the page sent during the task', async () => {
    const w = await running()
    await send(w.c, w.session.sessionId, 'Adapt this chapter', { source: 'task' })
    await w.c.call('handOver.end', { requestId: rid(), handOverId: w.handOverId })
    await quiet()
    expect(await summary(w.c, w.session.sessionId)).toMatchObject({ queuedMessageCount: 1, queuePaused: true, activeTurnId: null })
  })
})

describe('projects', () => {
  it('ends it when the project is deleted, before the batch can ask for more, and starts nothing after it is restored', async () => {
    const w = await running(limits(9))
    await send(w.c, w.session.sessionId, 'Later')
    const { scriptNodeId } = await script(w.c)
    env.hold = true
    for (let n = 0; n < 2; n++) await w.c.call('generation.submit', picture(`Block ${n}`))
    await w.lead.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
    await vi.waitFor(() => expect(env.sent).toHaveLength(3), SOON)
    const held = gate('interrupt')
    const deleted = w.c.call('space.delete', { requestId: rid(), spaceId: env.spaceId })
    await held.reached
    env.hold = false
    await new Promise(resolve => setTimeout(resolve, 100))
    held.open()
    await deleted
    expect(env.sent).toHaveLength(3)
    await w.c.call('space.restore', { requestId: rid(), spaceId: env.spaceId })
    recordTurns()
    const c = await author(), turns = turnRows().length
    await quiet()
    expect(await c.call('handOver.report', { handOverId: w.handOverId })).toMatchObject({ status: 'ended', endReason: 'author' })
    expect(turnRows()).toHaveLength(turns)
    expect(env.sent).toHaveLength(3)
    expect([isHeld(w.session.sessionId), isHeld(w.kid.sessionId)]).toEqual([true, true])
  })

  it('ends one that a restored backup of a written work brings back', async () => {
    const novel = await (await author()).call('writing.createWork', { requestId: rid(), name: 'Novel', source: { kind: 'file', fileName: 'novel.md', body: '# One\n\nText\n' }, split: { level: 1, chapters: [{ index: 0, title: 'One' }] } })
    env.spaceId = novel.workId
    const h = await handedOver(limits(0))
    await send(h.c, h.session.sessionId, 'Later')
    // A backup is refused when it holds anything but the app's own tables
    unwatchTurns(host().db)
    const { path } = await h.c.call('writing.backupExport', { requestId: rid(), targetDir: env.dir })
    watchTurns(host().db)
    env.spaceId = (await h.c.call('writing.backupRestore', { requestId: rid(), path })).spaceId
    const c = await author()
    recordTurns()
    watchTurns(host().db)
    await quiet()
    expect(host().db.select().from(s.handOvers).all()).toMatchObject([{ status: 'ended', endReason: 'restarted' }])
    // Restoring gives sessions no new IDs
    expect(isHeld(h.session.sessionId)).toBe(true)
    expect(turnRows()).toHaveLength(1)
    expect((await summary(c, h.session.sessionId)).queuePaused).toBe(true)
  })
})
