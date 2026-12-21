import { applyOps, insertOperation, readNodes, type Actor, type SpaceRole } from '@vis/canvas-core'
import { newId, ulid, VisError } from '@vis/domain'
import type { AssetStore, MediaRunOptions, RegisterVersionInput, ToolSpawner } from '@vis/assets'
import { AssetIdFormat, AssetVersionIdFormat, CloudReason, ExportRegistration, exportRangeFits, MCP_GRANT_ID_RE, mcpExportParams, NodeIdFormat, partialExportRange, TimelineExportRange, timelineDurationMs } from '@vis/protocol'
import { and, appendEvent, eq, inArray, runIdempotent, spaceSchema as s, sql, type SpaceDb, type SpaceTx } from '@vis/storage'
import { exportTimeline, taskExportRange, type TimelineExportTools } from './render'
import { readMediaTask } from './task-view'

type Store = { db: SpaceDb; assets: AssetStore }
/** C019 C3b: who asked for an export. A person's task keeps `params: {}`; a grant's stores `{ origin: 'mcp' }`. */
export type TimelineExportOrigin = 'human' | 'mcp'
/** range (issue #35) is a person's In/Out export window; a grant's export always renders the whole timeline */
type Revision = { requestId: string; nodeId: string; slotId: string; revision: number; origin?: 'mcp'; range?: TimelineExportRange }
/**
 * The idempotency method of a grant's export. A key from canvas_edit ('canvas.apply') or a person's export
 * ('timeline.export') never replays as an MCP export, or the other way round: a reused key is `request.id_conflict`.
 */
export const MCP_EXPORT_METHOD = 'mcp-export'
const conflict = () => VisError.of('invalid_transition', 'cloud.request_failed', {}, 'The timeline export task changed')
type TaskRow = typeof s.mediaTasks.$inferSelect
function task(tx: SpaceTx, taskId: string) {
  const row = tx.select().from(s.mediaTasks).where(and(eq(s.mediaTasks.id, taskId), eq(s.mediaTasks.operation, 'timeline.export'))).get()
  if (!row) throw VisError.of('not_found', 'media.task_not_found', {}, 'Timeline export task does not exist')
  return row
}
export function timelineExportOrigin(params: Record<string, unknown> | null | undefined): TimelineExportOrigin {
  return params?.origin === 'mcp' ? 'mcp' : 'human'
}
const refusalOf = (row: TaskRow) => typeof row.params.refused === 'string' ? row.params.refused : undefined
// A grant's task changes are never a person's feed item (D13); the node and asset events of its registration still are
function emit(tx: SpaceTx, taskId: string, now: number) {
  const view = readMediaTask(tx, taskId)
  if (timelineExportOrigin(task(tx, taskId).params) === 'mcp') return view
  appendEvent(tx, { type: 'mediaTask.stateChanged', entityType: 'mediaTask', entityId: taskId, payload: view }, now)
  return view
}

export function enqueueTimelineExport({ db }: Store, input: Revision) {
  const { origin, ...request } = input
  return runIdempotent(db, { requestId: input.requestId, method: origin === 'mcp' ? MCP_EXPORT_METHOD : 'timeline.export', params: request }, tx => {
    const node = readNodes(tx, [input.nodeId])[0]
    const slot = node?.slots.find(item => item.slotId === input.slotId)
    // A grant names its target itself, so a missing node or a slot that is not this node's timeline is not found (N35b,
    // a 404); only a matching timeline slot at another revision is stale. A person's export keeps its one answer.
    if (origin === 'mcp' && !node) throw VisError.of('not_found', 'canvas.node_not_found', { nodeId: input.nodeId }, 'The timeline node does not exist or has been deleted')
    if (origin === 'mcp' && slot?.content.type !== 'timeline') throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: input.slotId }, 'The timeline slot does not exist on this node')
    if (!node || slot?.content.type !== 'timeline' || slot.revision !== input.revision) throw conflict()
    if (![...slot.content.doc.tracks, ...(slot.content.doc.textTracks ?? [])].some(track => track.clips.length)) {
      throw VisError.of('invalid_params', 'timeline.empty', {}, 'Timeline has no clips')
    }
    const requested = origin === 'mcp' ? undefined : input.range
    const durationMs = timelineDurationMs(slot.content.doc)
    if (requested && (!TimelineExportRange.safeParse(requested).success || !exportRangeFits(requested, durationMs))) {
      throw VisError.of('invalid_params', 'timeline.range_outside', {}, 'The export range must lie within the timeline duration')
    }
    // An explicit [0, duration] is the whole revision: stored without range, so its exportOf is not an excerpt
    const range = partialExportRange(requested, durationMs)
    const now = Date.now()
    const taskId = 'media_' + ulid(now)
    tx.insert(s.mediaTasks).values({
      id: taskId, requestId: input.requestId, operation: 'timeline.export', status: 'queued',
      expectedRevision: input.revision, sourceLayoutRevision: node.layoutRevision, nodeId: input.nodeId,
      slotId: input.slotId, params: origin === 'mcp' ? { origin: 'mcp' } : range ? { range } : {}, createdAt: now, updatedAt: now,
    }).run()
    emit(tx, taskId, now)
    return { taskId }
  })
}

