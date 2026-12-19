import { z } from 'zod'
import { METHODS, isMethodName, type Caller, type MethodName, type MethodResult, type MethodSpec } from './methods'
import type { CapabilitySummary } from './runtime'
import { CanvasOp, canvas } from './canvas'
import { timeline, TimelinePatchOps } from './timeline-patch'
import { AnalyzeToolParams } from './operations'
import { timelineInspect } from './timeline-inspect'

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

export function commandOf(method: MethodName): readonly string[] {
  const spec: MethodSpec = METHODS[method]
  return spec.command ?? method.split('.')
}

/** Share command aliases with the MCP catalog to prevent display names from drifting from actual tool names. */
export function toolNameOf(method: MethodName): string {
  return commandOf(method).join('_')
}

export function listCapabilities(caller: Caller): CapabilitySummary[] {
  const capabilities: CapabilitySummary[] = []
  for (const method of Object.keys(METHODS) as MethodName[]) {
    const spec: MethodSpec = METHODS[method]
    if (spec.callers.includes(caller)) {
      capabilities.push({ method, command: commandOf(method).join(' '), summary: spec.summary })
    }
  }
  return capabilities
}

export function describeCapability(method: string, caller: Caller): MethodResult<'capabilities.describe'> | undefined {
  if (!isMethodName(method)) return undefined
  const spec: MethodSpec = METHODS[method]
  if (!spec.callers.includes(caller)) return undefined
  return {
    method,
    command: commandOf(method).join(' '),
    summary: spec.summary,
    description: spec.description ?? spec.summary,
    params: z.toJSONSchema(method === 'canvas.apply' && caller === 'agent' ? agentCanvasApply
      : method === 'media.analyze' ? AnalyzeToolParams
      : method === 'timeline.inspect' ? inspectToolParams
      : method === 'timeline.validate' ? timelineValidate : spec.params, { io: 'input', unrepresentable: 'any' }),
    result: z.toJSONSchema(spec.result, { io: 'output', unrepresentable: 'any' }),
  }
}
