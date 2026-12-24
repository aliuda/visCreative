import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, McpCanvasOp, ShotLink } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { currentShotNode } from './media-guard'
import { createCanvasService, type CanvasService } from './service'

const user = { kind: 'user' } as const
const agent = { kind: 'agent', sessionId: 'session' } as const
const kinds = ['image', 'video', 'audio'] as const
type Kind = typeof kinds[number]
let db: SpaceDb
let canvas: CanvasService
let request = 0
const rid = () => `media_${++request}`

beforeEach(() => {
  db = openSpaceDb(':memory:')
  canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  db.insert(s.sessions).values({ id: 'session', agentKind: 'codex', title: '', createdAt: 1 }).run()
  db.insert(s.blobs).values({ hash: 'hash', byteSize: 1, createdAt: 1 }).run()
  for (const kind of kinds) {
    db.insert(s.assets).values({ id: kind, kind, origin: 'import', createdAt: 1 }).run()
    for (const version of [1, 2]) db.insert(s.assetVersions).values({ id: `${kind}-${version}`, assetId: kind, version, blobHash: 'hash', mime: `${kind}/x`, createdAt: 1 }).run()
  }
})
afterEach(() => db.$client.close())

const node = (nodeId: string) => canvas.get({ nodeIds: [nodeId] }).nodes[0]
const main = (nodeId: string) => node(nodeId)!.slots.find(slot => slot.slotKey === 'main')!
const as = (actor: typeof user | typeof agent, ...ops: CanvasOp[]) => canvas.apply(actor, { requestId: rid(), ops })
const make = (actor: typeof user | typeof agent, kind: Kind, version?: number) =>
  as(actor, { op: 'node.create', tempId: 'n', kind, ...(version ? { content: { assetVersionId: `${kind}-${version}` } } : {}) }).idMap.n!
const pick = (nodeId: string, assetVersionId: string): CanvasOp => ({ op: 'slot.setAsset', slotId: main(nodeId).slotId, expectedRevision: main(nodeId).revision, assetVersionId })
const clear = (nodeId: string): CanvasOp => ({ op: 'slot.clear', slotId: main(nodeId).slotId, expectedRevision: main(nodeId).revision })
const remove = (nodeId: string): CanvasOp => ({ op: 'node.delete', nodeId })
const refused = (reason: string) => expect.objectContaining({ code: 'forbidden', details: expect.objectContaining({ reason, hint: expect.any(String) }) })

/** A result node filled by a job, submitted by the author (null) or an Agent session. */
function generated(sessionId: string | null): string {
  const jobId = rid(), bindingId = rid()
  db.insert(s.generationJobs).values({ id: jobId, sessionId, kind: 'image', provider: 'mock', model: 'mock', params: {}, status: 'running', createdAt: 1, updatedAt: 1 }).run()
  db.insert(s.deliveryBindings).values({ id: bindingId, jobId, outputIndex: 0, targetKind: 'new_node', status: 'pending' }).run()
  return db.transaction(tx => {
    canvas.reservePlaceholder(tx, { bindingId })
    const outcome = canvas.deliverOutput(tx, { bindingId, assetVersionId: 'image-1' })
    if (outcome.status !== 'delivered') throw new Error('The fixture result was not delivered')
    return outcome.nodeId
  })
}

function expectAuthors(nodeId: string) {
  const before = node(nodeId)
  expect(() => as(agent, remove(nodeId))).toThrow(refused('canvas.media_delete_protected'))
  expect(() => as(agent, clear(nodeId))).toThrow(refused('canvas.media_clear_protected'))
  expect(node(nodeId)).toEqual(before)
}
function expectAgents(nodeId: string) {
  as(agent, clear(nodeId))
  as(agent, remove(nodeId))
  expect(node(nodeId)).toBeUndefined()
}

