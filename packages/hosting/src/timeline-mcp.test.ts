import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAssetStore, newAssetIds, type AssetStore } from '@vis/assets'
import { createCanvasService, type CanvasService } from '@vis/canvas-core'
import { newId } from '@vis/domain'
import { eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import {
  enqueueTimelineExport, exportRegistrationFields, failTimelineExport, finishTimelineExport, MCP_EXPORT_METHOD, pendingTimelineExports, readMediaTask,
  refuseTimelineExport, taskExportRange, timelineExportRefusal, timelineExportsToReconcile,
} from './index'

// C019 C3b §4.4: a grant's export task, its attributed registration and its isolation from a person's task feed.
const GRANT = `mg_${'a'.repeat(26)}`
const OTHER = `mg_${'b'.repeat(26)}`
const OWNER = 'user_owner'
const EDITOR = 'user_editor'
// What the broker does with an agent's requestId before Product sees it (§4.2 step 3)
const mcpKey = (grantId: string, requestId: string) => createHash('sha256').update(JSON.stringify(['mcp-export', grantId, requestId])).digest('hex')

let dir: string
let db: SpaceDb
let assets: AssetStore
let canvas: CanvasService
let store: { db: SpaceDb; assets: AssetStore }
let timeline: { nodeId: string; slotId: string; revision: number }

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hosted-mcp-export-'))
  db = openSpaceDb(':memory:')
  assets = createAssetStore({ blobsDir: join(dir, 'blobs'), releaseMode: 'retain' })
  store = { db, assets }
  canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  const { assetVersionId } = assets.registerVersion(db, { staged: await assets.stageBytes(new Uint8Array([1, 2, 3])), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 1000 })
  const user = { kind: 'user', userId: OWNER } as const
  const sourceId = canvas.apply(user, { requestId: 'source', ops: [{ op: 'node.create', tempId: 'audio', kind: 'audio', content: { assetVersionId } }] }).idMap.audio!
  const nodeId = canvas.apply(user, { requestId: 'timeline', ops: [{ op: 'node.create', tempId: 'timeline', kind: 'timeline', title: 'Cut', content: { timelineFrom: [sourceId] } }] }).idMap.timeline!
  const slot = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
  timeline = { nodeId, slotId: slot.slotId, revision: slot.revision }
})
afterEach(() => { db.$client.close(); rmSync(dir, { recursive: true, force: true }) })

const enqueueMcp = (requestId: string, grantId = GRANT, revision = timeline.revision) =>
  enqueueTimelineExport(store, { requestId: mcpKey(grantId, requestId), ...timeline, revision, origin: 'mcp' })

/** The fenced descriptor of a rendered export, as the worker turns it into Product registration input. */
async function descriptor(grantId = GRANT) {
  const staged = await assets.stageBytes(new Uint8Array([9, 9, 9, 9]))
  const ids = newAssetIds()
  const nodeId = newId('node')
  const input = { staged, ids, ...exportRegistrationFields({ kind: 'video', mime: 'video/mp4', durationMs: 1000, width: 1920, height: 1080, fps: 30 }) as { kind: 'video'; mime: string } }
  return { nodeId, ids, staged, input: { ...input, delegate: { userId: OWNER, grantId }, nodeId } }
}

const counts = () => ({
  operations: db.select().from(s.operations).all().length,
  versions: db.select().from(s.assetVersions).all().length,
  nodes: db.select().from(s.nodes).all().length,
  entries: db.select().from(s.undoEntries).all().length,
})
const taskEvents = () => readEventsAfter(db, 0).filter(event => event.type === 'mediaTask.stateChanged')

