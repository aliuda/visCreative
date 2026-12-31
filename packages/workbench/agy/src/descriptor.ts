import type { McpMode } from '@vis/protocol'
import type { AcpAgentProfile, AgentDescriptor } from '@vis/workbench-core'
import { installHint, usageHint } from './messages'

export const adcEnvironment = ['AGY_ADC_AUTH', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS'] as const
// agy reaches Google only through the host proxy on proxy-required networks; without these session/new stalls.
// Connection settings, not credentials: forwarded in every auth mode, blank values dropped, userinfo scrubbed from output.
export const proxyEnvironment = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'] as const
const authEnvironment = ['GEMINI_API_KEY', ...adcEnvironment]
const launchEnvironment = [...authEnvironment, ...proxyEnvironment]

export const agyDescriptor: AgentDescriptor = {
  kind: 'agy',
  label: 'Antigravity',
  icon: ['M3 20 10 6a1 1 0 0 1 2 0l7 14M6 15h10', 'M17 6h4m-2-2v4'],
  homepage: 'https://antigravity.google/docs/ide/extensions/acp/',
  install: { hint: installHint },
  usageHint,
  envPassthrough: launchEnvironment,
  // The app-owned --gemini-dir still reuses the CLI's sign-in, which lives outside it: in Credential Manager on Windows and in
  // the login Keychain on macOS (both probed with 1.5.20). Seatbelt keeps denying ~/.gemini; on macOS only the sign-in mode
  // lets the directly started, Google-signed binary start /usr/bin/security, with agy's own MCP, hook and plugin
  // configuration locked and every .agent* name hidden (see keychain.ts and RFC 0041). Never relax this further.
  forbiddenPaths: ['~/.gemini'],
  capabilities: { resume: true, interrupt: true, models: true, effort: true, approvals: true },
}

export const agySettings = 'antigravity-cli/settings.json'

/** Replaces agy's `-32000 Authentication required`; ui-kit localizes this exact text. */
export const agyAuthRequired = 'Antigravity is not signed in. Run agy in a terminal to sign in, set GEMINI_API_KEY or configure Enterprise ADC, then retry'
/** The macOS sandbox kept the Keychain closed because the command is not the Google-signed binary; signing in again would not help. */
export const agyKeychainBinary = 'Antigravity can reuse your agy sign-in on macOS only when visCreative starts the official Google-signed agy binary itself, not a wrapper script. Set VIS_AGY_PATH to that binary and, if you need a proxy, set HTTP_PROXY and HTTPS_PROXY for studiod, or set GEMINI_API_KEY or configure Enterprise ADC. Then restart visCreative'
/** The macOS sandbox could not lock agy's own configuration for this launch, for example after an unlocked agy launch. */
export const agyKeychainUnavailable = 'Antigravity cannot reuse your agy sign-in on macOS right now because visCreative could not lock the configuration agy starts programs from. Keep the agy binary outside your workspaces, the folders of other Agents and the visCreative data directory, then retry, or set GEMINI_API_KEY or configure Enterprise ADC'
/** macOS launches outside Seatbelt, such as from a workspace the sandbox cannot admit, are refused rather than run unlocked. */
export const agySandboxRequired = 'Antigravity cannot start on macOS without the visCreative sandbox, which this workspace cannot use'

export const agySandbox: AcpAgentProfile['sandbox'] = {
  envPassthrough: launchEnvironment,
  forbiddenPaths: agyDescriptor.forbiddenPaths,
  runtimeDirectory: 'agents/agy',
  dataRuntimeDirectory: 'agents/agy',
  readOnlyRuntimeFiles: [agySettings],
  // agy 1.5.20 runs every run_command in a pseudo-terminal and fails with `failed to create PTY` without one; there is no
  // supported pipe mode. Seatbelt admits only the terminals agy allocates itself (see ptyRules in sandbox.ts and RFC 0041).
  allowPty: true,
}
/**
 * Keychain launches get their own runtime directory. Every other macOS launch runs under Seatbelt, which confines its writes,
 * and those of any process it leaves behind, to agents/agy, so nothing without the Keychain locks can plant configuration here.
 */
export const agyKeychainRuntime = 'agents/agy-keychain' as const

// agy 1.6.4 keeps vis eager via session _meta so native mcp_vis_* auto-approval works without file-read exceptions; c2 stays under agy's eager drop threshold (RFC 0066).
export const agyMcpMode: McpMode = 'c2'
