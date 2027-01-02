import { z } from 'zod'
import { CanvasOp, canvas } from './canvas'
import { describeCapability, listCapabilities, toolNameOf } from './capabilities'
import type { SpaceKind } from './common'
import type { MethodName } from './methods'
import type { McpMode } from './mcp-mode'
import { GuideTopic, type CapabilitySummary } from './runtime'
import { scene } from './scene'
import { timeline, TIMELINE_PATCH_LIMITS } from './timeline-patch'

export { MCP_MODE_ERROR, McpMode, parseMcpMode } from './mcp-mode'

/** The modes that list less than the whole flat table (RFC 0066). */
export type McpListingMode = Exclude<McpMode, 'flat'>

type JsonSchema = Record<string, unknown>
const isSchema = (value: unknown): value is JsonSchema => typeof value === 'object' && value !== null && !Array.isArray(value)
const NAMED = new Set(['properties', 'patternProperties', '$defs'])
const LISTED = new Set(['oneOf', 'anyOf', 'allOf', 'prefixItems'])
const SINGLE = new Set(['items', 'additionalProperties', 'propertyNames', 'not', 'contains'])

/** Rebuilds one schema with each direct subschema mapped; data such as const, enum and default is never visited. */
function mapChildren(schema: JsonSchema, map: (child: JsonSchema) => JsonSchema): JsonSchema {
  const visit = (child: unknown) => isSchema(child) ? map(child) : child
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key,
    NAMED.has(key) && isSchema(value) ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visit(child)]))
      : LISTED.has(key) && Array.isArray(value) ? value.map(visit)
      : SINGLE.has(key) ? visit(value) : value]))
}

/** Short shapes stay inline: a reference costs a reader more than it saves there. */
const MIN_SHARED_CHARS = 200

/**
 * Moves subschemas that repeat across the given schemas into one $defs table. Deterministic: names follow first use.
 * For schemas read as text only. A tool listing must not use it, because clients may drop $defs (RFC 0066).
 */
export function shareSchemas<K extends string>(schemas: Record<K, JsonSchema>): { schemas: Record<K, JsonSchema>; $defs?: Record<string, JsonSchema> } {
  const counts = new Map<string, number>()
  const count = (schema: JsonSchema): JsonSchema => {
    const key = JSON.stringify(schema)
    const seen = counts.get(key) ?? 0
    counts.set(key, seen + 1)
    if (!seen) mapChildren(schema, count)
    return schema
  }
  const roots = Object.entries(schemas) as [K, JsonSchema][]
  for (const [, schema] of roots) mapChildren(schema, count)
  const names = new Map<string, string>()
  const defs: Record<string, JsonSchema> = {}
  const replace = (schema: JsonSchema): JsonSchema => {
    const key = JSON.stringify(schema)
    if (key.length < MIN_SHARED_CHARS || counts.get(key)! < 2) return mapChildren(schema, replace)
    let name = names.get(key)
    if (!name) {
      name = `d${names.size + 1}`
      names.set(key, name)
      defs[name] = {}
      defs[name] = mapChildren(schema, replace)
    }
    return { $ref: `#/$defs/${name}` }
  }
  const shared = Object.fromEntries(roots.map(([name, schema]) => [name, mapChildren(schema, replace)])) as Record<K, JsonSchema>
  return { schemas: shared, ...(names.size ? { $defs: defs } : {}) }
}

export type CanvasOpName = CanvasOp['op']
type CanvasOpOption<K extends CanvasOpName> = Extract<(typeof CanvasOp.options)[number], z.ZodObject<{ op: z.ZodLiteral<K> }>>
const canvasOp = <K extends CanvasOpName>(name: K) => CanvasOp.options.find((option): option is CanvasOpOption<K> => option.shape.op.value === name)!

function publicSchema(schema: z.ZodType | JsonSchema): JsonSchema {
  const { $schema: _dialect, ...json } = (schema instanceof z.ZodType ? z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) : structuredClone(schema)) as JsonSchema
  // The server fills in a missing requestId; a retry must reuse the returned one
  if (Array.isArray(json.required)) json.required = json.required.filter(key => key !== 'requestId')
  return json
}

