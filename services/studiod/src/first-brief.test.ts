// The first brief of a child reaches its Agent once, as the author has it now, and before anything they type to it. A real
// daemon and gateway with fake Agents. The Agent getting ready is where a start can be interrupted.
import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@vis/protocol'
import { and, eq, spaceSchema as s } from '@vis/storage'
import { author, crash, env, gate, handedOver, host, imageNow, limits, nextTurn, picture, rid, send, summary, useHandOverDaemon } from './fixtures/hand-over'

useHandOverDaemon()

type Client = Awaited<ReturnType<typeof author>>
type Kid = Awaited<ReturnType<typeof starting>>
const BRIEF = 'Only use the original photo', EDITED = 'Blue sky', TYPED = 'Add a border'
const quiet = () => host().sessions.idle()
const turnsOf = (sessionId: string) => env.turns.filter(turn => turn.sessionId === sessionId)
/** What the Agent got, turn by turn */
const got = (sessionId: string) => turnsOf(sessionId).map(turn => [...turn.text.matchAll(new RegExp(`${BRIEF}|${EDITED}|${TYPED}|And a frame|Use dark blue`, 'g'))].map(match => match[0]))
async function finishAll(c: Client, sessionId: string) {
  for (;;) {
    await quiet()
    const { activeTurnId } = await summary(c, sessionId)
    if (!activeTurnId) return
    env.turns.find(turn => turn.turnId === activeTurnId)!.end()
  }
}
const stop = async (c: Client, sessionId: string) => c.call('session.stop', { requestId: rid(), sessionId, turnId: (await summary(c, sessionId)).activeTurnId })
const goOn = (c: Client, sessionId: string) => c.call('session.resumeQueue', { requestId: rid(), sessionId })
const move = (c: Client, workItemId: string, status: string) => c.call('work.move', { requestId: rid(), workItemId, status })
const promote = (k: Kid) => k.c.call('work.reparent', { requestId: rid(), workItemId: k.workItemId, parentId: null })
/** A move that just stopped a turn may still change the item, so read and write until they fit */
const edit = (k: Kid, brief: string) => vi.waitFor(async () => {
  const { item } = await k.c.call('work.get', { workItemId: k.workItemId })
  await k.c.call('work.update', { requestId: rid(), workItemId: k.workItemId, brief, expectedRevision: item.revision })
})
/** The message box resumes a paused queue before it sends */
async function type(c: Client, sessionId: string, text = TYPED) {
  if ((await summary(c, sessionId)).queuePaused) await goOn(c, sessionId)
  await send(c, sessionId, text)
}
/** A child whose Agent is getting ready for the first time */
async function starting() {
  const c = await author()
  const parent: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  const ready = gate('ready')
  const { item } = await c.call('work.dispatch', { requestId: rid(), parentId: parent.workItemId, title: 'Cover', brief: BRIEF, agentKind: 'codex' })
  await ready.reached
  return { c, ready, parent, workItemId: item.workItemId as string, sessionId: item.sessions[0].sessionId as string }
}
async function stoppedAtStart() {
  const k = await starting()
  await stop(k.c, k.sessionId)
  k.ready.open()
  await quiet()
  return k
}
/** Starts the app again on what it has stored */
async function restart(k: Kid, image = imageNow()) {
  k.c = await crash(image)
  await quiet()
}
/** The versions before this rule left a brief that was never sent with its dead message, and nothing took it out. */
function asBefore({ workItemId, sessionId }: Kid) {
  const { db } = host()
  for (const brief of db.select().from(s.workMessages).where(and(eq(s.workMessages.workItemId, workItemId), eq(s.workMessages.kind, 'brief'))).all()) {
    if (brief.ackedAt === null || brief.deliveredAt !== null) continue
    const dead = db.select().from(s.messages).where(eq(s.messages.sessionId, sessionId)).all().find(message => message.workDeliveryId && message.text.includes(brief.id))!
    db.update(s.workMessages).set({ deliveryId: dead.workDeliveryId, ackedAt: null }).where(eq(s.workMessages.id, brief.id)).run()
  }
}
const waiting = () => host().db.select().from(s.workMessages).where(eq(s.workMessages.kind, 'brief')).all().filter(brief => brief.ackedAt === null)

