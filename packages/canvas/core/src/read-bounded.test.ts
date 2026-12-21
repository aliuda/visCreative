import { beforeEach, describe, expect, it } from 'vitest'
import { MCP_LIMITS, MCP_TOOLS, jsonByteLength } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createCanvasService, type CanvasService } from './service'
import { readProjectStats, runBoundedRead } from './read-bounded'

const user = { kind: 'user', userId: 'u_alex' } as const
let db: SpaceDb
let canvas: CanvasService
let clock = 1_800_000_000_000

beforeEach(() => {
  db = openSpaceDb(':memory:')
  canvas = createCanvasService({ db, role: { spaceKind: 'project' }, now: () => ++clock })
})

function textNode(body: string, requestId = `req_${clock}`) {
  const r = canvas.apply(user, { requestId, ops: [{ op: 'node.create', tempId: 'n', kind: 'text', content: { text: body } }] })
  const nodeId = r.idMap.n!
  const slotId = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.slotId
  return { nodeId, slotId }
}

function seedImage(id: string) {
  db.insert(s.blobs).values({ hash: `secret-hash-${id}`, byteSize: 4096, createdAt: clock }).run()
  db.insert(s.assets).values({ id: `ast_${id}`, kind: 'image', origin: 'generation', displayName: 'Cover', createdAt: clock }).run()
  db.insert(s.assetVersions).values({ id, assetId: `ast_${id}`, version: 1, blobHash: `secret-hash-${id}`, mime: 'image/png', width: 64, height: 32, createdAt: clock }).run()
  db.insert(s.assetTags).values({ assetId: `ast_${id}`, tag: 'night', normalized: 'night' }).run()
  return id
}

const read = (tool: Parameters<typeof runBoundedRead>[1], args: unknown) => runBoundedRead(db, tool, args) as any

