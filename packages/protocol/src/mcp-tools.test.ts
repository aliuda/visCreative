import { describe, expect, it } from 'vitest'
import {
  AGENT_MCP_TOOL_NAMES, GuideTopic, MCP_CORE_METHODS, MCP_DOMAINS, MCP_META_TOOLS, McpDomain, VisCallParams,
  agentInputSchema, describeCapability, describeMcpTools, guideToolSchemas, listCapabilities, mcpCatalog, parseMcpMode, parseVisCallParams, parseVisDescribeParams,
  progressiveTools, resolveAgentMethod, shareSchemas, toolNameOf, unwrapVisCall, type McpToolSchemas, type MethodName, type SpaceKind,
  listsFullSchema, MCP_CORE_METHODS_C2, MCP_DOMAINS_C2, METHODS, specialistCanvasOps, toolsForMode, type McpListingMode,
} from './index'

const projectCatalog = mcpCatalog(listCapabilities('agent', 'project'))
const workCatalog = mcpCatalog(listCapabilities('agent', 'work'))
const catalogs = { project: projectCatalog, work: workCatalog }
const agentMethods = listCapabilities('agent').map(entry => entry.method as MethodName).filter(method => !method.startsWith('capabilities.'))

/** Puts every $defs reference back, so a shared schema can be compared with its source. */
function expand(value: unknown, defs: Record<string, unknown>): any {
  if (Array.isArray(value)) return value.map(item => expand(item, defs))
  if (typeof value !== 'object' || value === null) return value
  const ref = (value as { $ref?: unknown }).$ref
  if (typeof ref === 'string' && ref.startsWith('#/$defs/')) {
    const target = defs[ref.slice('#/$defs/'.length)]
    if (!target) throw new Error(`Dangling reference ${ref}`)
    return expand(target, defs)
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, defs)]))
}

const opNames = (schema: any): string[] => schema.properties.ops.items.oneOf.map((op: any) => op.properties.op.const)

describe('MCP space kind', () => {
  it('counts a session as a project only when generation is admitted', () => {
    expect(projectCatalog.kind).toBe('project')
    expect(workCatalog.kind).toBe('work')
    expect(mcpCatalog([{ method: 'generation.submit' }]).kind).toBe('project')
    expect(mcpCatalog([{ method: 'canvas.get' }]).kind).toBe('work')
    expect(mcpCatalog([]).kind).toBe('work')
  })

  it('shows nothing of a project to a work, in the listing, in descriptions or with guides', () => {
    const projectOnly = /^(providers\.list|font\.list)$|^(timeline|scene|script|previz)\./
    const projectOnlyTools = agentMethods.filter(method => projectOnly.test(method)).map(toolNameOf)
    expect(projectOnlyTools).toEqual(expect.arrayContaining(['providers_list', 'font_list', 'timeline_validate']))
    for (const tool of progressiveTools(workCatalog)) expect(projectOnlyTools).not.toContain(tool.name)
    const apply = progressiveTools(workCatalog).find(tool => tool.name === 'canvas_apply')!
    expect(opNames(apply.inputSchema)).toEqual(['node.create', 'node.setMeta', 'node.delete', 'slot.setText'])

    const answers = [
      ...McpDomain.options.map(domain => describeMcpTools(workCatalog, { domain }) as McpToolSchemas | undefined),
      ...GuideTopic.options.map(topic => guideToolSchemas(workCatalog, topic)),
    ]
    for (const answer of answers.filter(answer => answer !== undefined)) {
      for (const name of [...Object.keys(answer.tools), ...Object.keys(answer.canvasOps ?? {}), ...(answer.more ?? [])]) expect(name).not.toMatch(projectOnly)
    }
    const index = describeMcpTools(workCatalog, {}) as { domains: Record<string, string[]> }
    for (const name of Object.values(index.domains).flat()) {
      expect(name).not.toMatch(projectOnly)
      expect(name).not.toMatch(/^canvas\.apply /)
    }
  })
})

