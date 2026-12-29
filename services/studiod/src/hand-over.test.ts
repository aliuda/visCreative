// RFC 0062 end to end: a real daemon and gateway, fake Agents and a fake paid service that counts what reaches it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { VisError } from '@vis/domain'
import { type ProviderAdapter } from '@vis/generation'
import { EMPTY_PREVIZ, emptyPrevizPanel, type HandOverReport, type NodeView, type SessionSummary } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s } from '@vis/storage'
import { author, authorPicture, batchDone, boot, child, client, command, endAndCrash, env, handedOver, host, limits, nextTurn, onReport, picture, rid, script, send, summary, useHandOverDaemon, withOlderChild } from './fixtures/hand-over'

// The helper that keeps the computer awake is tested on its own; here only when it is held matters
const awake = vi.hoisted(() => ({ hold: vi.fn(), release: vi.fn() }))
vi.mock('./keep-awake', () => ({ createKeepAwake: () => awake }))

useHandOverDaemon()
beforeEach(() => { awake.hold.mockClear(); awake.release.mockClear() })

it('answers every question at once during a hand-over and asks again after it', async () => {
  const h = await handedOver()
  expect(h.turn.handOver).toEqual({ role: 'lead', limits: limits(10, 10) })
  expect(await command(h.turn)).toBe('allow_once')
  expect((await summary(h.c, h.session.sessionId)).pendingApprovals).toBe(0)
  await vi.waitFor(() => expect(awake.hold).toHaveBeenCalled(), { timeout: 3000 })

  h.turn.end()
  await vi.waitFor(async () => expect((await summary(h.c, h.session.sessionId)).handOver).toMatchObject({ status: 'ended', endReason: 'finished' }), { timeout: 5000 })
  expect(awake.release).toHaveBeenCalled()
  await h.c.call('session.sendMessage', { requestId: rid(), sessionId: h.session.sessionId, text: 'One more thing', refs: [] })
  const next = await nextTurn(h.session.sessionId, 1)
  expect(next.turn).not.toHaveProperty('handOver')
  const asked = command(next.turn)
  await vi.waitFor(async () => expect((await summary(h.c, h.session.sessionId)).pendingApprovals).toBe(1))
  next.turn.end()
  expect(await asked).toBe('deny')
})

it('lets only the author start or end one, and only for a top-level session whose work is in progress', async () => {
  const h = await handedOver(limits(1))
  for (const [method, params] of [['handOver.start', { requestId: rid(), sessionId: h.session.sessionId, limits: limits(99), working: false }], ['handOver.end', { requestId: rid(), handOverId: h.handOverId }], ['handOver.report', { handOverId: h.handOverId }]] as const) {
    await expect(h.agent.call(method, params), method).rejects.toMatchObject({ code: 'forbidden' })
  }
  expect((await h.report()).limits).toEqual(limits(1))
  await expect(h.c.call('handOver.start', { requestId: rid(), sessionId: h.session.sessionId, limits: limits(99), working: false })).rejects.toMatchObject({ reason: 'handover.already_active' })
  const kid = await child(h.agent, 'Captions')
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  await expect(h.c.call('handOver.start', { requestId: rid(), sessionId: kid.sessionId, limits: limits(9), working: false })).rejects.toMatchObject({ reason: 'handover.not_top_level' })

  const other: SessionSummary = await h.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  env.readiness = { ready: false, blocked: 'sandbox_unavailable' }
  expect(await h.c.call('handOver.plan', { sessionId: other.sessionId })).toMatchObject({ blocked: 'sandbox_unavailable', generation: true })
  await expect(h.c.call('handOver.start', { requestId: rid(), sessionId: other.sessionId, limits: limits(), working: false })).rejects.toMatchObject({ reason: 'handover.sandbox_unavailable' })
  env.readiness = { ready: true }
  await h.c.call('work.move', { requestId: rid(), workItemId: other.workItemId, status: 'in_review' })
  await expect(h.c.call('handOver.start', { requestId: rid(), sessionId: other.sessionId, limits: limits(), working: false })).rejects.toMatchObject({ reason: 'handover.session_busy' })
})

it('shares one count between the lead and children that spend at the same moment', async () => {
  const h = await handedOver(limits(5))
  const kids = await Promise.all([child(h.agent, 'Left'), child(h.agent, 'Right')])
  const asked = await Promise.allSettled([h.agent, kids[0]!.agent, kids[1]!.agent].flatMap((agent, who) => [1, 2, 3].map(n => agent.call('generation.submit', picture(`p${who}${n}`)))))
  expect(asked.filter(result => result.status === 'fulfilled')).toHaveLength(5)
  for (const result of asked) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'quota_exceeded', reason: 'handover.limit', params: { kind: 'image', limit: 5, used: 5, left: 0, requested: 1 } })
  await vi.waitFor(() => expect(env.sent).toHaveLength(5))
  const report = await h.report()
  expect(report).toMatchObject({ used: limits(5), refused: 4 })
  expect(host().db.select().from(s.handOvers).get()!.sessionIds).toHaveLength(3)
  expect(report.refusals.every(refusal => refusal.reason === 'handover.limit' && refusal.subject === 'generation.submit')).toBe(true)
})

it('End stops every turn at once, sends nothing more, and still delivers what was sent', async () => {
  const h = await handedOver(limits(9))
  const kid = await child(h.agent, 'Pictures')
  env.hold = true
  await h.agent.call('generation.submit', picture('sent'))
  await vi.waitFor(() => expect(env.sent).toEqual(['image:sent']))
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  expect((await h.c.call('session.list')).sessions.every((session: SessionSummary) => session.activeTurnId === null)).toBe(true)
  await expect(h.agent.call('generation.submit', picture('late'))).rejects.toMatchObject({ code: 'forbidden' })
  await expect(kid.agent.call('generation.submit', picture('late too'))).rejects.toMatchObject({ code: 'forbidden' })
  env.hold = false
  await vi.waitFor(async () => expect((await h.report()).generation.image).toMatchObject({ requested: 1, delivered: 1, pending: 0 }), { timeout: 5000 })
  expect(env.sent).toEqual(['image:sent'])
  expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'author' })
  expect(await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })).toMatchObject({ status: 'ended', endReason: 'author' })
})

it('End drops jobs that wait for a free place at the service, and gives them back', async () => {
  const h = await handedOver(limits(9))
  env.hold = true
  for (const name of ['1', '2', '3', '4', '5']) await h.agent.call('generation.submit', picture(name))
  // Three run at once by default; two wait
  await vi.waitFor(() => expect(env.sent).toHaveLength(3))
  expect((await h.report()).used).toEqual(limits(5))
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  expect((await h.report()).used).toEqual(limits(3))
  env.hold = false
  await vi.waitFor(async () => expect((await h.report()).generation.image).toMatchObject({ requested: 5, delivered: 3, cancelled: 2, pending: 0 }), { timeout: 5000 })
  expect(env.sent).toHaveLength(3)
})

it('answers a repeated request with the first job, also from a child and with the limit used up', async () => {
  const h = await handedOver(limits(1))
  const first = await h.agent.call('generation.submit', picture('same'))
  await vi.waitFor(async () => expect((await h.report()).generation.image.delivered).toBe(1), { timeout: 5000 })
  const kid = await child(h.agent, 'Repeats')
  expect(await h.agent.call('generation.submit', picture('same'))).toEqual(first)
  expect(await kid.agent.call('generation.submit', picture('same'))).toEqual(first)
  await expect(kid.agent.call('generation.submit', picture('other'))).rejects.toMatchObject({ reason: 'handover.limit' })
  expect(env.sent).toEqual(['image:same'])
})

it('refuses paid generation after the end until the author writes to that session, also through a new child or a late report', async () => {
  const h = await handedOver(limits(9))
  const kid = await child(h.agent, 'Pictures')
  // This report waits behind the running lead turn, and the End pauses it there
  await kid.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Which style?' })
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  await h.c.call('session.resumeQueue', { requestId: rid(), sessionId: h.session.sessionId })
  const lead = await nextTurn(h.session.sessionId, 1)
  expect(lead.turn).not.toHaveProperty('handOver')
  await expect(lead.agent.call('generation.submit', picture('late'))).rejects.toMatchObject({ code: 'forbidden', reason: 'handover.ended' })
  const late = await child(lead.agent, 'Late')
  await expect(late.agent.call('generation.submit', picture('late too'))).rejects.toMatchObject({ reason: 'handover.ended' })
  expect(env.sent).toEqual([])

  lead.turn.end()
  await h.c.call('session.sendMessage', { requestId: rid(), sessionId: h.session.sessionId, text: 'Go on', refs: [] })
  const own = await nextTurn(h.session.sessionId, 2)
  expect(await own.agent.call('generation.submit', picture('mine again'))).toMatchObject({ status: 'queued' })
  // Only that session is theirs again. The child waits for a message of its own, and what it reports brings the restriction along
  await expect(late.agent.call('generation.submit', picture('still the child'))).rejects.toMatchObject({ reason: 'handover.ended' })
  await late.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'May I draw now?' })
  own.turn.end()
  const woken = await nextTurn(h.session.sessionId, 3)
  await expect(woken.agent.call('generation.submit', picture('because a child asked'))).rejects.toMatchObject({ reason: 'handover.ended' })
  woken.turn.end()
  await h.c.call('session.sendMessage', { requestId: rid(), sessionId: h.session.sessionId, text: 'Yes', refs: [] })
  expect(await (await nextTurn(h.session.sessionId, 4)).agent.call('generation.submit', picture('mine once more'))).toMatchObject({ status: 'queued' })
  late.turn.end()
  await h.c.call('session.sendMessage', { requestId: rid(), sessionId: late.sessionId, text: 'Draw it', refs: [] })
  expect(await (await nextTurn(late.sessionId, 1)).agent.call('generation.submit', picture('asked by the author'))).toMatchObject({ status: 'queued' })
  expect((await h.report()).used).toEqual(limits(0))
})

