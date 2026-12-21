import { z } from 'zod'
import { METHODS, isMethodName, type Caller, type MethodName, type MethodResult, type MethodSpec } from './methods'
import type { CapabilitySummary } from './runtime'
import type { SpaceKind } from './common'
import { admits } from './method-scopes'
import { CanvasOp, canvas } from './canvas'
import { timeline, TimelinePatchOps, TIMELINE_PATCH_LIMITS, TIMELINE_PROPOSAL_LIMITS } from './timeline-patch'
import { AnalyzeToolParams } from './operations'
import { timelineInspect } from './timeline-inspect'
import { Id, RequestId, Revision } from './common'

// Avoid shipping a second full TimelineDoc in every tools/list.
const inspectToolParams = z.strictObject({
  ...timelineInspect.params.shape,
  doc: z.looseObject({}).describe('A candidate TimelineDoc, same shape as timeline_validate doc').optional(),
})

const agentCanvasOps = CanvasOp.options.filter(op => op.shape.op.value !== 'node.setPrompt')
const agentCanvasApply = canvas.apply.params.extend({
  ops: z.array(z.discriminatedUnion('op', [agentCanvasOps[0]!, ...agentCanvasOps.slice(1)])).min(1).max(200),
})
// Advertise the write schema even though the dry run also accepts invalid candidates for diagnosis.
const timelineValidate = timeline.validate.params.safeExtend({ ops: TimelinePatchOps.optional() })
// Keep the dedicated proposal tool compact. Agents read the timeline guide and validate the full document or ops
// shape through timeline_validate before submitting it here.
const timelinePropose = z.strictObject({
  requestId: RequestId,
  slotId: Id,
  baseRevision: Revision,
  summary: z.string().min(1).max(TIMELINE_PROPOSAL_LIMITS.summaryChars),
  doc: z.looseObject({}).describe('A candidate TimelineDoc, same shape as timeline_validate doc').optional(),
  ops: z.array(z.unknown()).min(1).max(TIMELINE_PATCH_LIMITS.opsPerPatch).describe('Timeline patch operations, same shape as timeline_validate ops').optional(),
  linkCaptions: z.boolean().optional(),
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
      : method === 'timeline.propose' ? timelinePropose : spec.params, { io: 'input', unrepresentable: 'any' }),
    result: z.toJSONSchema(spec.result, { io: 'output', unrepresentable: 'any' }),
  }
}
