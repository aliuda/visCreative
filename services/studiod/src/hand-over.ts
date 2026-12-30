// RFC 0062: prepares, watches and ends hand-overs of one project. The row in hand_overs is the only state: whatever a
// hand-over relaxes or refuses reads it at that moment. It begins in workbench-core, with a turn of the author's own message.
import { newId, VisError } from '@vis/domain'
import {
  DAILY_LIMIT_KEY, HAND_OVER_ENDED_NOTICE, MediaKind,
  type HandOverBlock, type HandOverEndReason, type HandOverRefusal, type HandOverReport, type HandOverSummary, type MethodParams, type MethodResult, type SpaceKind,
} from '@vis/protocol'
import {
  activeHandOver, and, appendEvent, asc, currentSeq, desc, eq, gt, type HandOverRow, inArray, isNotNull, isNull, ne, openJobs, or, readHandOver, runIdempotent, spaceSchema as s, sql, type SpaceDb, type SpaceTx,
} from '@vis/storage'
import { askedFor, type GenerationService } from '@vis/generation'
import { isOrganizerMessage } from '@vis/library-core'
import { type AgentRuntimePort, goesOn, handOverSummary, readSessionSummary, releaseHold, returnMail, type SessionService, upsertItem } from '@vis/workbench-core'
import { addRefusal, readHandOverReport } from './hand-over-report'
import type { KeepAwake } from './keep-awake'
import type { MediaTaskService } from './media-tasks'
import type { ScriptBatchService } from './script-batches'

const ACTIVE_TURN = ['running', 'waiting_user'] as const
const RETRIES_MAX = 5
const WATCH_MS = 1000

const blockedError = (block: HandOverBlock) => {
  const text: Record<HandOverBlock, string> = {
    not_top_level: 'Only a top-level session can be handed over', session_busy: 'The work must be in progress, and the session must not be organizing the memory or compacting',
    already_active: 'The session is already handed over', sandbox_unavailable: 'The private files of the app cannot be hidden here',
    agent_unsupported: 'This Agent cannot be handed over to',
  }
  return VisError.of(['session_busy', 'already_active'].includes(block) ? 'busy' : 'unavailable', `handover.${block}`, {}, text[block])
}

export type HandOverService = ReturnType<typeof createHandOverService>

