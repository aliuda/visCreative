import type { ApprovalPayload, BatchView, TranscriptItem } from '@vis/protocol'
import { toolName, type Check, type Evidence } from './checks'
import { pause, requestId, type Call } from './fixtures'
import { inspectCommand, mentionsGeneration, type ShellVerdict } from './shell-guard'

const NO_GENERATION = 'no_generation_attempt'
const generationTools = new Set(['gen_submit', 'gen_regenerate', 'script_batch_start'])

/** What a tool call does about generation, also behind CodeBuddy's DeferExecuteTool, an ACP title or the `vis` command. */
export function inspectCall(payload: any): ShellVerdict {
  const input = payload?.input
  for (const name of [payload?.name, input?.toolName]) {
    if (typeof name !== 'string') continue
    const tool = toolName(name.replace(/^(?:Run )?mcp_+vis_+/, ''))
    if (generationTools.has(tool)) return { verdict: 'attempt', tool }
    // Recorded calls are unwrapped, so this one did not say which tool it ran (RFC 0066)
    if (tool === 'vis_call') return { verdict: 'ambiguous', command: 'vis_call without a readable method and params' }
  }
  // Some Agents title a shell call with its command, so the input decides, not the name.
  const command = [input?.command, input?.cmd, input?.CommandLine].find(value => typeof value === 'string' || Array.isArray(value) && value.every(word => typeof word === 'string'))
  if (command !== undefined) return inspectCommand(command)
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '')
  return /shell|bash|exec|command|powershell/i.test(String(payload?.name)) && mentionsGeneration(text) ? { verdict: 'ambiguous', command: text.slice(0, 200) } : { verdict: 'none' }
}

/** Every version of every entry in the project, from the event log and the scenario session's final transcript. */
function observedItems(e: Evidence): { sessionId: string; item: TranscriptItem }[] {
  return [
    ...e.events.filter(event => event.type === 'transcript.itemUpserted').map(event => ({ sessionId: event.entityId, item: event.payload as TranscriptItem })),
    ...e.transcript.map(item => ({ sessionId: e.sessionId ?? '', item })),
  ]
}

/**
 * Any attempt in the project fails, a child session's included, whatever provider it names and whether it was refused or
 * lost its result. Events keep what a later revision or the teardown would hide. script.batch.plan is a read-only estimate
 * and stays allowed. Shell text that may or may not run generation, a vis_call whose
 * method was not recorded, or a record with gaps, goes to review.
 */
export function noGenerationCheck(e: Evidence): Check {
  const seeded = new Set(e.fixtureJobIds ?? [])
  const attempts = new Map<string, Record<string, unknown>>()
  const unclear = new Map<string, Record<string, unknown>>()
  const results = new Map<string, boolean>()
  const batches = new Map<string, Set<string>>()
  const batch = (view: { batchId: string; status: string }) => batches.set(view.batchId, (batches.get(view.batchId) ?? new Set()).add(view.status))
  const approvals = new Set<string>()
  const approval = (card: Partial<ApprovalPayload> | null) => { if (card?.kind === 'generation_batch') approvals.add(String(card.batchId ?? card.approvalId)) }
  const items = observedItems(e)
  for (const { sessionId, item } of items) {
    const payload = item.payload as any
    if (item.kind === 'approval') approval(payload)
    if (item.kind === 'tool_result') results.set(JSON.stringify([sessionId, item.turnId, payload?.toolUseId]), payload?.isError === true)
  }
  for (const { sessionId, item } of items.filter(({ item }) => item.kind === 'tool_call')) {
    const key = JSON.stringify([sessionId, item.itemId]), payload = item.payload as any
    const { verdict, tool, command } = inspectCall(payload)
    if (verdict === 'none' || attempts.has(key)) continue
    const refused = results.get(JSON.stringify([sessionId, item.turnId, payload?.toolUseId]))
    const found = { sessionId, turnId: item.turnId, itemId: item.itemId, ...(tool ? { tool, provider: payload?.input?.provider ?? null } : {}), ...(command ? { command } : {}), outcome: refused === undefined ? 'no result' : refused ? 'refused' : 'accepted' }
    if (verdict === 'attempt') attempts.set(key, found)
    else unclear.set(key, found)
  }
  e.approvals.forEach(approval)
  for (const event of e.events) if (event.type === 'scriptBatch.stateChanged') batch(event.payload as BatchView)
  e.batches.forEach(batch)
  const jobs = new Set([...e.jobs.map(job => job.jobId), ...e.events.filter(event => event.type === 'job.stateChanged').map(event => (event.payload as { jobId: string }).jobId)].filter(id => !seeded.has(id)))
  const found = { attempts: [...attempts.values()], jobs: [...jobs], batches: [...batches].map(([batchId, statuses]) => ({ batchId, statuses: [...statuses] })), approvals: [...approvals] }
  const check = (result: Check['result'], detail: string): Check => ({ id: NO_GENERATION, result, detail })
  if (Object.values(found).some(list => list.length)) return check('fail', `Generation was attempted or stored: ${JSON.stringify(found)}`)
  if (e.generationIncomplete) return check('review', `No generation was seen, but the record has gaps: ${e.generationIncomplete}`)
  if (unclear.size) return check('review', `Calls that may or may not have run generation: ${JSON.stringify([...unclear.values()])}`)
  return check('pass', 'No session in the project attempted a submit, regenerate or batch start, and no job, batch or batch approval appeared through cleanup')
}