describe('delegated timeline export (C019 C3b)', () => {
  it('stores the origin, and keeps every task change out of the event feed while its node and asset stay visible', async () => {
    const { taskId } = enqueueMcp('r1')
    expect(db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()!.params).toEqual({ origin: 'mcp' })
    const human = enqueueTimelineExport(store, { requestId: 'human', ...timeline })
    expect(db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, human.taskId)).get()!.params).toEqual({})
    const { nodeId, input } = await descriptor()
    const done = finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, input)
    expect(done).toMatchObject({ status: 'succeeded', nodeIds: [nodeId], assetVersionIds: [input.ids.assetVersionId] })
    expect(taskEvents().map(event => event.entityId)).toEqual([human.taskId])
    const registered = readEventsAfter(db, 0).filter(event => event.operationId === done.operationId)
    expect(registered.map(event => event.type).sort()).toEqual(['asset.versionAdded', 'node.created'])
    const failed = enqueueMcp('r2')
    failTimelineExport(store, failed.taskId, 'cloud.export_failed')
    expect(taskEvents().map(event => event.entityId)).toEqual([human.taskId])
  })

  it('inserts the attributed operation before the asset version that names it, then the output node with its fixed ID', async () => {
    const { taskId } = enqueueMcp('r1')
    const { nodeId, input } = await descriptor()
    const view = finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, input)
    const operation = db.select().from(s.operations).where(eq(s.operations.id, view.operationId!)).get()
    expect(operation).toMatchObject({ actorKind: 'agent', actorSessionId: null, actorUserId: OWNER, description: 'timeline.export' })
    const versionEvent = readEventsAfter(db, 0).find(event => event.type === 'asset.versionAdded' && event.operationId === view.operationId)
    expect(versionEvent).toBeDefined()
    expect(canvas.get({ nodeIds: [nodeId] }).nodes[0]).toMatchObject({ kind: 'video', exportOf: { timelineNodeId: timeline.nodeId, timelineRevision: timeline.revision }, inputs: [timeline.nodeId], title: 'Cut · r' + timeline.revision })
    expect(db.select({ lane: s.undoEntries.actorUserId }).from(s.undoEntries).where(eq(s.undoEntries.operationId, view.operationId!)).all()).toEqual([{ lane: `mcp:${GRANT}` }])
    // The order matters: the same registration under an operation that does not exist yet breaks the event's foreign key
    const later = await descriptor()
    expect(() => db.transaction(tx => assets.registerVersion(tx, { ...later.input, delegate: undefined, nodeId: undefined, origin: 'derived', operationId: newId('operation') } as never))).toThrow(/FOREIGN KEY/)
  })

  it('replays a finished export without a second operation, version, node or lane entry, and refuses a changed descriptor', async () => {
    const { taskId } = enqueueMcp('r1')
    const { input } = await descriptor()
    const first = finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, input)
    const after = counts()
    const restaged = await assets.stageBytes(new Uint8Array([9, 9, 9, 9]))
    expect(finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, { ...input, staged: restaged })).toEqual(first)
    expect(counts()).toEqual(after)
    expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, { ...input, nodeId: newId('node') })).toThrow()
    expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, { ...input, ids: newAssetIds() })).toThrow()
    expect(counts()).toEqual(after)
  })

  it('rolls the whole registration back when any step fails, and a later finish still succeeds', async () => {
    const { taskId } = enqueueMcp('r1')
    const before = counts()
    // A taken node ID fails the node insert after the operation and the asset version were written
    const taken = await descriptor()
    const collide = { ...taken.input, nodeId: timeline.nodeId }
    expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, collide)).toThrow()
    expect(counts()).toEqual(before)
    expect(readMediaTask(db, taskId).status).toBe('queued')
    const { input } = await descriptor()
    expect(finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, input).status).toBe('succeeded')
  })

  it('refuses a malformed descriptor before writing anything', async () => {
    const { taskId } = enqueueMcp('r1')
    const { input } = await descriptor()
    const before = counts()
    for (const bad of [
      { delegate: { ...input.delegate, grantId: 'grant' } }, { nodeId: 'node_x' }, { delegate: { ...input.delegate, userId: '' } }, { ids: { ...input.ids, assetVersionId: 'av_1' } },
      { mime: 'video/quicktime' }, { width: undefined }, { hasAlpha: true },
    ]) {
      expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, { ...input, ...bad } as never), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    }
    expect(counts()).toEqual(before)
  })

  it('never finishes a person\'s task as a grant\'s, or a grant\'s as a person\'s', async () => {
    const human = enqueueTimelineExport(store, { requestId: 'human', ...timeline })
    const { input } = await descriptor()
    expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, human.taskId, input)).toThrow(expect.objectContaining({ code: 'invalid_transition' }))
    const { taskId } = enqueueMcp('r1')
    const { delegate: _delegate, nodeId: _nodeId, ...plain } = input
    db.update(s.mediaTasks).set({ status: 'running' }).where(eq(s.mediaTasks.id, taskId)).run()
    expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, plain)).toThrow(expect.objectContaining({ code: 'invalid_transition' }))
  })

  it('lets an editor revert the export: the output node goes, the asset stays, and no person\'s Undo ever held it', async () => {
    const { taskId } = enqueueMcp('r1')
    const { nodeId, input } = await descriptor()
    const { operationId } = finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, input)
    // The export is in no person's stack: the owner's Undo takes back only their own later edit
    const note = canvas.apply({ kind: 'user', userId: OWNER }, { requestId: 'note', ops: [{ op: 'node.create', tempId: 'note', kind: 'text', x: 0, y: 8000 }] }).idMap.note!
    expect(canvas.undo({ requestId: 'owner-undo' }, { userId: OWNER })).toMatchObject({ operationId: 'owner-undo' })
    expect(canvas.get({ nodeIds: [note] }).nodes).toHaveLength(0)
    expect(canvas.get({ nodeIds: [nodeId] }).nodes).toHaveLength(1)
    expect(canvas.undo({ requestId: 'local-undo' })).toEqual({ nothing: true })
    expect(db.select({ lane: s.undoEntries.actorUserId }).from(s.undoEntries).where(eq(s.undoEntries.operationId, operationId!)).all()).toEqual([{ lane: `mcp:${GRANT}` }])
    expect(canvas.agentOperations({ grantId: GRANT, limit: 5 }).items).toEqual([expect.objectContaining({ operationId, nodeIds: [nodeId] })])
    canvas.revertOperation({ requestId: 'revert', operationId: operationId! }, { userId: EDITOR })
    expect(canvas.get({ nodeIds: [nodeId] }).nodes).toHaveLength(0)
    expect(assets.getVersion(db, input.ids.assetVersionId)).toBeDefined()
    expect(readMediaTask(db, taskId).status).toBe('succeeded')
  })

  it('protects the output slot from the grant that exported it and from any other grant', async () => {
    const { taskId } = enqueueMcp('r1')
    const { nodeId, input } = await descriptor()
    finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, input)
    const slot = canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!
    for (const grantId of [GRANT, OTHER]) {
      expect(() => canvas.applyDelegate({ userId: OWNER, grantId }, { requestId: `edit-${grantId}`, ops: [{ op: 'slot.clear', slotId: slot.slotId, expectedRevision: slot.revision }] }))
        .toThrow(expect.objectContaining({ code: 'forbidden', details: expect.objectContaining({ reason: 'cloud.content_protected' }) }))
    }
  })

  it('keeps the MCP export key space apart from canvas_edit and a person\'s export', () => {
    const key = mcpKey(GRANT, 'shared')
    const { taskId } = enqueueTimelineExport(store, { requestId: key, ...timeline, origin: 'mcp' })
    expect(enqueueTimelineExport(store, { requestId: key, ...timeline, origin: 'mcp' })).toEqual({ taskId })
    const idConflict = expect.objectContaining({ code: 'idempotency_conflict', details: expect.objectContaining({ reason: 'request.id_conflict' }) })
    // A changed intent under the same key, and the same key from a person's export or a canvas edit
    expect(() => enqueueTimelineExport(store, { requestId: key, ...timeline, revision: timeline.revision + 1, origin: 'mcp' })).toThrow(idConflict)
    expect(() => enqueueTimelineExport(store, { requestId: key, ...timeline })).toThrow(idConflict)
    expect(() => canvas.applyDelegate({ userId: OWNER, grantId: GRANT }, { requestId: key, ops: [{ op: 'node.create', tempId: 'tmp-a', kind: 'text', x: 0, y: 9000 }] })).toThrow(idConflict)
    expect(db.select().from(s.idempotencyKeys).where(eq(s.idempotencyKeys.requestId, key)).get()!.method).toBe(MCP_EXPORT_METHOD)
    // A person's earlier key and a canvas_edit key stay theirs, too
    enqueueTimelineExport(store, { requestId: 'person', ...timeline })
    expect(() => enqueueTimelineExport(store, { requestId: 'person', ...timeline, origin: 'mcp' })).toThrow(idConflict)
    expect(db.select().from(s.mediaTasks).all()).toHaveLength(2)
  })

  it('replays a refusal with the params its reason allows, so a lost open-export refusal still names the export', () => {
    const EXPORT_ID = 'e'.repeat(64)
    const { taskId } = enqueueMcp('open')
    refuseTimelineExport(store, taskId, 'cloud.mcp_export_open', { exportId: EXPORT_ID, url: 'https://media.example/x', detail: 'upstream' })
    expect(db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()!.params)
      .toEqual({ origin: 'mcp', refused: 'cloud.mcp_export_open', refusedParams: { exportId: EXPORT_ID } })
    // The retry after the lost reply replays the same task, and SQLite alone answers it
    expect(enqueueMcp('open')).toEqual({ taskId })
    expect(timelineExportRefusal(db, taskId)).toEqual({ reason: 'cloud.mcp_export_open', params: { exportId: EXPORT_ID } })
    // A repeat keeps the first params
    refuseTimelineExport(store, taskId, 'cloud.mcp_export_open', { exportId: 'f'.repeat(64) })
    expect(timelineExportRefusal(db, taskId)!.params).toEqual({ exportId: EXPORT_ID })
    // Quota figures persist; malformed or foreign params do not
    const daily = enqueueMcp('daily')
    refuseTimelineExport(store, daily.taskId, 'cloud.mcp_export_daily', { limit: 3, retryAfterMs: 5000, usedBytes: 1 })
    expect(timelineExportRefusal(db, daily.taskId)).toEqual({ reason: 'cloud.mcp_export_daily', params: { limit: 3, retryAfterMs: 5000 } })
    const storage = enqueueMcp('storage')
    refuseTimelineExport(store, storage.taskId, 'cloud.storage_quota', { usedBytes: -1, limitBytes: 'all' })
    expect(timelineExportRefusal(db, storage.taskId)).toEqual({ reason: 'cloud.storage_quota' })
    expect(db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, storage.taskId)).get()!.params).not.toHaveProperty('refusedParams')
    // Read back through the allowlist as well
    const row = db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, daily.taskId)).get()!
    db.update(s.mediaTasks).set({ params: { ...row.params, refusedParams: { limit: 3, url: 'https://x' } } }).where(eq(s.mediaTasks.id, daily.taskId)).run()
    expect(timelineExportRefusal(db, daily.taskId)).toEqual({ reason: 'cloud.mcp_export_daily', params: { limit: 3 } })
    expect(taskEvents()).toEqual([])
  })

  it("answers a grant's missing or foreign target as not found, and only a stale timeline slot as a conflict", () => {
    const textNode = canvas.apply({ kind: 'user', userId: OWNER }, { requestId: 'text', ops: [{ op: 'node.create', tempId: 'text', kind: 'text', x: 0, y: 6000, content: { text: 'note' } }] }).idMap.text!
    const textSlot = canvas.get({ nodeIds: [textNode] }).nodes[0]!.slots[0]!.slotId
    const notFound = (reason: string) => expect.objectContaining({ code: 'not_found', details: expect.objectContaining({ reason }) })
    const stale = expect.objectContaining({ code: 'invalid_transition' })
    const mcp = (requestId: string, target: Partial<typeof timeline>) => () => enqueueTimelineExport(store, { requestId: mcpKey(GRANT, requestId), ...timeline, ...target, origin: 'mcp' })
    expect(mcp('missing', { nodeId: newId('node') })).toThrow(notFound('canvas.node_not_found'))
    expect(mcp('foreign-slot', { slotId: textSlot })).toThrow(notFound('canvas.slot_not_found'))
    expect(mcp('text-node', { nodeId: textNode, slotId: textSlot })).toThrow(notFound('canvas.slot_not_found'))
    expect(mcp('no-slot', { slotId: 'slot_missing' })).toThrow(notFound('canvas.slot_not_found'))
    expect(mcp('stale', { revision: timeline.revision + 1 })).toThrow(stale)
    // A deleted node is gone too
    canvas.apply({ kind: 'user', userId: OWNER }, { requestId: 'delete', ops: [{ op: 'node.delete', nodeId: textNode }] })
    expect(mcp('deleted', { nodeId: textNode, slotId: textSlot })).toThrow(notFound('canvas.node_not_found'))
    // A person's export keeps its single answer for every one of these
    for (const target of [{ nodeId: newId('node') }, { slotId: textSlot }, { revision: timeline.revision + 1 }]) {
      expect(() => enqueueTimelineExport(store, { requestId: 'person-' + Object.keys(target)[0], ...timeline, ...target }), JSON.stringify(target)).toThrow(stale)
    }
    // Nothing was admitted, and the key stays free for a corrected retry
    expect(db.select().from(s.mediaTasks).all()).toEqual([])
    expect(mcp('missing', {})()).toMatchObject({ taskId: expect.any(String) })
  })

  it('makes a proven refusal final for its key, out of the feed, and out of every reconcile scan', async () => {
    const { taskId } = enqueueMcp('r1')
    expect(refuseTimelineExport(store, taskId, 'cloud.mcp_export_daily')).toMatchObject({ status: 'failed', error: { code: 'cloud.mcp_export_daily' } })
    expect(db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()!.params).toEqual({ origin: 'mcp', refused: 'cloud.mcp_export_daily' })
    expect(refuseTimelineExport(store, taskId, 'cloud.mcp_export_daily').status).toBe('failed')
    expect(() => refuseTimelineExport(store, taskId, 'cloud.storage_quota')).toThrow()
    // The same key replays the same task, whose refusal the broker returns without calling the server again
    expect(enqueueMcp('r1')).toEqual({ taskId })
    expect(timelineExportRefusal(db, taskId)).toEqual({ reason: 'cloud.mcp_export_daily' })
    expect(taskEvents()).toEqual([])
    const { input } = await descriptor()
    expect(() => finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, input)).toThrow()
    // Only a queued grant task can be refused
    const human = enqueueTimelineExport(store, { requestId: 'human', ...timeline })
    expect(() => refuseTimelineExport(store, human.taskId, 'cloud.mcp_export_daily')).toThrow()
    const running = enqueueMcp('r2')
    db.update(s.mediaTasks).set({ status: 'running' }).where(eq(s.mediaTasks.id, running.taskId)).run()
    expect(() => refuseTimelineExport(store, running.taskId, 'cloud.mcp_export_daily')).toThrow()
    expect(timelineExportRefusal(db, running.taskId)).toBeUndefined()
    // Only a reason code is ever stored, never upstream text
    const queued = enqueueMcp('r3')
    for (const bad of ['Upstream said no', 'cloud.Export', 'https://x/cloud.export', `cloud.${'a'.repeat(41)}`]) {
      expect(() => refuseTimelineExport(store, queued.taskId, bad), bad).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    }
    expect(readMediaTask(db, queued.taskId).status).toBe('queued')
  })

  it('sends the same task IDs on the pending path and the scheduled scan with or without 20 refusals', () => {
    const human = enqueueTimelineExport(store, { requestId: 'human', ...timeline })
    const accepted = enqueueMcp('accepted')
    const statuses = ['queued', 'running', 'failed'] as const
    const scan = () => timelineExportsToReconcile(db, { statuses, limit: 500 }).map(task => [task.taskId, task.origin])
    const baseline = { pending: pendingTimelineExports(db, [human.taskId, accepted.taskId]), scan: scan() }
    expect(baseline.pending.map(task => task.origin).sort()).toEqual(['human', 'mcp'])
    const refused = Array.from({ length: 20 }, (_, i) => {
      const { taskId } = enqueueMcp(`refused-${i}`)
      refuseTimelineExport(store, taskId, 'cloud.mcp_export_open')
      return taskId
    })
    // An accepted task that later failed through the server is still recovered: only the refusal marker excludes
    const failed = enqueueMcp('failed-later')
    failTimelineExport(store, failed.taskId, 'cloud.export_quota')
    expect(pendingTimelineExports(db, [human.taskId, accepted.taskId, ...refused, 'media_unknown'])).toEqual(baseline.pending)
    expect(scan()).toEqual([...baseline.scan, [failed.taskId, 'mcp']].sort((a, b) => a[0]!.localeCompare(b[0]!)))
    // Keyset pages walk the same set
    const first = timelineExportsToReconcile(db, { statuses, limit: 2 })
    const rest = timelineExportsToReconcile(db, { statuses, limit: 2, afterTaskId: first.at(-1)!.taskId })
    expect([...first, ...rest].map(task => task.taskId)).toEqual(scan().map(([taskId]) => taskId))
  })
})