/** The complete input schema of an agent method, as the flat tool listing advertises it. */
export function agentInputSchema(method: MethodName): JsonSchema {
  const schema = publicSchema(describeCapability(method, 'agent')!.params as JsonSchema)
  if (method === 'canvas.apply') {
    const { ops } = schema.properties as { ops: { items: { oneOf: { properties: JsonSchema; required: string[] }[] } } }
    for (const op of ops.items.oneOf) if (op.properties.inputNodeIds && !op.required.includes('inputNodeIds')) op.properties.inputs = op.properties.inputNodeIds
  }
  return schema
}

const applySchema = (first: z.ZodObject<{ op: z.ZodLiteral<string> }>, ...rest: z.ZodObject<{ op: z.ZodLiteral<string> }>[]) =>
  publicSchema(canvas.apply.params.extend({ ops: z.array(z.discriminatedUnion('op', [first, ...rest])).min(1).max(200) }))

const CORE_OPS = ['node.create', 'node.setInputs', 'node.setMeta', 'node.setGeneration', 'node.delete', 'slot.setText', 'slot.setAsset', 'slot.clear'] as const satisfies readonly CanvasOpName[]
const nodeCreate = canvasOp('node.create')
const nodeSetMeta = canvasOp('node.setMeta')
// Positions stay out: the server places new nodes, and the gateway refuses to move existing ones for an Agent
const projectNodeCreate = () => nodeCreate.omit({ x: true, y: true, w: true, h: true })
const C2_CORE_OPS = ['node.create', 'node.setMeta', 'node.delete', 'slot.setText', 'slot.setAsset'] as const satisfies readonly CanvasOpName[]
const C2_MOVED_OPS = CORE_OPS.filter(op => !(C2_CORE_OPS as readonly CanvasOpName[]).includes(op))

const canvasApplyCore = {
  project: () => applySchema(...[projectNodeCreate(), ...CORE_OPS.slice(1).map(canvasOp)] as unknown as Parameters<typeof applySchema>),
  // Mirrors guardWorkOps: a work holds text only, and purpose follows the chapter structure
  work: () => applySchema(...[
    nodeCreate.pick({ op: true, tempId: true, category: true, format: true, title: true }).extend({ kind: z.literal('text'), content: z.object({ text: z.string() }).optional() }),
    nodeSetMeta.omit({ purpose: true, shot: true }), canvasOp('node.delete'), canvasOp('slot.setText'),
  ] as unknown as Parameters<typeof applySchema>),
} satisfies Record<SpaceKind, () => JsonSchema>

// A work's text-only apply is already minimal, so c2 shrinks only the project one
const canvasApplyC2: Record<SpaceKind, () => JsonSchema> = {
  project: () => applySchema(...[projectNodeCreate(), ...C2_CORE_OPS.slice(1).map(canvasOp)] as unknown as Parameters<typeof applySchema>),
  work: canvasApplyCore.work,
}

const CANVAS_APPLY_CORE: Record<SpaceKind, string> = {
  project: 'Executes canvas operations in one transaction: all succeed or none take effect. Read slots before content edits and supply expectedRevision; a stale one rejects the whole batch with revision_conflict and the current revisions. tempId names a node created in this batch and tempId:main its slot. The server places new nodes and returns placements. inputNodeIds lists reference inputs or source nodes. category is free text, such as character, scene or shot. purpose: working marks text, script and timeline drafts, never media. shot links a node to a script shot. Agents may add a version to media nodes but cannot delete or empty the author’s, or write to one the author is working on. Deleting a node does not cancel its generation jobs. Script, timeline, scene, previz, frame and layout operations are not listed here: read the matching guide, which includes their schemas, or call vis_describe, then send them with vis_call, method canvas.apply. A retry must reuse the returned requestId.',
  work: 'Edits the working documents of this work in one transaction: all succeed or none take effect. Only text documents exist here. Read slots before edits and supply expectedRevision; a stale one rejects the whole batch with revision_conflict and the current revisions. tempId names a node created in this batch and tempId:main its slot. Chapters belong to the author: use text_propose for them. A retry must reuse the returned requestId.',
}

export const MCP_CORE_METHODS: Record<SpaceKind, readonly MethodName[]> = {
  project: ['guide.get', 'canvas.get', 'canvas.apply', 'slot.history', 'session.setTitle', 'asset.get', 'asset.list', 'asset.importFile', 'providers.list',
    'generation.submit', 'generation.get', 'generation.recheck', 'generation.cancel', 'memory.get', 'memory.query', 'work.list', 'work.get', 'work.report'],
  // A work's Agent writes chapters only through proposals, so those tools take the place of media and generation
  work: ['guide.get', 'canvas.get', 'canvas.apply', 'slot.history', 'session.setTitle', 'memory.get', 'memory.query', 'work.list', 'work.get',
    'text.propose', 'text.proposal.list', 'writing.outline'],
}

