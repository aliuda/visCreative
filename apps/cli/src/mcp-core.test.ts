import { describe, expect, it } from 'vitest'
import { serveMcp } from './mcp'
import { createMcpProtocolServer, serveMcpLines } from './mcp-core'

// Split inside a line on purpose: framing must buffer until the newline, and the last line needs no newline at all
const INPUT = [
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n{"jsonrpc":"2.0","id":2,"met',
  'hod":"initialize","params":{"protocolVersion":"1999-01-01"}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
  '\n   \nnot json\n{"jsonrpc":"2.0","id":"p","method":"ping"}\n{"jsonrpc":"2.0","id":3,"method":"foo/bar"}\n',
  '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope","arguments":{}}}\n{"jsonrpc":"2.0","id":null,"method":"ping"}\n',
  '{"jsonrpc":"2.0","id":5,"method":"ping"}',
]

async function* chunks(parts: string[]) { for (const part of parts) yield part }

async function framesOf(serve: (input: AsyncIterable<string>, write: (line: string) => void) => Promise<void>) {
  const lines: string[] = []
  await serve(chunks(INPUT), line => lines.push(line))
  expect(lines.every(line => line.endsWith('\n') && !line.slice(0, -1).includes('\n'))).toBe(true)
  return lines.map(line => JSON.parse(line)).sort((a, b) => JSON.stringify(a.id).localeCompare(JSON.stringify(b.id)))
}

// The frames the local `vis mcp` produced before the framing moved to mcp-core (checked against the old mcp.ts)
const LOCAL_GOLDEN = [
  { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'vis', version: '0.0.0' } } },
  { jsonrpc: '2.0', id: 2, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'vis', version: '0.0.0' } } },
  { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'Unknown method foo/bar' } },
  { jsonrpc: '2.0', id: 4, result: { content: [{ type: 'text', text: JSON.stringify({ error: { code: 'invalid_params', message: 'Unknown tool nope' } }) }], isError: true } },
  { jsonrpc: '2.0', id: 5, result: {} },
  { jsonrpc: '2.0', id: 'p', result: {} },
  { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Cannot parse JSON' } },
].sort((a, b) => JSON.stringify(a.id).localeCompare(JSON.stringify(b.id)))

describe('mcp-core framing', () => {
  it('local vis mcp keeps its frames, versions and fallback unchanged', async () => {
    expect(await framesOf((input, write) => serveMcp({}, input, write))).toEqual(LOCAL_GOLDEN)
  })

  it('another provider gets the same framing with its own versions and fallback', async () => {
    let closed = 0
    const server = createMcpProtocolServer({
      versions: ['2025-11-25', '2025-06-18'], fallbackVersion: '2025-11-25', serverInfo: { name: 'other', version: '1' },
      listTools: () => [], callTool: async () => ({ content: [] }), close: () => { closed++ },
    })
    const frames = await framesOf((input, write) => serveMcpLines(server, input, write))
    expect(frames.find(f => f.id === 1).result.protocolVersion).toBe('2025-11-25')
    expect(frames.find(f => f.id === 2).result).toMatchObject({ protocolVersion: '2025-11-25', serverInfo: { name: 'other' } })
    expect(frames.map(f => f.id)).toEqual(LOCAL_GOLDEN.map(f => f.id))
    expect(closed).toBe(1)
  })
})
