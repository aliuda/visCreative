// stdio MCP plumbing shared by the local `vis mcp` server and the `vis mcp --cloud` bridge: newline-delimited JSON-RPC
// framing, the handshake and the tool error shape. Each server brings its own tools and transport.
import type { ErrorData } from '@vis/protocol'

export type JsonRpcMessage = { jsonrpc?: string; id?: string | number | null; method?: string; params?: unknown }
export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> }

export type McpServer = {
  /** Handles one client message; returns undefined for notifications */
  handle(message: JsonRpcMessage): Promise<object | undefined>
  close(): void
}

export type McpToolProvider = {
  /** Versions in preference order; `fallbackVersion` answers clients asking for one we do not speak */
  versions: readonly string[]
  fallbackVersion: string
  serverInfo: { name: string; version: string }
  listTools(): Promise<McpTool[]> | McpTool[]
  callTool(name: string, args: unknown): Promise<object>
  close?(): void
}

export function createMcpProtocolServer(provider: McpToolProvider): McpServer {
  async function dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion
        const protocolVersion = typeof requested === 'string' && provider.versions.includes(requested) ? requested : provider.fallbackVersion
        return { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: provider.serverInfo }
      }
      case 'ping': return {}
      case 'tools/list': return { tools: await provider.listTools() }
      case 'tools/call': {
        const p = params as { name?: unknown; arguments?: unknown } | undefined
        return provider.callTool(typeof p?.name === 'string' ? p.name : '', p?.arguments)
      }
      default: throw Object.assign(new Error(`Unknown method ${method}`), { rpcCode: -32601 })
    }
  }

  return {
    async handle(message) {
      if (typeof message.method !== 'string') return undefined
      const id = message.id
      if (id === undefined || id === null) return undefined
      try {
        return { jsonrpc: '2.0', id, result: await dispatch(message.method, message.params) }
      } catch (error) {
        return { jsonrpc: '2.0', id, error: { code: (error as { rpcCode?: number }).rpcCode ?? -32603, message: (error as Error).message } }
      }
    },
    close() { provider.close?.() },
  }
}

export function toolError(code: string, message: string, requestId?: unknown, conflicts?: unknown, data?: Pick<Partial<ErrorData>, 'reason' | 'params' | 'hint' | 'refused'>) {
  const error = { code, message, ...(conflicts !== undefined ? { conflicts } : {}),
    ...(data?.reason !== undefined ? { reason: data.reason } : {}), ...(data?.params !== undefined ? { params: data.params } : {}),
    ...(data?.hint !== undefined ? { hint: data.hint } : {}), ...(data?.refused !== undefined ? { refused: data.refused } : {}) }
  return { content: [{ type: 'text', text: JSON.stringify({ error, ...(requestId === undefined ? {} : { requestId }) }) }], isError: true }
}

/** Reads stdin line by line and replies to each request; writes responses in completion order */
export async function serveMcpLines(server: McpServer, input: AsyncIterable<string>, write: (line: string) => void): Promise<void> {
  const inflight = new Set<Promise<void>>()
  let buffer = ''
  const onLine = (line: string) => {
    if (!line.trim()) return
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line)
    } catch {
      write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Cannot parse JSON' } })}\n`)
      return
    }
    const task = server.handle(message).then(response => { if (response) write(`${JSON.stringify(response)}\n`) })
    inflight.add(task)
    void task.finally(() => inflight.delete(task))
  }
  for await (const chunk of input) {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      onLine(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
    }
  }
  onLine(buffer)
  await Promise.all(inflight)
  server.close()
}
