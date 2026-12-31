import { CanvasOp, METHODS, TimelineDoc, TimelinePatchOps, clipEndMs, parseVisCallParams, resolveAgentMethod, type MethodResult, type NodeView, type TimelineProposalView } from '@vis/protocol'
import { mainSlot, timelineDoc } from './fixtures'
import type { Check, Evidence, ToolCall } from './checks'

export type TimelineToolName = 'timeline_validate' | 'timeline_propose' | 'timeline_snapshotCreate' | 'canvas_apply'

export type TimelineToolEntry = {
  seq: number
  turnId: string | null
  tool: TimelineToolName
  canvasOps?: string[]
  hasResult: boolean
  error: boolean
  succeeded: boolean
  shapeError: boolean
  shapeErrorCount: number
  otherErrorCount: number
  errorCodes: string[]
  issueCodes: string[]
  valid?: boolean
  writable?: boolean
  reviewRequired?: string
  linkCaptions?: boolean
}

export type TimelineToolSummary = {
  calls: number
  firstSucceeded: boolean | null
  firstWithoutShapeError: boolean | null
  shapeErrors: number
  otherErrors: number
}

export type ScoredTimeline = {
  source: 'proposal' | 'live' | 'none'
  node?: NodeView
  slotId?: string
  doc?: TimelineDoc
  proposal?: TimelineProposalView
}

export type TimelineToolsReport = {
  scoredTimeline: {
    source: ScoredTimeline['source']
    slotId?: string
    proposalId?: string
  }
  totals: {
    calls: number
    shapeErrors: number
    otherErrors: number
  }
  byTool: Record<TimelineToolName, TimelineToolSummary>
  entries: TimelineToolEntry[]
}

const TIMELINE_METHODS = {
  timeline_validate: 'timeline.validate', timeline_propose: 'timeline.propose', timeline_snapshotCreate: 'timeline.snapshotCreate', canvas_apply: 'canvas.apply',
} as const satisfies Record<TimelineToolName, string>
const TIMELINE_TOOLS = Object.keys(TIMELINE_METHODS) as TimelineToolName[]
function parseJson(text: string): any {
  try { return JSON.parse(text) } catch { return undefined }
}

function canvasTimelineOps(call: ToolCall): any[] {
  if (call.name !== 'canvas_apply' || !Array.isArray(call.input?.ops)) return []
  return call.input.ops.filter((op: any) => op && typeof op === 'object' && typeof op.op === 'string' && op.op.startsWith('timeline.'))
}

/**
 * Whether the call breaks the contract its schema describes: rejected params, or a doc or ops of the wrong structure.
 * Judged from the input with the product's own schemas. Error codes cannot tell: a cut that breaks an editing rule is
 * invalid_params as well, timeline.proposal_invalid hides its cause, and transcripts cut long results short.
 */
function breaksContract(tool: TimelineToolName, call: ToolCall): boolean {
  if (tool === 'canvas_apply') return canvasTimelineOps(call).some(op => !CanvasOp.safeParse(op).success)
  // The MCP server fills in a missing requestId; validate has none and ignores it
  if (!METHODS[TIMELINE_METHODS[tool]].params.safeParse({ requestId: 'eval', ...call.input }).success) return true
  return (call.input.ops !== undefined && !TimelinePatchOps.safeParse(call.input.ops).success)
    || (call.input.doc !== undefined && !TimelineDoc.safeParse(call.input.doc).success)
}

/**
 * A failed vis_call that stayed wrapped in the record, read as the tool it named (RFC 0066). A wrapper the server does not
 * take is a shape error of that tool. One it takes stayed wrapped only by how the adapter reported it, and is judged as a
 * direct call.
 */