it('Stop on the lead ends it; Stop on a child stops only that child', async () => {
  const h = await handedOver()
  const kid = await child(h.agent, 'Captions')
  await h.c.call('session.stop', { requestId: rid(), sessionId: kid.sessionId, turnId: kid.turn.turnId })
  expect(await h.report()).toMatchObject({ status: 'active' })
  await h.c.call('session.stop', { requestId: rid(), sessionId: h.session.sessionId, turnId: h.turn.turnId })
  expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'author' })
  await host().handOver.watch()
  expect(env.turns.filter(turn => turn.sessionId === h.session.sessionId)).toHaveLength(1)
})

it('goes on once after a failed turn, names the jobs that exist, and gives up when the retry gets nowhere', async () => {
  const h = await handedOver(limits(9))
  env.hold = true
  const { jobId } = await h.agent.call('generation.submit', picture('one'))
  env.hold = false
  await vi.waitFor(async () => expect((await h.report()).generation.image.delivered).toBe(1), { timeout: 5000 })
  h.turn.end('failed')
  const retry = await nextTurn(h.session.sessionId, 1)
  expect(retry.turn.text).toContain(jobId)
  expect(retry.turn.handOver).toMatchObject({ role: 'lead' })
  retry.turn.end('failed')
  await vi.waitFor(async () => expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'errors', retries: 1 }), { timeout: 5000 })
  expect(env.turns).toHaveLength(2)
})

it('keeps going through several failures while each turn gets something done, five times at most', async () => {
  const h = await handedOver()
  let turn = h.turn
  for (let n = 1; n <= 6; n++) {
    turn.report({ type: 'item', sessionId: turn.sessionId, turnId: turn.turnId, itemId: `tool-${n}`, revision: 1, kind: 'tool_result', payload: { toolUseId: `t${n}` } })
    turn.end('failed')
    if (n <= 5) turn = (await nextTurn(h.session.sessionId, n)).turn
  }
  await vi.waitFor(async () => expect(await h.report()).toMatchObject({ endReason: 'errors', retries: 5 }), { timeout: 5000 })
  expect(env.turns).toHaveLength(6)
}, 20_000)

it('does not end while a child works or generation runs, and ends once both are done', async () => {
  const h = await handedOver(limits(9))
  const kid = await child(h.agent, 'Pictures')
  env.hold = true
  await kid.agent.call('generation.submit', picture('slow'))
  await kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Requested' })
  h.turn.end()
  // The child's report wakes the lead once; that turn has nothing left to do
  const woken = await nextTurn(h.session.sessionId, 1)
  woken.turn.end()
  kid.turn.end()
  await host().sessions.idle()
  await host().handOver.watch()
  expect(await h.report()).toMatchObject({ status: 'active' })
  env.hold = false
  await vi.waitFor(async () => expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'finished' }), { timeout: 8000 })
}, 20_000)

it('ends at a restart before any unsent job or recovered message goes out', async () => {
  const h = await handedOver(limits(9))
  env.hold = true
  await h.agent.call('generation.submit', picture('sent'))
  await vi.waitFor(() => expect(env.sent).toHaveLength(1))
  const job = host().db.select().from(s.generationJobs).get()!
  // A job that was accepted but never reached the service
  host().db.insert(s.generationJobs).values({ ...job, id: 'job_unsent', status: 'queued' }).run()
  await env.studiod.stop('user_quit')
  env.hold = false
  await boot()
  const c = await author()
  await vi.waitFor(async () => expect((await c.call('handOver.report', { handOverId: h.handOverId })).generation.image.pending).toBe(0), { timeout: 5000 })
  expect(await c.call('handOver.report', { handOverId: h.handOverId })).toMatchObject({ status: 'ended', endReason: 'restarted', generation: { image: { cancelled: 1 } } })
  expect(env.sent).toEqual(['image:sent'])
  expect(env.turns).toHaveLength(1)
})

it('tells the page at once what it counts, and lists a new picture as new, by what it shows', async () => {
  const h = await handedOver(limits(3))
  const seen = () => host().db.select().from(s.events).where(eq(s.events.type, 'session.updated')).all().map(event => (event.payload as SessionSummary).handOver?.used.image)
  await h.agent.call('generation.submit', picture('Rain on  the harbour'))
  await vi.waitFor(() => expect(seen()).toContain(1), { timeout: 3000 })
  await vi.waitFor(async () => expect((await h.report()).generation.image.delivered).toBe(1), { timeout: 5000 })
  expect((await h.report()).changes).toEqual([expect.objectContaining({ change: 'created', nodeKind: 'image', title: 'Rain on the harbour' })])
})

it('counts suggestions that wait for the author', async () => {
  const h = await handedOver()
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', content: { text: 'It was raining.' } }] })
  const slot = (await h.c.call('canvas.get')).nodes[0].slots[0]
  await h.agent.call('text.propose', { requestId: rid(), slotId: slot.slotId, baseRevision: 1, summary: 'Mood', edits: [{ find: 'It was raining.', replace: 'It had rained.' }] })
  expect(await h.report()).toMatchObject({ waitingCount: 1, waiting: [{ kind: 'suggestion', proposal: 'text', proposalId: expect.any(String), media: null, nodeId: expect.any(String), nodeKind: 'text', count: 1 }] })
  const [proposal] = (await h.c.call('text.proposal.list', { slotId: slot.slotId })).proposals
  await h.c.call('text.proposal.resolve', { requestId: rid(), slotId: slot.slotId, action: 'reject', edits: [{ proposalId: proposal.proposalId, editId: proposal.edits[0].editId }] })
  expect(await h.report()).toMatchObject({ waitingCount: 0, waiting: [] })
})

it('names suggestions that have no node of their own, by what they propose', async () => {
  const h = await handedOver()
  await h.c.call('canvas.apply', { requestId: rid(), ops: ['a', 'b'].map((tempId, i) => ({ op: 'node.create', tempId, kind: 'text', x: i * 40, y: i * 40, content: { text: tempId } })) })
  await h.agent.call('canvas.organize.propose', { requestId: rid(), mode: 'category', reason: 'Notes side by side' })
  const waiting = (await h.report()).waiting
  expect(waiting).toEqual([{ kind: 'suggestion', proposal: 'organize', nodeId: null, nodeKind: null, title: 'Notes side by side', count: 1, proposalId: expect.any(String), media: null }])
})

it('shows what was made with its pinned media, free local renders included, whatever the author does with it later', async () => {
  const h = await handedOver(limits(3, 0, 3))
  await h.agent.call('generation.submit', picture('Harbour'))
  await h.agent.call('generation.submit', picture('Title card', { provider: 'mock' }))
  await h.agent.call('generation.submit', { requestId: rid(), kind: 'audio', prompt: 'Waves' })
  await h.agent.call('generation.submit', picture('Refused by the service'))
  await h.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', title: 'Notes', content: { text: 'Shot notes' } }] })
  const made = async () => (await h.report()).changes.filter(change => change.media)
  await vi.waitFor(async () => expect((await made()).map(change => change.title).sort()).toEqual(['Harbour', 'Title card', 'Waves']), { timeout: 5000 })
  const report = await h.report()
  // Free renders do not count against the limit, but they were made
  expect(report.used).toEqual(limits(2, 0, 1))
  const by = (title: string) => report.changes.find(change => change.title === title)!
  expect(by('Harbour').media).toMatchObject({ kind: 'image', width: expect.any(Number), height: expect.any(Number), exported: false, hasAlpha: false })
  expect(by('Waves').media).toMatchObject({ kind: 'audio', durationMs: expect.any(Number) })
  expect(by('Notes').media).toBeNull()
  // The empty node of a failed one is not something that was made
  expect(report.changes.map(change => change.title).sort()).toEqual(['Harbour', 'Notes', 'Title card', 'Waves'])
  h.turn.end()
  await vi.waitFor(async () => expect((await h.report()).status).toBe('ended'), { timeout: 5000 })

  // The author puts another picture on one node and deletes another; the report stays what it was
  const slotOf = async (nodeId: string) => (await h.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === nodeId).slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')
  const slot = await slotOf(by('Harbour').nodeId)
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setAsset', slotId: slot.slotId, expectedRevision: slot.revision, assetVersionId: by('Title card').media!.assetVersionId }, { op: 'node.delete', nodeId: by('Title card').nodeId }] })
  // What only an export or an encoder sets; both have their own tests
  const { db } = host()
  db.update(s.nodes).set({ exportOf: { timelineNodeId: 'node_film', timelineRevision: 2 } }).where(eq(s.nodes.id, by('Waves').nodeId)).run()
  db.update(s.assetVersions).set({ hasAlpha: true }).where(eq(s.assetVersions.id, by('Title card').media!.assetVersionId)).run()
  const later = await h.report()
  expect(later.changes.find(change => change.nodeId === by('Harbour').nodeId)).toEqual(by('Harbour'))
  expect(later.changes.find(change => change.nodeId === by('Title card').nodeId)).toEqual({ ...by('Title card'), media: { ...by('Title card').media, hasAlpha: true } })
  expect(later.changes.find(change => change.nodeId === by('Waves').nodeId)!.media!.exported).toBe(true)
})

