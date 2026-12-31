import type { McpMode } from '@vis/protocol'
import type { AgentDescriptor } from '@vis/workbench-core'

// Codex's HTTPS requests can fall back to the system proxy, but its Responses WebSocket reads only these variables. Without them
// every turn on a proxy-required network waits out seven 15-second connection attempts before using HTTPS.
export const proxyEnvironment = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'] as const

export const codexDescriptor: AgentDescriptor = {
  kind: 'codex',
  label: 'Codex',
  icon: ['M8 5 3 12l5 7M16 5l5 7-5 7M14 4l-4 16', 'M4 3h3M17 21h3'],
  homepage: 'https://developers.openai.com/codex/cli',
  install: { hint: { zh: '请安装并配置 Codex 后重试', en: 'Install and configure Codex, then retry' }, command: 'npm install -g @openai/codex' },
  envPassthrough: proxyEnvironment,
  forbiddenPaths: ['~/.codex'],
  capabilities: { resume: true, interrupt: true, models: true, effort: true, approvals: true, compact: true },
}

export const codexSandbox = { envPassthrough: codexDescriptor.envPassthrough, runtimeDirectory: '.codex', runtimeHomeVariable: 'CODEX_HOME' }

// Codex 0.180 defers mcp__vis natively and compacts schemas over 5,000 bytes (RFC 0066).
export const codexMcpMode: McpMode = 'wide'