describe('MCP coverage', () => {
  it('reaches every agent method through the project core or a domain', () => {
    const covered = new Set([...MCP_CORE_METHODS.project, ...Object.values(MCP_DOMAINS).flatMap(domain => domain.methods)])
    expect(agentMethods).toHaveLength(75)
    expect(agentMethods.filter(method => !covered.has(method))).toEqual([])
    expect([...covered].filter(method => !agentMethods.includes(method))).toEqual([])
  })

  it('reaches everything a work admits through the work core or a domain', () => {
    const covered = new Set<string>([...MCP_CORE_METHODS.work, ...Object.values(MCP_DOMAINS).flatMap(domain => domain.methods)])
    expect([...workCatalog.allowed].filter(method => !covered.has(method))).toEqual([])
  })

  it('reaches every agent canvas operation through the core or a domain', () => {
    const all = opNames(describeCapability('canvas.apply', 'agent')!.params).filter(op => op !== 'node.setPrompt')
    const core = opNames(progressiveTools(projectCatalog).find(tool => tool.name === 'canvas_apply')!.inputSchema)
    const covered = new Set<string>([...core, ...Object.values(MCP_DOMAINS).flatMap(domain => domain.ops)])
    expect([...covered].sort()).toEqual([...all].sort())
  })

  it('names the meta tools and every agent tool', () => {
    expect(AGENT_MCP_TOOL_NAMES).toEqual([...agentMethods.map(toolNameOf), ...MCP_META_TOOLS])
  })
})

describe('shared schemas', () => {
  it('expand back to the exact source schemas', () => {
    const source = Object.fromEntries(agentMethods.map(method => [method, agentInputSchema(method)]))
    const { schemas, $defs } = shareSchemas(source)
    expect(Object.keys($defs ?? {}).length).toBeGreaterThan(0)
    for (const method of agentMethods) expect(JSON.stringify(expand(schemas[method], $defs!)), method).toBe(JSON.stringify(source[method]))
  })

  it('keep the required output fields of a timeline edit reachable from the timeline guide', () => {
    const answer = guideToolSchemas(projectCatalog, 'timeline')!
    expect(answer.$defs).toBeDefined()
    const patch = expand(answer.canvasOps!['timeline.patch'], answer.$defs!)
    const output = patch.properties.ops.items.oneOf.find((op: any) => op.properties.kind.const === 'output.set').properties.output
    expect(output.anyOf.find((item: any) => item.type === 'object').required).toEqual(expect.arrayContaining(['width', 'height', 'fps']))
  })
})

describe('MCP budgets', () => {
  it.each([['project', 24_000], ['work', 12_000]] as const)('keeps the %s listing within %i characters', (kind: SpaceKind, limit) => {
    const tools = progressiveTools(catalogs[kind])
    expect(JSON.stringify({ tools }).length).toBeLessThanOrEqual(limit)
    expect(JSON.stringify(tools)).not.toContain('$defs')
    expect(JSON.stringify(tools)).not.toContain('$ref')
    // A defensive budget: Codex's main source compacts a schema over 5,000 bytes, not yet seen in a real run (RFC 0066)
    for (const tool of tools) expect(Buffer.byteLength(JSON.stringify(tool.inputSchema)), tool.name).toBeLessThanOrEqual(5000)
  })

  it('keeps every guide attachment within 40000 characters', () => {
    for (const catalog of Object.values(catalogs)) for (const topic of GuideTopic.options) {
      const answer = guideToolSchemas(catalog, topic)
      if (answer) expect(JSON.stringify(answer).length, `${catalog.kind} ${topic}`).toBeLessThanOrEqual(40_000)
    }
  })
})

describe('parseMcpMode', () => {
  it('uses the fallback only when unset, and refuses an unknown value', () => {
    expect(parseMcpMode(undefined, 'flat')).toBe('flat')
    expect(parseMcpMode('', 'progressive')).toBe('progressive')
    expect(parseMcpMode('flat', 'progressive')).toBe('flat')
    expect(parseMcpMode('progressive', 'flat')).toBe('progressive')
    expect(parseMcpMode('c1', 'flat')).toBe('progressive')
    expect(parseMcpMode('c1-terse', 'flat')).toBe('c1-terse')
    expect(parseMcpMode('c2', 'flat')).toBe('c2')
    expect(parseMcpMode('wide', 'flat')).toBe('wide')
    for (const value of ['Flat', 'full', ' progressive']) expect(() => parseMcpMode(value, 'flat')).toThrow('VIS_MCP_MODE must be progressive, c1, c1-terse, c2, wide or flat')
  })
})

describe('resolveAgentMethod', () => {
  it.each(['timeline.validate', 'timeline_validate', 'mcp__vis__timeline_validate', 'mcp_vis_timeline_validate', 'vis.timeline_validate'])('accepts %s', name => {
    expect(resolveAgentMethod(name)).toBe('timeline.validate')
  })

  it('refuses unknown names, the capability catalog, UI methods and the meta tools', () => {
    for (const name of ['', 'timeline', 'capabilities.list', 'capabilities_list', 'space.create', 'vis_call', 'mcp__other__canvas_get']) expect(resolveAgentMethod(name)).toBeUndefined()
  })
})