/** The minimal eager core of c2; everything else travels with a guide or is read with vis_describe. */
export const MCP_CORE_METHODS_C2: Record<SpaceKind, readonly MethodName[]> = {
  project: ['guide.get', 'canvas.get', 'canvas.apply', 'session.setTitle', 'work.report'],
  work: ['guide.get', 'canvas.get', 'canvas.apply', 'session.setTitle', 'text.propose', 'writing.outline'],
}

export const mcpCoreMethods = (kind: SpaceKind, mode: McpListingMode = 'progressive'): readonly MethodName[] => (mode === 'c2' ? MCP_CORE_METHODS_C2 : MCP_CORE_METHODS)[kind]

/** Global methods the gateway admits in a work although nothing there can use them. Hidden, not refused: the gateway decides access. */
const HIDDEN_IN_WORK: ReadonlySet<MethodName> = new Set(['providers.list', 'font.list'])

export const McpDomain = z.enum([...GuideTopic.options, 'work', 'entity', 'skill', 'habit', 'series'])
export type McpDomain = z.infer<typeof McpDomain>

type DomainSpec = { methods: readonly MethodName[]; ops: readonly CanvasOpName[]; /** What a guide includes when all of it would be too long */ guide?: { methods: readonly MethodName[]; ops: readonly CanvasOpName[] } }
const entityMethods = ['entity.list', 'entity.get', 'entity.create', 'entity.update', 'entity.propose', 'entity.proposalList'] as const satisfies readonly MethodName[]

export const MCP_DOMAINS: Record<McpDomain, DomainSpec> = {
  script: { ops: ['script.replace', 'script.patch'], methods: ['script.batch.plan', 'script.batch.start', 'script.batch.get', 'script.batch.list', 'script.batch.cancel'] },
  timeline: {
    ops: ['timeline.patch', 'timeline.set'],
    methods: ['timeline.validate', 'timeline.propose', 'timeline.inspect', 'timeline.comment.list', 'timeline.snapshotCreate', 'timeline.snapshotList', 'timeline.snapshotGet', 'timeline.snapshotRename', 'timeline.snapshotDelete', 'font.list'],
    guide: { ops: ['timeline.patch'], methods: ['timeline.validate', 'timeline.propose', 'timeline.inspect'] },
  },
  'code-render': { ops: [], methods: [] },
  media: { ops: [], methods: ['media.process', 'media.get', 'media.analyze', 'media.labelShots', 'media.search', 'asset.extractFrames'] },
  generation: { ops: [], methods: ['generation.regenerate'] },
  canvas: { ops: ['frame.create', 'frame.update', 'frame.move', 'node.layout'], methods: ['canvas.organize.propose', 'canvas.organize.proposals', 'text.requestDelete'] },
  library: { ops: [], methods: ['asset.label', 'library.state', ...entityMethods, 'skill.proposeDraft'] },
  previz: { ops: ['previz.set'], methods: [] },
  writing: { ops: [], methods: ['text.propose', 'text.proposal.list', 'text.requestDelete', 'series.textList', 'series.textRead', 'writing.outline', 'writing.pinChapter', 'writing.chapterRead'] },
  scene: { ops: ['scene.set'], methods: ['scene.propose', 'scene.proposal.list'] },
  memory: { ops: [], methods: ['memory.list', 'memory.propose', 'memory.proposalList', 'history.search', 'habit.proposeDraft'] },
  'baku-3d': { ops: [], methods: [] },
  work: { ops: [], methods: ['work.dispatch', 'work.agentOptions', 'work.setAgentConfig', 'work.activate', 'work.recall', 'work.requestDelete', 'work.reply', 'work.review'] },
  entity: { ops: [], methods: [...entityMethods, 'entity.link', 'series.entityList'] },
  skill: { ops: [], methods: ['skill.proposeDraft'] },
  habit: { ops: [], methods: ['habit.proposeDraft'] },
  series: { ops: [], methods: ['series.textList', 'series.textRead', 'series.entityList', 'entity.link'] },
}

