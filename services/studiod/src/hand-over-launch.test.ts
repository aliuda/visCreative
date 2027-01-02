import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgyRuntime } from '@vis/agent-agy'
import { createClaudeRuntime, type QueryFn } from '@vis/agent-claude'
import { createCodebuddyRuntime } from '@vis/agent-codebuddy'
import { createCodexRuntime } from '@vis/agent-codex'
import { createDeepseekRuntime } from '@vis/agent-deepseek'
import { createMinimaxRuntime } from '@vis/agent-minimax'
import { openSpaceDb, type SpaceDb } from '@vis/storage'
import { type AgentRuntimePort, createSessionService, type DispatchInput, type RequestApproval } from '@vis/workbench-core'
import { expectNoStrayTurns, watchTurns } from './fixtures/hand-over-turns'
import { openSpaceHost } from './space-host'

// The real sandbox, told which system it runs on. No policy is applied, because nothing here starts a process.
const system = vi.hoisted(() => ({ platform: 'darwin' as NodeJS.Platform, available: true }))
vi.mock('../../../packages/workbench/core/src/sandbox', async original => {
  const actual = await original<typeof import('../../../packages/workbench/core/src/sandbox')>()
  return { ...actual, prepareSandbox: (options: Parameters<typeof actual.prepareSandbox>[0]) => actual.prepareSandbox({ ...options, platform: system.platform, available: () => system.available }) }
})

type Launch = { command: string; args: string[]; cwd: string | undefined; env: Record<string, string | undefined>; instructions: string; prompt: string; settings: unknown }
let root: string
let db: SpaceDb
let launches: Launch[]
let peer: Peer
let pauseThread: ((resume: () => void) => void) | undefined
let dispose: (() => Promise<void>) | undefined