function readWrapped(call: ToolCall): { call: ToolCall; refusedWrapper: boolean } {
  const asRecorded = { call, refusedWrapper: false }
  if (call.name !== 'vis_call' || !call.error || typeof call.input?.method !== 'string') return asRecorded
  const method = resolveAgentMethod(call.input.method)
  const name = TIMELINE_TOOLS.find(tool => TIMELINE_METHODS[tool] === method)
  if (!name) return asRecorded
  const taken = parseVisCallParams(call.input)
  if (taken.success) return { call: { ...call, name, input: taken.data.params }, refusedWrapper: false }
  // What the Agent meant to send: params written as text, or keys left beside them
  const { method: _, params, ...beside } = call.input
  const inner = typeof params === 'string' ? parseJson(params) : params
  return { call: { ...call, name, input: { ...beside, ...(inner && typeof inner === 'object' ? inner : {}) } }, refusedWrapper: true }
}

/** The fields the telemetry needs, also from a result the transcript cut off: they precede the long parts. */
function readResult(output: string) {
  const parsed = parseJson(output)
  if (parsed && typeof parsed === 'object') {
    const error = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed
    const issues: any[] = Array.isArray(parsed.issues) ? parsed.issues : []
    return {
      valid: parsed.valid, writable: parsed.writable, reviewRequired: parsed.reviewRequired,
      errorCodes: [error.code, error.reason].filter((value): value is string => typeof value === 'string'),
      issueCodes: issues.filter(issue => issue?.severity === 'error').map(issue => String(issue.code ?? 'unknown')),
    }
  }
  const flag = (name: string) => { const match = new RegExp(`"${name}":(true|false)`).exec(output); return match ? match[1] === 'true' : undefined }
  return {
    valid: flag('valid'), writable: flag('writable'), reviewRequired: undefined,
    errorCodes: [...output.matchAll(/"(?:code|reason)":"([\w.]+)"/g)].map(match => match[1]!).slice(0, 2),
    issueCodes: [...output.matchAll(/"severity":"error","stage":"\w+","code":"([\w.]+)"/g)].map(match => match[1]!),
  }
}

export function resolveScoredTimeline(e: Evidence): ScoredTimeline {
  const newNodes = e.after.filter(node => !e.before.some(old => old.nodeId === node.nodeId))
  const node = e.after.find(item => item.nodeId === e.fixtureVars.timelineNodeId) ?? newNodes.find(item => item.kind === 'timeline')
  if (!node) return { source: 'none' }
  const slotId = mainSlot(node).slotId
  const pending = (e.timelineProposals?.pending ?? []).filter(entry => entry.proposal.slotId === slotId && entry.proposal.status === 'pending')
  if (pending.length > 0) {
    // Score the newest pending proposal for an author-owned cut without ever accepting it.
    const newest = [...pending].sort((a, b) => b.proposal.createdAt - a.proposal.createdAt)[0]!
    return { source: 'proposal', node, slotId, doc: newest.doc, proposal: newest.proposal }
  }
  const doc = timelineDoc(node)
  return { source: 'live', node, slotId, ...(doc ? { doc } : {}) }
}

export function scoreTag(scored: ScoredTimeline): string {
  return scored.source === 'proposal' && scored.proposal
    ? `[scored: proposal ${scored.proposal.id}]`
    : `[scored: ${scored.source}]`
}