describe('whose media node it is (RFC 0061)', () => {
  it.each(kinds)('protects a %s the author made, filled or empty, but still takes a new version', kind => {
    expectAuthors(make(user, kind))
    const nodeId = make(user, kind, 1)
    expectAuthors(nodeId)
    as(agent, pick(nodeId, `${kind}-2`))
    expect(main(nodeId)).toMatchObject({ revision: 2, content: { assetVersionId: `${kind}-2` }, writer: { actor: 'agent' } })
    expectAuthors(nodeId)
  })

  it.each(kinds)('leaves an Agent in charge of its own %s', kind => {
    const nodeId = make(agent, kind, 1)
    as(agent, pick(nodeId, `${kind}-2`))
    expectAgents(nodeId)
    expectAgents(make(agent, kind))
  })

  it('protects an Agent node once the author chose a version in it, also after the Agent adds another', () => {
    const nodeId = make(agent, 'image', 1)
    as(user, pick(nodeId, 'image-2'))
    expectAuthors(nodeId)
    as(agent, pick(nodeId, 'image-1'))
    expectAuthors(nodeId)
    const { slotId, revision } = main(nodeId)
    // The same two steps in one batch
    expect(() => as(agent, pick(nodeId, 'image-2'), { op: 'slot.clear', slotId, expectedRevision: revision + 1 })).toThrow(refused('canvas.media_clear_protected'))
    expect(() => as(agent, pick(nodeId, 'image-2'), remove(nodeId))).toThrow(refused('canvas.media_delete_protected'))
    expect(main(nodeId).revision).toBe(revision)
  })

  it('protects Agent media the author brought back by undoing a deletion', () => {
    for (const nodeId of [make(agent, 'image', 1), generated('session')]) {
      as(user, remove(nodeId))
      canvas.undo({ requestId: rid() })
      expectAuthors(nodeId)
    }
  })

  it('attributes generated media to whoever submitted the job', () => {
    expectAuthors(generated(null))
    expectAgents(generated('session'))
  })

  it('counts unknown origin as the author\'s when events, jobs or older versions are gone', () => {
    const direct = make(agent, 'image', 1), result = generated('session'), pruned = make(agent, 'image', 1)
    as(agent, pick(pruned, 'image-2'))
    db.$client.pragma('foreign_keys = OFF')
    db.delete(s.slotRevisions).where(eq(s.slotRevisions.slotId, main(pruned).slotId)).run()
    expect(() => as(agent, remove(pruned))).toThrow(refused('canvas.media_delete_protected'))
    db.delete(s.events).run()
    expectAuthors(direct)
    db.delete(s.deliveryBindings).run()
    expectAuthors(result)
  })

  it('refuses a mixed batch as a whole, and lets a batch delete what it just created', () => {
    const own = make(agent, 'image', 1), authors = make(user, 'image', 1)
    expect(() => as(agent, remove(own), remove(authors))).toThrow(refused('canvas.media_delete_protected'))
    expect(node(own)).toBeDefined()
    as(agent, remove(own), { op: 'node.create', tempId: 'draft', kind: 'image' }, { op: 'node.delete', nodeId: 'draft' })
    expect(canvas.get({}).nodes.map(entry => entry.nodeId)).toEqual([authors])
  })

  it('replays an accepted deletion after the author restored the node', () => {
    const nodeId = make(agent, 'image', 1)
    const params = { requestId: rid(), ops: [remove(nodeId)] }
    const first = canvas.apply(agent, params)
    db.update(s.nodes).set({ deletedAt: null }).where(eq(s.nodes.id, nodeId)).run()
    db.update(s.slots).set({ deletedAt: null }).where(eq(s.slots.nodeId, nodeId)).run()
    as(user, pick(nodeId, 'image-2'))
    expect(canvas.apply(agent, params)).toEqual(first)
    expect(node(nodeId)).toBeDefined()
  })

  it('reads the event log once however many nodes a batch deletes', () => {
    const ids = Array.from({ length: 50 }, () => make(agent, 'image', 1))
    const prepare = vi.spyOn(db.$client, 'prepare')
    as(agent, ...ids.map(remove))
    expect(prepare.mock.calls.filter(([sql]) => /select .* from "events"/i.test(sql) && sql.includes('"entity_id" in'))).toHaveLength(1)
    prepare.mockRestore()
    expect(canvas.get({}).nodes).toEqual([])
  })

  it('leaves text, prompts and the author alone', () => {
    const text = as(agent, { op: 'node.create', tempId: 'n', kind: 'text', content: { text: 'Note' } }).idMap.n!
    as(agent, clear(text), remove(text))
    const nodeId = as(user, { op: 'node.create', tempId: 'n', kind: 'image', prompt: 'A lantern' }).idMap.n!
    const prompt = node(nodeId)!.slots.find(slot => slot.slotKey === 'prompt')!
    as(agent, { op: 'slot.clear', slotId: prompt.slotId, expectedRevision: prompt.revision })
    as(user, pick(nodeId, 'image-1'))
    as(user, clear(nodeId), remove(nodeId))
    expect(canvas.get({}).nodes).toEqual([])
  })
})