describe('bounded reads for cloud MCP', () => {
  it('refuses injected project, space and actor fields and unknown keys (N8)', () => {
    for (const extra of [{ projectId: 'p_other' }, { spaceId: 'sp_1' }, { actor: { kind: 'user' } }, { userId: 'u_mallory' }]) {
      expect(() => read('nodes_list', { ...extra })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
      expect(() => read('changes_since', { afterSeq: 0, ...extra })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    }
    expect(() => read('nodes_list', { limit: 101 })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    expect(() => read('slot_read', { slotId: 'x', maxBytes: 65537 })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  })

  it('pages nodes by keyset with previews of at most 200 characters and no session IDs', () => {
    const ids = Array.from({ length: 5 }, (_, i) => textNode(`${'长'.repeat(300)}${i}`, `r${i}`).nodeId).sort()
    const first = read('nodes_list', { limit: 2 })
    expect(first.items.map((n: any) => n.nodeId)).toEqual(ids.slice(0, 2))
    expect(first.items[0].slots[0]).toMatchObject({ slotKey: 'main', contentType: 'text', revision: 1, bytes: 301 * 3 - 2, writer: { actor: 'user', userId: 'u_alex' } })
    expect([...first.items[0].slots[0].preview]).toHaveLength(200)
    const second = read('nodes_list', { limit: 2, cursor: first.nextCursor })
    expect(second.items.map((n: any) => n.nodeId)).toEqual(ids.slice(2, 4))
    const last = read('nodes_list', { limit: 2, cursor: second.nextCursor })
    expect(last.items.map((n: any) => n.nodeId)).toEqual(ids.slice(4))
    expect(last.nextCursor).toBeUndefined()
    expect(JSON.stringify([first, second, last])).not.toContain('sessionId')
    expect(() => read('nodes_list', { cursor: 'not+base64' })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    expect(read('nodes_list', { kinds: ['image'] }).items).toEqual([])
  })

  it('stops a node page before the byte cap instead of failing', () => {
    // 100 nodes, each with a 200-character preview of 3-byte characters, is well over 64 KiB
    for (let i = 0; i < 100; i++) textNode('字'.repeat(250), `big${i}`)
    const page = read('nodes_list', { limit: 100 })
    expect(page.items.length).toBeLessThan(100)
    expect(page.nextCursor).toBeDefined()
    expect(jsonByteLength(page)).toBeLessThanOrEqual(MCP_TOOLS.nodes_list.cap)
  })

  it('node_get inlines small slots, truncates large ones, and keeps provider params, blob hashes and paths out', () => {
    const small = textNode('short note', 'small')
    const big = textNode('x'.repeat(20_000), 'big')
    const image = seedImage('av_1')
    const gen = canvas.apply(user, { requestId: 'gen', ops: [{ op: 'node.create', tempId: 'g', kind: 'image', inputNodeIds: [small.nodeId],
      generation: { provider: 'ark', model: 'seedream', params: { apiKey: 'CANARY-PARAM', endpoint: 'https://internal.example/CANARY' } } }] }).idMap.g!
    const genSlot = canvas.get({ nodeIds: [gen] }).nodes[0]!.slots.find(slot => slot.slotKey === 'main')!.slotId
    canvas.apply(user, { requestId: 'set', ops: [{ op: 'slot.setAsset', slotId: genSlot, assetVersionId: image, expectedRevision: 0 }] })

    expect(read('node_get', { nodeId: small.nodeId }).slots[0].content).toEqual({ type: 'text', body: 'short note' })
    expect(read('node_get', { nodeId: big.nodeId }).slots[0].content).toEqual({ truncated: true, bytes: 20_000 })
    expect(read('node_get', { nodeId: big.nodeId, inlineBytes: 32768 }).slots[0].content.body).toHaveLength(20_000)

    const got = read('node_get', { nodeId: gen })
    expect(got).toMatchObject({ kind: 'image', inputs: [small.nodeId], moreInputs: false, generation: { provider: 'ark', model: 'seedream' } })
    expect(got.slots.find((slot: any) => slot.slotKey === 'main').content).toEqual({ type: 'asset', assetVersionId: image, mime: 'image/png' })
    const text = JSON.stringify(got)
    for (const leak of ['CANARY', 'params', 'secret-hash', 'blobHash', 'http', 'sessionId']) expect(text).not.toContain(leak)
    expect(() => read('node_get', { nodeId: 'nd_missing' })).toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it('slot_read cuts on UTF-8 boundaries and walks the whole text with nextOffset', () => {
    // Mixed 1-, 2-, 3- and 4-byte characters so arbitrary offsets land inside characters
    const body = 'aé字😀'.repeat(400)
    const { slotId } = textNode(body)
    let offset = 0
    let rebuilt = ''
    for (let guard = 0; guard < 100; guard++) {
      const chunk = read('slot_read', { slotId, offset, maxBytes: 257 })
      expect(chunk.kind).toBe('text')
      expect(chunk.totalBytes).toBe(Buffer.byteLength(body))
      expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(257)
      rebuilt += chunk.text
      if (chunk.nextOffset === undefined) break
      offset = chunk.nextOffset
    }
    expect(rebuilt).toBe(body)
    // An offset inside a 4-byte character moves forward to the next character
    const inside = read('slot_read', { slotId, offset: 7, maxBytes: 300 })
    expect(inside.offset).toBe(10)
    expect(inside.text.startsWith('a')).toBe(true)
    expect(read('slot_read', { slotId, offset: 10 ** 9 })).toMatchObject({ text: '', offset: Buffer.byteLength(body) })
  })

  it('slot_read keeps escaped text under the cap', () => {
    const { slotId } = textNode('"\n'.repeat(40_000))
    const chunk = read('slot_read', { slotId, maxBytes: 65536 })
    expect(jsonByteLength(chunk)).toBeLessThanOrEqual(MCP_TOOLS.slot_read.cap)
    expect(chunk.nextOffset).toBeGreaterThan(0)
  })

  it('slot_read pages script shots and drops nothing from rows, but refuses rows on text', () => {
    const node = canvas.apply(user, { requestId: 'script', ops: [{ op: 'node.create', tempId: 's', kind: 'script' }] }).idMap.s!
    const slot = db.select().from(s.slots).where(eq(s.slots.nodeId, node)).get()!
    db.insert(s.operations).values({ id: 'op_script', actorKind: 'agent', createdAt: clock }).run()
    const shots = Array.from({ length: 7 }, (_, i) => ({ id: `sh_${i}`, rev: 1, transition: 'cut', description: `镜头 ${i}`, characterIds: [], propIds: [] }))
    db.insert(s.slotRevisions).values({ slotId: slot.id, revision: slot.currentRevision + 1, scriptDoc: { version: 1, rev: 1, sessionId: 'ses_local', shots, assets: [] } as never, operationId: 'op_script', createdAt: clock }).run()
    db.update(s.slots).set({ currentRevision: slot.currentRevision + 1 }).where(eq(s.slots.id, slot.id)).run()

    const page = read('slot_read', { slotId: slot.id, rows: { offset: 2, limit: 3 } })
    expect(page).toMatchObject({ kind: 'rows', totalRows: 7, offset: 2, nextOffset: 5 })
    expect(page.rows.map((row: any) => row.id)).toEqual(['sh_2', 'sh_3', 'sh_4'])
    expect(read('slot_read', { slotId: slot.id, rows: { offset: 5 } }).nextOffset).toBeUndefined()
    expect(JSON.stringify(read('node_get', { nodeId: node, inlineBytes: 32768 }))).not.toContain('ses_local')

    const text = textNode('plain')
    expect(() => read('slot_read', { slotId: text.slotId, rows: { offset: 0 } })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  })

  it('slot_history lists revisions newest first with keyset paging', () => {
    const { slotId } = textNode('v1')
    for (let rev = 1; rev <= 4; rev++) canvas.apply(user, { requestId: `e${rev}`, ops: [{ op: 'slot.setText', slotId, body: `v${rev + 1}`, expectedRevision: rev }] })
    const first = read('slot_history', { slotId, limit: 2 })
    expect(first.versions.map((v: any) => v.revision)).toEqual([5, 4])
    expect(first.versions[0]).toMatchObject({ actor: 'user', userId: 'u_alex', bytes: 2 })
    expect(first.hasMore).toBe(true)
    const rest = read('slot_history', { slotId, before: 4, limit: 20 })
    expect(rest.versions.map((v: any) => v.revision)).toEqual([3, 2, 1])
    expect(rest.hasMore).toBe(false)
    expect(() => read('slot_history', { slotId, limit: 21 })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  })

  it('changes_since keeps canvas events, skips session events without leaking them, and detects a cursor ahead', () => {
    const a = textNode('one')
    const stats = readProjectStats(db)
    db.insert(s.events).values({ type: 'session.updated', entityType: 'session', entityId: 'ses_private', payload: { title: 'x' }, createdAt: clock }).run()
    canvas.apply(user, { requestId: 'edit', ops: [{ op: 'slot.setText', slotId: a.slotId, body: 'two', expectedRevision: 1 }] })
    const changes = read('changes_since', { afterSeq: stats.eventSeq })
    expect(changes.events.length).toBeGreaterThan(0)
    expect(changes.events.every((e: any) => e.seq > stats.eventSeq && e.actor === 'user')).toBe(true)
    expect(changes.events.some((e: any) => e.slotId === a.slotId && e.nodeId === a.nodeId)).toBe(true)
    expect(JSON.stringify(changes)).not.toContain('ses_private')
    expect(changes.nextSeq).toBe(readProjectStats(db).eventSeq)
    expect(read('changes_since', { afterSeq: changes.nextSeq + 50 })).toEqual({ events: [], nextSeq: changes.nextSeq, reset: true })
  })

  it('lists and reads assets and entities as metadata only', () => {
    seedImage('av_a')
    seedImage('av_b')
    const list = read('assets_list', { limit: 1 })
    expect(list.items).toEqual([expect.objectContaining({ assetId: 'ast_av_a', latestVersionId: 'av_a', archived: false })])
    expect(read('assets_list', { cursor: list.nextCursor }).items.map((a: any) => a.assetId)).toEqual(['ast_av_b'])
    const asset = read('asset_get', { assetVersionId: 'av_a' })
    expect(asset).toMatchObject({ assetId: 'ast_av_a', mime: 'image/png', width: 64, bytes: 4096, tags: ['night'] })
    expect(JSON.stringify(asset)).not.toContain('secret-hash')

    db.insert(s.entities).values({ id: 'en_1', kind: 'character', name: 'Mira', description: '描'.repeat(500), refs: [{ assetVersionId: 'av_a', sourceNodeId: 'nd_x' }], createdAt: clock, updatedAt: clock }).run()
    db.insert(s.entityAssets).values({ entityId: 'en_1', assetId: 'ast_av_b', role: 'image' }).run()
    const entities = read('entities_list', { kind: 'character' })
    expect(entities.items).toHaveLength(1)
    expect([...entities.items[0].description]).toHaveLength(200)
    expect(read('entity_get', { entityId: 'en_1' })).toMatchObject({ refs: [{ assetVersionId: 'av_a', sourceNodeId: 'nd_x' }], members: [{ assetId: 'ast_av_b', role: 'image' }], moreMembers: false })
    expect(readProjectStats(db).counts).toEqual({ nodes: 0, assets: 2, entities: 1 })
  })
})

describe('bounded reads for cloud MCP, round 2', () => {
  function scriptSlot(shots: object[]) {
    const node = canvas.apply(user, { requestId: `script_${clock}`, ops: [{ op: 'node.create', tempId: 's', kind: 'script' }] }).idMap.s!
    const slot = db.select().from(s.slots).where(eq(s.slots.nodeId, node)).get()!
    db.insert(s.operations).values({ id: `op_${clock}`, actorKind: 'agent', createdAt: clock }).run()
    db.insert(s.slotRevisions).values({ slotId: slot.id, revision: slot.currentRevision + 1, scriptDoc: { version: 1, rev: 1, shots, assets: [] } as never, operationId: `op_${clock}`, createdAt: clock }).run()
    db.update(s.slots).set({ currentRevision: slot.currentRevision + 1 }).where(eq(s.slots.id, slot.id)).run()
    return { node, slotId: slot.id }
  }
  const shot = (id: string, description = 'd') => ({ id, rev: 1, transition: 'cut', description, characterIds: [], propIds: [] })

  it('keeps a U+FEFF that starts a window', () => {
    const body = `${'a'.repeat(300)}﻿${'b'.repeat(300)}`
    const { slotId } = textNode(body)
    expect(read('slot_read', { slotId, offset: 300, maxBytes: 256 }).text.startsWith('﻿')).toBe(true)
    let offset = 0
    let rebuilt = ''
    for (let chunk = read('slot_read', { slotId, offset, maxBytes: 257 }); ; chunk = read('slot_read', { slotId, offset, maxBytes: 257 })) {
      rebuilt += chunk.text
      if (chunk.nextOffset === undefined) break
      offset = chunk.nextOffset
    }
    expect(Buffer.byteLength(rebuilt)).toBe(Buffer.byteLength(body))
    expect(rebuilt).toBe(body)
  })

  it('round-trips a cursor for a 64-code-point ID of supplementary characters', () => {
    const long = '😀'.repeat(64)
    for (const id of [long, `${long.slice(0, -2)}😁`]) {
      db.insert(s.nodes).values({ id, kind: 'text', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: clock }).run()
    }
    const first = read('nodes_list', { limit: 1 })
    expect(MCP_TOOLS.nodes_list.args.safeParse({ cursor: first.nextCursor }).success).toBe(true)
    expect(read('nodes_list', { limit: 1, cursor: first.nextCursor }).items).toHaveLength(1)
  })

  it('refuses text past the slot read ceiling before loading it', () => {
    const { slotId } = textNode('small')
    db.insert(s.operations).values({ id: 'op_huge', actorKind: 'user', createdAt: clock }).run()
    db.insert(s.slotRevisions).values({ slotId, revision: 2, textBody: 'x'.repeat(MCP_LIMITS.slotReadBytes + 1), operationId: 'op_huge', createdAt: clock }).run()
    expect(() => read('slot_read', { slotId, revision: 2 })).toThrow(expect.objectContaining({ code: 'content_too_large' }))
    expect(read('slot_read', { slotId, revision: 1 }).text).toBe('small')
  })

  it('stops script pages before an oversized shot and refuses that shot alone without parsing a page of them', () => {
    const { slotId, node } = scriptSlot([shot('sh_0'), shot('sh_1'), shot('sh_big', 'x'.repeat(70_000)), shot('sh_3')])
    const page = read('slot_read', { slotId, rows: { offset: 0, limit: 200 } })
    expect(page.rows.map((r: any) => r.id)).toEqual(['sh_0', 'sh_1'])
    expect(page.nextOffset).toBe(2)
    expect(() => read('slot_read', { slotId, rows: { offset: 2 } })).toThrow(expect.objectContaining({ code: 'content_too_large' }))
    expect(read('slot_read', { slotId, rows: { offset: 3 } }).rows.map((r: any) => r.id)).toEqual(['sh_3'])
    expect(MCP_TOOLS.slot_read.result.safeParse(page).success).toBe(true)
    expect(MCP_TOOLS.node_get.result.safeParse(read('node_get', { nodeId: node })).success).toBe(true)
  })

  it('bounds slots per node and refs per entity in SQL with overflow flags', () => {
    const { nodeId } = textNode('main')
    for (let i = 0; i < 40; i++) db.insert(s.slots).values({ id: `sl_extra_${String(i).padStart(2, '0')}`, nodeId, slotKey: `k${String(i).padStart(2, '0')}`, contentType: 'text' }).run()
    const listed = read('nodes_list', {}).items[0]
    expect(listed.slots).toHaveLength(MCP_LIMITS.slotsPerNode)
    expect(listed.slots[0].slotKey).toBe('main')
    expect(listed.moreSlots).toBe(true)
    const got = read('node_get', { nodeId })
    expect(got.slots).toHaveLength(MCP_LIMITS.slotsPerNode)
    expect(got.moreSlots).toBe(true)
    expect(MCP_TOOLS.node_get.result.safeParse(got).success).toBe(true)

    const refs = Array.from({ length: 10 }, (_, i) => ({ assetVersionId: `av_${i}` }))
    db.insert(s.entities).values({ id: 'en_refs', kind: 'prop', name: 'Lamp', refs, createdAt: clock, updatedAt: clock }).run()
    const entity = read('entity_get', { entityId: 'en_refs' })
    expect(entity.refs.map((r: any) => r.assetVersionId)).toEqual(['av_0', 'av_1', 'av_2', 'av_3'])
    expect(entity).toMatchObject({ moreRefs: true, moreMembers: false })
    expect(MCP_TOOLS.entity_get.result.safeParse(entity).success).toBe(true)
  })

  it('changes_since takes the slot node from the slots table and leaves unknown authors without an actor', () => {
    const a = textNode('one')
    const after = readProjectStats(db).eventSeq
    // A slot event whose payload says nothing: the node must still come from the slot row
    db.insert(s.events).values({ type: 'slot.revised', entityType: 'slot', entityId: a.slotId, payload: {}, createdAt: clock }).run()
    db.insert(s.events).values({ type: 'entity.updated', entityType: 'entity', entityId: 'en_1', payload: { entityId: 'en_1', revision: 2 }, createdAt: clock }).run()
    const { events } = read('changes_since', { afterSeq: after })
    expect(events[0]).toEqual({ seq: after + 1, kind: 'slot.revised', slotId: a.slotId, nodeId: a.nodeId })
    expect(events[1]).toEqual({ seq: after + 2, kind: 'entity.updated', entityId: 'en_1' })
  })
})

describe('bounded reads for cloud MCP, RFC 0057 Phase 3 memory', () => {
  let n = 0
  function entry(input: Partial<typeof s.memoryEntries.$inferInsert> = {}) {
    const id = input.id ?? `mem_${String(++n).padStart(4, '0')}`
    db.insert(s.memoryEntries).values({ id, kind: 'do_not', title: `Rule ${n}`, statement: 'Never rain in act one', status: 'active', origin: 'author', revision: 1, createdAt: clock, updatedAt: clock, ...input }).run()
    return id
  }
  const confirm = () => db.insert(s.memoryState).values({ id: 1, confirmedAt: clock }).run()

  it('lists confirmed open entries by kind with statement previews, leaving out archived, superseded and local fields', () => {
    confirm()
    const kept = entry({ statement: '雨'.repeat(400), authorQuote: 'the author said so', authorQuoteSource: { source: 'message', id: 'message-secret' }, proposedBy: 'codex', seriesMemoryId: 'seriesMemory_1', seriesRevision: 2 })
    entry({ kind: 'world_rule', status: 'pinned' })
    entry({ status: 'archived' })
    entry({ status: 'superseded' })
    const page = read('memory_list', {})
    expect(page.items.map((item: { entryId: string }) => item.entryId)).toEqual([kept, 'mem_0002'])
    expect(page.items[0]).toEqual({ entryId: kept, kind: 'do_not', title: 'Rule 1', statement: '雨'.repeat(MCP_LIMITS.previewChars), status: 'active', stale: false })
    expect(read('memory_list', { kind: 'world_rule' }).items.map((item: { status: string }) => item.status)).toEqual(['pinned'])
    const text = JSON.stringify(page)
    for (const local of ['message-secret', 'codex', 'seriesMemory_1', 'the author said so']) expect(text).not.toContain(local)
    expect(() => read('memory_list', { limit: 101 })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    expect(() => read('memory_list', { kind: 'style' })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
  })

  it('pages by keyset under the 32 KiB cap', () => {
    confirm()
    for (let i = 0; i < 100; i++) entry({ title: 't'.repeat(80), statement: '长'.repeat(400) })
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = read('memory_list', { limit: 100, ...(cursor ? { cursor } : {}) })
      expect(jsonByteLength(page)).toBeLessThanOrEqual(MCP_TOOLS.memory_list.cap)
      seen.push(...page.items.map((item: { entryId: string }) => item.entryId))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen).toHaveLength(100)
    expect(new Set(seen).size).toBe(100)
  })

  it('hides imported memory until the author confirms it', () => {
    const id = entry()
    expect(read('memory_list', {})).toEqual({ items: [] })
    expect(() => read('memory_get', { entryId: id })).toThrow(expect.objectContaining({ code: 'not_found' }))
    confirm()
    expect(read('memory_get', { entryId: id })).toMatchObject({ entryId: id, truncated: false })
    expect(() => read('memory_get', { entryId: 'mem_missing' })).toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it('reads one entry with options and anchor labels within 16 KiB, flagging what did not fit', () => {
    confirm()
    const id = entry({ kind: 'decision_log', statement: 's'.repeat(2000), rationale: '理'.repeat(2000), authorQuote: 'q'.repeat(1000),
      rejectedOptions: Array.from({ length: 8 }, (_, i) => ({ label: `Option ${i} ${'l'.repeat(100)}`, reason: 'r'.repeat(300) })) })
    for (let ordinal = 0; ordinal < 20; ordinal++) {
      db.insert(s.memoryAnchors).values({ entryId: id, ordinal, role: 'reference', optionIndex: null, targetKind: 'node', targetId: `nd_${ordinal}`, pinnedRevision: null, frozen: { label: `Label ${ordinal}`, description: 'private' } }).run()
    }
    const detail = read('memory_get', { entryId: id })
    expect(jsonByteLength(detail)).toBeLessThanOrEqual(MCP_TOOLS.memory_get.cap)
    expect(MCP_TOOLS.memory_get.result.safeParse(detail).success).toBe(true)
    expect(detail.statement).toBe('s'.repeat(2000))
    expect(detail.truncated).toBe(true)
    expect(JSON.stringify(detail)).not.toContain('private')

    const small = entry({ kind: 'decision_log', rejectedOptions: [{ label: 'Red coat', reason: 'Too loud' }] })
    db.insert(s.memoryAnchors).values({ entryId: small, ordinal: 0, role: 'subject', optionIndex: null, targetKind: 'node', targetId: 'nd_hero', pinnedRevision: null, frozen: { label: 'Hero' }, staleReason: 'gone' }).run()
    expect(read('memory_get', { entryId: small })).toMatchObject({
      rejectedOptions: [{ label: 'Red coat', reason: 'Too loud' }], truncated: false,
      anchors: [{ targetKind: 'node', targetId: 'nd_hero', role: 'subject', label: 'Hero', stale: true }],
    })
  })
})