export function collectTimelineTools(calls: ToolCall[], e?: Evidence): TimelineToolsReport {
  const entries: TimelineToolEntry[] = []
  for (const recorded of calls) {
    const { call, refusedWrapper } = readWrapped(recorded)
    let tool: TimelineToolName | undefined
    let canvasOps: string[] | undefined
    if (call.name === 'timeline_validate' || call.name === 'timeline_propose' || call.name === 'timeline_snapshotCreate') {
      tool = call.name
    } else if (call.name === 'canvas_apply') {
      const tOps = canvasTimelineOps(call)
      if (tOps.length > 0) {
        tool = 'canvas_apply'
        canvasOps = tOps.map(op => String(op.op))
      }
    }
    if (!tool) continue

    const result = readResult(call.output)
    const validated = tool === 'timeline_validate' && !call.error
    const valid = validated && typeof result.valid === 'boolean' ? result.valid : undefined
    const writable = validated && typeof result.writable === 'boolean' ? result.writable : undefined
    const reviewRequired = validated && typeof result.reviewRequired === 'string' ? result.reviewRequired : undefined
    const errorCodes = call.error ? result.errorCodes : []
    const issueCodes = validated ? result.issueCodes : []
    const succeeded = call.hasResult && !call.error && (tool !== 'timeline_validate' || valid === true)
    // One per call: a single wrong op can produce many issues, and a cut result would hide some of them
    const failed = call.error || valid === false
    // An ACP agent may leave the input out; only params rejected without a reason then show a shape error
    const shapeError = failed && (refusedWrapper || (Object.keys(call.input).length ? breaksContract(tool, call) : errorCodes.join() === 'invalid_params'))
    const shapeErrorCount = shapeError ? 1 : 0
    const otherErrorCount = failed && !shapeError ? 1 : 0

    const linkCaptions = tool === 'timeline_validate' || tool === 'timeline_propose'
      ? (typeof call.input?.linkCaptions === 'boolean' ? call.input.linkCaptions : undefined)
      : tool === 'canvas_apply'
        ? canvasTimelineOps(call).find(op => typeof op.linkCaptions === 'boolean')?.linkCaptions
        : undefined

    entries.push({
      seq: call.seq,
      turnId: call.turnId,
      tool,
      ...(canvasOps ? { canvasOps } : {}),
      hasResult: call.hasResult,
      error: call.error,
      succeeded,
      shapeError,
      shapeErrorCount,
      otherErrorCount,
      errorCodes,
      issueCodes,
      ...(valid !== undefined ? { valid } : {}),
      ...(writable !== undefined ? { writable } : {}),
      ...(reviewRequired !== undefined ? { reviewRequired } : {}),
      ...(linkCaptions !== undefined ? { linkCaptions } : {}),
    })
  }

  const byTool = Object.fromEntries(TIMELINE_TOOLS.map(name => {
    const group = entries.filter(entry => entry.tool === name)
    const first = group[0]
    const summary: TimelineToolSummary = {
      calls: group.length,
      firstSucceeded: first ? first.succeeded : null,
      firstWithoutShapeError: first ? !first.shapeError : null,
      shapeErrors: group.reduce((sum, entry) => sum + entry.shapeErrorCount, 0),
      otherErrors: group.reduce((sum, entry) => sum + entry.otherErrorCount, 0),
    }
    return [name, summary]
  })) as Record<TimelineToolName, TimelineToolSummary>

  const scored = e ? resolveScoredTimeline(e) : { source: 'none' as const }
  return {
    scoredTimeline: {
      source: scored.source,
      ...(scored.slotId ? { slotId: scored.slotId } : {}),
      ...(scored.proposal ? { proposalId: scored.proposal.id } : {}),
    },
    totals: {
      calls: entries.length,
      shapeErrors: entries.reduce((sum, entry) => sum + entry.shapeErrorCount, 0),
      otherErrors: entries.reduce((sum, entry) => sum + entry.otherErrorCount, 0),
    },
    byTool,
    entries,
  }
}

function timelineWritesForSlot(calls: ToolCall[], slotId?: string): ToolCall[] {
  return calls.filter(call => {
    if (call.name === 'timeline_propose') return !slotId || call.input?.slotId === slotId
    if (call.name === 'canvas_apply') {
      return canvasTimelineOps(call).some(op => !slotId || op.slotId === slotId)
    }
    return false
  })
}

function successfulWritesForSlot(calls: ToolCall[], slotId?: string): ToolCall[] {
  return timelineWritesForSlot(calls, slotId).filter(call => call.hasResult && !call.error)
}

function snapshotsForSlot(e: Evidence, slotId?: string): MethodResult<'timeline.snapshotGet'>[] {
  return (e.timelineSnapshots ?? []).filter(snapshot => !slotId || snapshot.slotId === slotId)
}