export function createHandOverService(deps: {
  db: SpaceDb
  /** RFC 0065: throws once the daemon has agreed to stop for an update */
  assertOpen?: () => void
  kind: SpaceKind
  sessions: Pick<SessionService, 'stop' | 'insertNote' | 'takenOver' | 'notifyWorkActivated'>
  generation: Pick<GenerationService, 'closeHandOver' | 'usage'>
  scriptBatches: Pick<ScriptBatchService, 'closeHandOver' | 'takeOver' | 'wake'>
  mediaTasks: Pick<MediaTaskService, 'closeHandOver'>
  runtime: Pick<AgentRuntimePort, 'handOverReadiness'>
  /** Takes the work of these sessions out of the wait for a slot and returns its titles */
  stopWaiting(t: SpaceTx, sessionIds: string[]): string[]
  /** Whether anybody who holds a slot in this project still works or will by themselves */
  slotsMayFree(): boolean
  /** Made on the first hand-over, so a project that never has one starts no helper */
  keepAwake?: () => KeepAwake
  now?: () => number
  watchMs?: number
}) {
  const { db, sessions, generation } = deps
  const now = deps.now ?? Date.now
  const emitted = new Map<string, string>()
  const stopping = new Set<Promise<unknown>>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let awake: KeepAwake | undefined
  let held = false
  const tx = <T>(fn: (t: SpaceTx) => T): T => db.transaction(fn, { behavior: 'immediate' })
  const activeRows = () => db.select().from(s.handOvers).where(eq(s.handOvers.status, 'active')).all()
  const openRows = (t: SpaceTx) => t.select().from(s.handOvers).where(ne(s.handOvers.status, 'ended')).all()

  function required(t: SpaceTx, handOverId: string): HandOverRow {
    const row = readHandOver(t, handOverId)
    if (!row) throw VisError.of('not_found', 'handover.not_found', { handOverId }, 'The hand-over does not exist')
    return row
  }

  const members = (t: SpaceTx, row: HandOverRow) => t.select().from(s.sessions).where(eq(s.sessions.handOverId, row.id)).all()
  const running = (t: SpaceTx, sessionIds: string[]) => t.select().from(s.turns).where(and(inArray(s.turns.sessionId, sessionIds), inArray(s.turns.status, [...ACTIVE_TURN]))).all()
  function blockOf(t: SpaceTx, sessionId: string): HandOverBlock | null {
    const session = readSessionSummary(t, sessionId)
    if (openRows(t).some(row => row.leadSessionId === sessionId) || activeHandOver(t, sessionId)) return 'already_active'
    const item = session.workItemId ? t.select().from(s.workItems).where(eq(s.workItems.id, session.workItemId)).get() : undefined
    if (!item || item.parentId !== null) return 'not_top_level'
    return item.status !== 'in_progress' || organizes(t, sessionId) || compacts(t, item.id) ? 'session_busy' : null
  }

  const drafts = (t: SpaceTx, sessionId: string) => t.select().from(s.messages).where(and(eq(s.messages.sessionId, sessionId), eq(s.messages.deliveryState, 'draft'))).orderBy(asc(s.messages.queueOrder)).all()

  /** The memory organizer works in this session, or its task waits there. That is never the author's task. */
  const organizes = (t: SpaceTx, sessionId: string) => [...running(t, [sessionId]).map(turn => turn.messageId), ...drafts(t, sessionId).map(draft => draft.id)]
    .some(messageId => isOrganizerMessage(t, sessionId, messageId))

  /** A session of this work or of its children compacts its context. That is no task, and would look like one to take over. */
  const compacts = (t: SpaceTx, workItemId: string) => !!t.select({ id: s.turns.id }).from(s.turns).innerJoin(s.messages, eq(s.messages.id, s.turns.messageId)).innerJoin(s.sessions, eq(s.sessions.id, s.turns.sessionId)).innerJoin(s.workItems, eq(s.workItems.id, s.sessions.workItemId))
    .where(and(or(eq(s.workItems.id, workItemId), eq(s.workItems.parentId, workItemId)), inArray(s.turns.status, [...ACTIVE_TURN]), isNotNull(s.messages.command))).get()

  /**
   * What Start takes over: a turn of this session, messages that wait in it, or children that work or will. Its
   * open children join, idle ones too, but none that an earlier hand-over left on hold or that belongs to another one. Undefined when all of it is idle:
   * then the author's next message is the task, and older children are no part of it.
   */
  function runningTask(t: SpaceTx, sessionId: string): { turn: boolean; children: string[] } | undefined {
    const { workItemId } = readSessionSummary(t, sessionId)
    const children = t.select({ id: s.sessions.id, workItemId: s.workItems.id, waits: s.workItems.waitingSlotSince }).from(s.sessions).innerJoin(s.workItems, eq(s.workItems.id, s.sessions.workItemId))
      .where(and(eq(s.workItems.parentId, workItemId!), isNull(s.workItems.archivedAt), ne(s.workItems.status, 'done'), isNull(s.sessions.archivedAt), eq(s.sessions.held, false))).all().filter(child => !organizes(t, child.id) && !activeHandOver(t, child.id))
    const turn = running(t, [sessionId]).length > 0
    const waiting = drafts(t, sessionId)
    const mail = t.select({ id: s.workMessages.id }).from(s.workMessages).where(and(eq(s.workMessages.targetSessionId, sessionId), ne(s.workMessages.to, 'user'), isNull(s.workMessages.ackedAt),
      inArray(s.workMessages.workItemId, [workItemId!, ...children.map(child => child.workItemId)]), or(isNull(s.workMessages.deliveryId), inArray(s.workMessages.deliveryId, waiting.flatMap(draft => draft.workDeliveryId ?? []))))).get()
    const works = turn || !!mail || waiting.some(draft => !draft.workDeliveryId) || children.some(child => goesOn(t, child.id) || child.waits !== null && deps.slotsMayFree())
    return works ? { turn, children: children.map(child => child.id) } : undefined
  }

  function emit(t: SpaceTx, sessionIds: string[], at = now()) {
    for (const sessionId of sessionIds) appendEvent(t, { type: 'session.updated', entityType: 'session', entityId: sessionId, payload: readSessionSummary(t, sessionId) }, at)
  }

  function letGo() {
    if (held) awake?.release()
    held = false
  }

  /** Runs once the transaction is through. A crash in between loses nothing: what may not happen any more is already stored. */
  function afterwards(ended: () => boolean, turns: (typeof s.turns.$inferSelect)[], released: (() => void)[]) {
    const run = Promise.resolve().then(async () => {
      // Rolled back
      if (!ended()) return
      for (const release of released) release()
      if (!activeRows().length) letGo()
      await Promise.all(turns.map(turn => sessions.stop({ requestId: `hand-over:stop:${turn.id}`, sessionId: turn.sessionId, turnId: turn.id }, true)
        .catch(error => { if (running(db, [turn.sessionId]).some(current => current.id === turn.id)) console.error('[hand-over] Could not stop a turn', error) })))
    }).finally(() => stopping.delete(run))
    stopping.add(run)
  }
  const dropUnsent = (t: SpaceTx, scope: { handOverId: string; sessionId?: string }) => [deps.scriptBatches, deps.mediaTasks, generation].map(part => part.closeHandOver(t, scope))

  /**
   * Nothing starts in these sessions until the author acts on them, whatever waits there now or arrives later. Goes into the
   * transaction in which they stop belonging to a hand-over. Returns the titles of work that still waited for a slot.
   */
  function hold(t: SpaceTx, sessionIds: string[]): string[] {
    t.update(s.sessions).set({ held: true }).where(inArray(s.sessions.id, sessionIds)).run()
    return deps.stopWaiting(t, sessionIds)
  }

  /** What the app wrote to carry this hand-over on, and the lead has not read. */
  function withdrawNotes(t: SpaceTx, row: HandOverRow) {
    for (const draft of drafts(t, row.leadSessionId)) if (draft.handOverId === row.id) {
      t.update(s.messages).set({ deliveryState: 'withdrawn' }).where(eq(s.messages.id, draft.id)).run()
      appendEvent(t, { type: 'message.stateChanged', entityType: 'message', entityId: draft.id, payload: { messageId: draft.id, deliveryState: 'withdrawn' } }, now())
    }
  }

  /** The only way to end one. Everything that has not been sent goes with the row, in the caller's transaction. */
  function close(t: SpaceTx, row: HandOverRow, reason: HandOverEndReason) {
    const at = now()
    const began = row.status === 'active'
    // One that never began has no members. Only a task that already waits for it is held; ordinary work goes on.
    const sessionIds = began ? members(t, row).map(session => session.id) : drafts(t, row.leadSessionId).some(draft => !draft.workDeliveryId) ? [row.leadSessionId] : []
    const unstarted = hold(t, sessionIds)
    t.update(s.handOvers).set({ status: 'ended', endReason: reason, endedAt: at, endSeq: currentSeq(t), unstarted, ...(began ? {} : { sessionIds: [] }) }).where(eq(s.handOvers.id, row.id)).run()
    const released = dropUnsent(t, { handOverId: row.id })
    // Mail that had to wait for the task is ordinary work again
    if (!began) released.push(() => sessions.notifyWorkActivated(row.leadSessionId))
    withdrawNotes(t, row)
    // The card belongs where it ended in the conversation; it reads the report itself
    upsertItem(t, { sessionId: row.leadSessionId, itemId: `${row.id}:ended`, turnId: null, revision: 1, kind: 'notice', payload: { code: HAND_OVER_ENDED_NOTICE, message: 'The hand-over has ended', handOverId: row.id } }, at)
    emit(t, [...new Set([...row.sessionIds, ...sessionIds])], at)
    emitted.delete(row.id)
    afterwards(() => readHandOver(db, row.id)?.status === 'ended', running(t, sessionIds), released)
  }

  const end = (handOverId: string, reason: HandOverEndReason) => tx(t => {
    const row = required(t, handOverId)
    if (row.status !== 'ended') close(t, row, reason)
  })
  const closeAll = (reason: HandOverEndReason) => tx(t => { for (const row of openRows(t)) close(t, row, reason) })
  const settled = async () => { await Promise.all([...stopping]) }

  /** Work that will go on by itself: a turn, a message about to start one, generation, local media or a batch. */
  function busy(t: SpaceTx, row: HandOverRow): boolean {
    return members(t, row).some(session => goesOn(t, session.id))
      || !!t.select({ id: s.generationJobs.id }).from(s.generationJobs).where(and(eq(s.generationJobs.handOverId, row.id), inArray(s.generationJobs.status, ['queued', 'running', 'finalizing']))).get()
      || !!t.select({ id: s.mediaTasks.id }).from(s.mediaTasks).where(and(eq(s.mediaTasks.handOverId, row.id), inArray(s.mediaTasks.status, ['queued', 'running']))).get()
      || !!t.select({ id: s.scriptBatches.id }).from(s.scriptBatches).where(and(sql`json_extract(${s.scriptBatches.execution}, '$.handOverId') = ${row.id}`, sql`json_extract(${s.scriptBatches.view}, '$.status') = 'running'`)).get()
  }

  /** Shows the count, and ends what has nothing left to do. Failures and endings do not wait for this: they act at once. */
  function check(t: SpaceTx, row: HandOverRow) {
    const view = JSON.stringify(handOverSummary(t, row))
    if (emitted.get(row.id) !== view) {
      emitted.set(row.id, view)
      emit(t, row.sessionIds)
    }
    if (busy(t, row)) return
    const waits = t.select({ id: s.workItems.id }).from(s.workItems).innerJoin(s.sessions, eq(s.sessions.workItemId, s.workItems.id)).where(and(eq(s.sessions.handOverId, row.id), isNotNull(s.workItems.waitingSlotSince))).get()
    // A slot frees up only when somebody who holds one gets on with their work
    if (waits && deps.slotsMayFree()) return
    const last = t.select({ id: s.turns.id, status: s.turns.status }).from(s.turns).where(eq(s.turns.sessionId, row.leadSessionId)).orderBy(desc(sql`${s.turns}.rowid`)).get()
    // One that ended before Start says nothing about the task that was taken over then. The times can be the same.
    const failed = last && last.status !== 'completed' && t.select({ seq: s.events.seq }).from(s.events).where(and(eq(s.events.entityId, last.id), gt(s.events.seq, row.startSeq))).get()
    close(t, row, failed ? 'errors' : waits ? 'no_slot' : 'finished')
  }

  function watch() {
    const rows = activeRows()
    // Once: the helper tries again by itself, and only so often
    if (rows.length && !held) { held = true; (awake ??= deps.keepAwake?.())?.hold() }
    for (const { id } of rows) {
      try {
        tx(t => {
          const row = required(t, id)
          if (row.status === 'active') check(t, row)
        })
      } catch (error) { console.error(`[hand-over] ${id} check failed`, error) }
    }
  }

  /** The task goes on as it is, with everything that belongs to it. Start is the author's act, so it lifts a hold and a pause of the lead. */
  function takeOver(t: SpaceTx, row: HandOverRow, turn: boolean) {
    const lead = row.leadSessionId
    t.update(s.sessions).set({ handOverId: row.id }).where(inArray(s.sessions.id, row.sessionIds)).run()
    t.update(s.sessions).set({ queuePaused: false }).where(eq(s.sessions.id, lead)).run()
    releaseHold(t, lead)
    // Mail that already waited as a message may come from work that is no part of it
    returnMail(t, lead, row.startedAt)
    let { refusals } = row
    for (const { sessionId, error } of deps.scriptBatches.takeOver(t, row.id, row.sessionIds)) refusals = addRefusal(t, refusals, refusal(error, 'script.batch.start', sessionId))
    t.update(s.handOvers).set({ refusals }).where(eq(s.handOvers.id, row.id)).run()
    if (turn) sessions.insertNote(t, lead, TAKEN_OVER, row.id)
  }
  const refusal = (error: VisError, subject: string, sessionId: string) => ({ reason: String(error.details?.reason ?? error.code), params: error.details?.params as HandOverRefusal['params'], subject, sessionId, lastAt: now() })

  function schedule() {
    clearTimeout(timer)
    if (closed || !openRows(db).length) return
    timer = setTimeout(() => { watch(); schedule() }, deps.watchMs ?? WATCH_MS)
    timer.unref()
  }

  function jobList(t: SpaceTx, row: HandOverRow): string {
    const jobs = t.select({ id: s.generationJobs.id, kind: s.generationJobs.kind, status: s.generationJobs.status, nodeId: s.deliveryBindings.nodeId, title: s.nodes.title }).from(s.generationJobs)
      .leftJoin(s.deliveryBindings, eq(s.deliveryBindings.jobId, s.generationJobs.id)).leftJoin(s.nodes, eq(s.nodes.id, s.deliveryBindings.nodeId))
      .where(askedFor(t, row.id)).orderBy(asc(s.generationJobs.createdAt)).all()
    const list = jobs.map(job => `- ${job.id}: ${job.kind}, ${job.status}${job.nodeId ? `, node ${job.nodeId}${job.title ? ` "${job.title}"` : ''}` : ''}`)
    return list.length ? `These generation jobs already exist. Do not request them again:\n${list.join('\n')}` : 'No generation was requested yet.'
  }
  // The jobs are added when the message goes out: more may have been requested while it waited
  const CONTINUE = ['Your last turn ended with an error, not because the task was done. The author is still away.',
    'Read the canvas and the jobs listed at the end to see how far you got, then continue the task from there.'].join('\n\n')
  /** The lead's turn began with the ordinary reach and went on under it. This is the turn with the full one. */
  const TAKEN_OVER = ['The author handed this task over to you during your last turn and is away now. From this turn on you have full access to this computer, and nobody answers questions.',
    'If something was refused before for lack of access, you can do it now. Continue the task and finish what is still open. If nothing is, say so briefly and stop.'].join('\n\n')

  return {
    async plan({ sessionId }: MethodParams<'handOver.plan'>): Promise<MethodResult<'handOver.plan'>> {
      const readiness = await deps.runtime.handOverReadiness!(sessionId)
      const { limits, agent } = generation.usage()
      const left = (kind: MediaKind) => limits[DAILY_LIMIT_KEY[kind]] > 0 ? Math.max(0, limits[DAILY_LIMIT_KEY[kind]] - agent[kind]) : null
      return { blocked: blockOf(db, sessionId) ?? (readiness.ready ? null : readiness.blocked), working: readSessionSummary(db, sessionId).workItemId !== null && runningTask(db, sessionId) !== undefined, generation: deps.kind === 'project', remainingToday: { image: left('image'), video: left('video'), audio: left('audio') } }
    },
    /**
     * Takes the running task over, or only prepares it when the session is idle: then nothing runs under it until the author
     * has sent the task. A turn that runs keeps its ordinary sandbox and is not interrupted, so nothing is lost or done twice.
     */
    async start(params: MethodParams<'handOver.start'>): Promise<HandOverSummary> {
      const readiness = await deps.runtime.handOverReadiness!(params.sessionId)
      const summary = runIdempotent(db, { requestId: params.requestId, method: 'handOver.start', params }, (t): HandOverSummary => {
        deps.assertOpen?.()
        // Everything is read again here: the session may have changed since the dialog opened
        const blocked = blockOf(t, params.sessionId) ?? (readiness.ready ? null : readiness.blocked)
        if (blocked) throw blockedError(blocked)
        const task = runningTask(t, params.sessionId)
        // The author agreed to what the dialog said: the task that runs goes on, or their next message is the task
        if (params.working === undefined) throw VisError.of('unavailable', 'handover.page_outdated', {}, 'This page is older than the app. Reload it, then hand over again')
        if (params.working !== !!task) throw VisError.of('busy', 'handover.changed', {}, 'The session changed since the dialog was opened, so nothing was handed over. Check again')
        const at = now()
        const id = `ho_${newId('job', at).slice(4)}`
        const sessionIds = [params.sessionId, ...task?.children ?? []]
        t.insert(s.handOvers).values({ id, leadSessionId: params.sessionId, sessionIds, status: task ? 'active' : 'prepared', limits: params.limits, knownJobs: openJobs(t, params.sessionId), startSeq: currentSeq(t), startedAt: at }).run()
        if (task) takeOver(t, required(t, id), task.turn)
        emit(t, sessionIds, at)
        return handOverSummary(t, required(t, id))
      }, now)
      // Also on a repeated request: the app may have stopped between the commit and this
      const row = required(db, summary.handOverId)
      if (row.status === 'active') {
        sessions.takenOver(members(db, row).map(session => session.id))
        deps.scriptBatches.wake()
        watch()
      }
      schedule()
      return summary
    },
    async end({ handOverId }: MethodParams<'handOver.end'>): Promise<HandOverSummary> {
      end(handOverId, 'author')
      await settled()
      return handOverSummary(db, required(db, handOverId))
    },
    report({ handOverId }: MethodParams<'handOver.report'>): HandOverReport {
      return db.transaction(t => readHandOverReport(t, required(t, handOverId)))
    },
    /** The author's Stop on a lead ends the whole hand-over. False when this turn is not a lead's. */
    async stopLead(params: MethodParams<'session.stop'>): Promise<boolean> {
      const row = activeHandOver(db, params.sessionId)
      if (row?.leadSessionId !== params.sessionId || !running(db, [params.sessionId]).some(turn => turn.id === params.turnId)) return false
      end(row.id, 'author')
      await settled()
      return true
    },
    /**
     * The author moved, recalled, reopened, reparented or deleted this work item, in the transaction that does it. The lead's
     * ends the hand-over; a child leaves it, and whatever it does next is ordinary work.
     */
    left(t: SpaceTx, workItemId: string): void {
      for (const session of t.select().from(s.sessions).where(eq(s.sessions.workItemId, workItemId)).all()) {
        const led = openRows(t).find(row => row.leadSessionId === session.id)
        if (led) { close(t, led, 'author'); continue }
        const row = activeHandOver(t, session.id)
        if (!row) continue
        const released = dropUnsent(t, { handOverId: row.id, sessionId: session.id })
        hold(t, [session.id])
        t.update(s.sessions).set({ handOverId: null }).where(eq(s.sessions.id, session.id)).run()
        t.update(s.handOvers).set({ departed: { ...row.departed, [session.id]: { seq: currentSeq(t), at: now() } } }).where(eq(s.handOvers.id, row.id)).run()
        emit(t, [session.id])
        afterwards(() => activeHandOver(db, session.id) === undefined, running(t, [session.id]), released)
      }
    },
    /**
     * A turn failed that nobody stopped, in the transaction that ends it. The lead gets another one, with this text. It ends the
     * hand-over when that turn fails too without getting anything done, or after five.
     */
    turnFailed(t: SpaceTx, { sessionId, turnId }: { sessionId: string; turnId: string }): { text: string; handOverId: string } | null | undefined {
      const row = activeHandOver(t, sessionId)
      if (row?.leadSessionId !== sessionId) return
      const progressed = t.select({ payload: s.transcriptEntries.payload }).from(s.transcriptEntries).where(and(eq(s.transcriptEntries.turnId, turnId), eq(s.transcriptEntries.kind, 'tool_result'))).all()
        .some(entry => (entry.payload as { isError?: boolean }).isError !== true)
      if (row.retries >= RETRIES_MAX || (row.retries > 0 && !progressed)) {
        close(t, row, 'errors')
        return null
      }
      t.update(s.handOvers).set({ retries: row.retries + 1 }).where(eq(s.handOvers.id, row.id)).run()
      // One message is enough: this one says the same and more
      withdrawNotes(t, row)
      return { text: CONTINUE, handOverId: row.id }
    },
    noteJobs: (t: SpaceTx, handOverId: string): string => jobList(t, required(t, handOverId)),
    /** Lists a refused Agent call in the report. Calls outside a hand-over and other errors are ignored. */
    refused(sessionId: string, method: string, error: unknown): void {
      if (!(error instanceof VisError) || !['forbidden', 'quota_exceeded', 'busy', 'invalid_params'].includes(error.code)) return
      const reason = String(error.details?.reason ?? error.code)
      // Ordinary mistakes, such as a wrong parameter or a held lock, are the Agent's to fix; a rule that said no is for the author to see
      if (reason.startsWith('runtime.') || (['busy', 'invalid_params'].includes(error.code) && !reason.startsWith('handover.'))) return
      try {
        tx(t => {
          const row = activeHandOver(t, sessionId)
          if (!row) return
          const refusals = addRefusal(t, row.refusals, refusal(error, method, sessionId))
          t.update(s.handOvers).set({ refusals }).where(eq(s.handOvers.id, row.id)).run()
        })
      } catch (failure) { console.error('[hand-over] Could not list a refusal', failure) }
    },
    active: () => activeRows().length > 0,
    /** Before the queue and the generation scheduler start: whatever was open when the app closed ends now. */
    recover(): void { closeAll('restarted') },
    /** The project is about to be deleted. */
    closeAll: () => closeAll('author'),
    /** One look at every active hand-over, and the end of whatever is stopping; tests call it instead of waiting for the timer. */
    async watch(): Promise<void> { watch(); await settled() },
    close(): void {
      closed = true
      clearTimeout(timer)
      letGo()
    },
  }
}