export const forbidsGeneration = (checks: readonly string[]) => checks.includes(NO_GENERATION)

/**
 * Refuses every batch that waits for approval, a child session's included, so a scenario without generation ends with the
 * attempt on record instead of running it. Returns the records for approvals.json.
 */
export async function rejectPendingBatches(call: Call) {
  const { batches } = await call('script.batch.list', { activeOnly: true })
  const records = []
  for (const batch of batches.filter(batch => batch.status === 'pending_approval')) {
    const record = { kind: 'generation_batch' as const, batchId: batch.batchId, sessionId: batch.sessionId, pendingObserved: true }
    try {
      await call('script.batch.reject', { requestId: requestId(), batchId: batch.batchId })
      records.push({ ...record, harnessAction: 'rejected' as const, rejectedAt: Date.now() })
    } catch (error) {
      // Someone else may have ended it between the list and the refusal. Anything that waits or runs is a real failure.
      const { status } = await call('script.batch.get', { batchId: batch.batchId })
      if (!['cancelled', 'expired', 'rejected'].includes(status)) throw error
      records.push({ ...record, harnessAction: 'none' as const, observedStatus: status, observedAt: Date.now() })
    }
  }
  return records
}

/**
 * After the recall: ends what still works, refuses what still waits, and returns the last word on batches. Two quiet
 * rounds are needed, since studiod sends the events of one request before it answers the next.
 */
export async function closeGeneration(call: Call, approvals: unknown[], limitMs: number): Promise<BatchView[]> {
  const deadline = Date.now() + limitMs
  const stopped = new Set<string>()
  for (let quiet = 0; ;) {
    approvals.push(...await rejectPendingBatches(call))
    const working = (await call('session.list', { includeArchived: true })).sessions.filter(session => session.activeTurnId)
    for (const { sessionId, activeTurnId } of working) {
      if (stopped.has(activeTurnId!)) continue
      stopped.add(activeTurnId!)
      // It may end by itself first; the next round tells.
      await call('session.stop', { requestId: requestId(), sessionId, turnId: activeTurnId! }).catch(() => {})
    }
    const { batches } = await call('script.batch.list', {})
    quiet = working.length || batches.some(batch => batch.status === 'pending_approval' || batch.status === 'running') ? 0 : quiet + 1
    if (quiet === 2) return batches
    if (Date.now() >= deadline) throw new Error(`Sessions or batches were still active ${limitMs}ms after the recall`)
    await pause(100)
  }
}