it('holds an outside Agent to the same rule: it may fill the author empty node and revise that, but not empty it', () => {
  const nodeId = make(user, 'image')
  const edit = (...ops: McpCanvasOp[]) => canvas.applyDelegate({ userId: 'user_alice', grantId: `mg_${'a'.repeat(26)}` }, { requestId: rid(), ops })
  edit(pick(nodeId, 'image-1') as McpCanvasOp)
  edit(pick(nodeId, 'image-2') as McpCanvasOp)
  expect(() => edit(clear(nodeId) as McpCanvasOp)).toThrow(refused('canvas.media_clear_protected'))
  const own = edit({ op: 'node.create', tempId: 'tmp-a', kind: 'image', x: 900, y: 0, content: { assetVersionId: 'image-1' } }).idMap['tmp-a']!
  edit(clear(own) as McpCanvasOp)
  expect(main(own).content).toEqual({ type: 'empty' })
})

describe('which node a shot uses (RFC 0061)', () => {
  const shot = (role: ShotLink['role'] = 'first'): ShotLink => ({ scriptNodeId: script, shotId: 'shot', role })
  let script: string
  beforeEach(() => { script = as(user, { op: 'node.create', tempId: 'n', kind: 'script' }).idMap.n! })
  const link = (nodeId: string, to: ShotLink | null): CanvasOp => ({ op: 'node.setMeta', nodeId, shot: to })
  const linked = (actor: typeof user | typeof agent, version?: number, role: ShotLink['role'] = 'first') =>
    as(actor, { op: 'node.create', tempId: 'n', kind: 'image', shot: shot(role), ...(version ? { content: { assetVersionId: `image-${version}` } } : {}) }).idMap.n!
  const pick = (role: ShotLink['role'] = 'first') => currentShotNode(canvas.get({}).nodes, script, 'shot', role)?.nodeId
  const protectedShot = refused('canvas.shot_protected')

  it('refuses to unlink the author picture, move it to another role or link a newer node, and writes nothing', () => {
    const later = make(user, 'image', 1), mine = linked(user, 1), other = make(agent, 'image', 2)
    const before = canvas.get({}).nodes
    for (const ops of [[link(mine, null)], [link(mine, shot('last'))], [link(other, shot())], [link(mine, null), link(later, shot())],
      [{ op: 'node.create', tempId: 'n', kind: 'image', shot: shot() }, { op: 'node.create', tempId: 'note', kind: 'text' }]] as CanvasOp[][]) expect(() => as(agent, ...ops)).toThrow(protectedShot)
    expect(canvas.get({}).nodes).toEqual(before)
    expect(pick()).toBe(mine)
  })

  it('refuses it for a picture the author chose or restored in an Agent node, and after the Agent added a version', () => {
    const nodeId = linked(agent, 1)
    as(user, { op: 'slot.setAsset', slotId: main(nodeId).slotId, expectedRevision: 1, assetVersionId: 'image-2' })
    as(agent, { op: 'slot.setAsset', slotId: main(nodeId).slotId, expectedRevision: 2, assetVersionId: 'image-1' })
    expect(() => as(agent, link(nodeId, null))).toThrow(protectedShot)
    const restored = linked(agent, 1, 'last')
    as(user, remove(restored))
    canvas.undo({ requestId: rid() })
    expect(() => linked(agent, 2, 'last')).toThrow(protectedShot)
  })

  it('allows what leaves the shot on the author picture: a new version, the same link, an older node, other roles', () => {
    const older = make(agent, 'image', 2), mine = linked(user, 1)
    as(agent, { op: 'slot.setAsset', slotId: main(mine).slotId, expectedRevision: 1, assetVersionId: 'image-2' })
    as(agent, link(mine, shot()), link(older, shot()))
    as(agent, link(mine, null), link(mine, shot()))
    linked(agent, 1, 'last')
    linked(agent, 1, 'video')
    expect(pick()).toBe(mine)
  })

  it('leaves free what the author has not set: Agent pictures, an empty node, and blockouts, which batches do not read', () => {
    linked(agent, 1)
    const next = linked(agent, 2)
    expect(pick()).toBe(next)
    as(agent, link(next, null))
    linked(user, undefined, 'last')
    expect(pick('last')).not.toBe(undefined)
    const filled = linked(agent, 1, 'last')
    expect(pick('last')).toBe(filled)
    linked(user, 1, 'previz')
    const blockout = linked(agent, 2, 'previz')
    expect(pick('previz')).toBe(blockout)
  })

  it('refuses a restack that would settle a tie between two links made in one millisecond', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const two = as(user, ...['a', 'b'].map((tempId, index): CanvasOp => ({ op: 'node.create', tempId, kind: 'image', shot: shot(), content: { assetVersionId: `image-${index + 1}` } }))).idMap
    vi.restoreAllMocks()
    expect(pick()).toBe(two.b)
    expect(() => as(agent, { op: 'node.layout', nodeId: two.a!, z: 9999 })).toThrow(protectedShot)
    as(agent, { op: 'node.layout', nodeId: two.b!, z: 9999 })
    expect(pick()).toBe(two.b)
  })

  it('lets an Agent fill the author empty node and move its link in one batch', () => {
    const empty = linked(user)
    as(agent, link(empty, shot('last')), { op: 'slot.setAsset', slotId: main(empty).slotId, expectedRevision: main(empty).revision, assetVersionId: 'image-1' })
    expect(pick('last')).toBe(empty)
  })

  it('lets the author relink freely', () => {
    const mine = linked(user, 1), next = linked(user, 2)
    expect(pick()).toBe(next)
    as(user, link(next, null))
    expect(pick()).toBe(mine)
  })

  it('replays a link accepted before the author set the shot', () => {
    const params = { requestId: rid(), ops: [{ op: 'node.create' as const, tempId: 'n', kind: 'image' as const, shot: shot() }] }
    const first = canvas.apply(agent, params)
    linked(user, 1)
    expect(canvas.apply(agent, params)).toEqual(first)
  })
})

it('slot.history says whose each version is, and stays silent when that is unknown', () => {
  const nodeId = generated('session')
  as(user, pick(nodeId, 'image-2'))
  as(agent, pick(nodeId, 'image-1'))
  const by = () => canvas.history({ slotId: main(nodeId).slotId, limit: 50 }).versions.map(version => version.by)
  expect(by()).toEqual(['agent', 'author', 'agent'])
  expect(canvas.history({ slotId: main(generated(null)).slotId, limit: 50 }).versions[0]!.by).toBe('author')
  db.delete(s.deliveryBindings).run()
  expect(by()).toEqual(['agent', 'author', undefined])
})
