import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
// studiod entry point. Launched detached by the Electron main process (RFC 0004 "Local communication"); can also run directly during development.
//   VIS_PLUGINS      Set to off before startup to skip all plugin discovery and requests
//   VIS_DATA_DIR     Application data directory (required)
//   VIS_CLI_BIN_DIR  Directory containing the vis executable, injected into Agent PATH (required)
//   VIS_CODEX_PATH   Optional codex executable; defaults to searching PATH
//   VIS_CODEX_MODEL  Optional override for the default Codex model
//   VIS_MCP_MODE     Optional override for all Agents' tool listing: wide, c2, progressive (alias c1), c1-terse or flat; unset uses each adapter's default (wide for Codex/Claude, c2 for DeepSeek/Antigravity/unprobed ACP agents) (RFC 0066)
//   VIS_DSH_PATH     Optional dsh executable; searches PATH then the npx cache by default; users configure DEEPSEEK_API_KEY in their own environment, studiod does not read it
//   VIS_DSH_MODEL    Optional override for the default DeepSeek model
//   VIS_CODEBUDDY_PATH Optional CodeBuddy executable; searches codebuddy then cbc on PATH
//   VIS_MCODE_PATH   Optional MiniMax Code executable; searches PATH then ~/.minimax-code/bin/mcode
//   VIS_AGY_PATH     Optional Antigravity executable; searches PATH then the official install location
//   VIS_CLAUDE_MODEL Optional override for the default Claude model
//   VIS_BAKU_PATH   Optional absolute path to an externally installed ba executable
//   VIS_CHROME_PATH Optional Chrome for code rendering; defaults to the system Google Chrome installation
//   VIS_FFMPEG_PATH  Optional ffmpeg (RFC 0046: the desktop app's bundled build); defaults to ffmpeg on PATH
//   VIS_FFPROBE_PATH Optional ffprobe; defaults to the one beside VIS_FFMPEG_PATH, else ffprobe on PATH
//   VIS_FONTS_DIR    Optional built-in caption fonts directory; defaults to the repository copy
//   VIS_OS_VERSION   Optional system version from the desktop app (Electron's process.getSystemVersion()); reported as a major version only
//   VIS_TELEMETRY_DISABLED, DO_NOT_TRACK  Set either to 1 to keep telemetry off whatever Settings says (RFC 0063)
//   VIS_STUDIOD_LOG  Optional log file that receives console output (RFC 0046: the desktop app starts studiod without a terminal)
import { release } from 'node:os'
import { dirname, join } from 'node:path'
import { APP_VERSION, BUILD_CHANNEL, TELEMETRY_ENDPOINT } from '../../../runtime/build-info'
import { osVersionMajor, systemVersion } from '../../../runtime/os-version'
import { codexDescriptor, codexAvailability, codexMcpMode, codexSandbox } from '@vis/agent-codex'
import { deepseekDescriptor, deepseekMcpMode, deepseekSandbox, resolveDsh } from '@vis/agent-deepseek'
import { codebuddyDescriptor, codebuddyAvailability, codebuddySandbox } from '@vis/agent-codebuddy'
import { agyDescriptor, agyAvailability, agyMcpMode, agySandbox } from '@vis/agent-agy'
import { minimaxDescriptor, minimaxSandbox, resolveMcode } from '@vis/agent-minimax'
import { claudeDescriptor, claudeMcpMode, claudeSandbox } from '@vis/agent-claude'
import { reserveAgentRoots } from '@vis/workbench-core'
import type { McpMode } from '@vis/protocol'
import { visMcpCommand } from './vis-mcp'
import { registerAgents } from './agents'
import { fileURLToPath } from 'node:url'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { createBakuProvider, createMockProvider, createRenderProvider } from '@vis/generation'
import { createFfmpegMedia } from '@vis/assets'
import { mediaBinaries } from './media-binaries'
import { claudeRuntime } from './claude'
import { codexRuntime } from './codex'
import { deepseekRuntime } from './deepseek'
import { minimaxRuntime } from './minimax'
import { codebuddyRuntime } from './codebuddy'
import { agyRuntime } from './agy'
import { startStudiod, StudiodRunningError } from './studiod'
import { prepareAgentCli } from './agent-cli'
import { logToFile } from './log-file'
import { runtimeInfo } from './runtime-info'