describe('a first start that is interrupted', () => {
  const INTERRUPTED: Record<string, (k: Kid) => Promise<void>> = {
    async Stop(k) { await stop(k.c, k.sessionId); k.ready.open() },
    async 'a move to review and back'(k) { await move(k.c, k.workItemId, 'in_review'); k.ready.open(); await quiet(); await move(k.c, k.workItemId, 'in_progress') },
    async 'a refusal after Stop'(k) { const sending = gate('dispatch'); k.ready.open(); await sending.reached; await stop(k.c, k.sessionId); sending.refuse() },
    async 'a text typed before Stop'(k) { await send(k.c, k.sessionId, 'And a frame'); await stop(k.c, k.sessionId); k.ready.open() },
    async 'a crash after Stop'(k) { await stop(k.c, k.sessionId); const image = imageNow(); k.ready.open(); await quiet(); await restart(k, image) },
    async 'a restart after Stop'(k) { await stop(k.c, k.sessionId); k.ready.open(); await quiet(); await restart(k) },
    async 'a restart, then Stop'(k) {
      const image = imageNow(); k.ready.open(); await quiet(); env.turns.length = 0
      const again = gate('ready')
      k.c = await crash(image)
      await again.reached; await stop(k.c, k.sessionId); again.open()
    },
    async 'a parent that changed while it stopped'(k) {
      await stop(k.c, k.sessionId); await promote(k); k.ready.open(); await quiet()
      await k.c.call('work.reparent', { requestId: rid(), workItemId: k.workItemId, parentId: k.parent.workItemId })
    },
  }
  it.each(Object.keys(INTERRUPTED))('sends the brief once and before what the author types later, after %s', async how => {
    const k = await starting()
    await INTERRUPTED[how]!(k)
    await quiet()
    // Nothing starts before the author says something
    expect(turnsOf(k.sessionId)).toEqual([])
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    const all = [[BRIEF], ...(how.startsWith('a text') ? [['And a frame']] : []), [TYPED]]
    expect(got(k.sessionId)).toEqual(all)
    await restart(k)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual(all)
  })

  it.each(['todo', 'done'])('sends one brief, the edited one, when the card goes to %s and back before the Agent has stopped', async status => {
    const k = await starting()
    await stop(k.c, k.sessionId)
    await move(k.c, k.workItemId, status)
    await edit(k, EDITED)
    await move(k.c, k.workItemId, 'in_progress')
    k.ready.open()
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[EDITED]])
    await restart(k)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[EDITED]])
  })

  it.each(['edited', 'edited after a crash', 'cleared', 'cleared after a crash'])('goes by what the item says now, when the brief was %s', async how => {
    const k = await starting()
    await stop(k.c, k.sessionId)
    const image = imageNow()
    k.ready.open()
    await quiet()
    if (how.endsWith('crash')) await restart(k, image)
    await edit(k, how.startsWith('edited') ? EDITED : '')
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    const all = how.startsWith('edited') ? [[EDITED], [TYPED]] : [[TYPED]]
    expect(got(k.sessionId)).toEqual(all)
    expect(waiting()).toEqual([])
    await restart(k)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual(all)
  })

  it('sends brief and text once each when the app ends while the brief starts and the text waits', async () => {
    const k = await stoppedAtStart()
    const again = gate('ready')
    await type(k.c, k.sessionId)
    await again.reached
    const image = imageNow()
    again.open()
    await quiet()
    env.turns.length = 0
    await restart(k, image)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF], [TYPED]])
  })

  it('tries an Agent that cannot start twice for each act of the author, and not when the app starts', async () => {
    const k = await stoppedAtStart()
    // Its own attempts, not those of the parent, which hears of a failure in a turn of its own
    const attempts = () => host().db.select().from(s.turns).where(eq(s.turns.sessionId, k.sessionId)).all().length
    expect(attempts()).toBe(1)
    env.refuseStart = 2
    await type(k.c, k.sessionId)
    await vi.waitFor(async () => expect(await summary(k.c, k.sessionId)).toMatchObject({ queuePaused: true, activeTurnId: null }))
    await finishAll(k.c, k.parent.sessionId)
    expect([attempts(), env.refuseStart]).toEqual([3, 0])
    await restart(k)
    await finishAll(k.c, k.parent.sessionId)
    expect([attempts(), turnsOf(k.sessionId)]).toEqual([3, []])
    await goOn(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF], [TYPED]])
  })
})

