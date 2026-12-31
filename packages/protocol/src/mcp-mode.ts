import { z } from 'zod'

/** Supported local `vis mcp` tool-listing modes (RFC 0066). `c1` is accepted as an alias for `progressive`. */
export const McpMode = z.enum(['progressive', 'flat', 'c1-terse', 'c2', 'wide'])
export type McpMode = z.infer<typeof McpMode>

/** Safe fallback for Agents not yet probed for native MCP deferral (RFC 0066). */
export const DEFAULT_AGENT_MCP_MODE: McpMode = 'c2'

export const MCP_MODE_ERROR = 'VIS_MCP_MODE must be progressive, c1, c1-terse, c2, wide or flat'

/** An unknown value is an error rather than a silent default, so a comparison never runs the wrong arm. */
export function parseMcpMode(value: string | undefined, fallback: McpMode): McpMode {
  if (value === undefined || value === '') return fallback
  if (value === 'c1') return 'progressive'
  const parsed = McpMode.safeParse(value)
  if (!parsed.success) throw new Error(MCP_MODE_ERROR)
  return parsed.data
}