describe('unwrapVisCall', () => {
  const input = { method: 'memory.propose', params: { requestId: 'r1', note: 'kept' } }

  it.each([
    ['vis.vis_call', 'vis.memory_propose'],
    ['mcp__vis__vis_call', 'mcp__vis__memory_propose'],
    ['mcp_vis_vis_call', 'mcp_vis_memory_propose'],
    ['Run mcp_vis_vis_call', 'Run mcp_vis_memory_propose'],
  ])('reads %s as the tool behind it', (name, real) => {
    expect(unwrapVisCall({ toolUseId: 'u', name, input })).toEqual({ toolUseId: 'u', name: real, input: input.params, via: 'vis_call' })
  })

  it('keeps the outer shape of CodeBuddy DeferExecuteTool and renames the inner tool', () => {
    const payload = { toolUseId: 'u', name: 'DeferExecuteTool', input: { toolName: 'mcp__vis__vis_call', params: input, note: 'kept' } }
    expect(unwrapVisCall(payload)).toEqual({ toolUseId: 'u', name: 'DeferExecuteTool', via: 'vis_call',
      input: { toolName: 'mcp__vis__memory_propose', params: input.params, note: 'kept' } })
  })

  it('reads a call without params as an empty one', () => {
    expect(unwrapVisCall({ name: 'vis.vis_call', input: { method: 'canvas_get' } })).toEqual({ name: 'vis.canvas_get', input: {}, via: 'vis_call' })
  })

  it.each([
    undefined, null, 'text', [], {}, { name: 42 },
    { name: 'vis.canvas_get', input },
    { name: 'vis.vis_describe', input },
    { name: 'other.vis_call', input },
    { name: 'vis.vis_call' },
    { name: 'vis.vis_call', input: {} },
    { name: 'vis.vis_call', input: { method: 'space.create' } },
    { name: 'vis.vis_call', input: { method: 'vis_call' } },
    // A requestId beside params is refused by the server, so the record keeps what was sent
    { name: 'vis.vis_call', input: { ...input, requestId: 'r2' } },
    { name: 'DeferExecuteTool', input: { toolName: 'mcp__vis__canvas_get', params: {} } },
    { name: 'DeferExecuteTool', input: { toolName: 'mcp__vis__vis_call' } },
  ])('passes %j through unchanged', payload => {
    expect(unwrapVisCall(payload)).toBe(payload)
  })

  it('agrees with the server about what a call may hold', () => {
    expect(VisCallParams.safeParse({ ...input, requestId: 'r2' }).success).toBe(false)
    expect(parseVisCallParams({ ...input, requestId: 'r2', toolSummary: 'Propose a note' }).success).toBe(false)
  })

  it('reads a call to which Antigravity added a toolSummary, without it', () => {
    expect(unwrapVisCall({ name: 'mcp_vis_vis_call', input: { ...input, toolSummary: 'Propose a note' } }))
      .toEqual({ name: 'mcp_vis_memory_propose', input: input.params, via: 'vis_call' })
  })
})

describe('client keys on the meta tools', () => {
  it.each([
    [parseVisCallParams, { method: 'canvas_get' }, { method: 'canvas_get', params: {} }],
    [parseVisDescribeParams, { domain: 'media' }, { domain: 'media' }],
  ])('drops a string toolSummary and nothing else (%#)', (parse, args, data) => {
    expect(parse({ ...args, toolSummary: 'What it does' })).toEqual({ success: true, data })
    expect(parse({ ...args, toolSummary: '' })).toEqual({ success: true, data })
    for (const toolSummary of [1, null, { text: 'x' }, ['x']]) expect(parse({ ...args, toolSummary }).success).toBe(false)
    expect(parse({ ...args, requestId: 'r1' }).success).toBe(false)
    expect(parse(null).success).toBe(false)
  })
})

const LISTING_MODES: McpListingMode[] = ['progressive', 'c1-terse', 'c2', 'wide']
const KINDS: SpaceKind[] = ['project', 'work']
const PROJECT_ONLY = /^(providers\.list|font\.list|providers_list|font_list)$|^(timeline|scene|script|previz)[._]/
const toolNames = (kind: SpaceKind, mode: McpListingMode) => toolsForMode(catalogs[kind], mode).map(tool => tool.name)

