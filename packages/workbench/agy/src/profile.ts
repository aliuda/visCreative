import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { AGENT_MCP_TOOL_NAMES } from '@vis/protocol'
import { MCP_SERVER, type AcpAgentProfile, type AcpToolCall, type AcpToolClassification } from '@vis/workbench-core'
import { adcEnvironment, agyAuthRequired, agyDescriptor, agyKeychainBinary, agyKeychainUnavailable, agyKeychainRuntime, agySandbox, agySandboxRequired, agySettings, proxyEnvironment } from './descriptor'
import { agyHiddenNames, agyKeychainClient, agyRuntimeCustomizations, resetAgyCustomizations } from './keychain'
import { resolveAgy, type ResolveAgyOptions } from './resolve'

const visTools = new Set(AGENT_MCP_TOOL_NAMES.map(name => `mcp_${MCP_SERVER}_${name}`))

function writePaths(tool: AcpToolCall): string[] | undefined {
  const path = tool.rawInput?.Path
  // agy interprets relative file paths from its virtual filesystem root. Keep them manual, along with unproven aliases.
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)) return
  if (tool.args?.Path !== undefined && tool.args.Path !== path) return
  if (tool.locations !== undefined && (!Array.isArray(tool.locations) || !tool.locations.every(location => location?.path === path))) return
  return [path]
}

export function classifyAgyTool(tool: AcpToolCall): AcpToolClassification {
  switch (tool.name) {
    case 'run_command': return { kind: 'execute' }
    case 'write_file':
    case 'edit_file': {
      const paths = writePaths(tool)
      return { kind: 'edit', ...(paths ? { paths } : {}) }
    }
    case 'read_file': return { kind: 'read' }
    case 'search_web': return { kind: 'fetch' }
    default:
      // agy 1.5.20 reports the native name with single separators, including in permission requests.
      if (tool.kind === 'other' && visTools.has(tool.name)) return { kind: 'other', visTool: true }
      return { kind: 'other', autoApprovalBlocked: true }
  }
}