describe('a refusal that the conversation no longer shows', () => {
  it.each([false, true])('still puts the brief before the text the author sends now (edited meanwhile: %s)', async edited => {
    const k = await starting()
    const sending = gate('dispatch')
    k.ready.open()
    await sending.reached
    const { messageId } = await send(k.c, k.sessionId, TYPED)
    await k.c.call('session.sendNow', { requestId: rid(), sessionId: k.sessionId, messageId })
    if (edited) await edit(k, EDITED)
    sending.refuse()
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[edited ? EDITED : BRIEF], [TYPED]])
  })

  it('still puts the brief first after a retry that was stopped', async () => {
    const k = await starting()
    const sending = gate('dispatch')
    k.ready.open()
    await sending.reached
    await stop(k.c, k.sessionId)
    sending.refuse()
    await quiet()
    const refused = host().db.select().from(s.messages).where(eq(s.messages.sessionId, k.sessionId)).get()!
    expect(refused.deliveryState).toBe('rejected')
    const again = gate('ready')
    await k.c.call('session.retryMessage', { requestId: rid(), messageId: refused.id })
    await again.reached
    await stop(k.c, k.sessionId)
    again.open()
    await quiet()
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF], [TYPED]])
  })
})

describe('a brief that was taken out', () => {
  const told = (sessionId: string) => host().db.select().from(s.events).where(eq(s.events.entityId, sessionId)).all().filter(event => event.type === 'session.updated').at(-1)!.payload as SessionSummary

  it('leaves no count and no button behind, also when the card is moved next', async () => {
    const k = await stoppedAtStart()
    await restart(k)
    expect(told(k.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    await edit(k, '')
    await goOn(k.c, k.sessionId)
    await quiet()
    expect(told(k.sessionId)).toMatchObject({ queuePaused: false, queuedMessageCount: 0 })
    await move(k.c, k.workItemId, 'in_review')
    expect(told(k.sessionId)).toMatchObject({ queuedMessageCount: 0 })
    expect(turnsOf(k.sessionId)).toEqual([])
  })

  it('is not sent by Retry of the message that carried it, which changes nothing', async () => {
    const k = await stoppedAtStart()
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    const messages = () => host().db.select().from(s.messages).where(eq(s.messages.sessionId, k.sessionId)).all()
    const before = messages(), refused = before.find(message => message.deliveryState === 'rejected')!
    await expect(k.c.call('session.retryMessage', { requestId: rid(), messageId: refused.id })).rejects.toMatchObject({ reason: 'session.work_batch_not_retryable' })
    expect(messages()).toEqual(before)
    expect(got(k.sessionId)).toEqual([[BRIEF], [TYPED]])
  })
})

describe('a child that is made top-level', () => {
  it('still gets a brief that is on its way, once', async () => {
    const k = await starting()
    await promote(k)
    k.ready.open()
    await finishAll(k.c, k.sessionId)
    await restart(k)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF]])
  })

  it('keeps a repeat the author asked for on the board', async () => {
    const k = await starting()
    k.ready.open()
    await finishAll(k.c, k.sessionId)
    await move(k.c, k.workItemId, 'todo')
    const again = gate('ready')
    await move(k.c, k.workItemId, 'in_progress')
    await again.reached
    await stop(k.c, k.sessionId)
    again.open()
    await quiet()
    await promote(k)
    await restart(k)
    expect(await summary(k.c, k.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    await goOn(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF], [BRIEF]])
  })

  it.each(['before', 'after', 'never'])('gets a repeat asked for while its Agent was getting ready, when it is moved %s that', async when => {
    const k = await starting()
    if (when === 'before') await promote(k)
    await move(k.c, k.workItemId, 'todo')
    await move(k.c, k.workItemId, 'in_progress')
    if (when === 'after') await promote(k)
    k.ready.open()
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF], [BRIEF]])
  })
})

describe('a brief that may have reached the Agent', () => {
  it.each(['Stop', 'a refusal', 'a crash'])('is not sent again when its receipt was unknown and a retry ended in %s', async how => {
    const k = await starting()
    env.before = async step => { if (step === 'dispatch') { env.before = undefined; throw new Error('Connection lost after it was sent') } }
    k.ready.open()
    await quiet()
    const lost = host().db.select().from(s.messages).where(eq(s.messages.sessionId, k.sessionId)).get()!
    expect(lost.deliveryState).toBe('unknown')
    const again = gate('ready')
    await k.c.call('session.retryMessage', { requestId: rid(), messageId: lost.id })
    await again.reached
    if (how === 'a refusal') env.refuseStart = 1
    const image = imageNow()
    if (how !== 'a refusal') await stop(k.c, k.sessionId)
    again.open()
    await quiet()
    if (how === 'a crash') await restart(k, image)
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId).flat()).toEqual([TYPED])
  })

  it('is not sent again after a turn without a start time, as old projects have them', async () => {
    const k = await starting()
    k.ready.open()
    await finishAll(k.c, k.sessionId)
    host().db.update(s.turns).set({ startedAt: null }).run()
    await restart(k)
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF], [TYPED]])
  })
})