describe('MCP listing modes', () => {
  it.each(LISTING_MODES.flatMap(mode => KINDS.map(kind => [mode, kind] as const)))('keeps every %s schema of a %s whole and within 5000 bytes', (mode, kind) => {
    const tools = toolsForMode(catalogs[kind], mode)
    expect(JSON.stringify(tools)).not.toContain('$defs')
    expect(JSON.stringify(tools)).not.toContain('$ref')
    for (const tool of tools) expect(Buffer.byteLength(JSON.stringify(tool.inputSchema)), tool.name).toBeLessThanOrEqual(5000)
    expect(new Set(tools.map(tool => tool.name)).size).toBe(tools.length)
  })

  it.each([
    ['c1-terse', 'project', 17_000], ['c1-terse', 'work', 8_500], ['c2', 'project', 9_000], ['c2', 'work', 6_000],
  ] as const)('keeps the %s listing of a %s within %i characters', (mode, kind, limit) => {
    expect(JSON.stringify({ tools: toolsForMode(catalogs[kind], mode) }).length).toBeLessThanOrEqual(limit)
  })

  it.each(KINDS)('changes only the descriptions of a %s listing in c1-terse', kind => {
    const full = toolsForMode(catalogs[kind], 'progressive'), terse = toolsForMode(catalogs[kind], 'c1-terse')
    expect(terse.map(({ name, inputSchema }) => ({ name, inputSchema }))).toEqual(full.map(({ name, inputSchema }) => ({ name, inputSchema })))
    expect(terse).toHaveLength(kind === 'project' ? 20 : 14)
    for (const [index, tool] of terse.entries()) {
      expect(tool.description, tool.name).toBeTruthy()
      expect(tool.description, tool.name).not.toBe(full[index]!.description)
      expect(tool.description.length, tool.name).toBeLessThanOrEqual(tool.name === 'canvas_apply' ? 700 : 300)
    }
  })

  it.each(['c1-terse', 'c2'] as const)('keeps the cost, revision, retry and review rules in the short descriptions of %s', mode => {
    const of = (name: string, kind: SpaceKind = 'project') => toolsForMode(catalogs[kind], mode).find(tool => tool.name === name)!.description
    for (const kind of KINDS) for (const word of ['expectedRevision', 'requestId']) expect(of('canvas_apply', kind)).toContain(word)
    expect(of('canvas_apply')).toContain('never delete or empty')
    expect(of('text_propose', 'work')).toMatch(/review.*requestId/)
    if (mode === 'c2') return
    expect(of('gen_submit')).toMatch(/paid.*expectedRevision.*requestId.*never charges twice/)
    expect(of('gen_cancel')).toContain('may still be charged')
  })

  it('lists the minimal core and the two meta tools in c2', () => {
    expect(toolNames('project', 'c2')).toEqual(['guide', 'canvas_get', 'canvas_apply', 'session_set_title', 'work_report', 'vis_describe', 'vis_call'])
    expect(toolNames('work', 'c2')).toEqual(['guide', 'canvas_get', 'canvas_apply', 'session_set_title', 'text_propose', 'writing_outline', 'vis_describe', 'vis_call'])
    const apply = (kind: SpaceKind) => opNames(toolsForMode(catalogs[kind], 'c2').find(tool => tool.name === 'canvas_apply')!.inputSchema)
    expect(apply('project')).toEqual(['node.create', 'node.setMeta', 'node.delete', 'slot.setText', 'slot.setAsset'])
    expect(apply('work')).toEqual(['node.create', 'node.setMeta', 'node.delete', 'slot.setText'])
    const create = (toolsForMode(projectCatalog, 'c2').find(tool => tool.name === 'canvas_apply')!.inputSchema as any).properties.ops.items.oneOf[0].properties
    for (const key of ['x', 'y', 'w', 'h']) expect(create).not.toHaveProperty(key)
  })

  it('advertises query on vis_describe only in c2', () => {
    for (const mode of LISTING_MODES) {
      const describeTool = toolsForMode(projectCatalog, mode).find(tool => tool.name === 'vis_describe')!
      expect(Object.keys((describeTool.inputSchema as any).properties)).toEqual(mode === 'c2' ? ['methods', 'domain', 'query'] : ['methods', 'domain'])
    }
  })

  it.each(KINDS)('lists every admitted tool of a %s in wide, abbreviating only the three long schemas', kind => {
    const catalog = catalogs[kind]
    const tools = toolsForMode(catalog, 'wide')
    expect(tools.map(tool => tool.name)).toEqual([...[...catalog.allowed].map(method => toolNameOf(method as MethodName)), ...MCP_META_TOOLS])
    const abbreviated = [...catalog.allowed].filter(method => {
      const tool = tools.find(tool => tool.name === toolNameOf(method as MethodName))!
      return JSON.stringify(tool.inputSchema) !== JSON.stringify(agentInputSchema(method as MethodName))
    })
    expect(abbreviated.sort()).toEqual(kind === 'project' ? ['canvas.apply', 'scene.propose', 'timeline.validate'] : ['canvas.apply'])
    // The three really are the only ones over the budget in the flat listing
    expect(agentMethods.filter(method => Buffer.byteLength(JSON.stringify(agentInputSchema(method))) > 5000).sort()).toEqual(['canvas.apply', 'scene.propose', 'timeline.validate'])
  })

  it('keeps every parameter name in the abbreviated wide schemas', () => {
    for (const method of ['timeline.validate', 'scene.propose'] as const) {
      const compact = toolsForMode(projectCatalog, 'wide').find(tool => tool.name === toolNameOf(method))!
      const full = agentInputSchema(method) as any
      expect(Object.keys((compact.inputSchema as any).properties).sort()).toEqual(Object.keys(full.properties).sort())
      expect((compact.inputSchema as any).required).toEqual(full.required)
      expect(compact.description).toContain(`vis_describe({ methods: ["${method}"] })`)
      expect(listsFullSchema('project', 'wide', method)).toBe(false)
    }
    const description = (name: string) => toolsForMode(projectCatalog, 'wide').find(tool => tool.name === name)!.description
    expect(description('canvas_apply')).toContain('vis_describe')
    // The other tools read exactly as in flat
    expect(description('gen_submit')).toBe(describeCapability('generation.submit', 'agent')!.description)
    expect(METHODS['scene.propose'].params.shape).toHaveProperty('changes')
  })

  it.each(LISTING_MODES)('shows nothing of a project to a work in %s', mode => {
    for (const tool of toolsForMode(workCatalog, mode)) expect(tool.name).not.toMatch(PROJECT_ONLY)
    const apply = toolsForMode(workCatalog, mode).find(tool => tool.name === 'canvas_apply')!
    expect(opNames(apply.inputSchema)).toEqual(['node.create', 'node.setMeta', 'node.delete', 'slot.setText'])
    expect([...specialistCanvasOps('work', mode)]).toEqual([])

    const answers = [
      ...McpDomain.options.map(domain => describeMcpTools(workCatalog, { domain }, mode) as McpToolSchemas | undefined),
      ...GuideTopic.options.map(topic => guideToolSchemas(workCatalog, topic, mode)),
    ]
    for (const answer of answers.filter(answer => answer !== undefined)) {
      expect(answer.canvasOps).toBeUndefined()
      for (const name of [...Object.keys(answer.tools), ...(answer.more ?? [])]) {
        expect(name).not.toMatch(PROJECT_ONLY)
        expect(workCatalog.allowed.has(name), name).toBe(true)
      }
    }
    const index = describeMcpTools(workCatalog, {}, mode) as { domains: Record<string, string[]> }
    for (const name of Object.values(index.domains).flat()) expect(workCatalog.allowed.has(name), name).toBe(true)
    // Areas with nothing of their own in a work stay gone, although c2 adds shared tools to them
    for (const domain of ['generation', 'media', 'code-render', 'previz', 'scene', 'timeline', 'script', 'baku-3d'] as const) expect(index.domains).not.toHaveProperty(domain)
  })
})

