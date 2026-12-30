import type { AssetStore } from '@vis/assets'
import { type CanvasDeliveryPort, VisError } from '@vis/domain'
import { GENERATION_MAX_WAIT_MS, type GenerationLimits, type GenerationTarget, type JobStatus, type MediaKind, type MethodParams, type MethodResult } from '@vis/protocol'
import { and, eq, inArray, isNull, runIdempotent, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'
import type { ProviderAdapter } from './providers/types'
import { DEFAULT_GENERATION_LIMITS, localDate, paidJobCount, type GenerationQuota } from './quota'
import { JobRunner, type RunnerDeps } from './runner'
import { type ProviderDefaults, type SubmitCaller, type SubmitContext, submitJob } from './submit'
import { readJobReferences, readJobView, TERMINAL_STATUSES } from './view'

export type GenerationServiceDeps = {
  db: SpaceDb
  /** RFC 0065: throws once the daemon has agreed to stop for an update. Asked in the transaction that creates or wakes a job. */
  assertOpen?: () => void
  assets: AssetStore
  delivery: CanvasDeliveryPort<SpaceTx>
  providers: ProviderAdapter[]
  resolveProvider?: (id: string, configuration: unknown) => ProviderAdapter | undefined
  mapSubmitError?: (providerId: string, error: unknown) => unknown
  onSubmitError?: RunnerDeps['onSubmitError']
  onDelivered?: RunnerDeps['onDelivered']
  /** After the commit, once per new job. Must return at once and never throw. */
  onJobCreated?: (job: CreatedJob) => void
  /** After each committed change of a job, a repeated one included. Must return at once and never throw. */
  onJobChanged?: (job: { jobId: string; status: JobStatus; error?: unknown }) => void
  defaults: ProviderDefaults
  now?: () => number
  pollIntervalMs?: number
  maxRetries?: number
  queryFailureWindowMs?: number
  limits?: GenerationLimits
  quota?: GenerationQuota
}

export type CreatedJob = { jobId: string; kind: MediaKind; providerType: string | undefined; baseUrl: string | undefined; regenerate: boolean }

export interface GenerationService {
  configure(providers: ProviderAdapter[], defaults: ProviderDefaults, limits?: GenerationLimits): void
  submit(caller: SubmitCaller, params: MethodParams<'generation.submit'>, authorize?: (tx: SpaceTx) => void): MethodResult<'generation.submit'>
  /**
   * releasePlaceholders: a direct cancel of this job removes its still-empty result nodes (RFC 0047 decision 1).
   * Cancellations caused by recall, stop, work deletion or batch cancel leave the canvas alone.
   */
  cancel(caller: SubmitCaller, params: MethodParams<'generation.cancel'>, opts?: { releasePlaceholders?: boolean }): Promise<MethodResult<'generation.cancel'>>
  /** authorize sees the targets worked out from the original job, before anything is queued or charged. */
  regenerate(caller: SubmitCaller, params: MethodParams<'generation.regenerate'>, authorize?: (tx: SpaceTx, targets: readonly GenerationTarget[]) => void): MethodResult<'generation.regenerate'>
  recheck(caller: SubmitCaller, params: MethodParams<'generation.recheck'>): MethodResult<'generation.recheck'>
  /**
   * RFC 0062, in the transaction that closes a hand-over, or in which one session leaves it: cancels the jobs that provably
   * were not sent, and local renders. Sent ones go on and are delivered. Call what it returns after the commit.
   */
  closeHandOver(tx: SpaceTx, scope: { handOverId: string; sessionId?: string | undefined }): () => void
  usage(): MethodResult<'generation.usage'>
  get(params: MethodParams<'generation.get'>): Promise<MethodResult<'generation.get'>>
  /** Executes all due steps until no due work remains. Called directly with fake clocks in tests */
  pump(): Promise<void>
  /** Restores unfinished Jobs and starts background scheduling */
  start(): void
  stop(): Promise<void>
}

type Schedule = { dueAt: number; running: boolean }

export function createGenerationService(deps: GenerationServiceDeps): GenerationService {
  const { db } = deps
  const now = deps.now ?? Date.now
  const providers = new Map(deps.providers.map(p => [p.id, p]))
  let defaults = deps.defaults
  let limits = deps.limits ?? DEFAULT_GENERATION_LIMITS
  const waiters = new Map<string, Set<() => void>>()
  const schedules = new Map<string, Schedule>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let started = false

  const notify = (jobId: string) => {
    if (deps.onJobChanged) {
      const job = db.select({ status: s.generationJobs.status, error: s.generationJobs.error }).from(s.generationJobs).where(eq(s.generationJobs.id, jobId)).get()
      if (job) deps.onJobChanged({ jobId, ...job })
    }
    const set = waiters.get(jobId)
    if (!set) return
    waiters.delete(jobId)
    for (const wake of set) wake()
  }

  const runner = new JobRunner({
    db,
    assets: deps.assets,
    delivery: deps.delivery,
    providers,
    ...(deps.resolveProvider ? { resolveProvider: deps.resolveProvider } : {}),
    now,
    pollIntervalMs: deps.pollIntervalMs ?? 2000,
    maxRetries: deps.maxRetries ?? 8,
    // Ark video output URLs are valid for 24 hours, so recovery within 12 hours is still timely
    queryFailureWindowMs: deps.queryFailureWindowMs ?? 12 * 60 * 60_000,
    limits: () => limits,
    ...(deps.quota ? { quota: deps.quota } : {}),
    onJobChanged: notify,
    ...(deps.onSubmitError ? { onSubmitError: deps.onSubmitError } : {}),
    onDelivered: deps.onDelivered,
  })

  const schedule = (jobId: string, delayMs: number) => {
    const current = schedules.get(jobId)
    schedules.set(jobId, { dueAt: now() + delayMs, running: current?.running ?? false })
  }

  async function runJob(jobId: string): Promise<void> {
    const entry = schedules.get(jobId)!
    entry.running = true
    try {
      const result = await runner.step(jobId)
      if (result.next === 'done') schedules.delete(jobId)
      else schedule(jobId, result.delayMs)
    } catch (error) {
      // Unexpected errors (such as disk write failures) preserve current persisted state and retry this step later
      console.error(`[generation] job ${jobId} step failed`, error)
      schedule(jobId, 5000)
    } finally {
      const after = schedules.get(jobId)
      if (after) after.running = false
    }
  }

  // Execute due steps independently: slow requests (such as Ark downloads) do not block other Jobs; running prevents concurrency within a Job
  const inflight = new Set<Promise<void>>()

  function launchDue(): number {
    const t = now()
    const due = [...schedules].filter(([, e]) => !e.running && e.dueAt <= t).map(([id]) => id)
    for (const id of due) {
      const run: Promise<void> = runJob(id).finally(() => {
        inflight.delete(run)
        wake()
      })
      inflight.add(run)
    }
    return due.length
  }

  async function pump(): Promise<void> {
    for (;;) {
      launchDue()
      if (inflight.size === 0) return
      await Promise.all(inflight)
    }
  }

  function wake(): void {
    if (!started) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(tick, 0)
  }

  function tick(): void {
    timer = undefined
    if (!started) return
    launchDue()
    const waiting = [...schedules.values()].filter(e => !e.running).map(e => e.dueAt)
    const next = Math.min(...waiting, now() + 1000)
    timer = setTimeout(tick, Math.max(10, next - now()))
  }

  function jobOf(jobId: string, tx: SpaceTx = db) {
    const job = tx.select().from(s.generationJobs).where(eq(s.generationJobs.id, jobId)).get()
    if (!job) throw VisError.of('not_found', 'generation.job_not_found', { jobId }, `Generation job ${jobId} does not exist`)
    return job
  }

  function ownedJob(caller: SubmitCaller, jobId: string, tx: SpaceTx = db) {
    const job = jobOf(jobId, tx)
    if (caller.sessionId !== null && caller.sessionId !== job.sessionId) throw VisError.of('forbidden', 'generation.other_session_forbidden', {}, 'Can only operate on generation jobs in the current session')
    return job
  }

  function submitIdempotent(request: { requestId: string; method: string; params: unknown }, build: (tx: SpaceTx, ctx: SubmitContext) => MethodResult<'generation.submit'>) {
    let reservedJobId: string | undefined
    let selectedProvider: string | undefined
    let created: CreatedJob | undefined
    let result: MethodResult<'generation.submit'>
    try {
      result = runIdempotent(db, request, tx => (deps.assertOpen?.(), build(tx, {
        providers, defaults, now: now(), limits, delivery: deps.delivery, unsent: jobId => runner.unsent(jobId, tx),
        ...(deps.onJobCreated ? { onCreated: ({ jobId, kind, adapter }) => {
          created = { jobId, kind, providerType: adapter.type ?? adapter.configuration?.type, baseUrl: adapter.configuration?.baseUrl, regenerate: request.method === 'generation.regenerate' }
        } } : {}),
        ...(request.method === 'generation.submit' && deps.mapSubmitError ? { onProviderSelected: id => { selectedProvider = id } } : {}),
        ...(deps.quota ? { reserve: (jobId, kind, byAgent) => {
          deps.quota!.reserve({ jobId, kind, now: now(), byAgent })
          reservedJobId = jobId
        } } : {}),
      })), now)
    } catch (error) {
      if (reservedJobId) deps.quota?.rollback(reservedJobId)
      if (selectedProvider !== undefined && deps.mapSubmitError) throw deps.mapSubmitError(selectedProvider, error)
      throw error
    }
    if (created) deps.onJobCreated!(created)
    if (!schedules.has(result.jobId) && readJobView(db, result.jobId)?.status === 'queued') {
      schedule(result.jobId, 0)
      wake()
    }
    return result
  }

  return {
    configure(next, nextDefaults, nextLimits) {
      providers.clear()
      for (const provider of next) providers.set(provider.id, provider)
      defaults = nextDefaults
      if (nextLimits) limits = nextLimits
      for (const [jobId, entry] of schedules) if (!entry.running) schedule(jobId, 0)
      wake()
    },
    submit(caller, params, authorize) {
      return submitIdempotent({ requestId: params.requestId, method: 'generation.submit', params }, (tx, ctx) => {
        authorize?.(tx)
        return submitJob(tx, caller, params, ctx)
      })
    },

    async cancel(caller, params, opts) {
      ownedJob(caller, params.jobId)
      runIdempotent(db, { requestId: params.requestId, method: 'generation.cancel', params }, tx => {
        const job = ownedJob(caller, params.jobId, tx)
        if (TERMINAL_STATUSES.includes(job.status)) throw VisError.of('job_terminal', 'generation.job_terminal', {}, 'Job has already ended and cannot be cancelled')
        runner.requestCancel(tx, params.jobId)
        if (opts?.releasePlaceholders) deps.delivery.releasePlaceholders?.(tx, { jobId: params.jobId, byAgent: caller.sessionId !== null })
        return { jobId: params.jobId }
      }, now)
      schedules.delete(params.jobId)
      notify(params.jobId)
      await runner.cancelProvider(params.jobId)
      for (const [jobId, entry] of schedules) if (!entry.running) schedule(jobId, 0)
      wake()
      return readJobView(db, params.jobId)!
    },

    recheck(caller, params) {
      ownedJob(caller, params.jobId)
      runIdempotent(db, { requestId: params.requestId, method: 'generation.recheck', params }, tx => {
        deps.assertOpen?.()
        ownedJob(caller, params.jobId, tx)
        if (!runner.resumeQuery(tx, params.jobId)) throw VisError.of('invalid_params', 'generation.not_recheckable', {}, 'Only jobs with unknown outcomes and a generation service job ID can be rechecked')
        return { jobId: params.jobId }
      }, now)
      notify(params.jobId)
      schedule(params.jobId, 0)
      wake()
      return readJobView(db, params.jobId)!
    },

    regenerate(caller, params, authorize) {
      // Any job of the project: an Agent may already submit the same prompt and inputs itself, only less faithfully
      return submitIdempotent({ requestId: params.requestId, method: 'generation.regenerate', params }, (tx, ctx) => {
        const original = jobOf(params.jobId, tx)
        if (!TERMINAL_STATUSES.includes(original.status)) throw VisError.of('invalid_params', 'generation.job_running', {}, 'Wait for the job to finish or cancel it before regenerating')
        // The author is asked before paying twice for an unknown result; an Agent has nobody to answer that question for it
        if (caller.sessionId !== null && original.status === 'unknown') throw VisError.of('forbidden', 'generation.regenerate_unknown', {}, 'The last attempt may already have been generated and charged; only the author can regenerate it')
        const stored = { ...(original.params as { prompt: string; providerConfiguration?: unknown } & Record<string, unknown>) }
        let targetSlotId: string | undefined
        if (params.targetNodeId) {
          const node = tx.select().from(s.nodes).where(eq(s.nodes.id, params.targetNodeId)).get()
          if (!node || node.deletedAt !== null) throw VisError.of('invalid_params', 'generation.regenerate_node_missing', { nodeId: params.targetNodeId }, 'The regeneration target node does not exist or has been deleted')
          if (node.kind !== original.kind) throw VisError.of('invalid_params', 'generation.regenerate_kind_mismatch', { nodeId: node.id, kind: original.kind, nodeKind: node.kind }, 'The regeneration target node must match the job media kind')
          const slot = tx.select().from(s.slots).where(and(eq(s.slots.nodeId, node.id), eq(s.slots.slotKey, 'main'))).get()
          if (!slot || slot.deletedAt !== null) throw VisError.of('invalid_params', 'generation.regenerate_main_missing', { nodeId: node.id }, 'The regeneration target node has no active main slot')
          targetSlotId = slot.id
          if (typeof stored.n === 'number' && stored.n > 1) stored.n = 1
        }
        let adapter: ProviderAdapter | undefined
        try { adapter = deps.resolveProvider?.(original.provider, stored.providerConfiguration) ?? providers.get(original.provider) } catch { /* Return an explicit error below */ }
        if (!adapter) throw VisError.of('invalid_params', 'generation.provider_unavailable', { providerId: original.provider }, `Original generation service ${original.provider} is unavailable`)
        const inputs = tx.select().from(s.jobInputs).where(eq(s.jobInputs.jobId, original.id)).orderBy(s.jobInputs.ordinal).all()
        const bindings = tx.select().from(s.deliveryBindings).where(eq(s.deliveryBindings.jobId, original.id)).orderBy(s.deliveryBindings.outputIndex).all()
        const outputCount = typeof stored.n === 'number' ? stored.n : 1
        const targets: GenerationTarget[] = targetSlotId ? [{ outputIndex: 0, kind: 'slot', slotId: targetSlotId }] : bindings.filter(binding => binding.outputIndex < outputCount).map(binding => {
          if (binding.targetKind === 'slot') return { outputIndex: binding.outputIndex, kind: 'slot', slotId: binding.slotId! }
          const slot = binding.createdNodeId && tx.select({ id: s.slots.id }).from(s.slots)
            .where(and(eq(s.slots.nodeId, binding.createdNodeId), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt))).get()
          // A deleted result node, such as a placeholder removed on cancel, gets a fresh one
          if (slot) return { outputIndex: binding.outputIndex, kind: 'slot', slotId: slot.id }
          const nearNodeId = (binding.placement as { nearNodeId?: string } | null)?.nearNodeId
          return { outputIndex: binding.outputIndex, kind: 'new_node', ...(nearNodeId ? { nearNodeId } : {}) }
        })
        authorize?.(tx, targets)
        const { prompt, frameRefs, resolvedPrompt: _resolvedPrompt, providerConfiguration: _configuration, actualPrompt: _actualPrompt, revisedPrompt: _revisedPrompt, ...providerParams } = stored
        const frames = frameRefs as MethodParams<'generation.submit'>['frames']
        return submitJob(tx, caller, {
          requestId: params.requestId, kind: original.kind, provider: original.provider, model: original.model,
          operation: original.operation,
          prompt, params: providerParams, inputs: (frames ? inputs.slice(0, -(frames.last ? 2 : 1)) : inputs).map(input => input.assetVersionId ? { assetVersionId: input.assetVersionId } : { slotId: input.slotId!, revision: input.slotRevision! }), ...(frames ? { frames } : {}), targets,
        }, { ...ctx, source: { job: { ...original, params: stored }, adapter } })
      })
    },

    closeHandOver(tx, { handOverId, sessionId }) {
      const dropped = tx.select().from(s.generationJobs).where(and(
        eq(s.generationJobs.handOverId, handOverId), inArray(s.generationJobs.status, ['queued', 'running']),
        sessionId === undefined ? undefined : eq(s.generationJobs.sessionId, sessionId),
      )).all().filter(job => {
        if (runner.dropUnsent(tx, job)) return true
        // Rendering on this computer costs nothing to stop, so it stops even when it has started
        if (job.quotaDate === null) runner.requestCancel(tx, job.id)
        return job.quotaDate === null
      }).map(job => job.id)
      return () => {
        for (const jobId of dropped) if (readJobView(db, jobId)?.status === 'cancelled') {
          schedules.delete(jobId)
          runner.released(jobId)
          void runner.cancelProvider(jobId).catch(error => console.error(`[generation] job ${jobId} could not be stopped`, error))
        }
        wake()
      }
    },

    usage() {
      const date = localDate(now())
      const usage = deps.quota?.usage(now()) ?? {
        date, image: paidJobCount(db, date, 'image'), video: paidJobCount(db, date, 'video'), audio: paidJobCount(db, date, 'audio'),
        agent: { image: paidJobCount(db, date, 'image', true), video: paidJobCount(db, date, 'video', true), audio: paidJobCount(db, date, 'audio', true) },
      }
      const jobs = usage.jobs ?? db.select({ id: s.generationJobs.id }).from(s.generationJobs)
        .where(eq(s.generationJobs.quotaDate, date)).orderBy(s.generationJobs.createdAt).all().map(job => readJobView(db, job.id)!)
      return { ...usage, limits, jobs }
    },

    async get({ jobId, waitMs }) {
      const read = () => {
        const view = readJobView(db, jobId)
        const references = view && readJobReferences(db, jobId)
        return view && { ...view, ...(references ? { references } : {}) }
      }
      const view = read()
      if (!view) throw VisError.of('not_found', 'generation.job_not_found', { jobId }, `Generation job ${jobId} does not exist`)
      if (!waitMs || TERMINAL_STATUSES.includes(view.status)) return view
      await new Promise<void>(resolve => {
        const wakeUp = () => { clearTimeout(t); resolve() }
        const t = setTimeout(() => { waiters.get(jobId)?.delete(wakeUp); resolve() }, Math.min(waitMs, GENERATION_MAX_WAIT_MS))
        const set = waiters.get(jobId) ?? new Set()
        set.add(wakeUp)
        waiters.set(jobId, set)
      })
      return read()!
    },

    pump,

    start() {
      if (started) return
      started = true
      for (const id of [...runner.activeJobIds(), ...runner.terminalCleanupJobIds()]) if (!schedules.has(id)) schedule(id, 0)
      wake()
    },

    async stop() {
      started = false
      if (timer) clearTimeout(timer)
      timer = undefined
      await Promise.all(inflight)
    },
  }
}