export async function runTimelineExport({ db, assets }: Store, taskId: string, opts: MediaRunOptions & {
  spawn: ToolSpawner; plan: 'encode-only'; builtinFontPath: TimelineExportTools['builtinFontPath']; revision?: number
}) {
  const row = db.transaction(tx => {
    const row = task(tx, taskId)
    if (row.status !== 'queued' || (opts.revision !== undefined && opts.revision !== row.expectedRevision)) throw conflict()
    const now = Date.now()
    tx.update(s.mediaTasks).set({ status: 'running', updatedAt: now }).where(eq(s.mediaTasks.id, taskId)).run()
    emit(tx, taskId, now)
    return row
  }, { behavior: 'immediate' })
  return exportTimeline(db, assets, row, opts, { spawn: opts.spawn, plan: 'encode-only', builtinFontPath: opts.builtinFontPath })
}

type Registration = Omit<RegisterVersionInput, 'ids' | 'kind' | 'origin' | 'operationId'> & { ids: NonNullable<RegisterVersionInput['ids']>; kind: 'audio' | 'video' }
/** A grant's fenced export (C019 C3b §4.4): the owner and grant it runs for. Exclusive with `actor`. */
export type TimelineExportDelegate = { userId: string; grantId: string }
/** A delegated finish also names the output node ID fixed in the descriptor (`output.nodeId`), so a replay recreates nothing. */
export type TimelineExportFinish = Registration & (
  | { actor?: Extract<Actor, { kind: 'user' }>; delegate?: never; nodeId?: never }
  | { delegate: TimelineExportDelegate; nodeId: string; actor?: never }
)

/** The registration fields of a fenced export's frozen descriptor, parsed with the same strict schema the server uses. */
export function exportRegistrationFields(media: ExportRegistration): Pick<Registration, 'kind' | 'mime' | 'durationMs' | 'width' | 'height' | 'fps'> {
  const parsed = ExportRegistration.parse(media)
  return parsed.kind === 'audio' ? { kind: 'audio', mime: parsed.mime, durationMs: parsed.durationMs }
    : { kind: 'video', mime: parsed.mime, durationMs: parsed.durationMs, width: parsed.width, height: parsed.height, ...(parsed.fps !== undefined ? { fps: parsed.fps } : {}) }
}

function checkDelegate(input: TimelineExportFinish & { delegate: TimelineExportDelegate }) {
  const { delegate, ids } = input
  const media = { kind: input.kind, mime: input.mime, durationMs: input.durationMs,
    ...(input.width !== undefined ? { width: input.width } : {}), ...(input.height !== undefined ? { height: input.height } : {}), ...(input.fps !== undefined ? { fps: input.fps } : {}) }
  const valid = MCP_GRANT_ID_RE.test(delegate.grantId) && typeof delegate.userId === 'string' && delegate.userId.length > 0
    && NodeIdFormat.safeParse(input.nodeId).success && AssetIdFormat.safeParse(ids.assetId).success
    && AssetVersionIdFormat.safeParse(ids.assetVersionId).success && ExportRegistration.safeParse(media).success && input.hasAlpha === undefined
  if (!valid) throw VisError.of('invalid_params', 'runtime.invalid_params', { detail: 'Invalid export descriptor' }, 'The delegated export descriptor is invalid')
}

