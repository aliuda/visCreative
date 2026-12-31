import type { AgentKind, AgentModelOption } from '@vis/protocol'
import type { DispatchInput } from '../runtime-port'
import type { prepareSandbox, SandboxAgent } from '../sandbox'
import type { AcpChoice, AcpConfigOption } from './config'

export type PreparedSandbox = ReturnType<typeof prepareSandbox>

export type AcpPreparedTurn = {
  sessionId: string
  cwd: string
  sandbox: PreparedSandbox
  /** Why the profile kept its Keychain sign-in closed for this launch, when it did. */
  keychainBlocked?: string
  /** With the Keychain open: the verified executable the launch must start, checked again just before it starts. */
  keychainClient?: AcpKeychainClient
  work?: DispatchInput['workContext']
  /** Folders for the Agent's own skill discovery; absent without a project. */
  skillRoots?: readonly string[]
}

/** A verified executable: its canonical path and the identity of the file that passed the check. */
export type AcpKeychainClient = { path: string; dev: number; ino: number; size: number; mtimeMs: number }

export type AcpKeychainRequest = {
  clients: readonly AcpKeychainClient[]
  lockedPaths: readonly string[]
  hiddenNames: readonly string[]
  /** A runtime directory for Keychain launches only, so launches without the Keychain locks never write it. */
  dataRuntimeDirectory?: SandboxAgent['dataRuntimeDirectory']
} | { blocked: string } | undefined

export type AcpToolCall = Record<string, any>

export type AcpToolClassification = {
  kind: 'execute' | 'edit' | 'delete' | 'move' | 'fetch' | 'read' | 'other'
  /** Omit when the native command's directory cannot be determined. */
  cwd?: string
  /** Complete native write targets; descriptive ACP locations alone are insufficient. */
  paths?: string[]
  autoApprovalBlocked?: boolean
  /** The profile verified this tool's native identity as a vis MCP tool. */
  visTool?: boolean
}

export type AcpAgentProfile = {
  kind: AgentKind
  label: string
  /** Native executable name, used for connection diagnostics. */
  processLabel: string
  sandbox: SandboxAgent
  /**
   * macOS: lets this launch read the Agent's own Keychain sign-in (`SandboxAgent.keychainClients`, `keychainLockedPaths` and
   * `keychainHiddenNames`), or names why it cannot. The reason is a short non-secret token for the daemon log and
   * `authRequiredMessage`; the runtime reports `sandbox` when the sandbox itself refused the request. It may verify the
   * clients asynchronously; the sandbox is built and the launch started right after it settles. `admissible` says whether
   * the sandbox would accept a canonical client at all, so a client any sandbox can write is refused before it is verified.
   */
  keychain?(context: { env: NodeJS.ProcessEnv; admissible(path: string): boolean }): AcpKeychainRequest | Promise<AcpKeychainRequest>
  /** Per-session launch files, retained for turns and removed after probes. */
  sessionFiles?(prepared: AcpPreparedTurn): { path: string; content: string }[]
  launch(prepared: AcpPreparedTurn): { command: string; args: string[] }
  /** Headless ACP authentication deliberately selected by the author. */
  authMethod?(env: NodeJS.ProcessEnv): string | undefined
  /** Non-secret name of the authentication mode the environment selects, for daemon-log diagnostics. */
  authMode?(env: NodeJS.ProcessEnv): string
  /**
   * Stable English sentence that replaces the Agent's `-32000 Authentication required`; the UI localizes it by exact text.
   * It may depend on the prepared launch, such as why the Agent's Keychain sign-in stayed out of reach.
   */
  authRequiredMessage?: string | ((prepared: AcpPreparedTurn) => string)
  /** Environment credentials whose echoes must never reach transcripts or errors. */
  secretEnv?: readonly string[]
  /** Environment URLs, such as proxies, whose embedded `user:password@` must never reach transcripts or errors. */
  credentialUrlEnv?: readonly string[]
  /** Optional ACP `_meta` sent on `session/new` and resume requests that attach MCP servers. */
  sessionMeta?: Record<string, unknown>
  instructions: 'launch' | 'prompt'
  /** True only when the Agent itself disables mutating tools in read-only fallback (dsh's overlay disables writes, edits and risky tools, with approval never). */
  readOnlyEnforcedByAgent?: boolean
  config: { model?: string; effort?: string; permission?: { id: string; ask: string } }
  classifyTool(tool: AcpToolCall, cwd: string): AcpToolClassification
  permissionSummary?: string
  itemPrefix: string
  resume: 'session/resume' | 'session/load'
  defaultEffort(option: AcpConfigOption): string
  modelOption?(choice: AcpChoice, options: unknown, defaultModel: string): AgentModelOption
}
