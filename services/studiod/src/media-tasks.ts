import { cleanupInterchange, interchangeDisplayNames, interchangeKeys, planBundle, readMediaTask, resolveInterchangeTarget, runInterchange, stagingName, taskExportRange, type InterchangeTaskKeys, type InterchangeTools } from '@vis/hosting'
export { readMediaTask } from '@vis/hosting'
import { refreshReviews } from './reviews'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { copyFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createFfmpegMedia, type AssetStore, type MediaTools, type ProcessedMedia, type StagedBlob } from '@vis/assets'
import { applyOps, assertAgentMediaWrite, readNodes, PROJECT_ROLE, type Actor, type SpaceRole } from '@vis/canvas-core'
import { newId, ulid, VisError } from '@vis/domain'
import { exportRangeFits, LOCAL_OPERATION_OUTPUT, partialExportRange, MEDIA_EXPORT_RETENTION_MS, MEDIA_MAX_WAIT_MS, MEDIA_TASK_TIMEOUT_MS, operationKind, timelineDurationMs, timelineExportOptions, timelineHasPicture, type InterchangeFormat, type CanvasOp, type LocalOperation, type MediaTaskProgress, type MediaTaskView, type ExportOf, type MethodParams, TimelineExportQcReport, type TimelineExportRange } from '@vis/protocol'
import { activeHandOver, and, appendEvent, eq, inArray, isNotNull, readHandOver, runIdempotent, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'
import { findInstanceTurn } from './auth'
import { exportTimeline, measureExport } from './timeline-export'
import { builtinFontPath } from './fonts'

type Task = typeof s.mediaTasks.$inferSelect

/** 0024 exportOf of a finished timeline export; an In/Out excerpt (issue #35) also records its window */
function exportOfTask(task: { nodeId: string; expectedRevision: number; params: Record<string, unknown> }): ExportOf {
  const range = taskExportRange(task.params)
  return { timelineNodeId: task.nodeId, timelineRevision: task.expectedRevision, ...(range ? { range } : {}) }
}

// RFC 0058 2.3: measuring has its own budget, separate from the render's; the grace only matters for a measurer
// that does not stop by itself
const QC_MIN_TIMEOUT_MS = 30_000
const QC_MAX_TIMEOUT_MS = 120_000
const QC_STOP_GRACE_MS = 5000

const cancelled = () => VisError.of('unavailable', 'media.cancelled', {}, 'Local media processing was cancelled because its turn is no longer active')

/** Each scheduler shares its slots across spaces, independently of generation and agent execution. */
export class MediaScheduler {
  private running = 0
  private readonly queue: { owner: object; run: () => Promise<void>; resolve: () => void; priority: number }[] = []

  constructor(private readonly concurrency = 2) {}

  enqueue(owner: object, run: () => Promise<void>, priority = 0): Promise<void> {
    return new Promise(resolve => {
      // Higher priority runs first; insert after existing entries with >= priority to preserve FIFO within a priority level.
      let index = this.queue.length
      while (index > 0 && this.queue[index - 1]!.priority < priority) index--
      this.queue.splice(index, 0, { owner, run, resolve, priority })
      queueMicrotask(() => this.drain())
    })
  }

  remove(owner: object) {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]!.owner === owner) this.queue.splice(i, 1)[0]!.resolve()
    }
  }

  private drain() {
    while (this.running < this.concurrency && this.queue.length) {
      const entry = this.queue.shift()!
      this.running++
      const done = () => {
        this.running--
        entry.resolve()
        this.drain()
      }
      void entry.run().then(done, done)
    }
  }
}

export function createMediaLimiter(slots: MediaScheduler, owner: object, isStopped: () => boolean, interrupted: () => VisError) {
  const inflight = new Set<Promise<void>>()
  function enqueue(task: () => Promise<void>, priority = 0) {
    const pending = slots.enqueue(owner, task, priority)
    inflight.add(pending)
    void pending.then(() => { inflight.delete(pending) })
    return pending
  }
  return {
    enqueue,
    async limit<T>(task: () => Promise<T>, priority = 0): Promise<T> {
      if (isStopped()) throw interrupted()
      let outcome: { value: T } | { error: unknown } | undefined
      await enqueue(async () => {
        if (isStopped()) return
        try { outcome = { value: await task() } } catch (error) { outcome = { error } }
      }, priority)
      if (!outcome) throw interrupted()
      if ('error' in outcome) throw outcome.error
      return outcome.value
    },
    async drain() {
      slots.remove(owner)
      await Promise.all(inflight)
    },
  }
}

const scheduler = new MediaScheduler()

export function readActiveMediaTasks(tx: SpaceTx): MediaTaskView[] {
  return tx.select({ id: s.mediaTasks.id }).from(s.mediaTasks).where(inArray(s.mediaTasks.status, ['queued', 'running']))
    .orderBy(s.mediaTasks.createdAt).all().map(task => readMediaTask(tx, task.id))
}

