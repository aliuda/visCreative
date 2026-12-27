import { afterEach, beforeEach, expect, it } from 'vitest'
import { organizePlanDigest, planOrganize } from '@vis/canvas-layout'
import type { MethodParams } from '@vis/protocol'
import { currentSeq, eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createOrganizeProposalService } from './organize-proposals'
import { createCanvasService, type CanvasService } from './service'

let db: SpaceDb
let canvas: CanvasService
let service: ReturnType<typeof createOrganizeProposalService>
let clock: number
let request = 0
const rid = () => `proposal-${++request}`
const user = { kind: 'user' } as const
const titles = { uncategorized: 'Uncategorized', untitledScript: 'Script' }
beforeEach(() => {
  db = openSpaceDb(':memory:')
  clock = 1
  canvas = createCanvasService({ db, role: { spaceKind: 'project' }, now: () => clock })
  service = createOrganizeProposalService({ db, role: { spaceKind: 'project' }, now: () => clock })
  db.insert(s.sessions).values({ id: 'session', agentKind: 'codex', title: '', createdAt: clock }).run()
})
afterEach(() => db.$client.close())
const seed = () => canvas.apply(user, { requestId: rid(), ops: [
  { op: 'node.create', tempId: 'a', kind: 'image', x: 500, y: 500 },
  { op: 'node.create', tempId: 'b', kind: 'video', x: 0, y: 0 },
] })
const propose = (extra: Partial<MethodParams<'canvas.organize.propose'>> = {}, sessionId = 'session') =>
  service.propose(sessionId, { requestId: rid(), mode: 'category', columns: 'auto', reason: 'The finished results overlap.', ...extra })
const stored = (id: string) => service.list({ status: 'all' }).proposals.find(row => row.proposalId === id)!
const preview = (proposalId: string, extra: Partial<Extract<MethodParams<'canvas.organize.resolve'>, { action: 'apply' }>> = {}) => {
  const proposal = stored(proposalId)
  const params = { requestId: rid(), action: 'apply' as const, proposalId, removeEmptyFrames: true, titles, description: 'Organize finished results', ...extra }
  return { ...params, planDigest: organizePlanDigest(planOrganize({ nodes: canvas.get({}).nodes, ...proposal, ...params })) }
}
const events = (after = 0) => readEventsAfter(db, after, 10000).filter(row => row.type === 'canvas.organizeProposalChanged').map(row => row.payload)
const layout = () => canvas.get({}).nodes.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId }))

it('refuses empty, insufficient in-place and too-large plans before superseding or emitting events', () => {
  expect(() => propose()).toThrow(expect.objectContaining({ code: 'invalid_params', details: { reason: 'canvas.organize_nothing', params: {} } }))
  const frame = canvas.apply(user, { requestId: rid(), ops: [{ op: 'frame.create', tempId: 'empty', title: 'Empty', x: 0, y: 0, w: 400, h: 300 }] }).idMap.empty!
  expect(() => propose({ mode: 'inPlace', nodeIds: [frame] })).toThrow(expect.objectContaining({ details: { reason: 'canvas.organize_nothing', params: {} } }))
  seed()
  const pending = propose()
  const seq = currentSeq(db)
  db.transaction(tx => {
    for (let index = 0; index < 1000; index++) tx.insert(s.nodes).values({ id: `bulk-${index}`, kind: 'image', x: 0, y: 0, w: 320, h: 320, z: 0, createdAt: 1 }).run()
  })
  expect(() => propose()).toThrow(expect.objectContaining({ code: 'invalid_params', details: { reason: 'canvas.organize_too_large', params: { count: expect.any(Number), limit: 1000 } } }))
  expect(events(seq)).toEqual([])
  expect(stored(pending.proposalId)).toEqual(pending)
})