// What c2 moves out of the core travels with the guides of the work that needs it, so reading one is still enough
const RENDER_EXTRAS: Partial<DomainSpec> = { methods: ['generation.submit', 'generation.get', 'asset.extractFrames'] }
const C2_EXTRAS: Partial<Record<McpDomain, Partial<DomainSpec>>> = {
  generation: { methods: ['providers.list', 'generation.submit', 'generation.get', 'generation.recheck', 'generation.cancel', 'slot.history'] },
  'code-render': RENDER_EXTRAS,
  previz: RENDER_EXTRAS,
  scene: RENDER_EXTRAS,
  'baku-3d': { methods: ['providers.list', 'generation.submit', 'generation.get'] },
  script: { methods: ['providers.list'] },
  canvas: { methods: ['asset.importFile', 'slot.history'], ops: C2_MOVED_OPS },
  media: { methods: ['asset.importFile', 'asset.get', 'slot.history'] },
  // The timeline guide and its schemas must stay within one answer: processing is only named there
  timeline: { methods: ['asset.importFile', 'media.process', 'media.get'], guide: { methods: ['asset.importFile'], ops: [] } },
  library: { methods: ['asset.get', 'asset.list'] },
  memory: { methods: ['memory.get', 'memory.query'] },
  work: { methods: ['work.list', 'work.get'] },
}

const union = <T,>(...lists: (readonly T[] | undefined)[]): T[] => [...new Set(lists.flatMap(list => list ?? []))]

function withExtras(base: DomainSpec, extra: Partial<DomainSpec> | undefined): DomainSpec {
  if (!extra) return base
  const attached = base.guide ?? base
  return {
    methods: union(base.methods, extra.methods),
    ops: union(base.ops, extra.ops),
    guide: { methods: union(attached.methods, (extra.guide ?? extra).methods), ops: union(attached.ops, (extra.guide ?? extra).ops) },
  }
}

export const MCP_DOMAINS_C2 = Object.fromEntries(McpDomain.options.map(domain => [domain, withExtras(MCP_DOMAINS[domain], C2_EXTRAS[domain])])) as Record<McpDomain, DomainSpec>

export const mcpDomains = (mode: McpListingMode = 'progressive'): Record<McpDomain, DomainSpec> => mode === 'c2' ? MCP_DOMAINS_C2 : MCP_DOMAINS

export const MCP_META_TOOLS = ['vis_describe', 'vis_call'] as const
export type McpMetaTool = typeof MCP_META_TOOLS[number]

const agentMethods = listCapabilities('agent').map(entry => entry.method as MethodName).filter(method => !method.startsWith('capabilities.'))

/** Every tool name `vis mcp` can answer to, for adapters and UI that recognize our tools by name. */
export const AGENT_MCP_TOOL_NAMES: readonly string[] = [...agentMethods.map(toolNameOf), ...MCP_META_TOOLS]

const byName = new Map(agentMethods.flatMap(method => [[method, method], [toolNameOf(method), method]] as const))
/** Accepts a method or tool name, with or without a client's server prefix. */
export function resolveAgentMethod(name: string): MethodName | undefined {
  return byName.get(name.replace(/^(?:mcp_+vis_+|vis\.)/, ''))
}

export const VisDescribeParams = z.strictObject({
  methods: z.array(z.string().min(1).max(64)).min(1).max(8).describe('Method, tool or canvas operation names, such as timeline.validate, media_process or script.patch').optional(),
  domain: McpDomain.describe('Everything in one area').optional(),
})
/** c2 also finds tools by intent; the other modes keep their parameters unchanged. */
export const VisDescribeC2Params = z.strictObject({
  ...VisDescribeParams.shape,
  query: z.string().trim().min(2).max(200).describe('What you want to do, in English or Chinese; returns the best matching tools').optional(),
}).superRefine((p, ctx) => {
  if (p.query !== undefined && p.methods !== undefined) ctx.addIssue({ code: 'custom', path: ['query'], message: 'query cannot be combined with methods' })
})
// Strict, so a requestId placed beside params is refused instead of being replaced by a new one
export const VisCallParams = z.strictObject({
  method: z.string().min(1).max(64).describe('Method or tool name, such as timeline.validate or work_dispatch'),
  params: z.record(z.string(), z.unknown()).default({}).describe('Parameters of that method, including requestId when retrying'),
})