it('shows no media for a node it changed and then deleted', async () => {
  const c = await author()
  const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Try something', refs: [] })
  const before = await nextTurn(session.sessionId)
  await before.agent.call('generation.submit', picture('Sketch'))
  const node = async (): Promise<NodeView> => (await c.call('canvas.get')).nodes[0]
  const main = async () => (await node()).slots.find(slot => slot.slotKey === 'main')!
  await vi.waitFor(async () => expect((await main()).content.type).toBe('asset'), { timeout: 5000 })
  before.turn.end()
  await host().sessions.idle()
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: limits(3), working: false })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Go on', refs: [] })
  const { agent } = await nextTurn(session.sessionId, 1)
  const { slotId, revision } = await main()
  await agent.call('generation.submit', picture('Better sketch', { targets: [{ kind: 'slot', outputIndex: 0, slotId, expectedRevision: revision }] }))
  const changes = async () => (await c.call('handOver.report', { handOverId })).changes
  await vi.waitFor(async () => expect(await changes()).toMatchObject([{ change: 'updated', media: { kind: 'image' } }]), { timeout: 5000 })
  await agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId: (await node()).nodeId }] })
  expect(await changes()).toMatchObject([{ change: 'deleted', media: null }])
})

it('names failed and unknown generation until a later result fills the node', async () => {
  const h = await handedOver(limits(9))
  await h.agent.call('generation.submit', picture('Refused twice', { params: { n: 2 } }))
  await h.agent.call('generation.submit', picture('Lost on the way'))
  await vi.waitFor(async () => expect((await h.report()).generation.image).toMatchObject({ failed: 2, unknown: 1 }), { timeout: 5000 })
  const { waiting, waitingCount } = await h.report()
  expect(waitingCount).toBe(3)
  expect(waiting.map(item => [item.kind, item.title, item.count, item.proposal])).toEqual([['failed', 'Refused twice', 1, null], ['failed', 'Refused twice', 1, null], ['unknown', 'Lost on the way', 1, null]])
  const [failed, , unknown] = waiting
  const fill = async (nodeId: string) => {
    const slot = (await h.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === nodeId).slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')
    await h.c.call('generation.submit', picture('By the author', { targets: [{ kind: 'slot', outputIndex: 0, slotId: slot.slotId, expectedRevision: slot.revision }] }))
  }
  await fill(failed!.nodeId!)
  await fill(unknown!.nodeId!)
  // The unknown one may have been charged, so filling its node does not take it off the list
  await vi.waitFor(async () => expect((await h.report()).waiting.map(item => item.nodeId)).toEqual([waiting[1]!.nodeId, unknown!.nodeId]), { timeout: 5000 })
})

it('keeps every list short and says how many there are', async () => {
  const h = await handedOver()
  const { db, handOver } = host()
  for (let i = 0; i < 60; i++) db.insert(s.generationJobs).values({ id: `job_${i}`, sessionId: h.session.sessionId, handOverId: h.handOverId, kind: 'image', provider: 'mock', model: 'm', params: { prompt: `Failed ${i}`, n: 1 }, status: 'failed', createdAt: Date.now(), updatedAt: Date.now() }).run()
  for (let i = 0; i < 130; i++) handOver.refused(h.session.sessionId, `method ${i}`, VisError.of('forbidden', 'canvas.scene_required', {}, 'No'))
  const report = await h.report()
  expect([report.waiting.length, report.waitingCount]).toEqual([50, 60])
  expect(report.refusals).toHaveLength(100)
  expect([report.refused, report.refusals.reduce((sum, refusal) => sum + refusal.count, 0)]).toEqual([130, 130])
})

it('refuses deletion requests at once and lists them, and still protects the author’s media', async () => {
  const h = await handedOver()
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', content: { text: 'My words' } }] })
  const node = (await h.c.call('canvas.get')).nodes[0]
  await expect(h.agent.call('text.requestDelete', { requestId: rid(), nodeId: node.nodeId, expectedRevision: 1 })).rejects.toMatchObject({ reason: 'handover.author_required' })
  await expect(h.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId: node.nodeId }] })).rejects.toMatchObject({ code: 'forbidden' })
  const kid = await child(h.agent, 'Captions')
  await expect(h.agent.call('work.requestDelete', { requestId: rid(), workItemIds: [kid.workItemId] })).rejects.toMatchObject({ reason: 'handover.author_required' })
  expect((await summary(h.c, h.session.sessionId)).pendingApprovals).toBe(0)
  expect((await h.report()).refusals[0]!.target).toEqual({ nodeId: node.nodeId, title: '' })
  expect((await h.report()).refusals.map(refusal => [refusal.subject, refusal.reason])).toEqual([
    ['text.requestDelete', 'handover.author_required'], ['canvas.apply', expect.any(String)], ['work.requestDelete', 'handover.author_required'],
  ])
  // The author's own picture: the refusal says which one, and two of them are two entries
  await h.c.call('generation.submit', picture('My harbour'))
  await h.c.call('generation.submit', picture('My street'))
  await vi.waitFor(async () => expect((await h.c.call('canvas.get')).nodes.filter((node: NodeView) => node.slots.some(slot => slot.content.type === 'asset'))).toHaveLength(2), { timeout: 5000 })
  const mine: string[] = (await h.c.call('canvas.get')).nodes.filter((node: NodeView) => node.kind === 'image').map((node: NodeView) => node.nodeId)
  await h.c.call('canvas.apply', { requestId: rid(), ops: mine.map((nodeId, i) => ({ op: 'node.setMeta', nodeId, title: `Mine ${i}` })) })
  for (const nodeId of [...mine, mine[0]!]) await expect(h.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId }] })).rejects.toMatchObject({ reason: 'canvas.media_delete_protected' })
  expect((await h.report()).refusals.filter(refusal => refusal.reason === 'canvas.media_delete_protected').map(({ target, count }) => ({ target, count }))).toEqual([
    { target: { nodeId: mine[0], title: 'Mine 0' }, count: 2 }, { target: { nodeId: mine[1], title: 'Mine 1' }, count: 1 },
  ])
})

it('lists what an Agent refused itself because it only knew always allow', async () => {
  const h = await handedOver()
  h.turn.report({ type: 'refused', sessionId: h.turn.sessionId, turnId: h.turn.turnId, reason: 'handover.always_only', subject: 'make film' })
  expect((await h.report()).refusals).toEqual([expect.objectContaining({ reason: 'handover.always_only', subject: 'make film', count: 1 })])
})

it('keeps older children out, and does not queue a child behind its own lead', async () => {
  const c = await author()
  const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Plan', refs: [] })
  const before = await nextTurn(session.sessionId)
  const old = await child(before.agent, 'Old')
  const waitingChild = await before.agent.call('work.dispatch', { requestId: rid(), title: 'Not started', brief: 'x', agentKind: 'codex', activate: false })
  before.turn.end()
  await c.call('session.stop', { requestId: rid(), sessionId: old.sessionId, turnId: old.turn.turnId })
  await host().sessions.idle()
  await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: limits(3), working: false })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Now do it', refs: [] })
  const lead = await nextTurn(session.sessionId, 1)
  // The author goes on with the older child themselves
  await c.call('work.reply', { requestId: rid(), workItemId: old.workItemId, body: 'Go on' })
  await c.call('session.resumeQueue', { requestId: rid(), sessionId: old.sessionId })
  Object.assign(old, await nextTurn(old.sessionId, 1))
  await expect(lead.agent.call('work.reply', { requestId: rid(), workItemId: old.workItemId, body: 'Draw more' })).rejects.toMatchObject({ reason: 'handover.other_work' })
  await expect(lead.agent.call('work.activate', { requestId: rid(), workItemId: waitingChild.item.workItemId })).rejects.toMatchObject({ reason: 'handover.other_work' })
  expect(await old.agent.call('generation.submit', picture('outside'))).toMatchObject({ status: 'queued' })
  expect((await summary(c, session.sessionId)).handOver!.used).toEqual(limits(0))

  await c.call('work.setSlotLimit', { spaceId: env.spaceId, limit: 2 })
  const reserve = vi.spyOn(env.studiod.spaces.workSlots, 'reserve').mockReturnValue(false)
  await expect(lead.agent.call('work.dispatch', { requestId: rid(), title: 'No room', brief: 'x', agentKind: 'codex' })).rejects.toMatchObject({ reason: 'handover.no_slot' })
  reserve.mockRestore()
  expect((await c.call('work.list')).items.map((item: { title: string }) => item.title)).not.toContain('No room')
})