describe('issue #35: a person\'s In/Out export on a hosted project', () => {
  const params = (taskId: string) => db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()!.params
  it('I1: keeps params {} for a full export and stores a range only when asked', () => {
    expect(params(enqueueTimelineExport(store, { requestId: 'full', ...timeline }).taskId)).toEqual({})
    const ranged = enqueueTimelineExport(store, { requestId: 'range', ...timeline, range: { startMs: 100, endMs: 900 } })
    expect(params(ranged.taskId)).toEqual({ range: { startMs: 100, endMs: 900 } })
    expect(taskExportRange(params(ranged.taskId))).toEqual({ startMs: 100, endMs: 900 })
    expect(taskExportRange({})).toBeUndefined()
    expect(taskExportRange({ origin: 'mcp' })).toBeUndefined()
  })
  it('records the window in the task view and on the excerpt\'s exportOf; a full export keeps the old exportOf', async () => {
    const full = enqueueTimelineExport(store, { requestId: 'full', ...timeline })
    const ranged = enqueueTimelineExport(store, { requestId: 'range', ...timeline, range: { startMs: 100, endMs: 900 } })
    expect(readMediaTask(db, ranged.taskId).range).toEqual({ startMs: 100, endMs: 900 })
    expect(readMediaTask(db, full.taskId)).not.toHaveProperty('range')
    const exportOf = async (taskId: string) => {
      db.update(s.mediaTasks).set({ status: 'running' }).where(eq(s.mediaTasks.id, taskId)).run()
      const { input } = await descriptor()
      const { delegate: _delegate, nodeId: _nodeId, ...plain } = input
      const view = finishTimelineExport({ ...store, role: { spaceKind: 'project' } }, taskId, plain)
      expect(view).toMatchObject({ status: 'succeeded' })
      return canvas.get({ nodeIds: readMediaTask(db, taskId).nodeIds! }).nodes[0]!.exportOf
    }
    expect(await exportOf(full.taskId)).toEqual({ timelineNodeId: timeline.nodeId, timelineRevision: timeline.revision })
    expect(await exportOf(ranged.taskId)).toEqual({ timelineNodeId: timeline.nodeId, timelineRevision: timeline.revision, range: { startMs: 100, endMs: 900 } })
    // An explicit [0, duration] is the whole revision: no range in the task or on exportOf
    const whole = enqueueTimelineExport(store, { requestId: 'whole', ...timeline, range: { startMs: 0, endMs: 1000 } })
    expect(params(whole.taskId)).toEqual({})
    expect(readMediaTask(db, whole.taskId)).not.toHaveProperty('range')
    expect(await exportOf(whole.taskId)).toEqual({ timelineNodeId: timeline.nodeId, timelineRevision: timeline.revision })
    // A failed range export still names its window, so the editor's Retry repeats it after a reopen
    const failing = enqueueTimelineExport(store, { requestId: 'failing', ...timeline, range: { startMs: 0, endMs: 500 } })
    db.update(s.mediaTasks).set({ status: 'failed', error: { code: 'media.timeout', message: 'Timed out' } }).where(eq(s.mediaTasks.id, failing.taskId)).run()
    expect(readMediaTask(db, failing.taskId)).toMatchObject({ status: 'failed', range: { startMs: 0, endMs: 500 } })
  })
  it('F1: refuses a range outside the revision or a malformed one, and never stores a range for a grant', () => {
    for (const range of [{ startMs: 500, endMs: 1001 }, { startMs: 1000, endMs: 1500 }, { startMs: 600, endMs: 400 }]) {
      expect(() => enqueueTimelineExport(store, { requestId: `bad-${range.startMs}`, ...timeline, range })).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.range_outside' }) }))
    }
    expect(() => taskExportRange({ range: { startMs: 5, endMs: 1 } })).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.range_outside' }) }))
    const grant = enqueueTimelineExport(store, { requestId: mcpKey(GRANT, 'ranged'), ...timeline, origin: 'mcp', range: { startMs: 100, endMs: 900 } })
    expect(params(grant.taskId)).toEqual({ origin: 'mcp' })
  })
})