it('stores the neutral plan count, replays original results and supersedes only the same session', () => {
  seed()
  const before = layout()
  db.insert(s.sessions).values({ id: 'other', agentKind: 'codex', title: '', createdAt: clock }).run()
  const params: MethodParams<'canvas.organize.propose'> = { requestId: rid(), mode: 'category', columns: 'auto', reason: 'Separate finished results.' }
  const first = service.propose('session', params)
  const other = propose({}, 'other')
  clock++
  const next = propose()
  expect(first).toMatchObject({ changed: 3, status: 'pending', createdAt: 1 })
  expect(stored(first.proposalId)).toMatchObject({ status: 'superseded', resolvedAt: 2 })
  expect(service.list({ status: 'pending' }).proposals).toEqual([next, other])
  const seq = currentSeq(db)
  expect(service.propose('session', params, () => { throw new Error('Replay must not authorize again') })).toEqual(first)
  expect(currentSeq(db)).toBe(seq)
  expect(() => service.propose('other', params)).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
  expect(events()).toEqual([
    { proposalId: first.proposalId, status: 'pending' },
    { proposalId: other.proposalId, status: 'pending' },
    { proposalId: first.proposalId, status: 'superseded' },
    { proposalId: next.proposalId, status: 'pending' },
  ])
  expect(layout()).toEqual(before)
})

it('expires the oldest pending proposal after superseding and orders equal timestamps deterministically', () => {
  seed()
  const proposals = Array.from({ length: 21 }, (_, index) => {
    const sessionId = `session-${index}`
    db.insert(s.sessions).values({ id: sessionId, agentKind: 'codex', title: '', createdAt: clock }).run()
    return propose({}, sessionId)
  })
  expect(service.list({ status: 'pending' }).proposals).toEqual(proposals.slice(1).reverse())
  expect(stored(proposals[0]!.proposalId)).toMatchObject({ status: 'expired', resolvedAt: clock })
  expect(events().at(-1)).toEqual({ proposalId: proposals[0]!.proposalId, status: 'expired' })
  const replaced = propose({}, 'session-1')
  expect(service.list({ status: 'pending' }).proposals).toHaveLength(20)
  expect(stored(proposals[1]!.proposalId).status).toBe('superseded')
  expect(stored(proposals[2]!.proposalId).status).toBe('pending')
  expect(service.list({ status: 'all' }).proposals[0]).toEqual(replaced)
})

it('dismisses and replays once, refuses closed or missing proposals and rolls back authorization failures', () => {
  seed()
  const proposal = propose()
  const before = layout()
  const params = { requestId: rid(), proposalId: proposal.proposalId, action: 'dismiss' as const }
  const seq = currentSeq(db)
  const result = service.resolve(params)
  expect(result).toMatchObject({ proposal: { ...proposal, status: 'dismissed', resolvedAt: clock } })
  expect(result).not.toHaveProperty('operationId')
  expect(service.resolve(params)).toEqual(result)
  expect(events(seq)).toEqual([{ proposalId: proposal.proposalId, status: 'dismissed' }])
  expect(() => service.resolve({ ...params, requestId: rid() })).toThrow(expect.objectContaining({ code: 'already_resolved', details: { reason: 'canvas.organize_proposal_closed', params: {} } }))
  expect(() => service.resolve({ ...params, requestId: rid(), proposalId: 'missing' })).toThrow(expect.objectContaining({ code: 'not_found' }))
  expect(() => service.propose('session', { requestId: rid(), mode: 'category', columns: 'auto', reason: 'Tidy.' }, () => { throw new Error('Inactive session') })).toThrow('Inactive session')
  expect(service.list({ status: 'all' }).proposals).toHaveLength(1)
  expect(layout()).toEqual(before)
})