export type McpToolListing = { name: string; description: string; inputSchema: JsonSchema }
const META_LISTINGS: readonly McpToolListing[] = [
  { name: 'vis_describe', description: 'Returns the exact parameters of vis tools that are not in your tool list, by name or by area. Reading a guide already includes the schemas for its topic. Without arguments, lists every area and its methods.', inputSchema: publicSchema(VisDescribeParams) },
  { name: 'vis_call', description: 'Calls any vis tool, including those not in your tool list, with the same checks and results as a direct call. Use it whenever instructions or a guide name a vis tool you cannot see. Take params from the guide or vis_describe instead of guessing. To retry an uncertain call, repeat the returned requestId inside params.', inputSchema: publicSchema(VisCallParams) },
]

// Antigravity adds a toolSummary string of its own to the arguments of a tool. Only that key is dropped, so the strict
// schemas still refuse everything else, a requestId beside params included.
function stripClientMeta(input: unknown): unknown {
  if (!isSchema(input) || typeof input.toolSummary !== 'string') return input
  const { toolSummary: _, ...rest } = input
  return rest
}
export const parseVisCallParams = (input: unknown) => VisCallParams.safeParse(stripClientMeta(input))
export const parseVisDescribeParams = (input: unknown, mode: McpListingMode = 'progressive'): z.ZodSafeParseResult<z.infer<typeof VisDescribeC2Params>> =>
  (mode === 'c2' ? VisDescribeC2Params : VisDescribeParams).safeParse(stripClientMeta(input))

/** What the gateway admits for one session. Methods only a project admits show the kind; anything unclear counts as a work, the narrower one. */
export type McpCatalog = { kind: SpaceKind; allowed: ReadonlySet<string> }
export function mcpCatalog(capabilities: readonly Pick<CapabilitySummary, 'method'>[]): McpCatalog {
  const admitted = new Set(capabilities.map(entry => entry.method))
  const kind = admitted.has('generation.submit') ? 'project' : 'work'
  return { kind, allowed: new Set(agentMethods.filter(method => admitted.has(method) && !(kind === 'work' && HIDDEN_IN_WORK.has(method)))) }
}

// Hand-written short forms for c1-terse and c2. Each keeps the rules that protect money and the author's work:
// cost, expectedRevision, requestId retries and proposal review. vis_describe and guides still give the full text.
const TERSE: Partial<Record<MethodName, string>> = {
  'guide.get': 'Lists guides, or returns one by topic; read the matching guide before your first write of that kind in a session.',
  'canvas.get': 'Reads canvas nodes and slots (snapshot: "turn" gives turn-start content). Read a slot’s current revision before editing it.',
  'slot.history': 'Lists a slot’s content revisions, newest first, with generation provenance. To restore one, write it with canvas.apply and the current expectedRevision.',
  'session.setTitle': 'Titles this session (1–24 characters) during an active turn; a title the user chose stays. Retry with the same requestId.',
  'asset.get': 'Reads one asset version’s metadata and access URL.',
  'asset.list': 'Pages through project media with names, categories, tags, usage and context; assetId looks up one asset.',
  'asset.importFile': 'Registers a media file from the session or project assets directory (absolute path, up to 2 GiB). Place it with canvas.apply; retry with the same requestId.',
  'providers.list': 'Lists providers, models, parameter schemas, operations, reference limits and defaults. Read it before generating, never guess model IDs, and open a model’s docs before its first prompt.',
  'generation.submit': 'Submits a paid image, video or audio job; follow it with gen_get. Operation (default generate) and reference limits must match the model in providers.list, and a target takes expectedRevision. Retry with the same requestId, which never charges twice; a new one is a new paid job.',
  'generation.get': 'Reads job status, outputs, writeback and the references used; waitMs (up to 30000) waits for a change.',
  'generation.recheck': 'Rechecks your own unknown job marked recheckable, without resubmitting or new charges. Retry with the same requestId.',
  'generation.cancel': 'Cancels your session’s job. It may still be charged when providerCancelled is false, so report that honestly.',
  'memory.get': 'Reads one confirmed memory entry with the author’s quote and rejected options.',
  'memory.query': 'Searches confirmed project memory. Check it before redoing work the author may already have ruled on.',
  'work.list': 'Lists your work item and its direct children with status and unread counts.',
  'work.get': 'Reads a work item and its messages: yours by default, or a direct child’s.',
  'work.report': 'Reports to the parent: done (moves your item to in_review), question, blocked or escalation. Replies arrive as messages, so do not poll; retry with the same requestId.',
  'text.propose': 'Proposes anchored manuscript edits for the writer to review and never changes the text; read the writing guide first. baseRevision is the current revision, each find must match once, and retries reuse the requestId.',
  'text.proposal.list': 'Lists manuscript proposals and each edit’s review state.',
  'writing.outline': 'Reads the chapter outline and working documents without bodies. Read bodies with canvas.get; change chapters only through text_propose.',
}