/** Speaks as much of ACP and of the Codex app-server protocol as a turn needs, and records what the Agent was told. */
class Peer extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  private ended = false
  answer: unknown
  request(method: string, params: object) {
    this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method, params }) + '\n')
    return expect.poll(() => this.answer)
  }
  constructor(readonly launch: Launch) {
    super()
    peer = this
    const configOptions = ['mode', 'permissionMode'].map(id => ({ id, type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }))
    createInterface({ input: this.stdin }).on('line', line => {
      const { id, method, params, result } = JSON.parse(line)
      if (!method && id === 100) this.answer = result
      if (id === undefined || !method) return
      const reply = (result: object) => this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
      if (method === 'session/prompt') { launch.prompt = params.prompt.at(-1).text; launch.instructions ||= params.prompt.length > 1 ? params.prompt[0].text : ''; return }
      if (method === 'turn/start') { launch.prompt = params.input[0].text; return reply({ turn: { id: 'native-turn', status: 'inProgress' } }) }
      if (method === 'thread/start' || method === 'thread/resume') {
        const { developerInstructions, ...settings } = params
        launch.instructions = developerInstructions
        launch.settings = settings
        const ready = () => reply({ thread: { id: 'native-thread' } })
        if (pauseThread) pauseThread(ready)
        else ready()
        return
      }
      reply(['session/new', 'session/resume', 'session/load'].includes(method) ? { sessionId: 'native-session', configOptions } : { protocolVersion: 1 })
    })
  }
  kill() {
    if (!this.ended) { this.ended = true; this.stdout.end(); setImmediate(() => this.emit('exit')) }
    return true
  }
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-hand-over-launch-')))
  mkdirSync(join(root, 'home'))
  mkdirSync(join(root, 'data'))
  db = openSpaceDb(':memory:')
  launches = []
  pauseThread = undefined
  system.platform = 'darwin'
  system.available = true
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(async () => {
  await dispose?.()
  dispose = undefined
  db.$client.close()
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const kinds = ['codex', 'claude', 'deepseek', 'minimax-code', 'codebuddy', 'agy'] as const
type Kind = typeof kinds[number]

type Context = { db: SpaceDb; report: Parameters<typeof createCodexRuntime>[0]['report']; requestApproval: RequestApproval }

/** Builds the real adapter of one Agent over fake processes. */
function adapter(kind: Kind): (ctx: Context, workDir?: (sessionId: string) => string) => AgentRuntimePort & { dispose(): Promise<void> } {
  const executable = join(root, process.platform === 'win32' ? 'agent.exe' : 'agent')
  writeFileSync(executable, '', { mode: 0o755 })
  const dir = join(root, 'data', 'spaces', 'own')
  const overlayPath = join(dir, 'agents', 'dsh-overlay.yml')
  const record = (command: string, args: string[], options: { cwd?: string; env: Record<string, string | undefined> }) => {
    const overlay = args.at(-1)?.startsWith(overlayPath) ? readFileSync(args.at(-1)!, 'utf8') : ''
    const launch: Launch = { command, args, cwd: options.cwd, env: { ...options.env }, instructions: overlay, prompt: '', settings: undefined }
    launches.push(launch)
    return launch
  }
  let token = 0
  const common = {
    workDir: (id: string) => join(dir, 'sessions', id), probeDir: join(dir, 'probes'), dataDir: join(root, 'data'), socketPath: '/example/vis.sock', cliBinDir: '/example/bin',
    visMcp: { command: '/example/vis', args: ['mcp'] }, issueToken: () => ({ token: 'fixture-token', tokenHash: `hash-${++token}` }),
    forbiddenPaths: ['~/.codex', '~/.claude', '~/.dsh', '~/.minimax', '~/.codebuddy', '~/.gemini'],
    env: { HOME: join(root, 'home'), PATH: '/usr/bin', ANTHROPIC_AUTH_TOKEN: 'fake-claude', GEMINI_API_KEY: 'fake-gemini', GH_TOKEN: 'filtered', ARK_API_KEY: 'filtered' },
    admissionMs: 10, interruptGraceMs: 30, startTimeoutMs: 2000,
    spawn: (command: string, args: string[], options: { cwd?: string; env: Record<string, string | undefined> }) => new Peer(record(command, args, options)) as never,
  }
  const query: QueryFn = ({ prompt, options }) => {
    const { spawnClaudeCodeProcess, abortController, canUseTool, env: _, systemPrompt, ...settings } = options!
    spawnClaudeCodeProcess!({ command: '/sdk/claude', args: ['--print'], cwd: options!.cwd!, env: {}, signal: abortController!.signal })
    Object.assign(launches.at(-1)!, { prompt, instructions: (systemPrompt as { append: string }).append, settings: { ...settings, asks: Boolean(canUseTool) } })
    return Object.assign((async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'native', uuid: 'init' } as unknown as SDKMessage
      if (!abortController!.signal.aborted) await new Promise<void>(resolve => abortController!.signal.addEventListener('abort', () => resolve(), { once: true }))
    })(), { interrupt: async () => {}, close: () => {} }) as unknown as ReturnType<QueryFn>
  }
  const claudeSpawn = (command: string, args: string[], options: { cwd?: string; env: Record<string, string | undefined> }) => {
    record(command, args, options)
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, exitCode: null, signalCode: null, kill: () => { setImmediate(() => child.emit('exit')); return true } })
    return child as never
  }
  return (ctx, workDir = common.workDir) => {
    const options = { ...common, workDir }
    return {
      codex: () => createCodexRuntime(ctx, { ...options, codexPath: executable }),
      claude: () => createClaudeRuntime(ctx, { ...options, spawn: claudeSpawn, query, platform: system.platform }),
      deepseek: () => createDeepseekRuntime(ctx, { ...options, dshPath: executable, overlayPath }),
      'minimax-code': () => createMinimaxRuntime(ctx, { ...options, mcodePath: executable }),
      codebuddy: () => createCodebuddyRuntime(ctx, { ...options, codebuddyPath: executable }),
      agy: () => createAgyRuntime(ctx, { ...options, agyPath: executable }),
    }[kind]()
  }
}

function recordedLaunch(previousCount: number) {
  expect(launches).toHaveLength(previousCount + 1)
  const launch = launches[previousCount]!
  expect(launch.prompt).not.toBe('')
  return structuredClone(launch)
}

function start(kind: Kind) {
  const runtime = adapter(kind)({ db, report: () => {}, requestApproval: async () => 'allow_once' as const })
  dispose = () => runtime.dispose()
  const sessions = createSessionService({ db, runtime })
  const sessionId = sessions.create({ requestId: 'create', title: 'Task', agentKind: kind }).sessionId
  sessions.dispose()
  let turn = 0
  const run = async (handOver?: DispatchInput['handOver']) => {
    const turnId = `turn-${++turn}`
    const count = launches.length
    await runtime.dispatchTurn({ sessionId, turnId, sessionTitle: 'Task', titleSource: 'user', text: 'Make the film', inputSnapshotId: 'snapshot', refs: [], resumeId: null, ...(handOver ? { handOver } : {}) })
    const launch = recordedLaunch(count)
    await runtime.terminateTurn!({ sessionId, turnId })
    return launch
  }
  return { runtime, sessionId, run }
}

const handOver = { role: 'lead' as const, limits: { image: 21, video: 8, audio: 3 } }