function managedDirectory(dir: string) {
  try { mkdirSync(dir, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const entry = lstatSync(dir)
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Antigravity profile directory is unsafe')
  return dir
}

function writeSettings(dataDir: string, apiKey: boolean, runtime: string) {
  const agents = managedDirectory(join(realpathSync(dataDir), 'agents'))
  const root = managedDirectory(join(agents, basename(runtime)))
  const settings = join(root, agySettings)
  managedDirectory(dirname(settings))
  try {
    const entry = lstatSync(settings)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Antigravity settings path is unsafe')
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  // Never read settings from disk. Replace the app-owned file atomically, including after an interrupted launch.
  const temp = `${settings}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify({ toolPermission: 'strict', agentMode: 'default', ...(apiKey ? { modelProvider: 'gemini' } : {}) }), { mode: 0o600, flag: 'wx' })
    renameSync(temp, settings)
  } finally { rmSync(temp, { force: true }) }
  return root
}

/** Precedence: a nonblank API key, then opted-in ADC, then the CLI's own sign-in. */
export function agyAuthMode(env: Record<string, string | undefined>): 'api-key' | 'adc' | 'sign-in' {
  if (env.GEMINI_API_KEY?.trim()) return 'api-key'
  return env.AGY_ADC_AUTH === 'true' ? 'adc' : 'sign-in'
}

export function agyProfile(options: ResolveAgyOptions & { dataDir: string }): AcpAgentProfile {
  return {
    kind: agyDescriptor.kind,
    label: agyDescriptor.label,
    processLabel: 'agy',
    sandbox: agySandbox,
    launch: ({ sandbox }) => {
      // A Keychain launch starts exactly the executable that was verified, never a fresh lookup of VIS_AGY_PATH or PATH.
      const command = sandbox.keychainClients?.[0] ?? resolveAgy(options)
      if (!command) throw new Error('Antigravity CLI was not found. Install agy or set VIS_AGY_PATH')
      const { env } = sandbox
      // Each mode receives only its own variables.
      const mode = agyAuthMode(env)
      const apiKey = mode === 'api-key' ? env.GEMINI_API_KEY!.trim() : undefined
      if (apiKey) {
        env.GEMINI_API_KEY = apiKey
        for (const key of adcEnvironment) delete env[key]
      } else {
        delete env.GEMINI_API_KEY
        // agy keeps its sign-in outside the settings directory, so the strict app-owned profile still applies to it.
        if (mode !== 'adc') for (const key of adcEnvironment) delete env[key]
      }
      // A blank proxy means none. Keep both cases: POSIX tools may read only the lowercase name, and on Windows spawn already
      // passes a single entry per case-insensitive name.
      for (const key of proxyEnvironment) if (env[key] !== undefined && !env[key]!.trim()) delete env[key]
      // modelProvider: gemini selects the API-key backend; a signed-in launch with it fails with Authentication required.
      // A launch with the Keychain open uses its own runtime directory, which nothing without the Keychain locks can write.
      const root = writeSettings(options.dataDir, Boolean(apiKey), sandbox.keychain ? agyKeychainRuntime : agySandbox.dataRuntimeDirectory!)
      // On macOS agy only runs under Seatbelt, which keeps every launch without the Keychain locks out of that directory.
      if (process.platform === 'darwin' && !sandbox.policy && sandbox.notice !== undefined) throw new Error(agySandboxRequired)
      return { command, args: ['acp', '--gemini-dir', root, '--include-default-customizations=false', '--disable-telemetry', '--log-file', devNull] }
    },
    // On macOS agy keeps its sign-in in the login Keychain and reads it through /usr/bin/security. Only the sign-in mode gets
    // that narrow Seatbelt exception; key and ADC launches keep the Keychain fully blocked.
    keychain: async ({ env, admissible }) => {
      if (agyAuthMode(env) !== 'sign-in') return
      const command = resolveAgy(options)
      const binary = command ? await agyKeychainClient(command, { admissible }) : undefined
      if (!binary || 'blocked' in binary) return binary
      if (!resetAgyCustomizations(join(realpathSync(options.dataDir), agyKeychainRuntime))) return { blocked: 'runtime' }
      return { clients: [binary.client], lockedPaths: agyRuntimeCustomizations, hiddenNames: agyHiddenNames, dataRuntimeDirectory: agyKeychainRuntime }
    },
    authMode: agyAuthMode,
    authMethod: env => agyAuthMode(env) === 'adc' ? 'agent-platform' : undefined,
    // Telling the author to sign in again would be wrong when the sandbox, not a missing sign-in, kept agy from reading it.
    authRequiredMessage: ({ sandbox, keychainBlocked }) => !sandbox.policy || sandbox.keychain || !keychainBlocked ? agyAuthRequired
      : keychainBlocked === 'wrapper' || keychainBlocked === 'unsigned' ? agyKeychainBinary : agyKeychainUnavailable,
    secretEnv: ['GEMINI_API_KEY'],
    // NO_PROXY is a host bypass list, not a URL, so it is forwarded but never parsed for credentials.
    credentialUrlEnv: proxyEnvironment.filter(key => !/^no_proxy$/i.test(key)),
    // agy 1.5.26+ defers MCP tools behind call_mcp_tool and local schema files by default; opting the small c2 vis server
    // into eager loading preserves native mcp_vis_* auto-approval without dropping tools or opening file-read exceptions (RFC 0066).
    sessionMeta: { antigravity: { eagerMcpServers: [MCP_SERVER] } },
    instructions: 'prompt',
    config: { model: 'model', effort: 'thought_level', permission: { id: 'mode', ask: 'default' } },
    classifyTool: classifyAgyTool,
    itemPrefix: agyDescriptor.kind,
    resume: 'session/resume',
    defaultEffort: option => option.currentValue,
  }
}
