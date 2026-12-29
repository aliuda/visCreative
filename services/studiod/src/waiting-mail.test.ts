// Mail that cannot start a turn by itself, because the queue is paused or the work is not in progress. A real daemon and
// gateway with fake Agents, in ordinary sessions and after a hand-over that never got its task.
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@vis/protocol'
import { eq, spaceSchema as s } from '@vis/storage'
import { author, crash, env, host, imageNow, limits, nextTurn, rid, send, summary, useHandOverDaemon, withOlderChild } from './fixtures/hand-over'

useHandOverDaemon()

type Client = Awaited<ReturnType<typeof author>>
const TYPED = 'Add a border'
const quiet = () => host().sessions.idle()
const turnsOf = (sessionId: string) => env.turns.filter(turn => turn.sessionId === sessionId)
/** What the Agent got, turn by turn */
const got = (sessionId: string) => turnsOf(sessionId).map(turn => [...turn.text.matchAll(/Blue sky|Add a border|Which one/g)].map(match => match[0]))
/** What the page was told, without asking */
const events = (sessionId: string) => host().db.select().from(s.events).where(eq(s.events.entityId, sessionId)).all().filter(event => event.type === 'session.updated').map(event => event.payload as SessionSummary)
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

describe('mail that cannot start a turn by itself', () => {
  const waits = { queuedMessageCount: 1, queuedMailOnly: true, activeTurnId: null }
  /** The older child asks its lead something */
  async function asks(o: Awaited<ReturnType<typeof withOlderChild>>) {
    await o.wake()
    await o.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Which one?' })
    o.old.turn.end()
    await quiet()
  }
  async function stopLead(o: Awaited<ReturnType<typeof withOlderChild>>) {
    await send(o.c, o.session.sessionId, TYPED)
    await nextTurn(o.session.sessionId, 1)
    await stop(o.c, o.session.sessionId)
    await quiet()
  }

  it.each(['in an ordinary session', 'after a hand-over without a task'])('shows behind a pause and goes out once with Continue, %s', async where => {
    const o = await withOlderChild(), { sessionId } = o.session
    await stopLead(o)
    const handOver = where.startsWith('after') ? await o.c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(), working: false }) : undefined
    await asks(o)
    if (handOver) {
      // Until the task comes nothing else starts, and Continue has nothing to go on with
      expect(await summary(o.c, sessionId)).toMatchObject({ queuedMessageCount: 0 })
      await o.c.call('handOver.end', { requestId: rid(), handOverId: handOver.handOverId })
      await quiet()
    }
    // The page is told without asking
    expect(events(sessionId).at(-1)).toMatchObject({ ...waits, queuePaused: true })
    expect(turnsOf(sessionId)).toHaveLength(2)
    await goOn(o.c, sessionId)
    await quiet()
    expect(got(sessionId).slice(2)).toEqual([['Which one']])
    expect(events(sessionId).at(-1)).toMatchObject({ queuePaused: false, queuedMessageCount: 0 })
    await finishAll(o.c, sessionId)
    expect(turnsOf(sessionId)).toHaveLength(3)
  })

  it.each([['in_review', false], ['todo', false], ['in_review', true]] as const)('shows when the work is moved to %s and goes out once when it is reopened (after a hand-over without a task: %s)', async (status, handOver) => {
    const o = await withOlderChild(), { sessionId } = o.session, workItemId = o.session.workItemId!
    if (handOver) await o.c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(), working: false })
    if (handOver) await asks(o)
    await move(o.c, workItemId, status)
    if (!handOver) await asks(o)
    await quiet()
    expect(events(sessionId).at(-1)).toMatchObject(waits)
    expect(turnsOf(sessionId)).toHaveLength(1)
    await o.c.call('work.reopen', { requestId: rid(), workItemId, resumeSessionId: sessionId })
    await quiet()
    expect(got(sessionId).slice(1)).toEqual([['Which one']])
  })

  it('shows nothing on a finished card, and the author answers the question from the inbox', async () => {
    const o = await withOlderChild(), { sessionId } = o.session
    await o.c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(), working: false })
    await asks(o)
    await move(o.c, o.session.workItemId!, 'done')
    await quiet()
    expect(events(sessionId).at(-1)).toMatchObject({ queuedMessageCount: 0 })
    const { groups } = await o.c.call('work.inbox')
    const question = groups[0].items.flatMap((item: { workItemId: string; messages: { messageId: string; body: string }[] }) => item.messages.map(message => ({ ...message, workItemId: item.workItemId }))).find((message: { body: string }) => message.body === 'Which one?')
    await o.c.call('work.reply', { requestId: rid(), workItemId: question.workItemId, replyTo: question.messageId, body: 'Blue sky' })
    await quiet()
    expect(got(o.old.sessionId).at(-1)).toEqual(['Blue sky'])
    expect((await o.c.call('work.inbox')).counts.unresolved).toBe(0)
  })

  it.each([['finished, then the app starts again', false], ['finished, then the app starts again', true], ['started again, then the card is finished', false]] as const)('shows on a finished card only what the author typed: %s (typed: %s)', async (how, typed) => {
    const o = await withOlderChild(), { sessionId } = o.old
    // The first message of the child was stopped before it was acknowledged, so a restart puts it in the queue again
    if (typed) await send(o.c, sessionId, TYPED)
    let { c } = o
    const finished = async () => { await move(c, o.old.workItemId, 'done'); await quiet() }
    if (how.startsWith('finished')) await finished()
    c = await crash(imageNow())
    await quiet()
    if (how.startsWith('started')) { expect(events(sessionId).at(-1)).toMatchObject(waits); await finished() }
    const { sessions } = await c.call('session.list', { includeArchived: true })
    const shown = sessions.find((session: SessionSummary) => session.sessionId === sessionId)
    expect(shown).toMatchObject({ queuedMessageCount: typed ? 1 : 0, activeTurnId: null })
    expect(shown).not.toHaveProperty('queuedMailOnly')
    expect(events(sessionId).at(-1)).toMatchObject({ queuedMessageCount: typed ? 1 : 0 })
    // Reopening the card goes on with what waited
    const turns = turnsOf(sessionId).length
    await move(c, o.old.workItemId, 'in_progress')
    await quiet()
    expect(turnsOf(sessionId)).toHaveLength(turns + 1)
  })

  it.each([['todo', 'as a message again'], ['in_review', 'as a message again'], ['todo', 'as mail'], ['in_review', 'as mail']] as const)('shows it again, with a button that works, once the card is moved from Done to %s (it waits %s)', async (status, how) => {
    const o = await withOlderChild()
    let { c } = o
    const work = how === 'as mail' ? o.session as { workItemId: string; sessionId: string } : o.old
    if (how === 'as mail') { await stopLead(o); await asks(o) }
    await move(c, work.workItemId, 'done')
    // What the child was sent and did not acknowledge is put in its queue by a restart
    if (how !== 'as mail') { c = await crash(imageNow()); await quiet() }
    const shown = async () => (await c.call('session.list', { includeArchived: true })).sessions.find((session: SessionSummary) => session.sessionId === work.sessionId)
    expect(await shown()).toMatchObject({ queuedMessageCount: 0 })
    await move(c, work.workItemId, status)
    expect(events(work.sessionId).at(-1)).toMatchObject(waits)
    expect(await shown()).toMatchObject(waits)
    const turns = turnsOf(work.sessionId).length
    await c.call('work.reopen', { requestId: rid(), workItemId: work.workItemId, resumeSessionId: work.sessionId })
    await finishAll(c, work.sessionId)
    expect(turnsOf(work.sessionId)).toHaveLength(turns + 1)
  })

  it.each(['a pause', 'a hold'])('stops showing once the work waits for a slot behind %s, and goes out once when one is free', async behind => {
    const o = await withOlderChild(), { sessionId } = o.session, workItemId = o.session.workItemId!
    if (behind === 'a hold') {
      const { handOverId } = await o.c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(), working: false })
      await asks(o)
      await send(o.c, sessionId, TYPED)
      await nextTurn(sessionId, 1)
      await o.c.call('handOver.end', { requestId: rid(), handOverId })
      await quiet()
    } else { await stopLead(o); await asks(o) }
    await move(o.c, workItemId, 'todo')
    expect(events(sessionId).at(-1)).toMatchObject(waits)
    const turns = turnsOf(sessionId).length
    // The older child holds the only slot
    await o.c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 1 })
    expect((await move(o.c, workItemId, 'in_progress')).queued).toBe(true)
    // Nothing for the author to do: no pause, so no button
    expect(events(sessionId).at(-1)).toMatchObject({ queuePaused: false })
    expect(turnsOf(sessionId)).toHaveLength(turns)
    await move(o.c, o.old.workItemId, 'done')
    await finishAll(o.c, sessionId)
    expect(got(sessionId).slice(turns)).toEqual([['Which one']])
  })

  it('offers nothing for a note that work was recalled, and Clear only for what the author typed', async () => {
    const o = await withOlderChild()
    await o.c.call('work.recall', { requestId: rid(), workItemId: o.old.workItemId })
    expect(await summary(o.c, o.old.sessionId)).toMatchObject({ queuedMessageCount: 0 })
    await o.c.call('work.activate', { requestId: rid(), workItemId: o.old.workItemId })
    Object.assign(o.old, await nextTurn(o.old.sessionId, 1))
    await stopLead(o)
    await o.old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Which one?' })
    await send(o.c, o.session.sessionId, TYPED)
    const both = await summary(o.c, o.session.sessionId)
    expect(both.queuedMessageCount).toBe(1)
    expect(both).not.toHaveProperty('queuedMailOnly')
    await o.c.call('session.clearQueue', { requestId: rid(), sessionId: o.session.sessionId })
    expect(await summary(o.c, o.session.sessionId)).toMatchObject(waits)
  })
})