export function hasActiveMediaTasks(tx: SpaceTx): boolean {
  return tx.select({ id: s.mediaTasks.id }).from(s.mediaTasks).where(inArray(s.mediaTasks.status, ['queued', 'running'])).limit(1).get() !== undefined
}

export function countActiveMediaTasks(tx: SpaceTx): number {
  return tx.select({ id: s.mediaTasks.id }).from(s.mediaTasks).where(inArray(s.mediaTasks.status, ['queued', 'running'])).all().length
}

export function createMediaTaskService(deps: { db: SpaceDb; assets: AssetStore;
  /** RFC 0065: throws once the daemon has agreed to stop for an update */
  assertOpen?: () => void; role?: SpaceRole; exportDir?: string; media?: MediaTools; timeline?: Omit<InterchangeTools, 'builtinFontPath'>; now?: () => number; timeoutMs?: number; measureExport?: typeof measureExport; qcTimeoutMs?: number; scheduler?: MediaScheduler; isTurnStopping?: (turnId: string) => boolean; onProgress?: (event: MediaTaskProgress) => void; onDelivered?: (assetVersionId: string) => void;
  /** After the commit: a new export, and the end of any task, which can repeat. Both must return at once and never throw. */
  onExportCreated?: (task: { taskId: string; format: 'mp4' | 'm4a' | 'mov' | InterchangeFormat; lengthMs?: number }) => void; onEnded?: (task: { taskId: string; succeeded: boolean; error?: { code: string } }) => void }) {
  const { db, assets } = deps
  const media = deps.media ?? createFfmpegMedia()
  const now = deps.now ?? Date.now
  const slots = deps.scheduler ?? scheduler
  const owner = {}
  const controllers = new Map<string, AbortController>()
  const turns = new Map<string, { turnId: string; instanceId: string }>()
  const progressByTask = new Map<string, number>()
  const inflightByTask = new Set<string>()
  const waiters = new Map<string, Set<() => void>>()
  let stopped = false
  const limiter = createMediaLimiter(slots, owner, () => stopped, () => VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing was interrupted'))

  const exportPath = (taskId: string) => deps.exportDir ? join(deps.exportDir, `${taskId}.mov`) : undefined
  function exportTask(taskId: string) {
    const task = readMediaTask(db, taskId)
    if (task.operation !== 'video.exportMov') throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'This action requires a MOV export task')
    return task
  }
  /** The author can stop a delivery file, a timeline render or an editable timeline export; other local operations are short and run to completion. */
  function cancellableTask(taskId: string) {
    const task = readMediaTask(db, taskId)
    if (task.operation !== 'video.exportMov' && task.operation !== 'timeline.export' && task.operation !== 'timeline.exportInterchange') throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'Only MOV and timeline exports can be cancelled')
    return task
  }
  function removeExport(taskId: string) {
    const path = exportPath(taskId)
    if (path) rmSync(path, { force: true })
    db.transaction(tx => {
      tx.update(s.mediaTasks).set({ download: null }).where(eq(s.mediaTasks.id, taskId)).run()
      emit(tx, taskId)
    }, { behavior: 'immediate' })
  }
  function cleanExports(all = false) {
    for (const task of db.select({ id: s.mediaTasks.id, download: s.mediaTasks.download }).from(s.mediaTasks).where(isNotNull(s.mediaTasks.download)).all()) {
      if (task.download && (all || task.download.expiresAt <= now())) removeExport(task.id)
    }
    if (all && deps.exportDir) rmSync(deps.exportDir, { recursive: true, force: true })
  }
  // Delivery files are disposable. A restart also clears files left between rename and DB commit.
  cleanExports(true)
  const expiry = setInterval(() => { try { cleanExports() } catch {} }, 60_000)
  expiry.unref()

  function emit(tx: SpaceTx, taskId: string) {
    appendEvent(tx, { type: 'mediaTask.stateChanged', entityType: 'mediaTask', entityId: taskId, payload: readMediaTask(tx, taskId) }, now())
  }

  function notify(taskId: string) {
    if (deps.onEnded) {
      const task = db.select({ status: s.mediaTasks.status, error: s.mediaTasks.error }).from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()
      if (task?.status === 'succeeded' || task?.status === 'failed') deps.onEnded({ taskId, succeeded: task.status === 'succeeded', ...(task.error ? { error: task.error } : {}) })
    }
    for (const wake of waiters.get(taskId) ?? []) wake()
    waiters.delete(taskId)
  }

  function fail(taskId: string, error: { code: string; message: string }) {
    db.transaction(tx => {
      const task = readMediaTask(tx, taskId)
      if (task.status === 'succeeded' || task.status === 'failed') return
      tx.update(s.mediaTasks).set({ status: 'failed', error, updatedAt: now() }).where(eq(s.mediaTasks.id, taskId)).run()
      emit(tx, taskId)
    }, { behavior: 'immediate' })
    progressByTask.delete(taskId)
    notify(taskId)
  }

  function sourceSlot(tx: SpaceTx, nodeId: string, slotId: string) {
    const node = readNodes(tx, [nodeId])[0]
    const slot = node?.slots.find(slot => slot.slotId === slotId)
    if (!node || !slot) throw VisError.of('not_found', 'media.source_not_found', {}, 'The source node or slot no longer exists')
    return { node, slot }
  }

  function source(tx: SpaceTx, nodeId: string, slotId: string) {
    const { node, slot } = sourceSlot(tx, nodeId, slotId)
    if (slot.content.type !== 'asset') throw VisError.of('invalid_params', 'media.asset_required', {}, 'The source slot must contain a media asset')
    const asset = assets.getVersion(tx, slot.content.assetVersionId)!
    return { node, slot, asset }
  }

  function pinnedVersion(tx: SpaceTx, slotId: string, assetVersionId: string) {
    const held = tx.select({ revision: s.slotRevisions.revision }).from(s.slotRevisions)
      .where(and(eq(s.slotRevisions.slotId, slotId), eq(s.slotRevisions.assetVersionId, assetVersionId))).get()
    const asset = held ? assets.getVersion(tx, assetVersionId) : undefined
    if (!asset) throw VisError.of('not_found', 'media.source_not_found', { assetVersionId }, 'The asset version was never held by this slot')
    return asset
  }

  function authorize(tx: SpaceTx, sessionId: string | null) {
    if (sessionId === null) return
    const session = tx.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()
    const work = session?.workItemId ? tx.select().from(s.workItems).where(eq(s.workItems.id, session.workItemId)).get() : undefined
    if (!session || session.archivedAt !== null || (session.workItemId && (!work || work.archivedAt !== null || work.status !== 'in_progress'))) throw VisError.of('forbidden', 'media.session_inactive', {}, 'Media writes require an active session and an executable linked work item')
    const turn = tx.select().from(s.turns).where(and(eq(s.turns.sessionId, sessionId), inArray(s.turns.status, ['running', 'waiting_user']))).get()
    // RFC 0062: work of a hand-over, such as the final export, outlives the turn that asked for it
    if (activeHandOver(tx, sessionId) && !(turn && deps.isTurnStopping?.(turn.id))) return
    if (!turn?.instanceId || findInstanceTurn(tx, turn.instanceId)?.turnId !== turn.id || deps.isTurnStopping?.(turn.id)) throw VisError.of('forbidden', 'runtime.turn_inactive', {}, 'Media writes require an active turn')
    return { turnId: turn.id, instanceId: turn.instanceId }
  }

  function assertCurrent(tx: SpaceTx, task: Task) {
    if (task.handOverId) {
      if (readHandOver(tx, task.handOverId)?.status !== 'active') throw cancelled()
    } else if (task.sessionId) {
      const turn = turns.get(task.id)
      if (!turn || findInstanceTurn(tx, turn.instanceId)?.turnId !== turn.turnId || deps.isTurnStopping?.(turn.turnId)) throw cancelled()
      try { authorize(tx, task.sessionId) } catch { throw cancelled() }
    }
    // Exports are pinned to history and survive edits or deletion of the timeline node.
    if (task.operation === 'timeline.export' || task.operation === 'video.exportMov' || task.operation === 'timeline.exportInterchange') return
    const slot = tx.select().from(s.slots).where(eq(s.slots.id, task.slotId)).get()
    // Renaming or moving the node is harmless: the write fits the new media to the node as it is then
    if (LOCAL_OPERATION_OUTPUT[task.operation] === 'replace' && slot?.currentRevision !== task.expectedRevision) {
      throw VisError.of('revision_conflict', 'media.revision_conflict', {}, 'The source node changed during media processing')
    }
    return source(tx, task.nodeId, task.slotId)
  }

  /**
   * RFC 0058 2.3: measurements of a finished export, or undefined when there are none to keep. Only the task's own
   * abort (a cancel or shutdown) rejects; a measurer that fails, hangs or returns garbage costs the report, never the
   * export.
   */
  async function measured(task: Task, output: ProcessedMedia, signal: AbortSignal): Promise<TimelineExportQcReport | undefined> {
    const timeoutMs = deps.qcTimeoutMs ?? Math.min(QC_MAX_TIMEOUT_MS, Math.max(QC_MIN_TIMEOUT_MS, output.outputs[0]?.durationMs ?? 0))
    const graceMs = Math.min(QC_STOP_GRACE_MS, timeoutMs)
    const overdue = new AbortController()
    const either = AbortSignal.any([signal, overdue.signal])
    let timer = setTimeout(() => overdue.abort(new Error('Measuring did not stop at its deadline')), timeoutMs + graceMs)
    let stopping = () => {}
    // A stopped measurer gets a moment to close the file, which is deleted next; one that ignores the abort is left behind
    const abandoned = new Promise<never>((_resolve, reject) => {
      stopping = () => { clearTimeout(timer); timer = setTimeout(() => reject(either.reason), graceMs) }
    })
    either.addEventListener('abort', stopping, { once: true })
    if (either.aborted) stopping()
    try {
      const run = async () => (deps.measureExport ?? measureExport)(db, assets, task, output, { signal: either, timeoutMs }, deps.timeline)
      return TimelineExportQcReport.parse(await Promise.race([run(), abandoned]))
    } catch (error) {
      signal.throwIfAborted()
      console.warn(`[timeline.export] no measurements task=${task.id}: ${error instanceof Error ? error.name : 'unknown error'}`)
      return undefined
    } finally {
      clearTimeout(timer)
      either.removeEventListener('abort', stopping)
    }
  }

  async function runTask(taskId: string) {
    const controller = new AbortController()
    controllers.set(taskId, controller)
    const timeout = setTimeout(() => controller.abort(VisError.of('unavailable', 'media.timeout', {}, 'Local media processing exceeded its time limit')), deps.timeoutMs ?? MEDIA_TASK_TIMEOUT_MS)
    let output: ProcessedMedia | undefined
    const staged: StagedBlob[] = []
    try {
      const task = db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()!
      if (stopped || task.status !== 'queued') return
      db.transaction(tx => {
        tx.update(s.mediaTasks).set({ status: 'running', updatedAt: now() }).where(eq(s.mediaTasks.id, taskId)).run()
        emit(tx, taskId)
      }, { behavior: 'immediate' })
      let lastProgress = 0
      let lastPublished = -Infinity
      const options = {
        signal: controller.signal,
        onProgress(progress: number) {
          if (stopped || controller.signal.aborted || !controllers.has(taskId)) return
          const value = Math.max(lastProgress, Math.min(1, progress))
          if (value < lastProgress + 0.01 && value !== 1) return
          lastProgress = value
          progressByTask.set(taskId, value)
          if (now() - lastPublished < 250) return
          lastPublished = now()
          deps.onProgress?.({ taskId, progress: value })
        },
      }
      if (task.operation === 'timeline.exportInterchange') {
        // RFC 0058 1.4: the bundle is the output; nothing is registered and the canvas never changes
        const result = await runInterchange(db, assets, task, { ...options, onClaim: finalDir => storeKeys(taskId, { finalDir }) }, { builtinFontPath, ...deps.timeline })
        db.transaction(tx => {
          const saved = tx.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()!
          // A cancel that lands after the bundle committed leaves the task as cancelled; the complete bundle stays
          if (saved.status !== 'running') return
          tx.update(s.mediaTasks).set({ status: 'succeeded', progress: 1, params: { ...saved.params, output: result }, updatedAt: now() }).where(eq(s.mediaTasks.id, taskId)).run()
          emit(tx, taskId)
        }, { behavior: 'immediate' })
        notify(taskId)
        return
      }
      if (task.operation === 'timeline.export') {
        output = await exportTimeline(db, assets, task, options, deps.timeline)
      } else {
        const asset = task.sourceAssetVersionId ? assets.getVersion(db, task.sourceAssetVersionId) : undefined
        if (!asset) throw VisError.of('not_found', 'media.source_not_found', {}, 'The source asset version no longer exists')
        output = await media.process(assets.blobPath(asset.blobHash), task.operation, task.params, options)
      }
      controller.signal.throwIfAborted()
      assertCurrent(db, task)
      if (task.operation === 'video.exportMov') {
        const path = exportPath(taskId)
        if (!path) throw VisError.of('unavailable', 'media.export_unavailable', {}, 'Local MOV export storage is unavailable')
        const part = `${path}.part`
        try {
          mkdirSync(deps.exportDir!, { recursive: true })
          await copyFile(output.outputs[0]!.path, part)
          controller.signal.throwIfAborted()
          await rename(part, path)
          const { size } = await stat(path)
          db.transaction(tx => {
            controller.signal.throwIfAborted()
            tx.update(s.mediaTasks).set({ status: 'succeeded', progress: 1, download: { filename: `video-${taskId}.mov`, byteSize: size, expiresAt: now() + MEDIA_EXPORT_RETENTION_MS }, updatedAt: now() }).where(eq(s.mediaTasks.id, taskId)).run()
            emit(tx, taskId)
          }, { behavior: 'immediate' })
          notify(taskId)
        } finally { await rm(part, { force: true }) }
        return
      }
      for (const item of output.outputs) {
        staged.push(await assets.stageFile(item.path))
        controller.signal.throwIfAborted()
      }
      let qcReport: TimelineExportQcReport | undefined
      if (task.operation === 'timeline.export') {
        // The file is finished: from here the render's time limit must not fail it
        clearTimeout(timeout)
        qcReport = await measured(task, output, controller.signal)
      }
      db.transaction(tx => {
        controller.signal.throwIfAborted()
        const current = assertCurrent(tx, task)
        const operationId = newId('operation', now())
        // Editable exports returned above, so this task is a media.process operation
        const replacing = LOCAL_OPERATION_OUTPUT[task.operation as LocalOperation] === 'replace'
        const assetVersionIds = output!.outputs.map((item, i) => assets.registerVersion(tx, {
          staged: staged[i]!, kind: item.kind, mime: item.mime, origin: 'derived',
          ...(replacing && current ? { assetId: current.asset.assetId } : {}),
          ...(item.width !== undefined ? { width: item.width } : {}), ...(item.height !== undefined ? { height: item.height } : {}),
          ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
          ...(item.hasAlpha !== undefined ? { hasAlpha: item.hasAlpha } : {}),
          ...(item.fps !== undefined ? { fps: item.fps } : {}),
        }).assetVersionId)
        const timeline = task.operation === 'timeline.export' ? tx.select().from(s.nodes).where(eq(s.nodes.id, task.nodeId)).get() : undefined
        const ops: CanvasOp[] = replacing
          ? [{ op: 'slot.setAsset', slotId: task.slotId, expectedRevision: task.expectedRevision, assetVersionId: assetVersionIds[0]! }]
          : output!.outputs.map((item, i) => ({
            op: 'node.create', tempId: `output_${i}`, kind: item.kind,
            inputNodeIds: task.operation === 'timeline.export' && timeline?.deletedAt !== null ? [] : [task.nodeId],
            ...(timeline?.title ? { title: `${timeline.title} \u00b7 r${task.expectedRevision}` } : {}),
            content: { assetVersionId: assetVersionIds[i]! },
          }))
        const actor: Actor = task.sessionId ? { kind: 'agent', sessionId: task.sessionId } : { kind: 'user' }
        const applied = applyOps(tx, { ...(deps.role ?? PROJECT_ROLE), actor }, { requestId: operationId, description: task.operation, ops }, now(),
          task.operation === 'timeline.export' ? { exportOf: exportOfTask(task) } : undefined)
        refreshReviews(tx, now())
        tx.update(s.mediaTasks).set({
          status: 'succeeded', progress: 1, assetVersionIds,
          nodeIds: replacing ? [] : Object.values(applied.idMap), operationId: task.sessionId ? null : operationId, updatedAt: now(),
          ...(qcReport ? { params: { ...task.params, qcReport } } : {}),
        }).where(eq(s.mediaTasks.id, taskId)).run()
        emit(tx, taskId)
      }, { behavior: 'immediate' })
      notify(taskId)
      for (const id of readMediaTask(db, taskId).assetVersionIds ?? []) deps.onDelivered?.(id)
    } catch (error) {
      const failure = controller.signal.aborted ? controller.signal.reason : error
      fail(taskId, failure instanceof VisError
        ? { code: failure.code === 'revision_conflict' ? failure.code : String(failure.details?.reason ?? failure.code), message: failure.message }
        : { code: 'media.process_failed', message: 'Local media processing failed' })
    } finally {
      clearTimeout(timeout)
      controllers.delete(taskId)
      turns.delete(taskId)
      progressByTask.delete(taskId)
      for (const blob of staged) assets.discardStaged(db, blob)
      await output?.dispose()
      const saved = db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()
      if (saved?.operation === 'timeline.exportInterchange' && saved.status !== 'succeeded') cleanupInterchange(taskId, interchangeKeys(saved.params))
      if (saved?.operation === 'video.exportMov' && saved.status !== 'succeeded') {
        const path = exportPath(taskId)
        if (path) await rm(path, { force: true })
      }
    }
  }

  // Recovery happens when each project opens, before any of its new tasks can enter the global queue. An interrupted
  // editable export also loses its own staging folder and any bundle folder still marked incomplete (RFC 0058 1.4).
  for (const task of readActiveMediaTasks(db)) {
    fail(task.taskId, { code: 'media.interrupted', message: 'Local media processing was interrupted by a restart' })
    if (task.operation === 'timeline.exportInterchange') {
      try { cleanupInterchange(task.taskId, interchangeKeys(db.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, task.taskId)).get()?.params)) }
      catch (error) { console.warn(`[media] interchange cleanup failed task=${task.taskId}: ${(error as Error).message}`) }
    }
  }

  /** Merge server-owned keys into a task's params, beside the request params */
  function storeKeys(taskId: string, keys: Partial<InterchangeTaskKeys>) {
    db.transaction(tx => {
      const saved = tx.select({ params: s.mediaTasks.params }).from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()!
      tx.update(s.mediaTasks).set({ params: { ...saved.params, ...keys }, updatedAt: now() }).where(eq(s.mediaTasks.id, taskId)).run()
    }, { behavior: 'immediate' })
  }

  async function get({ taskId, waitMs }: MethodParams<'media.get'>): Promise<MediaTaskView> {
    const deadline = Date.now() + Math.min(waitMs ?? 0, MEDIA_MAX_WAIT_MS)
    while (true) {
      const task = readMediaTask(db, taskId)
      if (progressByTask.has(taskId)) task.progress = progressByTask.get(taskId)!
      const remaining = deadline - Date.now()
      if (task.status === 'succeeded' || task.status === 'failed' || remaining <= 0) return task
      await new Promise<void>(resolve => {
        const wake = () => { clearTimeout(timer); waiters.get(taskId)?.delete(wake); resolve() }
        const timer = setTimeout(wake, remaining)
        const set = waiters.get(taskId) ?? new Set()
        set.add(wake)
        waiters.set(taskId, set)
      })
    }
  }

  type SourceRequest = { nodeId: string; slotId: string; assetVersionId?: string | undefined }

  /**
   * The media a read-only analysis may open. Pack C: a timeline clip pins an earlier version; only versions this slot
   * has held may be read.
   */
  function heldVersion(p: SourceRequest) {
    if (stopped) throw VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing is stopping')
    const { asset: current } = source(db, p.nodeId, p.slotId)
    return p.assetVersionId === undefined || p.assetVersionId === current.id ? current : pinnedVersion(db, p.slotId, p.assetVersionId)
  }

  const durationOf = (asset: { durationMs?: number | null | undefined }) => asset.durationMs !== null && asset.durationMs !== undefined ? { durationMs: asset.durationMs } : {}

  function soundSource(p: SourceRequest) {
    const asset = heldVersion(p)
    if (asset.kind !== 'audio' && asset.kind !== 'video') throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'Audio analysis requires an audio or video source')
    return { assetVersionId: asset.id, path: assets.blobPath(asset.blobHash), kind: asset.kind, ...durationOf(asset) }
  }

  /** RFC 0058 2.2: the picture of a video; it may have no sound at all */
  function videoSource(p: SourceRequest) {
    const asset = heldVersion(p)
    if (asset.kind !== 'video') throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'Shot analysis requires a video source')
    return { assetVersionId: asset.id, path: assets.blobPath(asset.blobHash), mime: asset.mime, ...durationOf(asset) }
  }

  return {
    get,
    cancel(taskId: string) {
      cancellableTask(taskId)
      // Idempotent: a finished task is returned as it is, so a cancel racing completion never undoes its output.
      this.cancelTask(taskId)
      return readMediaTask(db, taskId)
    },
    dismiss(taskId: string) {
      exportTask(taskId)
      this.cancelTask(taskId)
      removeExport(taskId)
      return readMediaTask(db, taskId)
    },
    exportDownload(taskId: string) {
      const task = exportTask(taskId)
      const path = exportPath(taskId)
      if (task.download && task.download.expiresAt <= now()) removeExport(taskId)
      if (task.status !== 'succeeded' || !task.download || task.download.expiresAt <= now() || !path || !existsSync(path)) {
        throw VisError.of('not_found', 'media.export_expired', {}, 'The MOV export is unavailable or has expired; export it again')
      }
      return { path, ...task.download, mime: 'video/quicktime' as const }
    },
    cancelTask(taskId: string) {
      const task = readMediaTask(db, taskId)
      if (task.status === 'succeeded' || task.status === 'failed') return
      controllers.get(taskId)?.abort(cancelled())
      fail(taskId, { code: 'media.cancelled', message: 'Local media processing was cancelled' })
    },
    recoverInterrupted(taskId: string) {
      const task = readMediaTask(db, taskId)
      if (task.status !== 'failed' || task.error?.code !== 'media.interrupted') return
      db.transaction(tx => {
        deps.assertOpen?.()
        tx.update(s.mediaTasks).set({ status: 'queued', error: null, updatedAt: now() }).where(eq(s.mediaTasks.id, taskId)).run()
        emit(tx, taskId)
      }, { behavior: 'immediate' })
    },
    /** RFC 0062, in the transaction that closes a hand-over, or in which one session leaves it. Call what it returns after the commit. */
    closeHandOver(tx: SpaceTx, { handOverId, sessionId }: { handOverId: string; sessionId?: string | undefined }) {
      const closed = tx.update(s.mediaTasks).set({ status: 'failed', error: { code: 'media.cancelled', message: 'Local media processing was cancelled because the hand-over ended' }, updatedAt: now() })
        .where(and(eq(s.mediaTasks.handOverId, handOverId), sessionId === undefined ? undefined : eq(s.mediaTasks.sessionId, sessionId), inArray(s.mediaTasks.status, ['queued', 'running']))).returning({ id: s.mediaTasks.id }).all()
      for (const { id } of closed) emit(tx, id)
      return () => {
        for (const { id } of closed) if (readMediaTask(db, id).status === 'failed') { controllers.get(id)?.abort(cancelled()); notify(id) }
      }
    },
    cancelSession(sessionId: string) {
      for (const task of db.select({ id: s.mediaTasks.id }).from(s.mediaTasks).where(and(eq(s.mediaTasks.sessionId, sessionId), inArray(s.mediaTasks.status, ['queued', 'running']))).all()) {
        controllers.get(task.id)?.abort(cancelled())
        fail(task.id, { code: 'media.cancelled', message: 'Local media processing was cancelled because its session stopped' })
        turns.delete(task.id)
      }
    },
    async process(actor: Actor, p: MethodParams<'media.process'>): Promise<MediaTaskView> {
      if (stopped) throw VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing is stopping')
      if (p.operation === 'video.exportMov' && actor.kind !== 'user') throw VisError.of('forbidden', 'media.export_user_only', {}, 'Only the user can export MOV delivery files')
      const sessionId = actor.kind === 'agent' ? actor.sessionId : null
      const turn = authorize(db, sessionId)
      const { waitMs: _wait, ...params } = p
      let created: Parameters<NonNullable<typeof deps.onExportCreated>>[0] | undefined
      const { taskId } = runIdempotent(db, { requestId: p.requestId, method: 'media.process', params: { ...params, sessionId } }, tx => {
        deps.assertOpen?.()
        const { node, slot } = sourceSlot(tx, p.nodeId, p.slotId)
        let sourceAssetVersionId: string | null = null
        let params = p.params
        if (p.operation === 'timeline.export') {
          if (slot.content.type !== 'timeline') throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'Timeline export requires a timeline document slot')
          if (slot.revision !== p.expectedRevision) throw VisError.of('revision_conflict', 'media.revision_conflict', {}, 'The source slot changed; read it before retrying')
            if (![...slot.content.doc.tracks, ...(slot.content.doc.textTracks ?? [])].some(track => track.clips.length)) throw VisError.of('invalid_params', 'timeline.empty', {}, 'The timeline has no clips to export')
          // Issue #35 F1: a window outside this revision fails here, before any ffmpeg work is queued
          const range = (p.params as { range?: TimelineExportRange }).range
          if (range && !exportRangeFits(range, timelineDurationMs(slot.content.doc))) {
            throw VisError.of('invalid_params', 'timeline.range_outside', { startMs: range.startMs, endMs: range.endMs }, 'The export range must lie within the timeline duration')
          }
          // An explicit [0, duration] is the whole revision: stored without range, so its exportOf is not an excerpt
          if (range && !partialExportRange(range, timelineDurationMs(slot.content.doc))) {
            params = { ...p.params }
            if ('range' in params) delete params.range
          }
        } else {
          const { asset } = source(tx, p.nodeId, p.slotId)
          if (asset.kind !== operationKind(p.operation)) throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'The source media kind does not match the operation')
          sourceAssetVersionId = asset.id
        }
        if (slot.revision !== p.expectedRevision) throw VisError.of('revision_conflict', 'media.revision_conflict', {}, 'The source slot changed; read it before retrying')
        if (actor.kind === 'agent' && LOCAL_OPERATION_OUTPUT[p.operation] === 'replace') assertAgentMediaWrite(tx, p.slotId)
        const taskId = `media_${ulid(now())}`
        tx.insert(s.mediaTasks).values({
          id: taskId, requestId: p.requestId, status: 'queued', operation: p.operation, nodeId: p.nodeId, slotId: p.slotId,
          expectedRevision: p.expectedRevision, sourceLayoutRevision: node.layoutRevision, sourceAssetVersionId,
          sessionId, handOverId: sessionId === null ? null : activeHandOver(tx, sessionId)?.id ?? null, params, createdAt: now(), updatedAt: now(),
        }).run()
        emit(tx, taskId)
        if (turn) turns.set(taskId, turn)
        if (p.operation === 'video.exportMov') created = { taskId, format: 'mov' }
        if (p.operation === 'timeline.export' && slot.content.type === 'timeline') {
          const range = (params as { range?: TimelineExportRange }).range
          created = { taskId, format: timelineExportOptions(params).audioOnly || !timelineHasPicture(slot.content.doc) ? 'm4a' : 'mp4', lengthMs: range ? range.endMs - range.startMs : timelineDurationMs(slot.content.doc) }
        }
        return { taskId }
      }, now)
      if (created) deps.onExportCreated?.(created)
      if (readMediaTask(db, taskId).status === 'queued' && !inflightByTask.has(taskId)) {
        inflightByTask.add(taskId)
        void limiter.enqueue(() => runTask(taskId)).finally(() => { inflightByTask.delete(taskId) })
      }
      return get({ taskId, ...(p.waitMs ? { waitMs: p.waitMs } : {}) })
    },
    /**
     * RFC 0058 1.4: enqueue an editable timeline export of a pinned revision. The target is checked and every bundle
     * name planned here, before any file exists; roots are the app data and project folders the bundle must stay out of.
     */
    async exportInterchange(p: MethodParams<'timeline.exportInterchange'> & { roots: readonly string[] }): Promise<MediaTaskView> {
      if (stopped) throw VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing is stopping')
      // FCPXML (1.4B) references media by absolute URL only, so it always points at the copies inside the bundle
      if (p.format === 'fcpxml' && !p.copyMedia) throw VisError.of('invalid_params', 'interchange.copy_required', { format: p.format }, 'FCPXML export needs copied media')
      const { roots, ...request } = p
      let lengthMs: number | undefined
      const { taskId } = runIdempotent(db, { requestId: p.requestId, method: 'timeline.exportInterchange', params: request }, tx => {
        deps.assertOpen?.()
        const { node, slot } = sourceSlot(tx, p.nodeId, p.slotId)
        if (slot.content.type !== 'timeline') throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'Timeline export requires a timeline document slot')
        if (slot.revision !== p.expectedRevision) throw VisError.of('revision_conflict', 'media.revision_conflict', {}, 'The source slot changed; read it before retrying')
        const doc = slot.content.doc
        if (![...doc.tracks, ...(doc.textTracks ?? [])].some(track => track.clips.length)) throw VisError.of('invalid_params', 'timeline.empty', {}, 'The timeline has no clips to export')
        const canonicalTargetDir = resolveInterchangeTarget(p.targetDir, roots)
        const taskId = `media_${ulid(now())}`
        const name = node.title?.trim() || 'Timeline'
        const plan = planBundle({ canonicalTarget: canonicalTargetDir, taskId, timelineName: name, revision: p.expectedRevision,
          media: [...interchangeDisplayNames(tx, doc, assets).values()], textTracks: (doc.textTracks ?? []).filter(track => track.clips.length).map(track => track.name ?? ''), format: p.format })
        const keys: InterchangeTaskKeys = { format: p.format, copyMedia: p.copyMedia, referenceRender: p.referenceRender, locale: p.locale, name, canonicalTargetDir,
          stagingDir: join(canonicalTargetDir, stagingName(taskId)), plan }
        tx.insert(s.mediaTasks).values({
          id: taskId, requestId: p.requestId, status: 'queued', operation: 'timeline.exportInterchange', nodeId: p.nodeId, slotId: p.slotId,
          expectedRevision: p.expectedRevision, sourceLayoutRevision: node.layoutRevision, sourceAssetVersionId: null,
          sessionId: null, params: { ...keys, targetDir: p.targetDir }, createdAt: now(), updatedAt: now(),
        }).run()
        emit(tx, taskId)
        lengthMs = timelineDurationMs(doc)
        return { taskId }
      }, now)
      if (lengthMs !== undefined) deps.onExportCreated?.({ taskId, format: p.format, lengthMs })
      if (readMediaTask(db, taskId).status === 'queued' && !inflightByTask.has(taskId)) {
        inflightByTask.add(taskId)
        void limiter.enqueue(() => runTask(taskId)).finally(() => { inflightByTask.delete(taskId) })
      }
      return get({ taskId })
    },
    soundSource,
    videoSource,
    async analyze(p: MethodParams<'media.analyze'>) {
      if (p.operation !== 'audio.silence') throw VisError.of('invalid_params', 'media.invalid_params', {}, 'Expected audio.silence')
      const { path } = soundSource(p)
      return media.analyzeSilence(path, {
        ...(p.params?.minSilenceMs !== undefined ? { minSilenceMs: p.params.minSilenceMs } : {}),
        ...(p.params?.thresholdDb !== undefined ? { thresholdDb: p.params.thresholdDb } : {}),
        // A pinned clip reads the soundtrack timeline export plays; unpinned audio keeps the original analysis
        ...(p.assetVersionId !== undefined ? { firstStream: true } : {}),
      }, { signal: AbortSignal.timeout(deps.timeoutMs ?? MEDIA_TASK_TIMEOUT_MS) })
    },
    async stop() {
      stopped = true
      clearInterval(expiry)
      const drained = limiter.drain()
      for (const controller of controllers.values()) controller.abort(VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing was interrupted'))
      for (const task of readActiveMediaTasks(db)) fail(task.taskId, { code: 'media.interrupted', message: 'Local media processing was interrupted' })
      await drained
      cleanExports(true)
    },
  }
}

export type MediaTaskService = ReturnType<typeof createMediaTaskService>