describe('MCP c2 reach', () => {
  const c2Methods = () => Object.values(MCP_DOMAINS_C2).flatMap(domain => domain.methods)

  it('reaches every agent method through the core or a domain', () => {
    const covered = new Set<string>([...MCP_CORE_METHODS_C2.project, ...c2Methods()])
    expect(agentMethods.filter(method => !covered.has(method))).toEqual([])
    expect([...covered].filter(method => !agentMethods.includes(method as MethodName))).toEqual([])
  })

  it.each(KINDS)('reaches everything a %s admits through its core or an area it is shown', kind => {
    const index = describeMcpTools(catalogs[kind], {}, 'c2') as { domains: Record<string, string[]> }
    const covered = new Set<string>([...MCP_CORE_METHODS_C2[kind], ...Object.values(index.domains).flat()])
    expect([...catalogs[kind].allowed].filter(method => !covered.has(method))).toEqual([])
  })

  it('reaches every agent canvas operation through the core or a domain', () => {
    const all = opNames(describeCapability('canvas.apply', 'agent')!.params).filter(op => op !== 'node.setPrompt')
    const core = opNames(toolsForMode(projectCatalog, 'c2').find(tool => tool.name === 'canvas_apply')!.inputSchema)
    expect([...new Set([...core, ...specialistCanvasOps('project', 'c2')])].sort()).toEqual([...all].sort())
    for (const op of ['node.setInputs', 'node.setGeneration', 'slot.clear']) {
      expect(specialistCanvasOps('project', 'c2').has(op)).toBe(true)
      expect(specialistCanvasOps('project').has(op)).toBe(false)
      expect((describeMcpTools(projectCatalog, { methods: [op] }, 'c2') as McpToolSchemas).canvasOps).toHaveProperty([op])
    }
  })

  it('describes canvas.apply as c2 lists it and names the operations it leaves out', () => {
    const answer = describeMcpTools(projectCatalog, { methods: ['canvas.apply'] }, 'c2') as McpToolSchemas
    expect(answer.more).toEqual(expect.arrayContaining(['node.setInputs', 'node.setGeneration', 'slot.clear', 'timeline.patch']))
  })

  it.each([
    ['generation', ['providers.list', 'generation.submit', 'generation.get', 'generation.recheck', 'generation.cancel', 'slot.history']],
    ['code-render', ['generation.submit', 'generation.get', 'asset.extractFrames']],
    ['previz', ['generation.submit', 'generation.get', 'asset.extractFrames']],
    ['scene', ['generation.submit', 'generation.get', 'asset.extractFrames']],
    ['baku-3d', ['providers.list', 'generation.submit', 'generation.get']],
    ['script', ['providers.list']],
    ['canvas', ['asset.importFile', 'slot.history']],
    ['media', ['asset.importFile', 'asset.get', 'slot.history']],
    ['timeline', ['asset.importFile']],
    ['library', ['asset.get', 'asset.list']],
    ['memory', ['memory.get', 'memory.query']],
  ] as const)('sends the tools that left the core with the %s guide', (topic, methods) => {
    expect(Object.keys(guideToolSchemas(projectCatalog, topic, 'c2')!.tools)).toEqual(expect.arrayContaining([...methods]))
  })

  it('sends the moved canvas operations with the canvas guide, and names processing with the timeline guide', () => {
    expect(Object.keys(guideToolSchemas(projectCatalog, 'canvas', 'c2')!.canvasOps!)).toEqual(expect.arrayContaining(['node.setInputs', 'node.setGeneration', 'slot.clear']))
    expect(guideToolSchemas(projectCatalog, 'timeline', 'c2')!.more).toEqual(expect.arrayContaining(['media.process', 'media.get']))
    expect((describeMcpTools(projectCatalog, { domain: 'work' }, 'c2') as McpToolSchemas).tools).toHaveProperty(['work.list'])
    expect(Object.keys((describeMcpTools(projectCatalog, { domain: 'work' }, 'c2') as McpToolSchemas).tools)).toContain('work.get')
    expect(guideToolSchemas(workCatalog, 'canvas', 'c2')!.tools).toHaveProperty(['slot.history'])
    expect(guideToolSchemas(workCatalog, 'memory', 'c2')!.tools).toHaveProperty(['memory.query'])
  })

  it('attaches to wide guides only what the wide listing does not carry whole', () => {
    expect(Object.keys(guideToolSchemas(projectCatalog, 'timeline', 'wide')!.tools)).toEqual(['timeline.validate'])
    expect(Object.keys(guideToolSchemas(projectCatalog, 'scene', 'wide')!.tools)).toEqual(['scene.propose'])
    expect(guideToolSchemas(projectCatalog, 'timeline', 'wide')!.canvasOps).toHaveProperty(['timeline.patch'])
    expect(guideToolSchemas(projectCatalog, 'generation', 'wide')).toBeUndefined()
    expect(guideToolSchemas(workCatalog, 'canvas', 'wide')).toBeUndefined()
  })

  it.each(LISTING_MODES)('keeps every %s guide attachment within 40000 characters', mode => {
    for (const catalog of Object.values(catalogs)) for (const topic of GuideTopic.options) {
      const answer = guideToolSchemas(catalog, topic, mode)
      if (answer) expect(JSON.stringify(answer).length, `${catalog.kind} ${topic}`).toBeLessThanOrEqual(40_000)
    }
  })
})