describe('work that has begun without a brief', () => {
  it('gets none added in front of what the author types, also without a start time on its old turn', async () => {
    const c = await author()
    const root: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    const parent: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    const k: Kid = { c, ready: undefined as never, parent, workItemId: root.workItemId!, sessionId: root.sessionId }
    await send(c, k.sessionId, TYPED)
    await finishAll(c, k.sessionId)
    await c.call('work.reparent', { requestId: rid(), workItemId: k.workItemId, parentId: parent.workItemId })
    await edit(k, BRIEF)
    // Nothing but the delivered message says that this turn arrived
    host().db.update(s.turns).set({ startedAt: null }).where(eq(s.turns.sessionId, k.sessionId)).run()
    await restart(k)
    await type(k.c, k.sessionId, 'And a frame')
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[TYPED], ['And a frame']])
  })
})

describe('a project from before this rule, when it is opened', () => {
  it.each(['a child', 'top-level work now'])('starts nothing for a brief that a newer one has replaced (%s)', async place => {
    const k = await stoppedAtStart()
    await move(k.c, k.workItemId, 'todo')
    await edit(k, EDITED)
    await move(k.c, k.workItemId, 'in_progress')
    await finishAll(k.c, k.sessionId)
    if (place !== 'a child') await promote(k)
    asBefore(k)
    expect(waiting()).toHaveLength(1)
    await restart(k)
    expect(got(k.sessionId)).toEqual([[EDITED]])
    expect(waiting()).toEqual([])
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[EDITED], [TYPED]])
  })

  it.each(['a child', 'top-level work'])('starts nothing for a brief that was lost before the author wrote to it (%s)', async place => {
    const c = await author()
    let k: Kid
    if (place === 'a child') k = await stoppedAtStart()
    else {
      const ready = gate('ready')
      const { item } = await c.call('work.create', { requestId: rid(), title: 'Cover', brief: BRIEF, chat: { agentKind: 'codex' } })
      await ready.reached
      k = { c, ready, parent: undefined as never, workItemId: item.workItemId, sessionId: item.sessions[0].sessionId }
      await stop(c, k.sessionId)
      ready.open()
      await quiet()
    }
    // A child gets the brief first now, so what the older version did is written by hand
    if (place === 'a child') await promote(k)
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    if (place === 'a child') await k.c.call('work.reparent', { requestId: rid(), workItemId: k.workItemId, parentId: k.parent.workItemId })
    expect(got(k.sessionId)).toEqual([[TYPED]])
    expect(waiting()).toHaveLength(1)
    await restart(k)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[TYPED]])
    expect(waiting()).toEqual([])
  })

  // One window: Stop, a move to In review and back, which ends the pause, and the app opened again
  const stoppedThenMoved = async (place: string) => {
    let k: Kid
    if (place === 'a child') k = await stoppedAtStart()
    else {
      const c = await author(), ready = gate('ready')
      const { item } = await c.call('work.create', { requestId: rid(), title: 'Cover', brief: BRIEF, chat: { agentKind: 'codex' } })
      await ready.reached
      k = { c, ready, parent: undefined as never, workItemId: item.workItemId, sessionId: item.sessions[0].sessionId }
      await stop(c, k.sessionId)
      ready.open()
      await quiet()
    }
    await move(k.c, k.workItemId, 'in_review')
    await move(k.c, k.workItemId, 'in_progress')
    await quiet()
    expect(turnsOf(k.sessionId)).toEqual([])
    return k
  }
  it.each([['a child', EDITED], ['a child', ''], ['top-level work', EDITED], ['top-level work', '']])('starts nothing with a text that is no longer on the card (%s, now "%s")', async (place, text) => {
    const k = await stoppedThenMoved(place)
    await edit(k, text)
    await restart(k)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([])
    expect(waiting()).toEqual([])
    expect(await summary(k.c, k.sessionId)).toMatchObject({ queuedMessageCount: 0 })
    await type(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual(place === 'a child' && text ? [[EDITED], [TYPED]] : [[TYPED]])
  })
  it.each(['a child', 'top-level work'])('still starts what the author moved back to In progress, with the text on the card (%s)', async place => {
    const k = await stoppedThenMoved(place)
    await restart(k)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF]])
  })
  it('does not lose a start that only the end of the app cut off, also when the brief was edited meanwhile', async () => {
    const k = await starting()
    await edit(k, EDITED)
    const image = imageNow()
    k.ready.open()
    await quiet()
    env.turns.length = 0
    await restart(k, image)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[EDITED]])
  })

  it('keeps a repeat from the board that Stop held back, for Continue', async () => {
    const k = await starting()
    k.ready.open()
    await finishAll(k.c, k.sessionId)
    await move(k.c, k.workItemId, 'todo')
    const again = gate('ready')
    await move(k.c, k.workItemId, 'in_progress')
    await again.reached
    await stop(k.c, k.sessionId)
    again.open()
    await quiet()
    await restart(k)
    expect(await summary(k.c, k.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
    expect(turnsOf(k.sessionId)).toHaveLength(1)
    await goOn(k.c, k.sessionId)
    await finishAll(k.c, k.sessionId)
    expect(got(k.sessionId)).toEqual([[BRIEF], [BRIEF]])
  })

  it('leaves the rest of the batch to the restart, as before', async () => {
    const c = await author()
    const parent: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    const { item } = await c.call('work.dispatch', { requestId: rid(), parentId: parent.workItemId, title: 'Cover', brief: BRIEF, agentKind: 'codex', activate: false })
    const { sessionId } = item.sessions[0]
    await c.call('work.reply', { requestId: rid(), workItemId: item.workItemId, body: 'Use dark blue' })
    const ready = gate('ready')
    await move(c, item.workItemId, 'in_progress')
    await ready.reached
    await stop(c, sessionId)
    ready.open()
    await quiet()
    await type(c, sessionId)
    await finishAll(c, sessionId)
    expect(got(sessionId)).toEqual([[BRIEF], [TYPED]])
    const later = await crash(imageNow())
    await finishAll(later, sessionId)
    expect(got(sessionId)).toEqual([[BRIEF], [TYPED], ['Use dark blue']])
  })
})