it('applies the current localized preview as one user undo step and replays without any new write', () => {
  const created = seed()
  const proposal = propose()
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: created.idMap.a!, category: 'New category' }] })
  const before = layout()
  const undoCount = db.select().from(s.undoEntries).all().length
  const result = service.resolve(preview(proposal.proposalId, { titles: { uncategorized: 'Other results', untitledScript: 'Untitled script' } }))
  expect(result).toMatchObject({ operationId: expect.any(String), changed: expect.any(Number), proposal: { status: 'applied', operationId: result.operationId, resolvedAt: clock } })
  expect(result.eventSeq).toBe(currentSeq(db))
  expect(db.select().from(s.operations).where(eq(s.operations.id, result.operationId!)).get()).toMatchObject({ actorKind: 'user', actorSessionId: null, description: 'Organize finished results' })
  expect(db.select().from(s.undoEntries).all()).toHaveLength(undoCount + 1)
  expect(canvas.get({}).nodes.some(node => node.frame?.title === 'Other results')).toBe(true)
  expect(events().at(-1)).toEqual({ proposalId: proposal.proposalId, status: 'applied' })
  canvas.undo({ requestId: rid() })
  expect(layout()).toEqual(before)
  expect(stored(proposal.proposalId).status).toBe('applied')
  const second = propose()
  const params = preview(second.proposalId)
  const accepted = service.resolve(params)
  const seq = currentSeq(db)
  canvas.undo({ requestId: rid() })
  const undoneSeq = currentSeq(db)
  expect(service.resolve(params)).toEqual(accepted)
  expect(currentSeq(db)).toBe(undoneSeq)
  expect(undoneSeq).toBeGreaterThan(seq)
})

it('keeps a changed preview pending without events and lets the same request succeed after replanning', () => {
  const created = seed()
  const proposal = propose()
  const params = preview(proposal.proposalId)
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: created.idMap.a!, category: 'Changed' }] })
  const seq = currentSeq(db)
  const before = layout()
  expect(() => service.resolve(params)).toThrow(expect.objectContaining({ code: 'revision_conflict', details: { reason: 'canvas.organize_plan_changed', params: {} } }))
  expect(stored(proposal.proposalId)).toEqual(proposal)
  expect(currentSeq(db)).toBe(seq)
  expect(layout()).toEqual(before)
  expect(service.resolve(preview(proposal.proposalId, { requestId: params.requestId })).proposal.status).toBe('applied')
})

it('marks an emptied plan stale without an operation and replays the result', () => {
  seed()
  const proposal = propose()
  const params = preview(proposal.proposalId)
  canvas.organize({ ...params, ...proposal, requestId: rid() })
  const seq = currentSeq(db)
  const operations = db.select().from(s.operations).all()
  const result = service.resolve(params)
  expect(result).toMatchObject({ proposal: { status: 'stale', resolvedAt: clock } })
  expect(result).not.toHaveProperty('operationId')
  expect(result).not.toHaveProperty('changed')
  expect(service.resolve(params)).toEqual(result)
  expect(db.select().from(s.operations).all()).toEqual(operations)
  expect(events(seq)).toEqual([{ proposalId: proposal.proposalId, status: 'stale' }])
  expect(() => service.resolve({ ...params, requestId: rid() })).toThrow(expect.objectContaining({ code: 'already_resolved' }))
})

it('bounds all-history reads to the newest 200 proposals and retains archived sessions like scene proposals', () => {
  seed()
  let last
  for (let index = 0; index < 202; index++) last = propose()
  db.update(s.sessions).set({ archivedAt: ++clock }).where(eq(s.sessions.id, 'session')).run()
  expect(service.list({ status: 'pending' }).proposals).toEqual([last])
  expect(service.list({ status: 'all' }).proposals).toHaveLength(200)
  expect(service.list({ status: 'all' }).proposals[0]).toEqual(last)
})

