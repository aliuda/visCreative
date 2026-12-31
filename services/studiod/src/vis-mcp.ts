import { join } from 'node:path'
import { DEFAULT_AGENT_MCP_MODE, parseMcpMode, type McpMode } from '@vis/protocol'

/** Build the local vis MCP command for an Agent; VIS_MCP_MODE overrides every adapter default (RFC 0066). */
export function visMcpCommand(cliBinDir: string, options?: { defaultMode?: McpMode | undefined; envMode?: string | undefined; execPath?: string | undefined }) {
  const mode = parseMcpMode(options?.envMode, options?.defaultMode ?? DEFAULT_AGENT_MCP_MODE)
  return { command: options?.execPath ?? process.execPath, args: [join(cliBinDir, 'vis.mjs'), 'mcp', `--mode=${mode}`] }
}