describe.each(kinds)('%s in a hand-over', kind => {
  it('starts through the open sandbox on macOS, says so, and is an ordinary session again on the next turn', async () => {
    const { run } = start(kind)
    const before = await run()
    const handed = await run(handOver)
    const after = await run()
    expect(after).toEqual(before)

    expect([before.command, handed.command]).toEqual(['/usr/bin/sandbox-exec', '/usr/bin/sandbox-exec'])
    const [ordinary, open] = [before.args[1]!, handed.args[1]!]
    expect(ordinary).toContain('(deny mach-lookup (global-name "com.apple.securityd")')
    expect(ordinary.split('\n')).toContain('(deny file-write*)')
    expect(open).not.toContain('mach-lookup')
    expect(open.split('\n')).not.toContain('(deny file-write*)')
    expect(open).toContain(`(deny file-write* (subpath ${JSON.stringify(join(root, 'data'))}))`)
    // Only the policy, and the certificate file that stands in for the closed Keychain, differ: the Agent keeps asking.
    expect(handed.args.slice(2)).toEqual(before.args.slice(2))
    expect({ ...handed.env, SSL_CERT_FILE: '/etc/ssl/cert.pem' }).toEqual(before.env)
    expect(handed.settings).toEqual(before.settings)

    expect(handed.prompt).toContain('<hand-over>')
    expect(handed.prompt).toContain('at most 21 pictures, 8 clips and 3 audio items')
    for (const launch of [before, after]) expect(launch.prompt + launch.instructions).not.toMatch(/hand-over|handed/)
    expect(handed.instructions).toContain('handed this task over')
    expect(handed.instructions).toContain('kept out of direct reach')
    expect(handed.instructions).toContain('stored media is read-only')
    for (const claim of ['approvals cannot lift it', 'outer sandbox', '外层隔离', 'shared author approvals']) expect(handed.instructions).not.toContain(claim)
  })

  it('launches on Windows as it always does, and says that nothing is blocked there', async () => {
    system.platform = 'win32'
    const { run } = start(kind)
    const before = await run()
    const handed = await run(handOver)
    expect(await run()).toEqual(before)
    expect(handed.command).not.toContain('sandbox-exec')
    const { prompt, instructions, ...launch } = handed
    expect(before).toMatchObject(launch)
    expect(prompt).toContain('<hand-over>')
    expect(instructions).toContain('Nothing blocks direct access')
    expect(instructions).not.toContain('kept out of direct reach')
  })

  it.each([['macOS without a usable sandbox', 'darwin', false], ['another system', 'linux', true]] as const)('starts nothing on %s, where an ordinary turn still runs', async (_, platform, available) => {
    Object.assign(system, { platform, available })
    const { run, runtime, sessionId } = start(kind)
    await expect(runtime.handOverReadiness!(sessionId)).resolves.toEqual({ ready: false, blocked: 'sandbox_unavailable' })
    await expect(run(handOver)).rejects.toMatchObject({ name: 'DispatchError', kind: 'rejected', message: expect.stringContaining('full reach') })
    expect(launches).toEqual([])
    // On macOS agy never runs outside the sandbox, handed over or not.
    if (kind !== 'agy' || process.platform !== 'darwin') expect((await run()).prompt).toContain('Make the film')
  })

  it.each(['darwin', 'win32'] as const)('is ready on %s without starting anything or creating folders', async platform => {
    system.platform = platform
    const { runtime, sessionId } = start(kind)
    await expect(runtime.handOverReadiness!(sessionId)).resolves.toEqual({ ready: true })
    expect(launches).toEqual([])
    expect(existsSync(join(root, 'data', 'agents'))).toBe(false)
    expect(existsSync(join(root, 'data', 'spaces', 'own', 'sessions', sessionId))).toBe(false)
  })
})