describe('with a hand-over', () => {
  it('stays on hold after End, and goes first once the author writes to the child', async () => {
    const h = await handedOver(limits(0))
    const ready = gate('ready')
    const { item } = await h.agent.call('work.dispatch', { requestId: rid(), title: 'Cover', brief: BRIEF, agentKind: 'codex' })
    await ready.reached
    const { sessionId } = item.sessions[0]
    const ending = h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
    await vi.waitFor(() => expect(host().db.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()!.held).toBe(true))
    ready.open()
    await ending
    await goOn(h.c, sessionId)
    await quiet()
    expect(turnsOf(sessionId)).toEqual([])
    await type(h.c, sessionId)
    const { turn, agent } = await nextTurn(sessionId)
    // The brief is the app's, not the author's, so paid work stays refused until their own message
    await expect(agent.call('generation.submit', picture('x'))).rejects.toMatchObject({ reason: 'handover.ended' })
    turn.end()
    await finishAll(h.c, sessionId)
    expect(got(sessionId)).toEqual([[BRIEF], [TYPED]])
    expect(turnsOf(sessionId)[0]).not.toHaveProperty('handOver')
    expect(env.sent).toEqual([])
  })

  it('is no task of its own once its child is top-level: the author’s message is, inside a zero limit, and End stops it', async () => {
    const k = await stoppedAtStart()
    await promote(k)
    const { handOverId, awaitingTask } = await k.c.call('handOver.start', { requestId: rid(), sessionId: k.sessionId, limits: limits(0), working: false })
    expect(awaitingTask).toBe(true)
    await quiet()
    expect(turnsOf(k.sessionId)).toEqual([])
    await send(k.c, k.sessionId, TYPED)
    const { turn, agent } = await nextTurn(k.sessionId)
    expect(turn).toMatchObject({ text: TYPED, handOver: { role: 'lead' } })
    await expect(agent.call('generation.submit', picture('x'))).rejects.toMatchObject({ reason: 'handover.limit' })
    await k.c.call('handOver.end', { requestId: rid(), handOverId })
    await quiet()
    await restart(k)
    expect(got(k.sessionId)).toEqual([[TYPED]])
    expect(await summary(k.c, k.sessionId)).toMatchObject({ activeTurnId: null })
    expect(env.sent).toEqual([])
  })
})