const CANVAS_TRANSACTION = 'read slots first and pass expectedRevision (revision_conflict rejects the batch), use tempId and tempId:main for new nodes, and retry with the returned requestId.'
const CANVAS_AUTHOR = 'Add versions to the author’s media, but never delete or empty it or write where they are working; purpose: working is only for text, script and timeline drafts, and deleting a node does not cancel its jobs.'
const CANVAS_SPECIALIST = 'script, timeline, scene, previz, frame and layout ops are not listed: read the guide or vis_describe, then use vis_call method canvas.apply.'
const CANVAS_APPLY_TERSE = `One transaction, all or nothing: ${CANVAS_TRANSACTION} ${CANVAS_AUTHOR} The ${CANVAS_SPECIALIST}`
const CANVAS_APPLY_C2 = `One transaction, all or nothing: ${CANVAS_TRANSACTION} ${CANVAS_AUTHOR} node.setInputs, node.setGeneration, slot.clear and ${CANVAS_SPECIALIST}`
const CANVAS_APPLY_WORK_TERSE = `One transaction on this work’s text documents, all or nothing: ${CANVAS_TRANSACTION} Chapters belong to the author, so propose changes to them with text_propose.`

function terseDescription(method: MethodName, kind: SpaceKind, mode: McpListingMode): string {
  if (method !== 'canvas.apply') return TERSE[method]!
  return kind === 'work' ? CANVAS_APPLY_WORK_TERSE : mode === 'c2' ? CANVAS_APPLY_C2 : CANVAS_APPLY_TERSE
}

const withDescriptions = (descriptions: Record<McpMetaTool, string>, listings = META_LISTINGS): McpToolListing[] =>
  listings.map(listing => ({ ...listing, description: descriptions[listing.name as McpMetaTool] }))

const TERSE_META: Record<McpMetaTool, string> = {
  vis_describe: 'Returns exact parameters of vis tools not in your list, by name or area; without arguments, lists the areas. Guides already include their schemas.',
  vis_call: 'Calls any vis tool, listed or not, with the same checks; take params from a guide or vis_describe. To retry, repeat the returned requestId inside params.',
}
const metaListings: Record<McpListingMode, () => readonly McpToolListing[]> = {
  progressive: () => META_LISTINGS,
  'c1-terse': () => withDescriptions(TERSE_META),
  c2: () => withDescriptions({ ...TERSE_META, vis_describe: 'Returns exact parameters of vis tools not in your list, by names, area or query (your intent, English or Chinese); without arguments, lists the areas. Guides already include their schemas.' },
    META_LISTINGS.map(listing => listing.name === 'vis_describe' ? { ...listing, inputSchema: publicSchema(VisDescribeC2Params) } : listing)),
  wide: () => withDescriptions({
    vis_describe: 'Returns the exact parameters of canvas operations and of tools whose listed schema is abbreviated, by name or area. Reading a guide already includes the schemas for its topic.',
    vis_call: META_LISTINGS[1]!.description,
  }),
}

// Three flat schemas are over the 5,000 bytes at which Codex compacts (RFC 0066). wide lists these instead and keeps
// the parameter names, so the full shape is only one guide or vis_describe away. Validation still uses the full contract.
const WIDE_COMPACT: Partial<Record<MethodName, () => { description: string; inputSchema: JsonSchema }>> = {
  'timeline.validate': () => ({
    description: 'Dry-runs a whole timeline (doc) or a patch (slotId and ops) without writing or rendering; pass expectedRevision to detect stale edits. doc and ops are abbreviated here: read guide({ topic: "timeline" }) or vis_describe({ methods: ["timeline.validate"] }) before the first call.',
    inputSchema: publicSchema(timeline.validate.params.safeExtend({
      doc: z.looseObject({}).describe('A whole TimelineDoc, as in canvas_apply op timeline.set').optional(),
      ops: z.array(z.looseObject({})).min(1).max(TIMELINE_PATCH_LIMITS.opsPerPatch).describe('Timeline patch operations, each with its kind').optional(),
    })),
  }),
  'scene.propose': () => ({
    description: 'Proposes scene changes for the author to review and never changes the scene; baseRevision is the current scene revision, and a retry reuses the requestId. changes is abbreviated here: read guide({ topic: "scene" }) or vis_describe({ methods: ["scene.propose"] }) before the first call.',
    inputSchema: publicSchema(scene.propose.params.extend({
      changes: z.array(z.looseObject({})).min(1).max(97).describe('Each has target object or view with id and action update (with item) or delete, or target duration with durationS'),
    })),
  }),
}

