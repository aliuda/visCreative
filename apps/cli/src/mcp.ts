import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { normalizeCanvasInputs } from './canvas-inputs'
import { formatParamsError } from './param-errors'
import { randomUUID } from 'node:crypto'
import {
  agentInputSchema, describeCapability, describeMcpTools, guideToolSchemas, listCapabilities, listsFullSchema, mcpCatalog, MCP_MODE_ERROR, METHODS, parseMcpMode,
  parseVisCallParams, parseVisDescribeParams, resolveAgentMethod, searchMcpTools, specialistCanvasOps, toolNameOf, toolsForMode,
  type GuideTopic, type McpCatalog, type McpListingMode, type McpMode, type MethodName,
} from '@vis/protocol'
import { connect, RpcCallError, type RpcClient } from './client'
import { createMcpProtocolServer, serveMcpLines, toolError, type McpServer, type McpTool } from './mcp-core'

// stdio MCP server: tools come from the capability table for Codex, DeepSeek Harness, and other agents (0005 "Capability entry point: MCP")
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'vis', version: '0.0.0' }

export type { McpServer } from './mcp-core'
export { toolNameOf } from '@vis/protocol'

/** Arguments of the local `vis mcp`. Anything unexpected is an error, so a comparison never runs the wrong arm. */
export function parseMcpCliArgs(args: readonly string[]): { mode?: McpMode } {
  let mode: McpMode | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg !== '--mode' && !arg.startsWith('--mode=')) {
      // Only an option name is repeated back: a stray value could be a pasted token
      throw new Error(arg.startsWith('--') ? `Unknown option for vis mcp: ${arg.split('=')[0]}` : 'vis mcp takes no arguments other than --mode')
    }
    if (mode !== undefined) throw new Error('--mode may be given only once')
    const value = arg === '--mode' ? args[++index] : arg.slice('--mode='.length)
    // An empty value would otherwise fall back to the default, and the parse error names the variable rather than the flag
    const refused = MCP_MODE_ERROR.replace('VIS_MCP_MODE', '--mode')
    if (!value) throw new Error(refused)
    try { mode = parseMcpMode(value, 'flat') } catch { throw new Error(refused) }
  }
  return mode === undefined ? {} : { mode }
}

function buildTools(): Map<string, { method: MethodName; tool: McpTool }> {
  const tools = new Map<string, { method: MethodName; tool: McpTool }>()
  for (const entry of listCapabilities('agent')) {
    const method = entry.method as MethodName
    // The capability catalog is tools/list itself; do not expose it twice
    if (method.startsWith('capabilities.')) continue
    const name = toolNameOf(method)
    tools.set(name, { method, tool: { name, description: describeCapability(method, 'agent')!.description, inputSchema: agentInputSchema(method) } })
  }
  return tools
}