// The same adapters under the real session and hand-over services: what the author does decides which launch comes next.
describe.each(kinds)('%s through the app', kind => {
  it('launches as before the hand-over once the author ended it, and after a restart that ended it', async () => {
    const build = adapter(kind)
    const open = () => openSpaceHost('own', join(root, 'data', 'spaces', 'own'), { kind: 'project', providers: [], defaults: {}, handOverWatchMs: 60_000,
      runtimes: { [kind]: ({ db, report, requestApproval, workDir }) => build({ db, report, requestApproval }, workDir) } })
    let host = open()
    let id = 0
    const rid = () => `r${++id}`
    watchTurns(host.db)
    dispose = () => { expectNoStrayTurns(host.db); return host.close() }
    const { sessionId } = host.sessions.create({ requestId: rid(), title: 'Task', agentKind: kind })
    const current = () => host.sessions.list({}).sessions[0]!
    const launch = async () => {
      const count = launches.length
      if (current().queuePaused) host.sessions.resumeQueue({ requestId: rid(), sessionId })
      host.sessions.sendMessage({ requestId: rid(), sessionId, text: 'Make the film', refs: [] })
      await host.sessions.idle()
      const { prompt: _, ...rest } = recordedLaunch(count)
      return rest
    }
    const stop = async () => { await host.sessions.stop({ requestId: rid(), sessionId, turnId: current().activeTurnId! }); await expect.poll(() => current().activeTurnId).toBeNull() }
    const handOver = () => host.handOver.start({ requestId: rid(), sessionId, limits: { image: 1, video: 0, audio: 0 }, working: false })

    // The first turn opens a conversation; every later one resumes it, so the second is the one to compare with
    await launch(); await stop()
    const ordinary = await launch(); await stop()
    const { handOverId } = await handOver()
    const handed = await launch()
    expect(handed.args[1]).not.toBe(ordinary.args[1])
    expect(launches.at(-1)!.prompt).toContain('<hand-over>')
    await host.handOver.end({ requestId: rid(), handOverId })
    await expect.poll(() => current().activeTurnId).toBeNull()
    expect(await launch()).toEqual(ordinary)
    expect(launches.at(-1)!.prompt).not.toContain('<hand-over>')
    await stop()

    await handOver()
    expect((await launch()).args[1]).toBe(handed.args[1])
    await host.close()
    host = open()
    expect(current().handOver).toMatchObject({ status: 'ended', endReason: 'restarted' })
    expect(await launch()).toEqual(ordinary)
  }, 20_000)

  it('refuses a turn that cannot get full reach in the app’s own words', async () => {
    const { host, sessionId } = await handOverTask(kind, false)
    await host.sessions.idle()
    expect(launches).toEqual([])
    const notices = host.sessions.getTranscript({ sessionId }).items.filter(item => item.kind === 'notice').map(item => item.payload)
    expect(notices).toContainEqual(expect.objectContaining({ code: 'dispatch_rejected', reason: 'handover.sandbox_unavailable', params: {} }))
  })
})

async function handOverTask(kind: Kind, available = true) {
  const build = adapter(kind)
  const host = openSpaceHost('own', join(root, 'data', 'spaces', 'own'), { kind: 'project', providers: [], defaults: {}, handOverWatchMs: 60_000,
    runtimes: { [kind]: ({ db, report, requestApproval, workDir }) => build({ db, report, requestApproval }, workDir) } })
  watchTurns(host.db)
  dispose = () => { expectNoStrayTurns(host.db); return host.close() }
  const { sessionId } = host.sessions.create({ requestId: 'create', agentKind: kind })
  const { handOverId } = await host.handOver.start({ requestId: 'start', sessionId, limits: handOver.limits, working: false })
  system.available = available
  host.sessions.sendMessage({ requestId: 'send', sessionId, text: 'Make the film', refs: [] })
  return { host, sessionId, handOverId }
}

it.each(['darwin', 'win32'] as const)('End during Codex thread startup on %s never delivers the task', async platform => {
  system.platform = platform
  const paused = new Promise<() => void>(resolve => { pauseThread = resolve })
  const { host, handOverId } = await handOverTask('codex')
  const resume = await paused
  await host.handOver.end({ requestId: 'end', handOverId })
  resume()
  await host.sessions.idle()
  expect(launches[0]!.prompt).toBe('')
})

it.each(['codex', 'claude'] as const)('reports silence without interrupting %s during a hand-over', async kind => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  try {
    const { host } = await handOverTask(kind)
    await host.sessions.idle()
    const turnId = host.sessions.list({}).sessions[0]!.activeTurnId
    expect(turnId).not.toBeNull()
    await vi.advanceTimersByTimeAsync(610_000)
    expect(host.sessions.list({}).sessions[0]).toMatchObject({ activeTurnId: turnId, silentSince: expect.any(Number) })
  } finally { vi.useRealTimers() }
})

it('reports a required Codex form without keeping its contents', async () => {
  const { host, handOverId } = await handOverTask('codex')
  await host.sessions.idle()
  await peer.request('mcpServer/elicitation/request', { mode: 'form', serverName: 'example', message: 'Pick a project', requestedSchema: { required: ['project'] } }).toEqual({ action: 'decline' })
  const { refusals } = host.handOver.report({ handOverId })
  expect(refusals).toEqual([expect.objectContaining({ reason: 'handover.form_required', subject: 'Codex', count: 1 })])
  expect(JSON.stringify(refusals)).not.toContain('project')
})

it.each(['deepseek', 'agy', 'minimax-code', 'codebuddy'] as const)('%s cancels permanent-only choices without recording approval', async kind => {
  const { host, sessionId, handOverId } = await handOverTask(kind)
  await host.sessions.idle()
  await peer.request('session/request_permission', {
    sessionId: 'native-session', toolCall: { toolCallId: 'render', kind: 'execute', title: 'Render' },
    options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'reject_always', optionId: 'never' }],
  }).toEqual({ outcome: { outcome: 'cancelled' } })
  expect(host.sessions.getTranscript({ sessionId }).items.filter(item => item.kind === 'approval')).toEqual([])
  expect(host.handOver.report({ handOverId }).refusals).toEqual([expect.objectContaining({ reason: 'handover.always_only', subject: 'Render', count: 1 })])
})