/** Whether the listing of this mode already carries the complete parameters of a method other than canvas.apply. */
export function listsFullSchema(kind: SpaceKind, mode: McpListingMode, method: MethodName): boolean {
  return mode === 'wide' ? !(method in WIDE_COMPACT) : mcpCoreMethods(kind, mode).includes(method)
}

const coreDescription = (method: MethodName, kind: SpaceKind) => method === 'canvas.apply' ? CANVAS_APPLY_CORE[kind] : describeCapability(method, 'agent')!.description
const coreSchema = (method: MethodName, kind: SpaceKind, mode: McpListingMode) =>
  method === 'canvas.apply' ? (mode === 'c2' ? canvasApplyC2 : canvasApplyCore)[kind]() : agentInputSchema(method)

function listing(method: MethodName, kind: SpaceKind, mode: McpListingMode): McpToolListing {
  const compact = mode === 'wide' ? WIDE_COMPACT[method]?.() : undefined
  return {
    name: toolNameOf(method),
    description: compact?.description ?? (mode === 'c1-terse' || mode === 'c2' ? terseDescription(method, kind, mode) : coreDescription(method, kind)),
    inputSchema: compact?.inputSchema ?? coreSchema(method, kind, mode),
  }
}

/** The tools/list of every mode but flat. */
export function toolsForMode({ kind, allowed }: McpCatalog, mode: McpListingMode): McpToolListing[] {
  const methods = mode === 'wide' ? [...allowed] as MethodName[] : mcpCoreMethods(kind, mode).filter(method => allowed.has(method))
  return [...methods.map(method => listing(method, kind, mode)), ...metaListings[mode]()]
}

export const progressiveTools = (catalog: McpCatalog): McpToolListing[] => toolsForMode(catalog, 'progressive')

export type McpToolSchemas = {
  usage: string
  tools: Record<string, { tool: string; description: string; inputSchema: JsonSchema }>
  canvasOps?: Record<string, JsonSchema>
  /** Named but not included, so that the answer stays short */
  more?: string[]
  /** Unknown here or not admitted; deliberately not told apart */
  unavailable?: string[]
  $defs?: Record<string, JsonSchema>
}

const USAGE = 'Call tools that are not in your tool list with vis_call { method, params }; params follows inputSchema. Send canvasOps entries inside params.ops of method canvas.apply. "#/$defs/" points to $defs in this object.'
/** The canvas operations that the listing of this kind leaves to vis_describe and guides. A work has none. */
export const specialistCanvasOps = (kind: SpaceKind, mode: McpListingMode = 'progressive'): ReadonlySet<string> =>
  new Set(kind === 'project' ? Object.values(mcpDomains(mode)).flatMap(domain => domain.ops) : [])

export function mcpToolSchemas(catalog: McpCatalog, mode: McpListingMode, methods: readonly MethodName[], ops: readonly CanvasOpName[], extra: Pick<McpToolSchemas, 'more' | 'unavailable'> = {}): McpToolSchemas {
  const { schemas, $defs } = shareSchemas(Object.fromEntries([
    ...ops.map(op => [`op:${op}`, publicSchema(canvasOp(op))] as const), ...methods.map(method => [method, coreSchema(method, catalog.kind, mode)] as const),
  ]))
  return {
    usage: USAGE,
    tools: Object.fromEntries(methods.map(method => [method, { tool: toolNameOf(method), description: coreDescription(method, catalog.kind), inputSchema: schemas[method]! }])),
    ...(ops.length ? { canvasOps: Object.fromEntries(ops.map(op => [op, schemas[`op:${op}`]!])) } : {}),
    ...(extra.more?.length ? { more: extra.more } : {}), ...(extra.unavailable?.length ? { unavailable: extra.unavailable } : {}),
    ...($defs ? { $defs } : {}),
  }
}