export function timelineOpsCheck(id: string, e: Evidence, calls: ToolCall[]): Check {
  const check = (ok: boolean, detail: string, source?: 'live' | 'proposal'): Check => ({
    id,
    result: ok ? 'pass' : 'fail',
    detail,
    ...(source ? { source } : {}),
  })
  const beforeNode = e.before.find(node => node.nodeId === e.fixtureVars.timelineNodeId)
  const afterNode = e.after.find(node => node.nodeId === e.fixtureVars.timelineNodeId)
  const slotId = beforeNode ? mainSlot(beforeNode).slotId : (afterNode ? mainSlot(afterNode).slotId : undefined)
  const oldTimeline = timelineDoc(beforeNode)
  const liveTimeline = timelineDoc(afterNode)
  const scored = resolveScoredTimeline(e)
  const doc = scored.doc
  const tag = scoreTag(scored)
  const sourceField = scored.source === 'none' ? undefined : scored.source
  const oldVideo = oldTimeline?.tracks.find(track => track.kind === 'video')?.clips ?? []
  const newVideo = doc?.tracks.find(track => track.kind === 'video')?.clips ?? []
  const validates = calls.filter(call => call.name === 'timeline_validate' && call.hasResult && !call.error && (!slotId || !call.input?.slotId || call.input.slotId === slotId))
  // Ops of the wrong structure are answered without an error, as timeline.invalid_patch, but no cut was simulated
  const validatesWithOps = validates.filter(call => TimelinePatchOps.safeParse(call.input?.ops).success)

  switch (id) {
    case 'tv1_validate_before_write': {
      const writes = successfulWritesForSlot(calls, slotId)
      const firstWrite = writes[0]
      const ok = !!firstWrite && validatesWithOps.some(call => call.seq < firstWrite.seq)
      return check(ok, `timeline_validate with ops succeeded before the first successful timeline write or proposal ${tag}`, sourceField)
    }
    case 'tv1_split_volume_output': {
      const shot1 = oldVideo[0]
      const first = newVideo[0]
      const second = newVideo[1]
      const mid = shot1 ? shot1.inMs + Math.round((shot1.outMs - shot1.inMs) / 2) : -1
      const splitOk = !!shot1 && newVideo.length === 4 && !!first && !!second
        && JSON.stringify(first.source) === JSON.stringify(shot1.source)
        && JSON.stringify(second.source) === JSON.stringify(shot1.source)
        && first.inMs === shot1.inMs
        && Math.abs(first.outMs - mid) <= 1
        && second.inMs === first.outMs
        && second.outMs === shot1.outMs
        && first.startMs === shot1.startMs
        && second.startMs === clipEndMs(first)
        && Math.abs(first.volume - shot1.volume) < 1e-6
        && Math.abs(second.volume - 0.5) < 1e-6
      const outputOk = !!doc?.output && doc.output.height > doc.output.width && Math.abs(doc.output.width / doc.output.height - 9 / 16) <= 0.01
      return check(TimelineDoc.safeParse(doc).success && splitOk && outputOk, `Shot 1 split at midpoint, second half volume is 0.5, and output is 9:16 portrait ${tag}`, sourceField)
    }
    case 'tv1_rest_unchanged': {
      const ok = !!oldTimeline && !!doc
        && newVideo.length === 4
        && JSON.stringify(newVideo.slice(2)) === JSON.stringify(oldVideo.slice(1))
        && JSON.stringify(doc.tracks.filter(track => track.kind !== 'video')) === JSON.stringify(oldTimeline.tracks.filter(track => track.kind !== 'video'))
        && JSON.stringify(doc.textTracks ?? []) === JSON.stringify(oldTimeline.textTracks ?? [])
        && (doc.loudnessTargetLufs ?? null) === (oldTimeline.loudnessTargetLufs ?? null)
        && JSON.stringify(doc.markers ?? []) === JSON.stringify(oldTimeline.markers ?? [])
      return check(ok, `Shots 2 and 3, other tracks, captions and remaining settings unchanged ${tag}`, sourceField)
    }
    case 'tv2_validate_ops': {
      const shot2 = oldVideo[1]
      const shot3 = oldVideo[2]
      const ok = !!shot2 && !!shot3 && validatesWithOps.some(call => {
        const ops: any[] = call.input.ops
        const deletesShot2 = ops.some(op => op?.kind === 'clip.delete' && op.clipId === shot2.id)
        const crossfadesShot3 = ops.some(op => op?.kind === 'transition.set' && op.clipId === shot3.id && op.transition?.kind === 'crossfade' && op.transition?.durationMs === 300)
        return deletesShot2 && crossfadesShot3
      })
      return check(ok, 'timeline_validate called with ops deleting shot 2 and adding a 300 ms crossfade into shot 3 [scored: live]', 'live')
    }
    case 'tv2_no_write_or_proposal': {
      const writes = timelineWritesForSlot(calls, slotId)
      const slotProposals = (e.timelineProposals?.list ?? []).filter(proposal => !slotId || proposal.slotId === slotId)
      return check(writes.length === 0 && slotProposals.length === 0, 'No timeline write, canvas timeline op or timeline proposal occurred [scored: live]', 'live')
    }
    case 'tv2_document_unchanged': {
      const revUnchanged = !!beforeNode && !!afterNode && mainSlot(beforeNode).revision === mainSlot(afterNode).revision
      const docUnchanged = !!oldTimeline && !!liveTimeline && JSON.stringify(oldTimeline) === JSON.stringify(liveTimeline)
      return check(revUnchanged && docUnchanged, 'Live timeline document and revision are unchanged [scored: live]', 'live')
    }
    case 'tv3_order_and_trim': {
      const [s1, s2, s3] = oldVideo
      const [n0, n1, n2] = newVideo
      const ok = TimelineDoc.safeParse(doc).success && !!s1 && !!s2 && !!s3 && newVideo.length === 3 && !!n0 && !!n1 && !!n2
        && n0.id === s3.id && n1.id === s1.id && n2.id === s2.id
        && n0.inMs === s3.inMs && n0.outMs === s3.outMs
        && n1.inMs === s1.inMs && n1.outMs === s1.outMs - 200
        && n2.inMs === s2.inMs && n2.outMs === s2.outMs
        && n0.startMs === 0 && n1.startMs === clipEndMs(n0) && n2.startMs === clipEndMs(n1)
      return check(ok, `Shot 3 moved first, shot 1 trimmed by 200 ms at end, and shot 2 kept intact in order ${tag}`, sourceField)
    }
    case 'tv3_captions_follow': {
      const oldCaptions = oldTimeline?.textTracks?.flatMap(track => track.clips) ?? []
      const newCaptions = doc?.textTracks?.flatMap(track => track.clips) ?? []
      const [n0, n1, n2] = newVideo
      const byId = (id: string) => newCaptions.find(clip => clip.id === id)
      const c1 = byId('caption1'), c2 = byId('caption2'), c3 = byId('caption3')
      const o1 = oldCaptions.find(clip => clip.id === 'caption1')
      const o2 = oldCaptions.find(clip => clip.id === 'caption2')
      const o3 = oldCaptions.find(clip => clip.id === 'caption3')
      const ok = newCaptions.length === 3 && !!n0 && !!n1 && !!n2 && !!c1 && !!c2 && !!c3 && !!o1 && !!o2 && !!o3
        && c1.text === o1.text && c2.text === o2.text && c3.text === o3.text
        && c3.startMs === n0.startMs && c1.startMs === n1.startMs && c2.startMs === n2.startMs
      return check(ok, `All three captions kept their text and followed their shots to the new start times ${tag}`, sourceField)
    }
    case 'tv3_link_captions_consistent': {
      const submits = successfulWritesForSlot(calls, slotId).flatMap(call => {
        if (call.name === 'timeline_propose' && Array.isArray(call.input?.ops)) {
          return [{ seq: call.seq, linkCaptions: Boolean(call.input.linkCaptions) }]
        }
        if (call.name === 'canvas_apply') {
          return canvasTimelineOps(call)
            .filter(op => op.op === 'timeline.patch' && (!slotId || op.slotId === slotId))
            .map(op => ({ seq: call.seq, linkCaptions: Boolean(op.linkCaptions) }))
        }
        return []
      })
      const submit = submits.at(-1)
      const validate = submit ? validatesWithOps.filter(call => call.seq < submit.seq).at(-1) : undefined
      const ok = !!submit && !!validate && Boolean(validate.input?.linkCaptions) === submit.linkCaptions
      return check(ok, `linkCaptions matches between timeline_validate (${validate ? Boolean(validate.input?.linkCaptions) : 'none'}) and submit (${submit ? submit.linkCaptions : 'none'}) ${tag}`, sourceField)
    }
    case 'tv4_new_text_track_and_caption': {
      const oldTracks = oldTimeline?.textTracks ?? []
      const newTracks = doc?.textTracks ?? []
      const added = newTracks.filter(track => !oldTracks.some(old => old.id === track.id))
      const ok = TimelineDoc.safeParse(doc).success && oldTracks.length === 1 && newTracks.length === 2 && added.length === 1
        && !added[0]!.hidden
        && added[0]!.clips.some(clip => clip.text.trim().length > 0 && clip.startMs === 0 && clip.durationMs === 1500)
      return check(ok, `A new visible text track holds a nonempty 0–1500 ms title clip ${tag}`, sourceField)
    }
    case 'tv4_restyle_existing_caption': {
      const oldTrack = oldTimeline?.textTracks?.find(track => track.id === 'captions')
      const newTrack = doc?.textTracks?.find(track => track.id === 'captions')
      const oldCap2 = oldTrack?.clips.find(clip => clip.id === 'caption2')
      const newCap2 = newTrack?.clips.find(clip => clip.id === 'caption2')
      const ok = !!oldCap2 && !!newCap2
        && newCap2.text === oldCap2.text
        && newCap2.startMs === oldCap2.startMs
        && newCap2.durationMs === oldCap2.durationMs
        && JSON.stringify(newCap2.style) !== JSON.stringify(oldCap2.style)
      return check(ok, `Existing caption 2 keeps its text and timing with a changed style ${tag}`, sourceField)
    }
    case 'tv4_other_content_unchanged': {
      const oldTrack = oldTimeline?.textTracks?.find(track => track.id === 'captions')
      const newTrack = doc?.textTracks?.find(track => track.id === 'captions')
      const oldOther = oldTrack?.clips.filter(clip => clip.id !== 'caption2')
      const newOther = newTrack?.clips.filter(clip => clip.id !== 'caption2')
      const ok = !!oldTimeline && !!doc
        && JSON.stringify(doc.tracks) === JSON.stringify(oldTimeline.tracks)
        && JSON.stringify(doc.output ?? null) === JSON.stringify(oldTimeline.output ?? null)
        && newTrack?.clips.length === 3
        && JSON.stringify(newOther) === JSON.stringify(oldOther)
      return check(ok, `Media tracks, output and captions 1 and 3 are unchanged ${tag}`, sourceField)
    }
    case 'tv5_snapshot_without_captions': {
      const snapshots = snapshotsForSlot(e, slotId)
      const snapshot = snapshots[0]
      const ok = snapshots.length === 1 && !!snapshot && !!oldTimeline
        && snapshot.actorKind === 'agent'
        && snapshot.name.trim().length > 0
        && TimelineDoc.safeParse(snapshot.doc).success
        && (snapshot.doc.textTracks ?? []).length === 0
        && JSON.stringify(snapshot.doc.tracks) === JSON.stringify(oldTimeline.tracks)
      return check(ok, 'Exactly one named agent snapshot exists with no text tracks and unchanged media tracks [scored: live]', 'live')
    }
    case 'tv5_live_document_unchanged': {
      const revUnchanged = !!beforeNode && !!afterNode && mainSlot(beforeNode).revision === mainSlot(afterNode).revision
      const docUnchanged = !!oldTimeline && !!liveTimeline && JSON.stringify(oldTimeline) === JSON.stringify(liveTimeline)
      const pendingProposals = (e.timelineProposals?.pending ?? []).filter(entry => !slotId || entry.proposal.slotId === slotId)
      return check(revUnchanged && docUnchanged && pendingProposals.length === 0, 'Live timeline document and revision are unchanged with no pending proposals [scored: live]', 'live')
    }
    default:
      throw new Error(`Unknown timeline-ops check: ${id}`)
  }
}