// role: the hosted space's kind (RFC 0059), which the canvas write checks
export function finishTimelineExport({ db, assets, role }: Store & { role: SpaceRole }, taskId: string, input: TimelineExportFinish) {
  const delegate = input.delegate
  if (delegate) checkDelegate({ ...input, delegate })
  return db.transaction(tx => {
    const row = task(tx, taskId)
    // A person's task never finishes as a grant's, nor a grant's as a person's
    if ((timelineExportOrigin(row.params) === 'mcp') !== !!delegate) throw conflict()
    if (row.status === 'succeeded') {
      const version = assets.getVersion(tx, input.ids.assetVersionId)
      if (row.assetVersionIds?.[0] !== version?.id || version?.assetId !== input.ids.assetId || version.blobHash !== input.staged.hash) throw conflict()
      if (delegate && row.nodeIds?.[0] !== input.nodeId) throw conflict()
      assets.discardStaged(tx, input.staged)
      return readMediaTask(tx, taskId)
    }
    // Rust's commit marker is authoritative for a grant's finish, whatever the local state; a proven refusal never ran
    if (delegate ? refusalOf(row) !== undefined : row.status !== 'running') throw conflict()
    const now = Date.now()
    const operationId = newId('operation', now)
    const { actor: _actor, delegate: _delegate, nodeId: _nodeId, ...registration } = input
    // The delegated operation goes in first, so the asset event that names it satisfies its foreign key
    if (delegate) insertOperation(tx, { id: operationId, actor: { kind: 'agent', delegate: { userId: delegate.userId, grantId: delegate.grantId } }, description: 'timeline.export' }, now)
    const { assetVersionId } = assets.registerVersion(tx, { ...registration, origin: 'derived', ...(delegate ? { operationId } : {}) })
    const timeline = tx.select().from(s.nodes).where(eq(s.nodes.id, row.nodeId)).get()
    // Issue #35: an excerpt records its window, so it never stands in for the whole revision's export
    const range = timelineExportOrigin(row.params) === 'mcp' ? undefined : taskExportRange(row.params)
    const exportOf = { timelineNodeId: row.nodeId, timelineRevision: row.expectedRevision, ...(range ? { range } : {}) }
    const applied = applyOps(tx, { ...role, actor: input.actor ?? { kind: 'user' } }, {
      requestId: operationId, description: 'timeline.export', ops: [{ op: 'node.create', tempId: 'output', kind: input.kind,
        inputNodeIds: timeline?.deletedAt === null ? [row.nodeId] : [], content: { assetVersionId },
        ...(timeline?.title ? { title: timeline.title + ' · r' + row.expectedRevision } : {}) }],
    }, now, delegate ? { exportOf, delegatedExport: { operationId, nodeId: input.nodeId!, grantId: delegate.grantId } } : { exportOf })
    tx.update(s.mediaTasks).set({ status: 'succeeded', progress: 1, assetVersionIds: [assetVersionId], error: null,
      nodeIds: Object.values(applied.idMap), operationId, updatedAt: now }).where(eq(s.mediaTasks.id, taskId)).run()
    return emit(tx, taskId, now)
  }, { behavior: 'immediate' })
}

export function failTimelineExport({ db }: Store, taskId: string, reason: string) {
  return db.transaction(tx => {
    const row = task(tx, taskId)
    if (row.status === 'failed' || row.status === 'succeeded') return readMediaTask(tx, taskId)
    const now = Date.now()
    tx.update(s.mediaTasks).set({ status: 'failed', error: { code: reason, message: 'Timeline export failed' }, updatedAt: now }).where(eq(s.mediaTasks.id, taskId)).run()
    return emit(tx, taskId, now)
  }, { behavior: 'immediate' })
}

/** A final refusal as a replay returns it: the reason and the params that reason allows, such as the open export's ID. */
export type TimelineExportRefusal = { reason: string; params?: Record<string, string | number> }

/**
 * C019 C3b §4.2 step 5: the server proved, under the grant lock, that no op exists for this key and refused it. The task
 * fails with that reason and keeps it as `params.refused`, which makes the refusal final for its requestId. The reason's
 * allowlisted params go in `params.refusedParams`, so a retry after a lost refusal still gets, say, the open export's
 * ID without calling the server. Only a queued grant task can be refused; repeating the same refusal is a no-op.
 */