it('runs a batch without approval as the Agent’s, counts added first frames, and refuses one that does not fit whole', async () => {
  const h = await handedOver(limits(2, 3))
  const { scriptNodeId, shots } = await script(h.c)
  await expect(h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video' })).rejects.toMatchObject({ reason: 'handover.limit', params: { kind: 'image', requested: 3, left: 2 } })
  expect(env.sent).toEqual([])
  expect((await h.c.call('canvas.get')).nodes).toHaveLength(1)
  const started = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video', shotIds: shots.slice(0, 2) })
  expect(started.status).toBe('running')
  expect((await batchDone(h.agent, started.batchId)).status).toBe('succeeded')
  expect(env.sent).toHaveLength(4)
  const report = await h.report()
  expect(report.used).toEqual(limits(2, 2))
  expect(report.changes.map(change => [change.nodeKind, change.change]).sort()).toEqual([['image', 'created'], ['image', 'created'], ['video', 'created'], ['video', 'created']])
  expect(report.changes.every(change => change.title)).toBe(true)
  expect(host().db.select().from(s.generationJobs).all().every(job => job.sessionId === h.session.sessionId)).toBe(true)
})

it('does not buy a shot twice in a second batch, whatever became of the first', async () => {
  const h = await handedOver(limits(9, 9))
  const { scriptNodeId, shots } = await script(h.c)
  const first = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: shots.slice(0, 2) })
  await batchDone(h.agent, first.batchId)
  const [lost] = host().db.select().from(s.generationJobs).all()
  host().db.update(s.generationJobs).set({ status: 'unknown' }).where(eq(s.generationJobs.id, lost!.id)).run()
  const again = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
  expect(again.shots.map((shot: { shotId: string }) => shot.shotId)).toEqual([shots[2]])
  await batchDone(h.agent, again.batchId)
  expect(env.sent).toHaveLength(3)
  await expect(h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })).rejects.toMatchObject({ reason: 'handover.already_requested' })
})

it('a batch that meets a refusal halfway marks the shot and finishes the rest instead of pausing', async () => {
  const h = await handedOver(limits(3, 3))
  const { scriptNodeId } = await script(h.c)
  env.hold = true
  const { batchId } = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video' })
  await vi.waitFor(() => expect(env.sent).toHaveLength(3))
  // A clip bought elsewhere in this hand-over after the batch was found to fit
  await h.agent.call('generation.submit', { requestId: rid(), kind: 'video', prompt: 'single' })
  env.hold = false
  const batch = await batchDone(h.agent, batchId)
  expect(batch).toMatchObject({ status: 'failed' })
  expect(batch).not.toHaveProperty('pausedReason')
  const clips = batch.shots.map((shot: { steps: { role: string; status: string; error?: { code: string } }[] }) => shot.steps.find(step => step.role === 'video')!)
  // The first frames arrive in any order, and the clip whose frame comes last is the one that no longer fits
  expect(clips.map((clip: { status: string }) => clip.status).sort()).toEqual(['failed', 'succeeded', 'succeeded'])
  expect(clips.find((clip: { status: string }) => clip.status === 'failed').error.code).toBe('handover.limit')
})

it('leaves shots the author set out of a batch and lists them as left alone, not as failed or refused', async () => {
  const h = await handedOver(limits(9, 9))
  const { scriptNodeId, shots } = await script(h.c)
  const mine = await authorPicture(h.c, 'dawn', { scriptNodeId, shotId: shots[1]! })
  env.sent.length = 0
  const started = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
  expect(started).toMatchObject({ estimate: { shots: 2, billedJobs: 2 }, leftAlone: [{ shotId: shots[1], shotNumber: 2, nodeId: mine.nodeId }] })
  expect((await batchDone(h.agent, started.batchId)).status).toBe('succeeded')
  expect(env.sent).toHaveLength(2)
  // Asked for alone, there is nothing to do, which is no refusal either
  const alone = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[1]] })
  expect(await batchDone(h.agent, alone.batchId)).toMatchObject({ status: 'succeeded', shots: [], leftAlone: [{ nodeId: mine.nodeId }] })
  expect(await h.report()).toMatchObject({ used: limits(2), waiting: [], refusals: [], leftAloneCount: 1, leftAlone: [{ nodeId: mine.nodeId, title: 'My dawn', shotNumber: 2 }] })
  // Clips start from the author's picture, so that shot is not left out of them
  const clips = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video' })
  expect(clips).toMatchObject({ estimate: { shots: 3, billedJobs: 3 } })
  expect(clips.leftAlone).toBeUndefined()
  expect((await batchDone(h.agent, clips.batchId)).status).toBe('succeeded')
})

it('leaves a shot alone that the author sets while the batch runs', async () => {
  const h = await handedOver(limits(9, 9))
  const { scriptNodeId, shots } = await script(h.c)
  const { nodeId } = await authorPicture(h.c, 'clip')
  env.hold = true
  // The clip waits for its first frame, which the service holds back
  const started = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video', shotIds: [shots[1]] })
  await vi.waitFor(() => expect(env.sent.at(-1)).toBe('image:Frame b'), { timeout: 5000 })
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId, shot: { scriptNodeId, shotId: shots[1], role: 'video' } }] })
  env.hold = false
  expect(await batchDone(h.agent, started.batchId)).toMatchObject({ status: 'succeeded', leftAlone: [{ shotId: shots[1], nodeId }] })
  expect((await h.report()).leftAlone).toEqual([{ nodeId, title: '', shotNumber: 2 }])
})

it('is not refused as a whole by a storyboard panel for a shot the author set', async () => {
  const h = await handedOver(limits(9, 9))
  const { scriptNodeId, shots } = await script(h.c)
  const [drawn, other] = [await authorPicture(h.c, 'drawing'), await authorPicture(h.c, 'other drawing')]
  const { idMap } = await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'p', kind: 'previz' }] })
  const board = (await h.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === idMap.p).slots[0]
  const panel = (id: string, image: string, shotId: string) => ({ ...emptyPrevizPanel(id), image, underlay: image, use: 'frame', frameRole: 'first', shot: { scriptNodeId, shotId } })
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'previz.set', slotId: board.slotId, expectedRevision: board.revision, doc: { ...EMPTY_PREVIZ, panels: [panel('a', drawn.assetVersionId, shots[0]!), panel('b', other.assetVersionId, shots[1]!)] } }] })
  // Set after the storyboard was drawn, so the shot and its panel differ
  const mine = await authorPicture(h.c, 'dawn', { scriptNodeId, shotId: shots[0]! })
  env.sent.length = 0
  const clips = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video' })
  expect(clips).toMatchObject({ estimate: { shots: 3, billedJobs: 4 } })
  expect((await batchDone(h.agent, clips.batchId)).status).toBe('succeeded')
  // Only the third shot had no picture; the first kept the author's, the second took the panel
  expect(env.sent.filter(request => request.startsWith('image:'))).toEqual(['image:Frame c'])
  const firsts = (await h.c.call('canvas.get')).nodes.filter((node: NodeView) => node.shot?.role === 'first')
  const pictures = (shotId: string) => firsts.filter((node: NodeView) => node.shot!.shotId === shotId).map((node: NodeView) => { const { content } = node.slots.find(slot => slot.slotKey === 'main')!; return content.type === 'asset' ? content.assetVersionId : null })
  expect([pictures(shots[0]!), pictures(shots[1]!)]).toEqual([[mine.assetVersionId], [other.assetVersionId]])
})

it('makes a frame taken from the clip before it as the Agent, so it is listed and not mistaken for the author’s', async () => {
  const h = await handedOver(limits(9, 9))
  const { scriptNodeId, shots } = await script(h.c, 'continuous')
  const started = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video', shotIds: shots.slice(0, 2), strictShotIds: [shots[1]] })
  // The batch goes on after the turn that asked for it
  h.turn.end()
  await vi.waitFor(async () => expect((await h.report()).status).toBe('ended'), { timeout: 10_000 })
  const batch = (await h.c.call('script.batch.list', { scriptNodeId })).batches.find((batch: { batchId: string }) => batch.batchId === started.batchId)
  expect(batch.status).toBe('succeeded')
  const frame = batch.shots[1].steps.find((step: { source: string }) => step.source === 'extract')
  expect((await h.report()).changes.find(change => change.nodeId === frame.nodeId)).toMatchObject({ change: 'created', media: { kind: 'image', width: 1 } })
}, 20_000)

it('End during a batch cancels what it has not sent and lets the batch finish by itself', async () => {
  const h = await handedOver(limits(9, 9))
  const { scriptNodeId } = await script(h.c)
  env.hold = true
  const { batchId } = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video' })
  await vi.waitFor(() => expect(env.sent).toHaveLength(3))
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  env.hold = false
  await vi.waitFor(async () => expect((await h.c.call('script.batch.get', { batchId })).status).not.toBe('running'), { timeout: 8000 })
  const batch = await h.c.call('script.batch.get', { batchId })
  expect(batch.shots.map((shot: { steps: { role: string; status: string }[] }) => shot.steps.map(step => step.status))).toEqual([['succeeded', 'cancelled'], ['succeeded', 'cancelled'], ['succeeded', 'cancelled']])
  expect(env.sent.every(entry => entry.startsWith('image:'))).toBe(true)
})

