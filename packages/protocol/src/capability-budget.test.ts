import { describe, expect, it } from 'vitest'
import { METHODS, TimelinePatchOp, describeCapability, listCapabilities, type MethodName } from './index'

// RFC 0058 2.7: TimelineDoc appears once, in canvas_apply. The patch ops also stay inline in timeline_validate, because
// real Agents made more shape errors there when it only named them.

const params = (method: MethodName) => describeCapability(method, 'agent')!.params as { type?: string; properties: Record<string, any> }
const size = (method: MethodName) => JSON.stringify(params(method)).length
const kinds = TimelinePatchOp.options.map(op => op.shape.kind.value)

describe('timeline schema budget', () => {
  it.each([
    ['timeline.propose', 1100], ['timeline.inspect', 1400], ['timeline.snapshotCreate', 800],
  ] as const)('%s stays within %i characters of schema', (method, limit) => {
    expect(params(method).type).toBe('object')
    expect(size(method)).toBeLessThanOrEqual(limit)
  })

  it.each(['timeline.propose', 'timeline.inspect', 'timeline.snapshotCreate'] as const)('%s names where doc is described', method => {
    expect(params(method).properties.doc).toMatchObject({ type: 'object', description: expect.stringMatching(/canvas_apply op timeline\.set.*timeline guide/) })
    expect(Object.keys(params(method).properties.doc.properties ?? {})).toEqual([])
  })

  it('timeline.validate spells out every op with its fields, and leaves doc an open object', () => {
    const { ops, doc } = params('timeline.validate').properties
    expect(ops).toMatchObject({ type: 'array', minItems: 1, maxItems: 100 })
    expect(ops.items.oneOf.map((item: any) => item.properties.kind.const)).toEqual(kinds)
    // The field Agents missed when the ops were only named
    const output = ops.items.oneOf.find((item: any) => item.properties.kind.const === 'output.set').properties.output
    expect(output.anyOf.find((item: any) => item.type === 'object').required).toEqual(expect.arrayContaining(['width', 'height', 'fps']))
    expect(doc).toMatchObject({ type: 'object' })
    expect(doc).not.toHaveProperty('properties')
  })

  it('timeline.propose keeps the bounds and names the tool that spells out the ops', () => {
    expect(params('timeline.propose').properties.ops).toMatchObject({ type: 'array', minItems: 1, maxItems: 100, description: expect.stringContaining('timeline_validate ops') })
  })

  it('leaves the referenced shapes in tools that every reader of a reference can call', () => {
    const ops = params('canvas.apply').properties.ops.items.oneOf as { properties: Record<string, any> }[]
    const op = (name: string) => ops.find(item => item.properties.op.const === name)!
    expect(Object.keys(op('timeline.set').properties.doc.properties)).toEqual(expect.arrayContaining(['version', 'tracks', 'textTracks']))
    expect(op('timeline.patch').properties.ops.items.oneOf.map((item: any) => item.properties.kind.const)).toEqual(kinds)
    const agent = listCapabilities('agent', 'project').map(capability => capability.method)
    expect(agent).toEqual(expect.arrayContaining(['canvas.apply', 'timeline.validate', 'guide.get']))
  })

  it('changes only what is advertised: parsing keeps the full contract and its diagnostics', () => {
    // Malformed ops still reach the dry run, which reports them with their index
    expect(METHODS['timeline.validate'].params.safeParse({ slotId: 's', ops: [{ kind: 'nope' }] }).success).toBe(true)
    expect(METHODS['timeline.validate'].params.safeParse({ ops: [] }).success).toBe(false)
    expect(METHODS['timeline.snapshotCreate'].params.safeParse({ requestId: 'r', slotId: 's', name: 'Cut', doc: {} }).success).toBe(false)
    expect(METHODS['timeline.propose'].params.safeParse({ requestId: 'r', slotId: 's', baseRevision: 1, summary: 'Cut', doc: {} }).success).toBe(false)
  })
})