export function createMcpServer(env: Record<string, string | undefined>): McpServer {
  const mode = parseMcpMode(env.VIS_MCP_MODE, 'flat')
  /** Undefined in flat mode, which has no meta tools, guide attachments or hints. */
  const listing: McpListingMode | undefined = mode === 'flat' ? undefined : mode
  const socketPath = env.VIS_SOCKET ?? (env.VIS_DATA_DIR ? studiodEndpoint(env.VIS_DATA_DIR) : undefined)
  const tools = buildTools()
  let client: Promise<RpcClient> | undefined
  /** The last catalog the gateway answered with, kept as long as its connection. */
  let known: McpCatalog | undefined

  function disconnected(): void {
    client = undefined
    known = undefined
  }

  function studiod(): Promise<RpcClient> {
    if (!socketPath || !env.VIS_AGENT_TOKEN) return Promise.reject(new RpcCallError('invalid_params', 'VIS_SOCKET and VIS_AGENT_TOKEN must be set'))
    client ??= connect({ socketPath, credential: { kind: 'agent', token: env.VIS_AGENT_TOKEN } })
    // Reconnect on the next call after a connection failure or disconnect
    client.catch(disconnected)
    return client
  }

  /** Asks what the gateway admits for this session. Offline there is nobody to ask, so the whole agent table stands in. */
  async function catalog(): Promise<McpCatalog> {
    if (!socketPath || !env.VIS_AGENT_TOKEN) return mcpCatalog(listCapabilities('agent'))
    try {
      const rpc = await studiod()
      known = mcpCatalog(METHODS['capabilities.list'].result.parse(await rpc.call('capabilities.list', {})).capabilities)
      return known
    } catch (error) {
      if (error instanceof RpcCallError && error.code === 'unavailable') disconnected()
      throw error
    }
  }

  /** For additions to an answer, which are not worth another round trip, or a failure when the catalog cannot be read. */
  const knownCatalog = (): Promise<McpCatalog | undefined> => known ? Promise.resolve(known) : catalog().catch(() => undefined)

  function rpcFailure(error: unknown, requestId?: unknown) {
    if (error instanceof RpcCallError) {
      if (error.code === 'unavailable') disconnected()
      return toolError(error.code, error.message, requestId, error.conflicts, error.data)
    }
    return toolError('unavailable', error instanceof Error ? error.message : String(error), requestId)
  }

  async function invoke(method: MethodName, args: unknown) {
    let params: Record<string, unknown> = { ...(args && typeof args === 'object' ? args : {}) }
    const schema = tools.get(toolNameOf(method))!.tool.inputSchema as { properties?: Record<string, unknown> }
    if (schema.properties && Object.hasOwn(schema.properties, 'requestId') && params.requestId === undefined) params.requestId = randomUUID()
    if (method === 'canvas.apply') {
      try { params = normalizeCanvasInputs(params) } catch (error) { return toolError('invalid_params', (error as Error).message, params.requestId) }
    }
    const checked = METHODS[method].params.safeParse(params)
    if (!checked.success) {
      const found = listing && await knownCatalog()
      return toolError('invalid_params', formatParamsError(method, checked.error, params), params.requestId, undefined, found && schemaHint(found, listing!, method, params))
    }
    try {
      const rpc = await studiod()
      const result = await rpc.call(method, checked.data)
      let output = params.requestId === undefined ? result : { ...(result as object), requestId: params.requestId }
      const topic = listing && method === 'guide.get' ? (checked.data as { topic?: GuideTopic }).topic : undefined
      if (topic) {
        // The guide is still worth reading when the schemas cannot be fetched
        const found = await knownCatalog()
        const toolSchemas = found && guideToolSchemas(found, topic, listing)
        if (toolSchemas) output = { ...(output as object), toolSchemas }
      }
      return { content: [{ type: 'text', text: JSON.stringify(output) }] }
    } catch (error) {
      return rpcFailure(error, params.requestId)
    }
  }

  async function describeTools(args: unknown, listing: McpListingMode) {
    const parsed = parseVisDescribeParams(args ?? {}, listing)
    if (!parsed.success) return toolError('invalid_params', formatParamsError('vis_describe', parsed.error, {}))
    const { query, domain } = parsed.data
    try {
      const found = await catalog()
      const described = query === undefined ? describeMcpTools(found, parsed.data, listing) : searchMcpTools(found, query, { domain, mode: listing })
      if (!described) return toolError('not_found', 'None of these tools are available here')
      return { content: [{ type: 'text', text: JSON.stringify(described) }] }
    } catch (error) {
      return rpcFailure(error)
    }
  }

  async function callTool(name: string, args: unknown) {
    if (listing && name === 'vis_describe') return describeTools(args, listing)
    if (listing && name === 'vis_call') {
      const parsed = parseVisCallParams(args ?? {})
      if (!parsed.success) return toolError('invalid_params', formatParamsError('vis_call', parsed.error, {}))
      const method = resolveAgentMethod(parsed.data.method)
      if (!method) return toolError('invalid_params', `Unknown method ${parsed.data.method}; vis_describe lists what is available`)
      return invoke(method, parsed.data.params)
    }
    // Every tool stays callable by name in every mode, listed or not
    const entry = tools.get(name)
    if (!entry) return toolError('invalid_params', `Unknown tool ${name}`)
    return invoke(entry.method, args)
  }

  return createMcpProtocolServer({
    versions: SUPPORTED_VERSIONS,
    fallbackVersion: SUPPORTED_VERSIONS[1]!,
    serverInfo: SERVER_INFO,
    async listTools() {
      if (listing) return toolsForMode(await catalog(), listing)
      if (!socketPath || !env.VIS_AGENT_TOKEN) return [...tools.values()].map(t => t.tool)
      // Generate from the caller capabilities returned by the gateway; the client does not infer permissions.
      const rpc = await studiod()
      const { capabilities } = METHODS['capabilities.list'].result.parse(await rpc.call('capabilities.list', {}))
      const allowed = new Set(capabilities.map(capability => capability.method))
      return [...tools.values()].filter(entry => allowed.has(entry.method)).map(entry => entry.tool)
    },
    callTool,
    close() {
      void client?.then(c => c.close(), () => {})
    },
  })
}

/**
 * A listing may leave parameters out or abbreviate them, so a local validation error says where to read them.
 * Only names that vis_describe answers for this session: a work must not be sent after project schemas.
 */
function schemaHint({ kind, allowed }: McpCatalog, listing: McpListingMode, method: MethodName, params: Record<string, unknown>): { hint: string } | undefined {
  let names: string[]
  if (method === 'canvas.apply') {
    const specialist = specialistCanvasOps(kind, listing)
    const ops = Array.isArray(params.ops) ? params.ops.map(op => (op as { op?: unknown } | null)?.op) : []
    // vis_describe takes at most eight names
    names = [...new Set(ops.filter((op): op is string => typeof op === 'string' && specialist.has(op)))].slice(0, 8)
  } else {
    names = !listsFullSchema(kind, listing, method) && allowed.has(method) ? [method] : []
  }
  return names.length ? { hint: `Read the exact parameters with vis_describe ${JSON.stringify({ methods: names })}` } : undefined
}

/** Reads stdin line by line and replies to each request; writes responses in completion order */
export async function serveMcp(env: Record<string, string | undefined>, input: AsyncIterable<string>, write: (line: string) => void): Promise<void> {
  await serveMcpLines(createMcpServer(env), input, write)
}