it('leaves an ordinary session exactly as it was: batches wait and are the author’s once approved', async () => {
  const c = await author()
  const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Hi', refs: [] })
  const { turn, agent } = await nextTurn(session.sessionId)
  expect(turn).not.toHaveProperty('handOver')
  expect(await summary(c, session.sessionId)).not.toHaveProperty('handOver')
  const { scriptNodeId } = await script(c)
  const batch = await agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames' })
  expect(batch.status).toBe('pending_approval')
  await c.call('script.batch.approve', { requestId: rid(), batchId: batch.batchId })
  await batchDone(agent, batch.batchId)
  expect(host().db.select().from(s.generationJobs).all().every(job => job.sessionId === null && job.handOverId === null)).toBe(true)
  expect(awake.hold).not.toHaveBeenCalled()
})

it('begins with the author’s first message, not with a report from an older child', async () => {
  const { c, session, old, wake } = await withOlderChild()
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: limits(3), working: false })
  await wake()
  await old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Old question' })
  await c.call('session.resumeQueue', { requestId: rid(), sessionId: session.sessionId })
  await host().sessions.idle()
  await host().handOver.watch()
  // Nothing starts, nothing ends, and nothing is shown that the author could send
  expect(await summary(c, session.sessionId)).toMatchObject({ activeTurnId: null, queuedMessageCount: 0, handOver: { status: 'active', awaitingTask: true } })
  await send(c, session.sessionId, 'The task')
  const lead = await nextTurn(session.sessionId, 1)
  expect(lead.turn).toMatchObject({ text: 'The task', handOver: { role: 'lead' } })

  // While it runs, that child's mail still waits, and does not keep the hand-over going
  await old.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Another old question' })
  lead.turn.end()
  await vi.waitFor(async () => expect(await c.call('handOver.report', { handOverId })).toMatchObject({ endReason: 'finished', used: limits(0) }), { timeout: 5000 })
  // The task is over; what the child wrote waits until the author goes on
  await host().sessions.idle()
  expect(env.turns.filter(turn => turn.sessionId === session.sessionId)).toHaveLength(2)
  expect(await summary(c, session.sessionId)).toMatchObject({ queuePaused: true, queuedMessageCount: 1 })
  await c.call('session.resumeQueue', { requestId: rid(), sessionId: session.sessionId })
  const after = await nextTurn(session.sessionId, 2)
  for (const question of ['Old question', 'Another old question']) expect(after.turn.text.split(question)).toHaveLength(2)
  expect(after.turn).not.toHaveProperty('handOver')
})

it('never lets an older child spend for a lead that is still restricted', async () => {
  const { c, session, old } = await withOlderChild()
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: limits(0), working: false })
  await send(c, session.sessionId, 'The task')
  const lead = await nextTurn(session.sessionId, 1)
  const kid = await child(lead.agent, 'New')
  await kid.agent.call('work.report', { requestId: rid(), kind: 'question', body: 'Help?' })
  await c.call('handOver.end', { requestId: rid(), handOverId })
  await c.call('session.resumeQueue', { requestId: rid(), sessionId: session.sessionId })
  const late = await nextTurn(session.sessionId, 2)
  await expect(late.agent.call('work.reply', { requestId: rid(), workItemId: old.workItemId, body: 'Draw them' })).rejects.toMatchObject({ reason: 'handover.other_work' })
  // A follow-up that never reached the Agent changes nothing for the turn that runs
  await send(c, session.sessionId, 'New task')
  await c.call('session.clearQueue', { requestId: rid(), sessionId: session.sessionId })
  await expect(late.agent.call('generation.submit', picture('late'))).rejects.toMatchObject({ reason: 'handover.ended' })
})

it.each(['to todo and back', 'to done and reopened', 'under another item'])('ends in the same step when the author moves the lead %s', async how => {
  const h = await handedOver(limits(3))
  const { workItemId } = h.session
  // An item with children cannot move under another
  const kid = how === 'under another item' ? undefined : await child(h.agent, 'Kid')
  if (!kid) {
    const other: SessionSummary = await h.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
    await h.c.call('work.reparent', { requestId: rid(), workItemId, parentId: other.workItemId })
  } else {
    await h.c.call('work.move', { requestId: rid(), workItemId, status: how === 'to todo and back' ? 'todo' : 'done' })
    if (how === 'to todo and back') await h.c.call('work.move', { requestId: rid(), workItemId, status: 'in_progress' })
    else await h.c.call('work.reopen', { requestId: rid(), workItemId, note: 'Another task' })
  }
  expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'author' })
  expect(await command(h.turn)).toBe('deny')
  await expect((kid ?? h).agent.call('generation.submit', picture('after it'))).rejects.toBeTruthy()
  expect(env.sent).toEqual([])
  expect(env.turns.filter(turn => turn.sessionId === h.session.sessionId && turn.handOver)).toHaveLength(1)
})

it('lets a child go when the author moves it away, and keeps the rest running', async () => {
  const h = await handedOver(limits(3))
  const kid = await child(h.agent, 'Captions')
  const other: SessionSummary = await h.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  env.hold = true
  await kid.agent.call('generation.submit', picture('sent'))
  await vi.waitFor(() => expect(env.sent).toHaveLength(1))
  await h.c.call('work.move', { requestId: rid(), workItemId: kid.workItemId, status: 'done' })
  expect(await command(kid.turn)).toBe('deny')
  await h.c.call('work.reparent', { requestId: rid(), workItemId: kid.workItemId, parentId: other.workItemId })
  await h.c.call('work.reopen', { requestId: rid(), workItemId: kid.workItemId, note: 'Review the other film' })
  const next = await nextTurn(kid.sessionId, 1)
  expect(next.turn.text).toContain('Review the other film')
  expect(next.turn).not.toHaveProperty('handOver')
  env.hold = false
  // What it had bought stays part of the task and arrives
  await vi.waitFor(async () => expect(await h.report()).toMatchObject({ status: 'active', used: limits(1), generation: { image: { delivered: 1 } } }), { timeout: 5000 })
})

it('a recall ends it and keeps what was sent', async () => {
  const h = await handedOver(limits(3))
  env.hold = true
  const { jobId } = await h.agent.call('generation.submit', picture('in transit'))
  await vi.waitFor(() => expect(env.sent).toHaveLength(1))
  await h.c.call('work.recall', { requestId: rid(), workItemId: h.session.workItemId })
  env.hold = false
  await vi.waitFor(async () => expect((await h.c.call('generation.get', { jobId })).status).toBe('succeeded'), { timeout: 5000 })
  expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'author', generation: { image: { delivered: 1, unknown: 0 } } })
})

it('a slow end of one hand-over never touches another that ended meanwhile', async () => {
  const [a, b] = [await handedOver(limits(1)), await handedOver(limits(0))]
  let entered!: () => void, release!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  const { stop } = host().sessions
  vi.spyOn(host().sessions, 'stop').mockImplementationOnce(async (...args) => { entered(); await gate; return stop(...args) })
  await a.c.call('work.move', { requestId: rid(), workItemId: a.session.workItemId, status: 'todo' })
  const watching = host().handOver.watch()
  await waiting
  b.turn.end('failed')
  await host().sessions.idle()
  await b.c.call('session.list')
  const ending = b.c.call('handOver.end', { requestId: rid(), handOverId: b.handOverId })
  release()
  await Promise.all([watching, ending])
  await host().sessions.idle()
  const before = env.turns.length
  await host().handOver.watch()
  await host().sessions.idle()
  expect(env.turns).toHaveLength(before)
  expect((await summary(b.c, b.session.sessionId)).activeTurnId).toBeNull()
  for (const turn of env.turns.filter(turn => turn.sessionId === b.session.sessionId)) await (await client({ kind: 'agent', token: turn.token }).catch(() => undefined))?.call('generation.submit', picture('unexpected')).catch(() => {})
  await host().generation.pump()
  expect(env.sent).toEqual([])
})

it('a crash right after the end cannot make a batch go on, even in a session the author has taken back', async () => {
  const h = await handedOver(limits(3, 3))
  const { scriptNodeId, shots } = await script(h.c)
  env.hold = true
  const { batchId } = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video', shotIds: [shots[0]] })
  await vi.waitFor(() => expect(env.sent).toEqual(['image:Frame a']))
  await host().scriptBatches.stop()
  await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[1]] })
  const nodes = (await h.c.call('canvas.get')).nodes.length
  const c = await endAndCrash(h)
  await c.call('session.resumeQueue', { requestId: rid(), sessionId: h.session.sessionId })
  await send(c, h.session.sessionId, 'Something else')
  await nextTurn(h.session.sessionId, 1)
  env.hold = false
  expect(await batchDone(c, batchId)).toMatchObject({ status: 'cancelled' })
  await host().scriptBatches.pump()
  expect((await c.call('canvas.get')).nodes).toHaveLength(nodes)
  expect(env.sent).toEqual(['image:Frame a'])
  // One clip and one frame were never asked for; the frame that was sent arrived, also in the report
  expect(await c.call('handOver.report', { handOverId: h.handOverId })).toMatchObject({ endReason: 'author', generation: { image: { requested: 2, delivered: 1, cancelled: 1 }, video: { requested: 1, cancelled: 1 } }, waiting: [] })
})

it('drops free renders that have not started when it ends', async () => {
  const h = await handedOver(limits(0))
  await host().generation.stop()
  const { jobId } = await h.agent.call('generation.submit', picture('free', { provider: 'mock' }))
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  host().generation.start()
  await host().generation.pump()
  expect((await h.c.call('generation.get', { jobId })).status).toBe('cancelled')
})

