import { z } from 'zod'
import { METHODS, isMethodName, type Caller, type MethodName, type MethodResult, type MethodSpec } from './methods'
import type { CapabilitySummary } from './runtime'
import type { SpaceKind } from './common'
import { admits } from './method-scopes'
import { CanvasOp, canvas } from './canvas'
import { timeline, TimelinePatchOps, TIMELINE_PATCH_LIMITS, TIMELINE_PROPOSAL_LIMITS } from './timeline-patch'
import { timelineSnapshot } from './timeline-snapshots'
import { AnalyzeToolParams } from './operations'
import { timelineInspect } from './timeline-inspect'
import { TIMELINE_COMMENT_LIMITS } from './timeline-comments'
import { Id, RequestId, Revision } from './common'

// RFC 0058 2.7: only canvas_apply spells out TimelineDoc; the tools below name it, and the timeline guide for clients
// that load tools one at a time. Parsing never uses these schemas: the MCP server and the gateway check the full contract.
const timelineDocRef = z.looseObject({}).describe('A whole TimelineDoc, same shape as doc in canvas_apply op timeline.set. See the timeline guide.')

const inspectToolParams = z.strictObject({
  ...timelineInspect.params.shape,
  doc: timelineDocRef.optional(),
})

const agentCanvasOps = CanvasOp.options.filter(op => op.shape.op.value !== 'node.setPrompt')
const agentCanvasApply = canvas.apply.params.extend({
  ops: z.array(z.discriminatedUnion('op', [agentCanvasOps[0]!, ...agentCanvasOps.slice(1)])).min(1).max(200),
})
// Advertise the write schema even though the dry run also accepts invalid candidates for diagnosis. Keep the ops inline:
// with a reference instead, Agents left out required fields on their first call (RFC 0058 2.7).
const timelineValidate = timeline.validate.params.safeExtend({ ops: TimelinePatchOps.optional() })
const snapshotCreateToolParams = z.strictObject({ ...timelineSnapshot.create.params.shape, doc: timelineDocRef.optional() })
// Keep the dedicated proposal tool compact. Agents read the timeline guide and check the candidate with
// timeline_validate, which spells out the ops, before submitting it here.
const timelinePropose = z.strictObject({
  requestId: RequestId,
  slotId: Id,
  baseRevision: Revision,
  summary: z.string().min(1).max(TIMELINE_PROPOSAL_LIMITS.summaryChars),
  doc: timelineDocRef.optional(),
  ops: z.array(z.unknown()).min(1).max(TIMELINE_PATCH_LIMITS.opsPerPatch).describe('Timeline patch operations, same shape as timeline_validate ops').optional(),
  linkCaptions: z.boolean().optional(),
  commentThreadIds: z.array(Id).min(1).max(TIMELINE_COMMENT_LIMITS.cited).describe('Review comments this proposal answers').optional(),
}).superRefine((p, ctx) => { if ((p.doc === undefined) === (p.ops === undefined)) ctx.addIssue({ code: 'custom', path: ['doc'], message: 'pass exactly one of doc or ops' }) })

export function commandOf(method: MethodName): readonly string[] {
  const spec: MethodSpec = METHODS[method]
  return spec.command ?? method.split('.')
}

/** Share command aliases with the MCP catalog to prevent display names from drifting from actual tool names. */
export function toolNameOf(method: MethodName): string {
  return commandOf(method).join('_')
}

/** hostKind filters by RFC 0059 admission; omitted means no host is known, so nothing is filtered. */
export function listCapabilities(caller: Caller, hostKind?: SpaceKind): CapabilitySummary[] {
  const capabilities: CapabilitySummary[] = []
  for (const method of Object.keys(METHODS) as MethodName[]) {
    const spec: MethodSpec = METHODS[method]
    if (spec.callers.includes(caller) && (!hostKind || admits(method, hostKind))) {
      capabilities.push({ method, command: commandOf(method).join(' '), summary: spec.summary })
    }
  }
  return capabilities
}

export function describeCapability(method: string, caller: Caller, hostKind?: SpaceKind): MethodResult<'capabilities.describe'> | undefined {
  if (!isMethodName(method)) return undefined
  const spec: MethodSpec = METHODS[method]
  if (!spec.callers.includes(caller) || hostKind && !admits(method, hostKind)) return undefined
  return {
    method,
    command: commandOf(method).join(' '),
    summary: spec.summary,
    description: spec.description ?? spec.summary,
    params: z.toJSONSchema(method === 'canvas.apply' && caller === 'agent' ? agentCanvasApply
      : method === 'media.analyze' ? AnalyzeToolParams
      : method === 'timeline.inspect' ? inspectToolParams
      : method === 'timeline.validate' ? timelineValidate
      : method === 'timeline.snapshotCreate' ? snapshotCreateToolParams
      : method === 'timeline.propose' ? timelinePropose : spec.params, { io: 'input', unrepresentable: 'any' }),
    result: z.toJSONSchema(spec.result, { io: 'output', unrepresentable: 'any' }),
  }
}
