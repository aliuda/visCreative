import type { AgentCommand } from '@vis/protocol'

export type RawAgentCommand = {
  name: string
  description?: string | undefined
  argumentHint?: string | undefined
  execution?: 'compact' | 'prompt' | undefined
}

const VALID_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/

/**
 * Native commands that conflict with host-managed controls, session lifecycle, or sandbox/MCP boundaries.
 * Filtered centrally so every harness follows the same boundary even when advertising new built-ins.
 */
export const BLOCKED_NATIVE_COMMANDS: ReadonlySet<string> = new Set([
  // Session lifecycle & terminal exit
  'clear', 'new', 'reset', 'resume', 'exit', 'quit', 'logout', 'login', 'auth',
  'upgrade', 'update', 'install', 'uninstall', 'terminal-setup', 'statusline',
  'ide', 'chrome', 'desktop', 'mobile', 'remote', 'remote-control', 'init-shell',
  // Host-managed model, effort, speed, approval, sandbox, MCP, skills & memory
  'model', 'models', 'effort', 'fast', 'speed', 'permissions', 'permission',
  'approval', 'approvals', 'sandbox', 'config', 'settings', 'theme', 'vim',
  'keybindings', 'hooks', 'mcp', 'add-dir', 'memory', 'agents', 'skills',
  'plugin', 'plugins', 'reload-plugins', 'output-style', 'privacy-settings',
  'extra-usage', 'rate-limit-options', 'passes', 'stickers',
])

const COMPACT_FALLBACK_DESCRIPTION = 'Compact conversation context'

export function filterAgentCommands(
  raw: readonly RawAgentCommand[],
  opts?: { terminalOnly?: readonly string[] | undefined; compactSupported?: boolean | undefined },
): AgentCommand[] {
  const blocked = new Set<string>(BLOCKED_NATIVE_COMMANDS)
  for (const name of opts?.terminalOnly ?? []) {
    const clean = name.trim().replace(/^\/+/, '').toLowerCase()
    if (clean) blocked.add(clean)
  }
  const seen = new Map<string, AgentCommand>()
  for (const item of raw) {
    if (typeof item?.name !== 'string') continue
    const name = item.name.trim().replace(/^\/+/, '')
    if (!name || name.length > 64 || !VALID_COMMAND_NAME.test(name)) continue
    const key = name.toLowerCase()
    if (blocked.has(key) || seen.has(key)) continue
    const description = typeof item.description === 'string' ? item.description.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
    const hint = typeof item.argumentHint === 'string' ? item.argumentHint.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
    const execution: 'compact' | 'prompt' = key === 'compact' && opts?.compactSupported ? 'compact' : item.execution === 'compact' && opts?.compactSupported ? 'compact' : 'prompt'
    seen.set(key, {
      name,
      description,
      ...(hint && execution !== 'compact' ? { argumentHint: hint } : {}),
      execution,
    })
  }
  if (opts?.compactSupported && !seen.has('compact')) {
    seen.set('compact', { name: 'compact', description: COMPACT_FALLBACK_DESCRIPTION, execution: 'compact' })
  }
  // Keep /compact first when present; preserve harness order for everything else
  const compact = seen.get('compact')
  const rest = [...seen.entries()].filter(([key]) => key !== 'compact').map(([, command]) => command)
  return compact ? [compact, ...rest] : rest
}

/** Match a whole-message native slash command against the session's allowed prompt-executed commands. */
export function parseNativeCommand(text: string, commands: readonly AgentCommand[]): { command: AgentCommand; args: string } | null {
  const match = /^\/([A-Za-z0-9][A-Za-z0-9:_-]*)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return null
  const typed = match[1]!.toLowerCase()
  const command = commands.find(item => item.execution === 'prompt' && item.name.toLowerCase() === typed)
  if (!command) return null
  return { command, args: (match[2] ?? '').trim() }
}

/** Format a verified native command as a bare slash message for the harness. */
export function formatNativeCommand(command: { name: string; args: string }): string {
  return command.args ? `/${command.name} ${command.args}` : `/${command.name}`
}

/** Parse ACP available_commands_update entries into RawAgentCommand records. */
export function acpCommandsFromUpdate(update: unknown): RawAgentCommand[] | null {
  if (!update || typeof update !== 'object') return null
  const record = update as Record<string, unknown>
  if (record.sessionUpdate !== 'available_commands_update' || !Array.isArray(record.availableCommands)) return null
  const result: RawAgentCommand[] = []
  for (const entry of record.availableCommands) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    if (typeof item.name !== 'string') continue
    const input = item.input && typeof item.input === 'object' ? item.input as Record<string, unknown> : undefined
    result.push({
      name: item.name,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(typeof input?.hint === 'string' ? { argumentHint: input.hint } : {}),
    })
  }
  return result
}
