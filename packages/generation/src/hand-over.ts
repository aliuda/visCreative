// RFC 0062: what a hand-over lets its sessions buy. submitJob applies this inside the transaction that creates the job, so
// parallel children, single jobs and batch steps share one count.
import { VisError } from '@vis/domain'
import { MediaKind, type GenerationTarget, type HandOverCounts, type MethodResult } from '@vis/protocol'
import { and, countHandOverOutputs, eq, fingerprint, notInArray, or, readHandOver, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'

/**
 * Refuses a batch as a whole when it does not fit, before any node or job exists. Throws quota_exceeded with reason
 * `handover.limit` and params { kind, limit, used, requested, left }, for the first kind that does not fit. An ended
 * hand-over throws forbidden with reason `handover.ended`.
 */
export function assertHandOverRoom(tx: SpaceTx, handOverId: string, wanted: HandOverCounts): void {
  const row = readHandOver(tx, handOverId)
  if (row?.status !== 'active') throw VisError.of('forbidden', 'handover.ended', {}, 'This hand-over has ended')
  const counts = countHandOverOutputs(tx, handOverId)
  for (const kind of MediaKind.options) {
    const limit = row.limits[kind]
    const used = counts[kind]
    const requested = wanted[kind]
    const left = Math.max(0, limit - used)
    if (requested > left) throw VisError.of('quota_exceeded', 'handover.limit', { kind, limit, used, requested, left }, 'Requested outputs exceed the hand-over limit')
  }
}

/**
 * Shot pictures and clips already asked for, as `${shotId}:${role}`, whether from a batch or a single job aimed at the
 * shot's node. Failed and cancelled jobs are left out, so they may be tried again; unknown ones are not.
 */
export function handOverShots(tx: SpaceTx, handOverId: string, scriptNodeId: string): ReadonlySet<string> {
  // As it was when requested, or as it is linked now: unlinking a node afterwards does not make its shot unasked
  const rows = tx.select({ asked: s.deliveryBindings.shot, linked: s.nodes.shot }).from(s.generationJobs)
    .innerJoin(s.deliveryBindings, eq(s.deliveryBindings.jobId, s.generationJobs.id))
    .innerJoin(s.nodes, eq(s.nodes.id, s.deliveryBindings.nodeId))
    .where(askedFor(tx, handOverId)).all()
  return new Set(rows.flatMap(({ asked, linked }) => [asked, linked]).flatMap(shot => shot?.scriptNodeId === scriptNodeId ? [`${shot.shotId}:${shot.role}`] : []))
}

/**
 * Requests that must not be bought twice: those of this hand-over, and those from before it that were still open or unknown
 * when it began. These do not count, but the task that goes on may have asked for them. Older finished ones are no obstacle.
 */
export function askedFor(tx: SpaceTx, handOverId: string) {
  const jobs = s.generationJobs
  const known = sql`${jobs.id} in (select value from ${s.handOvers}, json_each(${s.handOvers.knownJobs}) where ${s.handOvers.id} = ${handOverId})`
  return and(notInArray(jobs.status, ['failed', 'cancelled']), or(eq(jobs.handOverId, handOverId), known))
}

type Job = typeof s.generationJobs.$inferSelect
type Input = typeof s.jobInputs.$inferInsert

// Prompt rewrites are recorded after submission. Snapshot provenance and placement hints do not change a paid request.
function identity(params: unknown, inputs: Input[]) {
  const { providerConfiguration: _configuration, actualPrompt: _actual, revisedPrompt: _revised, ...request } = params as Record<string, unknown>
  return fingerprint('generation.submit', { request, inputs: inputs.map(i => [i.slotId ?? null, i.slotRevision ?? null, i.assetVersionId ?? null]) })
}

export function handOverReceipt(tx: SpaceTx, handOverId: string, request: Pick<Job, 'kind' | 'provider' | 'model' | 'operation' | 'params'>,
  inputs: Input[], targets: Map<number, GenerationTarget>, outputCount: number, unsent: (jobId: string) => boolean = () => false): MethodResult<'generation.submit'> | undefined {
  const jobs = s.generationJobs
  const { prompt } = request.params as { prompt: string }
  const candidates = tx.select({ id: jobs.id, params: jobs.params, references: jobs.referenceReport, status: jobs.status }).from(jobs)
    .where(and(askedFor(tx, handOverId), eq(jobs.kind, request.kind), eq(jobs.provider, request.provider),
      eq(jobs.model, request.model), eq(jobs.operation, request.operation), sql`json_extract(${jobs.params}, '$.prompt') = ${prompt}`))
    .orderBy(jobs.createdAt).all()
  const key = identity(request.params, inputs)
  for (const job of candidates) {
    const pinned = tx.select().from(s.jobInputs).where(eq(s.jobInputs.jobId, job.id)).orderBy(s.jobInputs.ordinal).all()
    if (identity(job.params, pinned) !== key) continue
    // Replay only the original bindings, even when the provider returned extra outputs.
    const rows = tx.select().from(s.deliveryBindings).where(eq(s.deliveryBindings.jobId, job.id))
      .orderBy(s.deliveryBindings.outputIndex).limit(outputCount).all()
    if (rows.some(row => {
      const target = targets.get(row.outputIndex)
      return target?.kind === 'slot' ? target.slotId !== row.slotId : row.targetKind !== 'new_node'
    })) continue
    // Not sent yet, so it can still fill the target as it is now: the author may have changed that since
    if (job.status === 'queued' || unsent(job.id)) for (const row of rows) {
      const target = targets.get(row.outputIndex)
      const slot = target?.kind === 'slot' ? tx.select().from(s.slots).where(eq(s.slots.id, target.slotId)).get() : undefined
      if (target?.kind !== 'slot' || !slot) continue
      row.expectedContentRevision = target.expectedRevision ?? slot.currentRevision
      tx.update(s.deliveryBindings).set({ expectedContentRevision: row.expectedContentRevision }).where(eq(s.deliveryBindings.id, row.id)).run()
      tx.update(s.slots).set({ acceptedBindingId: row.id }).where(eq(s.slots.id, slot.id)).run()
    }
    return { jobId: job.id, status: 'queued', ...(job.references ? { references: job.references } : {}), bindings: rows.map(row => {
      const { id: bindingId, outputIndex, nodeId, slotId } = row
      const nearNodeId = (row.placement as { nearNodeId?: string } | null)?.nearNodeId
      return { bindingId, outputIndex, target: row.targetKind === 'slot'
        ? { kind: 'slot', nodeId: nodeId!, slotId: slotId!, expectedRevision: row.expectedContentRevision! }
        : { kind: 'new_node', ...(nearNodeId ? { nearNodeId } : {}), ...(nodeId && slotId ? { nodeId, slotId } : {}) } }
    }) }
  }
}