it.each([false, true])('a local render outlives the turn that asked for it, but not the hand-over (ended: %s)', async ended => {
  const h = await handedOver(limits(1))
  await h.agent.call('generation.submit', picture('plate'))
  const main = async () => { const node: NodeView = (await h.c.call('canvas.get')).nodes[0]; return { nodeId: node.nodeId, ...node.slots.find(slot => slot.slotKey === 'main')! } }
  await vi.waitFor(async () => expect((await main()).content.type).toBe('asset'), { timeout: 5000 })
  let signal: AbortSignal | undefined, finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  env.processing = async given => { signal = given; await gate }
  const { nodeId, slotId, revision } = await main()
  const { taskId } = await h.agent.call('media.process', { requestId: rid(), operation: 'image.crop', nodeId, slotId, expectedRevision: revision, params: { x: 0, y: 0, w: 1, h: 1 } })
  await vi.waitFor(() => expect(signal).toBeDefined())
  h.turn.end()
  await host().sessions.idle()
  await host().handOver.watch()
  expect((await h.report()).status).toBe('active')
  if (ended) await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  expect(signal!.aborted).toBe(ended)
  finish()
  await vi.waitFor(async () => expect((await h.c.call('media.get', { taskId })).status).toBe(ended ? 'failed' : 'succeeded'), { timeout: 5000 })
  await host().handOver.watch()
  expect(await h.report()).toMatchObject({ endReason: ended ? 'author' : 'finished', changes: [{ media: { width: ended ? 512 : 1 } }] })
})

it('sends a message again as it was when the Agent never got it', async () => {
  const c = await author()
  const { sessionId }: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  const { idMap } = await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', content: { text: 'Look' } }] })
  const skill = join(host().rootPath, 'skills', 'colour')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: colour\ndescription: How I grade\n---\nWarm.\n')
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(3), working: false })
  env.refuseStart = 1
  await send(c, sessionId, 'Draw a yellow submarine', { refs: [{ nodeId: idMap.n, versionPolicy: 'latest-at-execution' }], skills: ['colour'] })
  const { turn } = await nextTurn(sessionId)
  expect(turn).toMatchObject({ skills: ['colour'], handOver: { role: 'lead' } })
  expect(turn.text).toContain('Draw a yellow submarine')
  expect(turn.text).not.toContain('Your last turn')
  expect(turn.refs).toHaveLength(1)
  expect(await c.call('handOver.report', { handOverId })).toMatchObject({ status: 'active', retries: 1 })
})

it('counts every failure once, also when other mail waits, and takes a failed tool for no progress', async () => {
  const h = await handedOver(limits(0))
  const kid = await child(h.agent, 'Captions')
  const { jobId } = await h.agent.call('generation.submit', picture('free', { provider: 'mock' }))
  await kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Ready' })
  kid.turn.end()
  h.turn.end('failed')
  const { turn } = await nextTurn(h.session.sessionId, 1)
  // The continuation goes first and names free renders as well; the report follows it
  expect(turn.text).toContain('Your last turn')
  expect(turn.text).toContain(jobId)
  turn.report({ type: 'item', sessionId: turn.sessionId, turnId: turn.turnId, itemId: 'x', revision: 1, kind: 'tool_result', payload: { toolUseId: 't', isError: true, text: 'failed' } })
  turn.end('failed')
  await host().sessions.idle()
  expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'errors', retries: 1 })
  expect(env.turns.filter(turn => turn.sessionId === h.session.sessionId)).toHaveLength(2)
})

it('takes its own continuation back when the author ends it before that goes out', async () => {
  const h = await handedOver()
  // Both in one step: the continuation is queued, and its turn has not begun
  h.turn.end('failed')
  await host().handOver.end({ requestId: rid(), handOverId: h.handOverId })
  await h.c.call('session.resumeQueue', { requestId: rid(), sessionId: h.session.sessionId })
  await host().sessions.idle()
  expect(env.turns).toHaveLength(1)
  expect(await h.report()).toMatchObject({ endReason: 'author', retries: 1 })
  expect(await summary(h.c, h.session.sessionId)).toMatchObject({ queuedMessageCount: 0, activeTurnId: null })
})

it('holds the computer awake once for each hand-over and lets go when it ends', async () => {
  const h = await handedOver()
  await host().handOver.watch()
  await host().handOver.watch()
  expect(awake.hold).toHaveBeenCalledOnce()
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  expect(awake.release).toHaveBeenCalledOnce()
  const next = await handedOver()
  await host().handOver.watch()
  expect(awake.hold).toHaveBeenCalledTimes(2)
  next.turn.end()
})

it('buys a shot once when two batches or a single request ask for it at the same moment', async () => {
  const h = await handedOver(limits(9, 9))
  const { scriptNodeId, shots } = await script(h.c)
  const start = (shotId: string, media = 'frames') => h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media, shotIds: [shotId] })
  const both = await Promise.allSettled([start(shots[0]!), start(shots[0]!)])
  expect(both.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
  for (const result of both) if (result.status === 'fulfilled') await batchDone(h.agent, result.value.batchId)
  expect(env.sent).toEqual(['image:Frame a'])

  // The batch waits for its frame when a single request takes the clip
  env.hold = true
  const { batchId } = await start(shots[1]!, 'video')
  await vi.waitFor(() => expect(env.sent.at(-1)).toBe('image:Frame b'))
  const { idMap } = await h.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'clip', kind: 'video', shot: { scriptNodeId, shotId: shots[1], role: 'video' } }] })
  const node: NodeView = (await h.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === idMap.clip)
  await h.agent.call('generation.submit', { requestId: rid(), kind: 'video', prompt: 'My own take', targets: [{ kind: 'slot', outputIndex: 0, slotId: node.slots.find(slot => slot.slotKey === 'main')!.slotId }] })
  env.hold = false
  await batchDone(h.agent, batchId)
  expect(env.sent.filter(request => request.startsWith('video:'))).toEqual(['video:My own take'])
})

it('answers the same batch request from the next turn with the first batch', async () => {
  const h = await handedOver(limits(2))
  const { scriptNodeId, shots } = await script(h.c)
  const params = { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] }
  const first = await h.agent.call('script.batch.start', params)
  await batchDone(h.agent, first.batchId)
  h.turn.end('failed')
  const next = await nextTurn(h.session.sessionId, 1)
  expect((await next.agent.call('script.batch.start', params)).batchId).toBe(first.batchId)
})

it('reports a clip a batch could not ask for, and one that only reached the library', async () => {
  const h = await handedOver(limits(2, 1))
  const { scriptNodeId, shots } = await script(h.c)
  env.hold = true
  const { batchId } = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video', shotIds: [shots[0]] })
  await vi.waitFor(() => expect(env.sent).toHaveLength(1))
  await h.agent.call('generation.submit', { requestId: rid(), kind: 'video', prompt: 'Took the last one' })
  await h.agent.call('generation.submit', picture('Nowhere to go'))
  await vi.waitFor(() => expect(env.sent).toHaveLength(3))
  const { nodeId } = host().db.select().from(s.deliveryBindings).innerJoin(s.generationJobs, eq(s.generationJobs.id, s.deliveryBindings.jobId)).all().find(row => (row.generation_jobs.params as { prompt: string }).prompt === 'Nowhere to go')!.delivery_bindings
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId }] })
  env.hold = false
  expect((await batchDone(h.agent, batchId)).status).toBe('failed')
  await vi.waitFor(async () => expect((await h.report()).generation.image.pending).toBe(0), { timeout: 5000 })
  const report = await h.report()
  expect(report.generation).toMatchObject({ image: { requested: 2, delivered: 1, library: 1 }, video: { requested: 2, failed: 1 } })
  expect(report.waiting).toEqual([
    expect.objectContaining({ kind: 'failed', nodeKind: 'video', media: null }),
    expect.objectContaining({ kind: 'library', nodeId: null, title: 'Nowhere to go', media: expect.objectContaining({ kind: 'image', assetVersionId: expect.any(String) }) }),
  ])
})

it('lists memory suggestions, and keeps an old node “updated” whatever the author does with it later', async () => {
  const c = await author()
  const { sessionId }: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  const { idMap } = await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 't', kind: 'text', title: 'Before', content: { text: 'Prose' } }] })
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(), working: false })
  await send(c, sessionId, 'Rename it')
  const { turn, agent } = await nextTurn(sessionId)
  await agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: idMap.t, title: 'During' }] })
  await agent.call('memory.propose', { requestId: rid(), proposals: [{ action: 'create', entry: { kind: 'do_not', title: 'No rain', statement: 'Dry' }, reason: 'Maybe' }] })
  turn.end()
  const report = async (): Promise<HandOverReport> => c.call('handOver.report', { handOverId })
  await vi.waitFor(async () => expect((await report()).status).toBe('ended'), { timeout: 5000 })
  expect((await report()).waiting).toEqual([{ kind: 'suggestion', proposal: 'memory', proposalId: expect.any(String), nodeId: null, nodeKind: null, title: 'No rain', count: 1, media: null }])
  const { changes } = await report()
  expect(changes).toMatchObject([{ change: 'updated', title: 'During' }])
  await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: idMap.t, title: 'After' }] })
  await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId: idMap.t }] })
  await c.call('canvas.undo', { requestId: rid() })
  expect((await report()).changes).toEqual(changes)
})