/** What an area holds for this session. */
export function mcpArea(catalog: McpCatalog, domain: McpDomain, mode: McpListingMode = 'progressive'): { methods: MethodName[]; ops: CanvasOpName[] } {
  // In a work, what c2 adds to an area must not bring back an area that has nothing of its own there
  if (catalog.kind === 'work' && !MCP_DOMAINS[domain].methods.some(method => catalog.allowed.has(method))) return { methods: [], ops: [] }
  const spec = mcpDomains(mode)[domain], available = specialistCanvasOps(catalog.kind, mode)
  return { methods: spec.methods.filter(method => catalog.allowed.has(method)), ops: spec.ops.filter(op => available.has(op)) }
}

/** Without a request, the areas and their methods. Undefined when nothing asked for is available here. */
export function describeMcpTools(catalog: McpCatalog, request: z.infer<typeof VisDescribeParams>, mode: McpListingMode = 'progressive'): McpToolSchemas | { usage: string; domains: Record<string, string[]> } | undefined {
  const available = specialistCanvasOps(catalog.kind, mode)
  if (!request.methods && !request.domain) {
    return { usage: `Pass domain${mode === 'c2' ? ', methods or query' : ' or methods'} to read schemas.`, domains: Object.fromEntries(McpDomain.options.flatMap(domain => {
      const { methods, ops } = mcpArea(catalog, domain, mode)
      return methods.length || ops.length ? [[domain, [...methods, ...ops.map(op => `canvas.apply ${op}`)]]] : []
    })) }
  }
  const methods = new Set<MethodName>(), ops = new Set<CanvasOpName>(), unavailable: string[] = []
  if (request.domain) {
    const found = mcpArea(catalog, request.domain, mode)
    found.methods.forEach(method => methods.add(method))
    found.ops.forEach(op => ops.add(op))
  }
  for (const name of request.methods ?? []) {
    const method = resolveAgentMethod(name)
    if (method && catalog.allowed.has(method)) methods.add(method)
    else if (available.has(name)) ops.add(name as CanvasOpName)
    else unavailable.push(name)
  }
  if (!methods.size && !ops.size) return undefined
  return mcpToolSchemas(catalog, mode, [...methods], [...ops], { unavailable, ...(methods.has('canvas.apply') ? { more: [...available].filter(op => !ops.has(op as CanvasOpName)) } : {}) })
}

/** Schemas that travel with a guide, so reading it is enough for a first correct call. Tools already listed are left out. */
export function guideToolSchemas(catalog: McpCatalog, topic: GuideTopic, mode: McpListingMode = 'progressive'): McpToolSchemas | undefined {
  const spec = mcpDomains(mode)[topic], area = mcpArea(catalog, topic, mode)
  // canvas.apply is never part of an area: its operations are
  const methods = area.methods.filter(method => !listsFullSchema(catalog.kind, mode, method)), ops = area.ops
  const attached = spec.guide ?? spec
  // wide lists nearly everything, so what is left is the abbreviated tools: a guide carries all of those
  const included = { methods: methods.filter(method => mode === 'wide' || attached.methods.includes(method)), ops: ops.filter(op => attached.ops.includes(op)) }
  if (!included.methods.length && !included.ops.length) return undefined
  return mcpToolSchemas(catalog, mode, included.methods, included.ops, { more: [...methods.filter(method => !included.methods.includes(method)), ...ops.filter(op => !included.ops.includes(op))] })
}

/** A tool_call payload as if the tool behind vis_call had been called directly, so cards, labels and checks need no second path. */
export function unwrapVisCall(payload: unknown): unknown {
  if (!isSchema(payload) || typeof payload.name !== 'string') return payload
  // CodeBuddy calls every MCP tool through its own wrapper, which keeps its shape
  const lazy = payload.name === 'DeferExecuteTool' && isSchema(payload.input) && typeof payload.input.toolName === 'string'
  const outer = lazy ? (payload.input as JsonSchema).toolName as string : payload.name
  if (!/^(?:(?:Run )?mcp_+vis_+|vis\.)vis_call$/.test(outer)) return payload
  const call = parseVisCallParams(lazy ? (payload.input as JsonSchema).params : payload.input)
  const method = call.success ? resolveAgentMethod(call.data.method) : undefined
  if (!call.success || !method) return payload
  const name = outer.replace(/vis_call$/, toolNameOf(method))
  return { ...payload, ...(lazy ? { input: { ...payload.input as JsonSchema, toolName: name, params: call.data.params } } : { name, input: call.data.params }), via: 'vis_call' }
}