export function refuseTimelineExport({ db }: Store, taskId: string, reason: string, params?: Record<string, unknown>) {
  // Only a reason code is stored: the refusal is replayed to the agent, so upstream text must never land here (N34)
  if (!CloudReason.safeParse(reason).success) throw VisError.of('invalid_params', 'runtime.invalid_params', { detail: 'Invalid refusal reason' }, 'The export refusal reason is invalid')
  return db.transaction(tx => {
    const row = task(tx, taskId)
    if (timelineExportOrigin(row.params) !== 'mcp') throw conflict()
    const refused = refusalOf(row)
    if (refused !== undefined) {
      if (refused !== reason) throw conflict()
      return readMediaTask(tx, taskId)
    }
    if (row.status !== 'queued') throw conflict()
    const now = Date.now()
    // The allowlist drops everything else: a param outside it could carry upstream text or a link (N34)
    const kept = mcpExportParams(reason, params)
    tx.update(s.mediaTasks).set({ status: 'failed', params: { ...row.params, refused: reason, ...(kept ? { refusedParams: kept } : {}) }, error: { code: reason, message: 'Timeline export refused' }, updatedAt: now })
      .where(eq(s.mediaTasks.id, taskId)).run()
    return emit(tx, taskId, now)
  }, { behavior: 'immediate' })
}

/** The final refusal recorded on a grant's task, checked before a replayed start is tracked or sent again. */
export function timelineExportRefusal(tx: SpaceTx, taskId: string): TimelineExportRefusal | undefined {
  const row = task(tx, taskId)
  const reason = refusalOf(row)
  if (reason === undefined) return undefined
  // Read back through the allowlist too, so a row written some other way still projects nothing outside it
  const params = mcpExportParams(reason, row.params.refusedParams as Record<string, unknown> | undefined)
  return { reason, ...(params ? { params } : {}) }
}

const LOOKUP_CHUNK = 500
const notRefused = sql`json_extract(${s.mediaTasks.params}, '$.refused') IS NULL`

/**
 * The pending path of reconciliation: only the tracked task IDs, never every timeline task of the project. Unknown,
 * settled and refused IDs drop out.
 */
export function pendingTimelineExports(tx: SpaceTx, taskIds: readonly string[]): { taskId: string; origin: TimelineExportOrigin; status: 'queued' | 'running' }[] {
  const ids = [...new Set(taskIds)]
  const found: { taskId: string; origin: TimelineExportOrigin; status: 'queued' | 'running' }[] = []
  for (let start = 0; start < ids.length; start += LOOKUP_CHUNK) {
    const rows = tx.select({ id: s.mediaTasks.id, status: s.mediaTasks.status, params: s.mediaTasks.params }).from(s.mediaTasks)
      .where(and(inArray(s.mediaTasks.id, ids.slice(start, start + LOOKUP_CHUNK)), eq(s.mediaTasks.operation, 'timeline.export'),
        inArray(s.mediaTasks.status, ['queued', 'running']), notRefused)).all()
    for (const row of rows) found.push({ taskId: row.id, origin: timelineExportOrigin(row.params), status: row.status as 'queued' | 'running' })
  }
  return found
}

/**
 * The scheduled and full reconciliation scans, one keyset page at a time by task ID. A refused grant task is excluded,
 * so repeated refusals add nothing to what is sent to the server; human tasks and accepted grant tasks stay.
 */
export function timelineExportsToReconcile(tx: SpaceTx, opts: { statuses: readonly TaskRow['status'][]; afterTaskId?: string; limit: number }) {
  const limit = Math.max(1, Math.min(opts.limit, LOOKUP_CHUNK))
  return tx.select({ id: s.mediaTasks.id, status: s.mediaTasks.status, params: s.mediaTasks.params, createdAt: s.mediaTasks.createdAt }).from(s.mediaTasks)
    .where(and(eq(s.mediaTasks.operation, 'timeline.export'), inArray(s.mediaTasks.status, [...opts.statuses]), notRefused,
      opts.afterTaskId !== undefined ? sql`${s.mediaTasks.id} > ${opts.afterTaskId}` : undefined))
    .orderBy(s.mediaTasks.id).limit(limit).all()
    .map(row => ({ taskId: row.id, status: row.status, origin: timelineExportOrigin(row.params), createdAt: row.createdAt }))
}
