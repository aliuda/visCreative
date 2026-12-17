import { describe, expect, it } from 'vitest'
import { CanvasOp } from './canvas'
import { describeCapability, listCapabilities } from './capabilities'
import { McpCanvasOp, MCP_REFUSED_CANVAS_OPS } from './cloud-mcp'
import { METHODS } from './methods'
import { TIMELINE_PATCH_LIMITS, TimelinePatchOp } from './timeline-patch'

// 0024f contract: timeline.patch ops and the timeline.validate dry run
describe('timeline.patch contract', () => {
  const op = (ops: unknown[], extra: object = {}) => CanvasOp.safeParse({ op: 'timeline.patch', slotId: 's', expectedRevision: 3, ops, ...extra })

  it('is a canvas.apply op that needs expectedRevision and 1 to 100 strict ops', () => {
    expect(op([{ kind: 'clip.delete', clipId: 'c' }]).success).toBe(true)
    expect(op([{ kind: 'clip.delete', clipId: 'c' }], { linkCaptions: true }).success).toBe(true)
    expect(CanvasOp.safeParse({ op: 'timeline.patch', slotId: 's', ops: [{ kind: 'clip.delete', clipId: 'c' }] }).success).toBe(false)
    expect(op([]).success).toBe(false)
    expect(op(Array.from({ length: TIMELINE_PATCH_LIMITS.opsPerPatch + 1 }, () => ({ kind: 'clip.delete', clipId: 'c' }))).success).toBe(false)
    expect(op([{ kind: 'clip.delete', clipId: 'c', extra: 1 }]).success).toBe(false)
    expect(op([{ kind: 'clip.remove', clipId: 'c' }]).success).toBe(false)
  })

  it('reuses the document field rules for op values', () => {
    const parse = (value: unknown) => TimelinePatchOp.safeParse(value).success
    expect(parse({ kind: 'clip.insert', source: { nodeId: 'n' } })).toBe(true)
    expect(parse({ kind: 'clip.insert', source: { nodeId: 'n', assetVersionId: 'v' }, volume: 2.5 })).toBe(false)
    expect(parse({ kind: 'clip.update', clipId: 'c', fields: { speed: 1.234 } })).toBe(false)
    expect(parse({ kind: 'clip.update', clipId: 'c', fields: { speed: null, crop: null } })).toBe(true)
    expect(parse({ kind: 'transition.set', clipId: 'c', transition: { kind: 'crossfade', durationMs: 100 } })).toBe(false)
    expect(parse({ kind: 'transition.set', clipId: 'c', transition: null })).toBe(true)
    expect(parse({ kind: 'track.add', trackKind: 'audio', ducking: { enabled: true, amountDb: 40 } })).toBe(false)
    expect(parse({ kind: 'text.add', startMs: 0, durationMs: 100, text: 'x' })).toBe(false)
    expect(parse({ kind: 'text.add', startMs: 0, durationMs: 300, text: 'a\u0001' })).toBe(false)
    expect(parse({ kind: 'output.set', output: { width: 721, height: 1280, fps: 30 } })).toBe(false)
    expect(parse({ kind: 'output.set', loudnessTargetLufs: -14 })).toBe(true)
  })

  it('stays outside the cloud MCP surface like timeline.set', () => {
    expect(MCP_REFUSED_CANVAS_OPS).toContain('timeline.patch')
    expect(McpCanvasOp.safeParse({ op: 'timeline.patch', slotId: 's', expectedRevision: 1, ops: [{ kind: 'clip.delete', clipId: 'c' }] }).success).toBe(false)
  })
})

describe('timeline.validate contract', () => {
  const params = METHODS['timeline.validate'].params

  it('takes exactly one of doc or ops, and ops or expectedRevision need the slot', () => {
    expect(params.safeParse({ doc: { version: 1, tracks: [] } }).success).toBe(true)
    // Any object passes the params: structural mistakes are the result, not a params error
    expect(params.safeParse({ doc: { version: 7 } }).success).toBe(true)
    expect(params.safeParse({ slotId: 's', expectedRevision: 2, ops: [{ kind: 'output.set', output: null }], linkCaptions: true, returnDoc: true }).success).toBe(true)
    expect(params.safeParse({}).success).toBe(false)
    expect(params.safeParse({ slotId: 's', doc: {}, ops: [{ kind: 'output.set', output: null }] }).success).toBe(false)
    expect(params.safeParse({ ops: [{ kind: 'output.set', output: null }] }).success).toBe(false)
    expect(params.safeParse({ expectedRevision: 1, doc: {} }).success).toBe(false)
  })

  it('is a read capability for both callers with an object schema MCP clients accept', () => {
    expect(METHODS['timeline.validate'].callers).toEqual(['ui', 'agent'])
    expect(listCapabilities('agent').find(entry => entry.method === 'timeline.validate')).toMatchObject({ command: 'timeline validate' })
    const described = describeCapability('timeline.validate', 'agent')!
    expect(described.params).toMatchObject({ type: 'object', properties: { doc: { type: 'object' }, ops: {
      type: 'array', maxItems: TIMELINE_PATCH_LIMITS.opsPerPatch, items: { oneOf: expect.any(Array) },
    } } })
    expect(described.description).toContain('never runs ffmpeg')
  })

  it('documents timeline.patch on canvas.apply for Agents', () => {
    const apply = describeCapability('canvas.apply', 'agent')!
    expect(apply.description).toContain('timeline.patch')
    const ops = (apply.params as { properties: { ops: { items: { oneOf: { properties: { op: { const: string } } }[] } } } }).properties.ops.items.oneOf
    expect(ops.map(option => option.properties.op.const)).toContain('timeline.patch')
  })
})