it('keeps the total when a new kind of refusal meets a full list', async () => {
  const h = await handedOver()
  const { handOver } = host()
  for (let n = 0; n < 100; n++) handOver.refused(h.session.sessionId, `method ${n}`, VisError.of('forbidden', 'handover.always_only', {}, 'No'))
  handOver.refused(h.session.sessionId, 'generation.submit', VisError.of('quota_exceeded', 'handover.limit', {}, 'No'))
  const report = await h.report()
  expect(report.refused).toBe(101)
  expect(report.refusals).toHaveLength(100)
  expect(report.refusals.at(-1)).toMatchObject({ reason: 'handover.limit', count: 1 })
})

it('keeps the memory organizer out of the task, and leaves no directory for a refused child', async () => {
  const h = await handedOver()
  const budget = { maxItems: 50, maxChars: 10_000 }
  host().db.update(s.sessions).set({ agentModel: 'model-a' }).where(eq(s.sessions.id, h.session.sessionId)).run()
  await h.c.call('memory.setSession', { requestId: rid(), sessionId: h.session.sessionId })
  await h.c.call('memory.setAutoOrganize', { requestId: rid(), autoOrganize: { agentKind: 'codex', model: 'model-a', everyDone: 1, budget } })
  const other: SessionSummary = await h.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await h.c.call('work.move', { requestId: rid(), workItemId: other.workItemId, status: 'done' })
  const reserve = vi.spyOn(env.studiod.spaces.workSlots, 'reserve').mockReturnValue(false)
  await expect(h.agent.call('work.dispatch', { requestId: rid(), title: 'Captions', brief: 'x', agentKind: 'codex' })).rejects.toMatchObject({ reason: 'handover.no_slot' })
  reserve.mockRestore()
  expect(existsSync(join(h.session.workDir, 'workspaces', 'captions'))).toBe(false)
  // Between two turns the project looks idle
  env.hold = true
  await h.agent.call('generation.submit', picture('slow'))
  h.turn.end()
  await host().sessions.idle()
  expect(host().autoOrganize(() => true)).toBeNull()
})

it('claims nothing that was done before the author gave the task', async () => {
  const { c, session, old, wake } = await withOlderChild()
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: limits(0), working: false })
  await wake()
  await old.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'text', title: 'Ordinary work', content: { text: 'x' } }] })
  await c.call('handOver.end', { requestId: rid(), handOverId })
  expect(await c.call('handOver.report', { handOverId })).toMatchObject({ status: 'ended', changes: [], waiting: [], used: limits(0) })
})

it('does not take up a report again after a restart', async () => {
  const { h, leads } = await onReport()
  h.turn.end()
  expect((await nextTurn(h.session.sessionId, 1)).turn.text).toContain('Report sent')
  await env.studiod.stop('user_quit')
  await boot()
  const c = await author()
  await host().sessions.idle()
  expect(leads()).toHaveLength(2)
  expect(await c.call('handOver.report', { handOverId: h.handOverId })).toMatchObject({ endReason: 'restarted' })
  expect(await summary(c, h.session.sessionId)).toMatchObject({ queuePaused: true, activeTurnId: null })
})

it('follows a failed turn on a report with one turn that has the report, and nothing after it', async () => {
  const { h, leads } = await onReport()
  h.turn.end()
  const first = await nextTurn(h.session.sessionId, 1)
  first.turn.end('failed')
  const again = await nextTurn(h.session.sessionId, 2)
  expect(again.turn.text).toMatch(/Your last turn[\s\S]*Report sent/)
  again.turn.end()
  await host().sessions.idle()
  await vi.waitFor(async () => expect((await h.report()).endReason).toBe('finished'), { timeout: 5000 })
  await host().sessions.idle()
  expect(leads()).toHaveLength(3)
})

it('starts nothing more once two starts on a report have failed', async () => {
  const { h, leads } = await onReport()
  env.refuseStart = 2
  h.turn.end()
  await vi.waitFor(async () => expect((await h.report()).endReason).toBe('errors'), { timeout: 5000 })
  await host().sessions.idle()
  expect(leads()).toHaveLength(1)
  expect(await summary(h.c, h.session.sessionId)).toMatchObject({ queuePaused: true, activeTurnId: null })
})

it('lets a batch go on that the author approved earlier in the same session', async () => {
  const c = await author()
  const { sessionId }: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await send(c, sessionId, 'Ordinary')
  const ordinary = await nextTurn(sessionId)
  const { scriptNodeId, shots } = await script(c)
  const { batchId } = await ordinary.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'video', shotIds: [shots[0]] })
  env.hold = true
  await c.call('script.batch.approve', { requestId: rid(), batchId })
  await vi.waitFor(() => expect(env.sent).toHaveLength(1))
  ordinary.turn.end()
  await host().sessions.idle()
  const { handOverId } = await c.call('handOver.start', { requestId: rid(), sessionId, limits: limits(0), working: false })
  await send(c, sessionId, 'Another task')
  await nextTurn(sessionId, 1)
  await c.call('handOver.end', { requestId: rid(), handOverId })
  expect((await summary(c, sessionId)).activeTurnId).toBeNull()
  env.hold = false
  expect((await batchDone(c, batchId)).status).toBe('succeeded')
  expect(env.sent).toEqual(['image:Frame a', 'video:Clip a'])
})

it('asks again before a repeated request whether the child still belongs to it', async () => {
  const h = await handedOver(limits(2))
  const kid = await child(h.agent, 'Kid')
  const { submit } = env.vendor
  let release!: () => void
  const refused = new Promise<void>(resolve => { release = resolve })
  const posts: string[] = []
  Object.assign(env.vendor, { marksSending: true, submit: (async (request, options) => {
    options.sending!(); posts.push('refused by a rate limit')
    await refused
    options.sending!(); posts.push('repeated')
    return submit(request, options)
  }) satisfies ProviderAdapter['submit'] })
  const { jobId } = await kid.agent.call('generation.submit', picture('one'))
  await vi.waitFor(() => expect(posts).toHaveLength(1))
  await h.c.call('work.move', { requestId: rid(), workItemId: kid.workItemId, status: 'done' })
  release()
  await vi.waitFor(async () => expect((await h.c.call('generation.get', { jobId })).status).toBe('cancelled'), { timeout: 5000 })
  expect(posts).toHaveLength(1)
  expect(await h.report()).toMatchObject({ status: 'active', used: limits(0) })
})

it.each(['in its own node', 'in another node'])('does not buy a shot the author sets %s while the job waits', async where => {
  const h = await handedOver(limits(9))
  const { scriptNodeId, shots } = await script(h.c)
  const mine = await authorPicture(h.c, 'mine')
  env.hold = true
  // Three jobs of the author take every place at the service
  for (let n = 0; n < 3; n++) await h.c.call('generation.submit', picture(`Block ${n}`))
  await vi.waitFor(() => expect(env.sent).toHaveLength(4))
  env.sent.length = 0
  const { batchId } = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] })
  const step = async () => (await h.c.call('script.batch.get', { batchId })).shots[0].steps[0]
  await vi.waitFor(async () => expect((await step()).jobId).toBeTruthy())
  const { nodeId } = await step()
  const slot = (await h.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === nodeId).slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')
  await h.c.call('canvas.apply', { requestId: rid(), ops: [where === 'in its own node'
    ? { op: 'slot.setAsset', slotId: slot.slotId, expectedRevision: slot.revision, assetVersionId: mine.assetVersionId }
    : { op: 'node.setMeta', nodeId: mine.nodeId, shot: { scriptNodeId, shotId: shots[0], role: 'first' } }] })
  // The newest link counts, and the author's node is older here
  if (where === 'in another node') await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'n', kind: 'image', content: { assetVersionId: mine.assetVersionId }, shot: { scriptNodeId, shotId: shots[0], role: 'first' } }] })
  env.hold = false
  expect((await batchDone(h.c, batchId)).status).toBe('succeeded')
  expect(env.sent).toEqual([])
  expect(await h.report()).toMatchObject({ used: limits(0), leftAloneCount: 1, waiting: [], generation: { image: { requested: 0, cancelled: 0, library: 0 } } })
})

it('remembers which shot a lost job was for, also when its node is unlinked', async () => {
  const h = await handedOver(limits(9))
  const { scriptNodeId, shots } = await script(h.c)
  const { submit } = env.vendor
  const asked: string[] = []
  Object.assign(env.vendor, { submit: (async (request, options) => {
    asked.push(request.prompt)
    if (asked.length === 1) throw new Error('socket hang up')
    return submit(request, options)
  }) satisfies ProviderAdapter['submit'] })
  const start = () => h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] })
  const batch = await batchDone(h.agent, (await start()).batchId)
  await h.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: batch.shots[0].steps[0].nodeId, shot: null }] })
  await expect(start()).rejects.toMatchObject({ reason: 'handover.already_requested' })
  expect(asked).toEqual(['Frame a'])
})