// RFC 0046: the desktop app starts studiod through its own binary with this set. Children that need it get it from
// nodeChildEnv; anything else started from here (Agents, ffmpeg, Chrome) must not inherit it.
delete process.env.ELECTRON_RUN_AS_NODE

const writeLog = process.env.VIS_STUDIOD_LOG ? logToFile(process.env.VIS_STUDIOD_LOG) : undefined
if (writeLog) {
  // Without a terminal the default crash report on stderr goes nowhere.
  process.on('uncaughtException', error => { writeLog('fatal', error); process.exit(1) })
  process.on('unhandledRejection', error => { writeLog('fatal', error); process.exit(1) })
}

const pluginsEnabled = process.env.VIS_PLUGINS !== 'off'
const dataDir = process.env.VIS_DATA_DIR
const cloudApiBase = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'VIS_CLOUD_API_BASE')?.[1]
for (const key of Object.keys(process.env)) if (key.toUpperCase() === 'VIS_CLOUD_API_BASE') delete process.env[key]
const cliBinDir = process.env.VIS_CLI_BIN_DIR
if (!dataDir || !cliBinDir) {
  console.error('VIS_DATA_DIR and VIS_CLI_BIN_DIR environment variables are required')
  process.exit(2)
}

const socketPath = studiodEndpoint(dataDir)
const binaries = mediaBinaries(process.env)
const agentCli = prepareAgentCli(dataDir, cliBinDir)
// Each Agent's sandbox may write its effective runtime home, such as a configured CODEX_HOME, from its first launch on. The
// macOS Keychain exception never admits an executable there, even before that Agent has run.
for (const agent of [codexSandbox, deepseekSandbox, minimaxSandbox, codebuddySandbox, agySandbox, claudeSandbox]) reserveAgentRoots({ agent, env: agentCli.env, dataDir })
const agentPaths = { cliBinDir: agentCli.cliBinDir, fallbackDirs: binaries.ffmpegPath ? [dirname(binaries.ffmpegPath)] : [] }
// Run the bundled vis with the current Node, without relying on node in PATH.
// Per-adapter defaults (wide for deferred CLIs, c2 for eager/unprobed CLIs) can be overridden globally with VIS_MCP_MODE.
const visMcp = (defaultMode?: McpMode) => visMcpCommand(cliBinDir, { defaultMode, envMode: process.env.VIS_MCP_MODE })
const studiod = await startStudiod({
  dataDir, pluginsEnabled,
  ...(writeLog ? { reportProviderDiagnostic: line => writeLog(undefined, line) } : {}),
  cloudApiBase,
  studiodVersion: APP_VERSION,
  // RFC 0063: compiled in by the packaging job. The environment cannot supply or change the address, only opt out.
  telemetry: { endpoint: TELEMETRY_ENDPOINT, buildChannel: BUILD_CHANNEL },
  runtimeInfo: runtimeInfo({ buildChannel: BUILD_CHANNEL, platform: process.platform, osVersionMajor: osVersionMajor(process.platform, systemVersion(process.platform, process.env, release)) }),
  media: createFfmpegMedia(binaries),
  runtimes: registerAgents([
    { descriptor: codexDescriptor, availability: () => codexAvailability(process.env.VIS_CODEX_PATH, agentCli.env), runtime: codexRuntime({
      socketPath,
      dataDir,
      env: agentCli.env,
      ...agentPaths,
      visMcp: visMcp(codexMcpMode),
      ...(process.env.VIS_CODEX_PATH ? { codexPath: process.env.VIS_CODEX_PATH } : {}),
      ...(process.env.VIS_CODEX_MODEL ? { model: process.env.VIS_CODEX_MODEL } : {}),
    }) },
    { descriptor: deepseekDescriptor, availability: () => resolveDsh({ env: agentCli.env }) ? { available: true } : { available: false, reason: 'executable_missing' }, runtime: deepseekRuntime({
      socketPath,
      dataDir,
      env: agentCli.env,
      ...agentPaths,
      visMcp: visMcp(deepseekMcpMode),
      ...(process.env.VIS_DSH_PATH ? { dshPath: process.env.VIS_DSH_PATH } : {}),
      ...(process.env.VIS_DSH_MODEL ? { model: process.env.VIS_DSH_MODEL } : {}),
    }) },
    { descriptor: minimaxDescriptor, availability: () => resolveMcode({ env: agentCli.env }) ? { available: true } : { available: false, reason: 'executable_missing' }, runtime: minimaxRuntime({
      socketPath,
      dataDir,
      env: agentCli.env,
      ...agentPaths,
      visMcp: visMcp(),
      ...(process.env.VIS_MCODE_PATH ? { mcodePath: process.env.VIS_MCODE_PATH } : {}),
    }) },
    { descriptor: codebuddyDescriptor, availability: () => codebuddyAvailability({ env: agentCli.env }), runtime: codebuddyRuntime({
      socketPath,
      dataDir,
      env: agentCli.env,
      ...agentPaths,
      visMcp: visMcp(),
      ...(process.env.VIS_CODEBUDDY_PATH ? { codebuddyPath: process.env.VIS_CODEBUDDY_PATH } : {}),
    }) },
    { descriptor: agyDescriptor, availability: () => agyAvailability({ env: agentCli.env }), runtime: agyRuntime({
      socketPath, dataDir, env: agentCli.env, ...agentPaths, visMcp: visMcp(agyMcpMode),
    }) },
    { descriptor: claudeDescriptor, runtime: claudeRuntime({
      query,
      socketPath,
      dataDir,
      visMcp: visMcp(claudeMcpMode),
      env: agentCli.env,
      ...agentPaths,
      ...(process.env.VIS_CLAUDE_MODEL ? { model: process.env.VIS_CLAUDE_MODEL } : {}),
    }) },
  ]),
  // Optional local tools are probed only on demand. Configured services load from providers.json.
  providers: [
    createMockProvider(binaries.ffmpegPath ? { ffmpegPath: binaries.ffmpegPath } : {}),
    createRenderProvider({
      workDir: join(dataDir, 'render'),
      userLibDir: join(dataDir, 'render-libs'),
      // Library files are copied to dist/lib during packaging.
      libs: Object.fromEntries(['anime.js', 'rough.js', 'three.module.js', 'three.core.js', 'vis-scene.js'].map(name => [name, fileURLToPath(new URL(`./lib/${name}`, import.meta.url))])),
      ...(process.env.VIS_CHROME_PATH ? { chromePath: process.env.VIS_CHROME_PATH } : {}),
      ...(binaries.ffmpegPath ? { ffmpegPath: binaries.ffmpegPath } : {}),
    }),
    createBakuProvider({ workDir: join(dataDir, 'baku'), ...(binaries.ffmpegPath ? { ffmpegPath: binaries.ffmpegPath } : {}) }),
  ],
  defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
}).catch(error => {
  // An existing instance serves this data directory: not a failure; the caller can connect to it.
  if (error instanceof StudiodRunningError) {
    console.log(`[studiod] ${error.message}; skipping duplicate startup`)
    process.exit(0)
  }
  throw error
})

// A profile without projects gets a default one, unless its author starts, or stays, with the sample (RFC 0064).
if (studiod.spaces.list().length === 0 && !studiod.onboarding.startsWithSample()) studiod.spaces.create('我的项目')
console.log(`[studiod] Started ${studiod.socketPath}`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void studiod.stop('user_quit') })
const reason = await studiod.stopped
console.log(`[studiod] Exited (${reason})`)
process.exit(0)