it('rejects an in-place proposal when a node added later collides as an obstacle, then applies after replanning and undoes once while preserving edges', () => {
  const { idMap } = canvas.apply(user, { requestId: rid(), ops: [
    { op: 'node.create', tempId: 'a', kind: 'image', x: 0, y: 0, w: 320, h: 320 },
    { op: 'node.create', tempId: 'b', kind: 'image', x: 500, y: 500, w: 320, h: 320, inputNodeIds: ['a'] },
  ] })
  const proposal = propose({ mode: 'inPlace', nodeIds: [idMap.a!, idMap.b!], columns: 2, reason: 'Arrange in two columns.' })
  const staleParams = preview(proposal.proposalId)
  const added = canvas.apply(user, { requestId: rid(), ops: [
    { op: 'node.create', tempId: 'c', kind: 'image', x: 400, y: 0, w: 320, h: 320 },
  ] }).idMap.c!
  const before = canvas.get({}).nodes
  expect(() => service.resolve(staleParams)).toThrow(expect.objectContaining({
    code: 'revision_conflict', details: { reason: 'canvas.organize_plan_changed', params: {} },
  }))
  expect(stored(proposal.proposalId).status).toBe('pending')

  const applied = service.resolve(preview(proposal.proposalId))
  expect(applied.proposal.status).toBe('applied')
  const after = canvas.get({}).nodes
  expect(after.find(node => node.nodeId === added)).toMatchObject({ x: 400, y: 0 })
  expect(after.find(node => node.nodeId === idMap.b!)?.inputs).toEqual([idMap.a!])

  canvas.undo({ requestId: rid() })
  expect(layout()).toEqual(before.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId })))
  expect(canvas.get({ nodeIds: [idMap.b!] }).nodes[0]?.inputs).toEqual([idMap.a!])
})

it('proposes, applies and undoes structured semantic groups while preserving node categories and supporting author-edited groups', () => {
  const { idMap } = canvas.apply(user, { requestId: rid(), ops: [
    { op: 'node.create', tempId: 's2', kind: 'image', title: 'Shot 2', category: 'Raw', x: 0, y: 0, w: 320, h: 320 },
    { op: 'node.create', tempId: 'c1', kind: 'image', title: 'Lead', category: 'Raw', x: 400, y: 0, w: 320, h: 320 },
    { op: 'node.create', tempId: 's1', kind: 'video', title: 'Shot 1', category: 'Raw', x: 800, y: 0, w: 320, h: 320 },
  ] })
  const groups = [
    { title: 'Opening Sequence', nodeIds: [idMap.s1!, idMap.s2!] },
    { title: 'Cast Reference', nodeIds: [idMap.c1!] },
  ]
  const proposal = propose({ mode: 'groups', groups, columns: 2, reason: 'Separate opening shots from character references.' })
  expect(proposal.mode).toBe('groups')
  expect(proposal.groups).toEqual(groups)
  expect(service.list({ status: 'pending' }).proposals[0]?.groups).toEqual(groups)

  const before = canvas.get({}).nodes
  const applied = service.resolve(preview(proposal.proposalId))
  expect(applied.proposal.status).toBe('applied')
  const after = canvas.get({}).nodes
  expect(after.filter(node => node.kind === 'frame').sort((a, b) => a.x - b.x).map(frame => frame.frame?.title)).toEqual(['Opening Sequence', 'Cast Reference'])
  expect(after.find(node => node.nodeId === idMap.s1!)?.x).toBeLessThan(after.find(node => node.nodeId === idMap.s2!)!.x)
  expect(after.find(node => node.nodeId === idMap.s1!)?.category).toBe('Raw')

  canvas.undo({ requestId: rid() })
  expect(layout()).toEqual(before.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId })))

  const next = propose({ mode: 'groups', groups, columns: 2 })
  const edited = [
    { title: 'Hero Sheet', nodeIds: [idMap.c1!] },
    { title: 'Shots 1-2', nodeIds: [idMap.s2!, idMap.s1!] },
  ]
  const params = preview(next.proposalId, { groups: edited })
  const seq = currentSeq(db)
  const history = db.select().from(s.undoEntries).where(eq(s.undoEntries.state, 'done')).all()
  expect(() => service.resolve({ ...params, planDigest: 'obsolete' })).toThrow(expect.objectContaining({ code: 'revision_conflict' }))
  expect(stored(next.proposalId)).toEqual(next)
  const result = service.resolve(params)
  expect(result).toMatchObject({ edited: true, operationId: params.requestId, eventSeq: currentSeq(db),
    proposal: { status: 'applied', groups, operationId: params.requestId } })
  expect(events(seq)).toEqual([{ proposalId: next.proposalId, status: 'applied' }])
  expect(db.select().from(s.undoEntries).all()).toEqual([...history, expect.objectContaining({ operationId: params.requestId, state: 'done' })])
  const afterEdited = canvas.get({}).nodes
  expect(afterEdited.filter(node => node.kind === 'frame').sort((a, b) => a.x - b.x).map(frame => frame.frame?.title)).toEqual(['Hero Sheet', 'Shots 1-2'])
  expect(afterEdited.find(node => node.nodeId === idMap.s2!)?.x).toBeLessThan(afterEdited.find(node => node.nodeId === idMap.s1!)!.x)
  canvas.undo({ requestId: rid() })
  const afterUndo = currentSeq(db)
  expect(layout()).toEqual(before.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId })))
  expect(service.resolve(params)).toEqual(result)
  expect(() => service.resolve({ ...params, groups })).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
  expect(currentSeq(db)).toBe(afterUndo)
})