it('stops listing a child’s work when it leaves, and keeps the picture it had made', async () => {
  const h = await handedOver(limits(3))
  const kid = await child(h.agent, 'Captions')
  const other: SessionSummary = await h.c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  const replacement = await authorPicture(h.c, 'other film')
  await kid.agent.call('generation.submit', picture('Our film'))
  await vi.waitFor(async () => expect((await h.report()).changes.filter(change => change.media)).toHaveLength(1), { timeout: 5000 })
  const before = (await h.report()).changes
  await h.c.call('work.move', { requestId: rid(), workItemId: kid.workItemId, status: 'done' })
  await h.c.call('work.reparent', { requestId: rid(), workItemId: kid.workItemId, parentId: other.workItemId })
  await h.c.call('work.reopen', { requestId: rid(), workItemId: kid.workItemId, note: 'The other film' })
  const { agent } = await nextTurn(kid.sessionId, 1)
  const slot = (await h.c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === before[0]!.nodeId).slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')
  await agent.call('canvas.apply', { requestId: rid(), ops: [
    { op: 'slot.setAsset', slotId: slot.slotId, expectedRevision: slot.revision, assetVersionId: replacement.assetVersionId },
    { op: 'node.create', tempId: 'n', kind: 'text', title: 'Other notes', content: { text: 'x' } },
  ] })
  await agent.call('memory.propose', { requestId: rid(), proposals: [{ action: 'create', entry: { kind: 'do_not', title: 'Not this task', statement: 'Dry' }, reason: 'Maybe' }] })
  h.turn.end()
  await vi.waitFor(async () => expect((await h.report()).status).toBe('ended'), { timeout: 5000 })
  expect(await h.report()).toMatchObject({ changes: before, waiting: [] })
})

it('calls a batch cancelled whose job had not gone out, and keeps the name of an untitled result', async () => {
  const h = await handedOver(limits(9))
  await h.agent.call('generation.submit', picture('Opening'))
  await vi.waitFor(async () => expect((await h.report()).generation.image.delivered).toBe(1), { timeout: 5000 })
  const { scriptNodeId, shots } = await script(h.c)
  await host().generation.stop()
  const { batchId } = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] })
  await vi.waitFor(async () => expect((await h.c.call('script.batch.get', { batchId })).shots[0].steps[0].jobId).toBeTruthy())
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  expect(await batchDone(h.c, batchId)).toMatchObject({ status: 'cancelled', shots: [{ steps: [{ status: 'cancelled' }] }] })
  const { nodeId } = (await h.report()).changes.find(change => change.title === 'Opening')!
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId, title: 'Another film' }] })
  expect((await h.report()).changes.find(change => change.nodeId === nodeId)!.title).toBe('Opening')
})

it('does not queue a report again when the turn on it ends the hand-over', async () => {
  const { h, leads } = await onReport()
  h.turn.end('failed')
  ;(await nextTurn(h.session.sessionId, 1)).turn.end()
  const onIt = await nextTurn(h.session.sessionId, 2)
  expect(onIt.turn.text).toContain('Report sent')
  onIt.turn.end('failed')
  await host().sessions.idle()
  expect(await h.report()).toMatchObject({ status: 'ended', endReason: 'errors', retries: 1 })
  expect(await summary(h.c, h.session.sessionId)).toMatchObject({ queuedMessageCount: 0 })
  expect(leads()).toHaveLength(3)
})

it.each(['the author ends it', 'the app crashes'])('does not wake an idle lead with news of its interrupted child when %s', async how => {
  const h = await handedOver()
  const kid = await child(h.agent, 'Kid')
  // Nothing waits for the lead at this moment; the child's end is what would write to it
  h.turn.end()
  await host().sessions.idle()
  let c = h.c
  if (how === 'the app crashes') {
    await env.studiod.stop('user_quit')
    // A clean stop ends the turn; a crash leaves it as it was
    const db = openSpaceDb(join(env.dir, 'spaces', env.spaceId, 'space.db'))
    db.update(s.turns).set({ status: 'running', endedAt: null }).where(eq(s.turns.id, kid.turn.turnId)).run()
    // Its brief had been sent twice, so the loss is reported to the lead instead of a third try
    db.update(s.workMessages).set({ redelivered: true }).where(eq(s.workMessages.targetSessionId, kid.sessionId)).run()
    db.$client.close()
    await boot()
    c = await author()
  } else await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  await host().sessions.idle()
  await host().handOver.watch()
  await host().sessions.idle()
  expect(env.turns.filter(turn => turn.sessionId === h.session.sessionId)).toHaveLength(1)
  expect((await summary(c, kid.sessionId)).activeTurnId).toBeNull()
  // Once the author is back, everything goes on as usual: the news first, if there is any, and then their message
  await c.call('session.resumeQueue', { requestId: rid(), sessionId: h.session.sessionId })
  await send(c, h.session.sessionId, 'What happened?')
  if (how === 'the app crashes') (await nextTurn(h.session.sessionId, 1)).turn.end()
  await vi.waitFor(() => expect(env.turns.some(turn => turn.text === 'What happened?')).toBe(true), { timeout: 5000 })
})

/** Three jobs of the author take every place at the service, so the next one waits. */
async function fullService(c: Awaited<ReturnType<typeof author>>) {
  env.hold = true
  env.sent.length = 0
  for (let n = 0; n < 3; n++) await c.call('generation.submit', picture(`Block ${n}`))
  await vi.waitFor(() => expect(env.sent).toHaveLength(3))
  env.sent.length = 0
}
const mainSlot = async (c: Awaited<ReturnType<typeof author>>, nodeId: string) => (await c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === nodeId).slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')
const settledJob = async (c: Awaited<ReturnType<typeof author>>, jobId: string) => {
  await vi.waitFor(async () => expect(['succeeded', 'failed', 'cancelled', 'unknown']).toContain((await c.call('generation.get', { jobId })).status), { timeout: 5000 })
  return (await c.call('generation.get', { jobId })).status
}

it.each(['another node of the author', 'their own picture in it', 'its deletion'])('still makes what an Agent asked for by itself when one of its places is taken by %s', async how => {
  const h = await handedOver()
  const { scriptNodeId, shots } = await script(h.c)
  const mine = await authorPicture(h.c, 'mine')
  const shot = { scriptNodeId, shotId: shots[0], role: 'first' }
  const { idMap } = await h.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'a', kind: 'image', shot }, { op: 'node.create', tempId: 'b', kind: 'image' }] })
  const [a, b] = [await mainSlot(h.c, idMap.a), await mainSlot(h.c, idMap.b)]
  await fullService(h.c)
  const { jobId } = await h.agent.call('generation.submit', picture('pair', { params: { n: 2 }, targets: [a, b].map((slot, outputIndex) => ({ kind: 'slot', slotId: slot.slotId, expectedRevision: slot.revision, outputIndex })) }))
  await h.c.call('canvas.apply', { requestId: rid(), ops: [how === 'its deletion' ? { op: 'node.delete', nodeId: idMap.a }
    : how === 'their own picture in it' ? { op: 'slot.setAsset', slotId: a.slotId, expectedRevision: a.revision, assetVersionId: mine.assetVersionId }
      : { op: 'node.create', tempId: 'mine', kind: 'image', content: { assetVersionId: mine.assetVersionId }, shot }] })
  env.hold = false
  expect(await settledJob(h.c, jobId)).toBe('succeeded')
  expect(env.sent).toEqual(['image:pair'])
  expect((await mainSlot(h.c, idMap.b)).content.type).toBe('asset')
})

it('moves a job that waits to the revision of the request that asks for it again', async () => {
  const h = await handedOver()
  const mine = await authorPicture(h.c, 'mine')
  const { idMap } = await h.agent.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'a', kind: 'image' }] })
  const before = await mainSlot(h.c, idMap.a)
  await fullService(h.c)
  const ask = (slot: { slotId: string; revision: number }) => h.agent.call('generation.submit', picture('same', { targets: [{ kind: 'slot', slotId: slot.slotId, expectedRevision: slot.revision, outputIndex: 0 }] }))
  const first = await ask(before)
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setAsset', slotId: before.slotId, expectedRevision: before.revision, assetVersionId: mine.assetVersionId }] })
  const now = await mainSlot(h.c, idMap.a)
  const again = await ask(now)
  expect(again).toMatchObject({ jobId: first.jobId, bindings: [{ target: { expectedRevision: now.revision } }] })
  env.hold = false
  expect(await settledJob(h.c, first.jobId)).toBe('succeeded')
  expect(env.sent).toEqual(['image:same'])
  // Delivered there as a version, not only into the library
  expect((await mainSlot(h.c, idMap.a)).content.assetVersionId).not.toBe(mine.assetVersionId)
})

it('counts a request that was sent and then cancelled for a shot the author set', async () => {
  const h = await handedOver(limits(9))
  const { scriptNodeId, shots } = await script(h.c)
  const mine = await authorPicture(h.c, 'mine')
  env.hold = true
  env.sent.length = 0
  const { batchId } = await h.agent.call('script.batch.start', { requestId: rid(), scriptNodeId, media: 'frames', shotIds: [shots[0]] })
  await vi.waitFor(() => expect(env.sent).toEqual(['image:Frame a']))
  const { jobId, nodeId } = (await h.c.call('script.batch.get', { batchId })).shots[0].steps[0]
  const slot = await mainSlot(h.c, nodeId)
  await h.c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setAsset', slotId: slot.slotId, expectedRevision: slot.revision, assetVersionId: mine.assetVersionId }] })
  await h.c.call('generation.cancel', { requestId: rid(), jobId })
  env.hold = false
  await batchDone(h.c, batchId)
  expect((await h.report()).generation.image).toMatchObject({ requested: 1, cancelled: 0, unknown: 1 })
})