it('rejects scope expansion and non-group edits, and compares normalized surviving groups for reverted edits', () => {
  const { idMap } = seed()
  const groups = [{ title: 'Cast', nodeIds: [idMap.a!, 'gone'] }]
  const other = propose()
  expect(() => service.resolve(preview(other.proposalId, { groups }))).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  expect(stored(other.proposalId)).toEqual(other)
  const proposal = propose({ mode: 'groups', groups })
  const seq = currentSeq(db)
  const outside = [{ title: 'Cast', nodeIds: [idMap.a!, idMap.b!] }]
  expect(() => service.resolve(preview(proposal.proposalId, { groups: outside }))).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  expect(currentSeq(db)).toBe(seq)
  expect(stored(proposal.proposalId)).toEqual(proposal)
  const reverted = [{ title: ' Cast ', nodeIds: [idMap.a!] }]
  expect(service.resolve(preview(proposal.proposalId, { groups: reverted }))).toMatchObject({ edited: false, proposal: { status: 'applied' } })
})

it('leaves an actionable proposal pending on an empty edit and closes only a genuinely empty original', () => {
  const { idMap } = canvas.apply(user, { requestId: rid(), ops: [
    { op: 'frame.create', tempId: 'frame', title: 'Crew', x: 0, y: 0, w: 368, h: 280 },
    { op: 'node.create', tempId: 'crew', kind: 'text', x: 24, y: 56, w: 320, h: 200 },
    { op: 'node.create', tempId: 'end', kind: 'text', x: 560, y: 0, w: 320, h: 200 },
  ] })
  const groups = [{ title: 'Crew', nodeIds: [idMap.crew!] }, { title: 'End', nodeIds: [idMap.end!] }]
  const proposal = propose({ mode: 'groups', groups })
  const edit = preview(proposal.proposalId, { groups: groups.slice(0, 1) })
  const seq = currentSeq(db)
  expect(() => service.resolve(edit)).toThrow(expect.objectContaining({ code: 'invalid_params', details: { reason: 'canvas.organize_nothing', params: {} } }))
  expect(stored(proposal.proposalId)).toEqual(proposal)
  expect(currentSeq(db)).toBe(seq)
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: idMap.end! }] })
  expect(service.resolve(edit)).toMatchObject({ edited: false, proposal: { status: 'stale' } })
})

it('rolls back an edited layout, history, events and receipt if the write callback fails', () => {
  const { idMap } = seed()
  const nodeIds = [idMap.a!, idMap.b!]
  const proposal = propose({ mode: 'groups', groups: [{ title: 'Results', nodeIds }] })
  const params = preview(proposal.proposalId, { groups: [{ title: 'Edited', nodeIds }] })
  const before = layout()
  const history = db.select().from(s.undoEntries).all()
  const seq = currentSeq(db)
  const failing = createOrganizeProposalService({ db, role: { spaceKind: 'project' }, onChanged: () => { throw new Error('Write failed') } })
  expect(() => failing.resolve(params)).toThrow('Write failed')
  expect(currentSeq(db)).toBe(seq)
  expect(layout()).toEqual(before)
  expect(db.select().from(s.undoEntries).all()).toEqual(history)
  expect(stored(proposal.proposalId)).toEqual(proposal)
  expect(service.resolve(params).edited).toBe(true)
})
