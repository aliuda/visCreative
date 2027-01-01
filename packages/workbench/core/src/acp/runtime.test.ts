import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createSessionService, type SessionService } from '../session-service'
import { agentInstructions, turnPrompt } from '../instructions'
import { doNotReminder, renderMemoryPrefix } from '../instructions/memory'
import { instructionReminder } from '../instructions/reminder'
import type { AgentEvent, DispatchInput } from '../runtime-port'
import { TurnClock } from '../turn-clock'
import * as sandbox from '../sandbox'
import type { AcpAgentProfile } from './profile'
import { createAcpRuntime, FULL_CONTEXT_TURNS, userinfoForms, type AcpRuntimeOptions } from './runtime'

const HANG = Symbol('pending response')
type Handler = (params: any, id: number) => unknown

/** In-memory bidirectional ACP transport; spawning never reaches the operating system. */
class ScriptedAcp extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly received: { method: string; params: any; id?: number }[] = []
  readonly answers = new Map<number, any>()
  readonly signals: NodeJS.Signals[] = []
  exited = false
  ignoreStdinEnd = false
  private nextId = 1000

  constructor(readonly handlers: Record<string, Handler>) {
    super()
    let buffer = ''
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        if (!message.method) {
          this.answers.set(message.id, message.result ?? message.error)
          continue
        }
        this.received.push(message)
        if (message.id === undefined) continue
        const result = this.handlers[message.method]?.(message.params, message.id) ?? {}
        if (result === HANG) continue
        this.send({ id: message.id, ...(result && typeof result === 'object' && 'error' in result ? result : { result }) })
      }
    })
    this.stdin.on('end', () => { if (!this.ignoreStdinEnd) this.exit() })
  }

  requests(method: string) { return this.received.filter(request => request.method === method) }
  send(message: object) { if (!this.exited) this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
  update(update: object) { this.send({ method: 'session/update', params: { sessionId: 'native-session', update } }) }
  settlePrompt() { this.send({ id: this.requests('session/prompt').at(-1)!.id, result: { stopReason: 'end_turn' } }) }
  permission(toolCall: object, sessionId = 'native-session') {
    const id = ++this.nextId
    this.send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options: [
      { optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' },
    ] } })
    return id
  }
  kill(signal: NodeJS.Signals = 'SIGTERM') {
    this.signals.push(signal)
    this.exit()
    return true
  }
  exit() {
    if (this.exited) return
    this.exited = true
    this.stdout.end()
    setImmediate(() => this.emit('exit'))
  }
}

let dir: string
let db: SpaceDb
let sessions: SessionService
let runtime: ReturnType<typeof createAcpRuntime>
let profile: AcpAgentProfile
let servers: ScriptedAcp[]
let events: AgentEvent[]
let handlers: Record<string, Handler>
let options: AcpRuntimeOptions
let sequence = 0
const approval = vi.fn(async () => 'allow_once' as const)
const realPrepare = sandbox.prepareSandbox

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-acp-'))
  db = openSpaceDb(':memory:')
  servers = []
  events = []
  handlers = {
    initialize: () => ({ protocolVersion: 1 }),
    'session/new': () => ({ sessionId: 'native-session', configOptions: [] }),
    'session/resume': () => ({ configOptions: [] }),
    'session/load': () => ({ configOptions: [] }),
    'session/prompt': () => HANG,
  }
  approval.mockReset().mockResolvedValue('allow_once')
  vi.spyOn(sandbox, 'prepareSandbox').mockImplementation(options => realPrepare({ ...options, platform: 'linux' }))
  profile = {
    kind: 'test-acp', label: 'Test ACP', processLabel: 'fake-acp',
    sandbox: { envPassthrough: [], runtimeDirectory: '.fake-acp' },
    launch: () => ({ command: '/fake/acp', args: ['--acp'] }),
    instructions: 'prompt', config: {},
    classifyTool: (tool, cwd) => ({ kind: tool.kind ?? 'other', cwd }),
    itemPrefix: 'fixture', resume: 'session/resume',
    defaultEffort: option => option.currentValue,
  }
  options = {
    spawn: () => {
      const server = new ScriptedAcp(handlers)
      servers.push(server)
      return server
    },
    workDir: id => join(dir, 'sessions', id), probeDir: join(dir, 'probes'),
    issueToken: () => ({ token: 'fixture-token', tokenHash: `hash-${++sequence}` }),
    socketPath: '/fake/vis.sock', visMcp: { command: '/fake/vis', args: ['mcp'] },
    env: { HOME: dir, PATH: '/usr/bin' }, admissionMs: 10, interruptGraceMs: 30, startTimeoutMs: 200,
  }
  runtime = createAcpRuntime({ db, report: event => events.push(event), requestApproval: approval }, options, profile)
  sessions = createSessionService({ db, runtime })
})

afterEach(async () => {
  await runtime.dispose()
  sessions.dispose()
  db.$client.close()
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function input(): DispatchInput {
  const sessionId = sessions.create({ requestId: `create-${++sequence}`, title: 'ACP test', agentKind: 'test-acp' }).sessionId
  return { sessionId, sessionTitle: 'ACP test', titleSource: 'user', turnId: `turn-${++sequence}`, text: 'Inspect the canvas', inputSnapshotId: 'snapshot', refs: [], resumeId: null }
}

function permissionOptions(currentValue: string) {
  return [{ id: 'permissionMode', type: 'select', currentValue, options: [{ value: 'ask', name: 'Ask' }, { value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] }]
}

it('appends configured media after the user PATH in ACP Agent processes', async () => {
  options.cliBinDir = '/app/cli'
  options.fallbackDirs = ['/app/ffmpeg']
  let env: Record<string, string | undefined> | undefined
  const spawn = options.spawn!
  options.spawn = (command, args, settings) => { env = settings.env; return spawn(command, args, settings) }
  runtime = createAcpRuntime({ db, report: event => events.push(event) }, options, profile)
  await runtime.dispatchTurn(input())
  expect(env!.PATH).toBe(['/app/cli', '/usr/bin', '/app/ffmpeg'].join(delimiter))
})

it('maps Authentication required to the profile sentence only when the profile opts in', async () => {
  handlers['session/new'] = () => ({ error: { code: -32000, message: 'Authentication required' } })
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: 'Test ACP startup failed: Authentication required' })
  runtime = createAcpRuntime({ db, report: event => events.push(event) }, options, { ...profile, authRequiredMessage: 'Sign in to Test ACP and retry' })
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: 'Sign in to Test ACP and retry' })
  // The same code with another meaning keeps the Agent's diagnostic.
  handlers['session/new'] = () => ({ error: { code: -32000, message: 'Authentication service unavailable' } })
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ message: 'Test ACP startup failed: Authentication service unavailable' })
})

it.each([
  ['unencoded @ in the password', 'http://user:p@ss@127.0.0.1:7890', ['user:p@ss@', 'user:p%40ss@']],
  ['unencoded : in the password', 'http://user:p:ss@127.0.0.1:7890', ['user:p:ss@', 'user:p%3Ass@']],
  ['a space in the password', 'http://user:proxy pass@127.0.0.1:7890', ['user:proxy pass@', 'user:proxy%20pass@']],
  ['a bare % in the password', 'http://user:100%pass@127.0.0.1:7890', ['user:100%pass@', 'user:100%25pass@']],
  ['an encoded password', 'http://user:proxy%20pass@127.0.0.1:7890', ['user:proxy%20pass@', 'user:proxy pass@']],
  ['an empty password', 'http://user:@127.0.0.1:7890', ['user:@', 'user@']],
  ['no scheme', 'user:pass@127.0.0.1:7890', ['user:pass@']],
] as const)('lists every echoable spelling of proxy credentials with %s', (_, url, expected) => {
  const forms = userinfoForms(url)
  for (const form of expected) expect(forms).toContain(form)
  expect(forms.every(form => form.endsWith('@') && !form.includes('127.0.0.1'))).toBe(true)
})

it.each(['http://@127.0.0.1:7890', 'http://:@127.0.0.1:7890', 'http://   @127.0.0.1:7890', 'http://%20:%20@127.0.0.1:7890', 'http://127.0.0.1:7890', 'socks5://127.0.0.1:7891/path@x', ''])(
  'treats %j as having no credentials', url => {
    expect(userinfoForms(url)).toEqual([])
  })

it('scrubs proxy credentials only, keeps unrelated @ readable and approvable, and ignores blank userinfo', async () => {
  options.env = { ...options.env, HTTP_PROXY: 'http://user:p@ss@127.0.0.1:7890', HTTPS_PROXY: 'http://@127.0.0.1:7891', ALL_PROXY: 'scheme-less:secret@127.0.0.1:7892' }
  runtime = createAcpRuntime({ db, report: event => events.push(event), requestApproval: approval }, options, { ...profile, credentialUrlEnv: ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] })
  const turn = input()
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  server.update({ sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text: 'Via http://user:p%40ss@127.0.0.1:7890 and scheme-less:secret@127.0.0.1:7892 for me@example.com' } })
  await expect.poll(() => events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', payload: { text: 'Via http://[redacted]127.0.0.1:7890 and [redacted]127.0.0.1:7892 for me@example.com' } }))
  const leaked = server.permission({ kind: 'read', title: 'Fetch through http://user:p@ss@127.0.0.1:7890' })
  await expect.poll(() => server.answers.get(leaked)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  expect(approval).not.toHaveBeenCalled()
  const unrelated = server.permission({ kind: 'read', title: 'Read notes from me@example.com' })
  await expect.poll(() => server.answers.get(unrelated)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  expect(approval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: 'Read notes from me@example.com' }))
})

it.skipIf(process.platform !== 'win32')('matches credential variables case-insensitively on Windows', async () => {
  options.env = { ...options.env, HTTP_PROXY: 'http://user:pass@127.0.0.1:7890' }
  runtime = createAcpRuntime({ db, report: event => events.push(event) }, options, { ...profile, credentialUrlEnv: ['http_proxy'] })
  await runtime.dispatchTurn(input())
  servers[0]!.update({ sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text: 'http://user:pass@127.0.0.1:7890' } })
  await expect.poll(() => events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', payload: { text: 'http://[redacted]127.0.0.1:7890' } }))
})

it('reports a missing sign-in on resume without falling back to a new session', async () => {
  runtime = createAcpRuntime({ db, report: event => events.push(event) }, options, { ...profile, authRequiredMessage: 'Sign in to Test ACP and retry' })
  handlers['session/resume'] = () => ({ error: { code: -32000, message: 'Authentication required' } })
  await expect(runtime.dispatchTurn({ ...input(), resumeId: 'old-session' })).rejects.toMatchObject({ kind: 'rejected', message: 'Sign in to Test ACP and retry' })
  expect(servers[0]!.requests('session/new')).toEqual([])
  expect(servers[0]!.requests('session/prompt')).toEqual([])
})

it('fails an accepted turn with the sign-in sentence instead of treating it as a disconnect', async () => {
  runtime = createAcpRuntime({ db, report: event => events.push(event) }, options, { ...profile, authRequiredMessage: 'Sign in to Test ACP and retry' })
  const turn = input()
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  server.send({ id: server.requests('session/prompt')[0]!.id, error: { code: -32000, message: 'Authentication required' } })
  await expect.poll(() => events).toContainEqual({ type: 'turn_ended', sessionId: turn.sessionId, turnId: turn.turnId, status: 'failed' })
  expect(events).toContainEqual(expect.objectContaining({ sessionId: turn.sessionId, turnId: turn.turnId, kind: 'notice', payload: { code: 'agent_error', message: 'Sign in to Test ACP and retry' } }))
})

it('keeps model IDs opaque, including an Agent default from another model family', async () => {
  const models = (currentValue: string) => [{ id: 'model', type: 'select', currentValue, options: [{ value: 'family-a/one', name: 'One' }, { value: 'family-b/two', name: 'Two' }] }]
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: models('family-b/two') })
  handlers['session/set_config_option'] = params => ({ configOptions: models(params.value) })
  runtime = createAcpRuntime({ db, report: event => events.push(event) }, options, { ...profile, config: { model: 'model' } })
  const catalog = await runtime.agentOptions('test-acp')
  expect(catalog.map(model => [model.id, model.isDefault])).toEqual([['family-a/one', false], ['family-b/two', true]])
  await runtime.dispatchTurn(input())
  const server = servers.at(-1)!
  expect(server.requests('session/set_config_option')).toEqual([])
  expect(server.requests('session/prompt')).toHaveLength(1)
})

it('accepts the first update and replays the pre-acceptance backlog in order with profile item IDs', async () => {
  handlers['session/prompt'] = () => {
    setImmediate(() => {
      servers[0]!.update({ sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text: 'First' } })
      servers[0]!.update({ sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text: ' second' } })
    })
    return HANG
  }
  const turn = input()
  await runtime.dispatchTurn(turn)
  expect(events.filter(event => event.type === 'item')).toEqual([
    { type: 'item', sessionId: turn.sessionId, turnId: turn.turnId, itemId: 'fixture:native-session:reply', revision: 1, kind: 'assistant_text', payload: { text: 'First' } },
    { type: 'item', sessionId: turn.sessionId, turnId: turn.turnId, itemId: 'fixture:native-session:reply', revision: 2, kind: 'assistant_text', payload: { text: 'First second' } },
  ])
  expect(events.some(event => event.type === 'turn_ended')).toBe(false)
})

it.each(['rejection', 'exit'] as const)('classifies early %s as rejected or unknown without resending', async mode => {
  handlers['session/prompt'] = () => {
    if (mode === 'rejection') return { error: { code: -32602, message: 'Invalid prompt' } }
    setImmediate(() => servers[0]!.exit())
    return HANG
  }
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: mode === 'rejection' ? 'rejected' : 'unknown' })
  expect(servers).toHaveLength(1)
  expect(servers[0]!.requests('session/prompt')).toHaveLength(1)
})

it.each(['session/resume', 'session/load'] as const)('uses the configured %s method and falls back to new only on an RPC error', async method => {
  profile.resume = method
  handlers[method] = () => ({ error: { code: -32602, message: 'Missing session' } })
  await runtime.dispatchTurn({ ...input(), resumeId: 'missing-session' })
  expect(servers[0]!.requests(method)[0]!.params.sessionId).toBe('missing-session')
  expect(servers[0]!.requests(method === 'session/resume' ? 'session/load' : 'session/resume')).toEqual([])
  expect(servers[0]!.requests('session/new')).toHaveLength(1)
  expect(events).toContainEqual(expect.objectContaining({ type: 'resume_id', resumeId: 'native-session' }))
})

it('sends the full memory block from a new runtime and to a replacement session after a failed resume (RFC 0057)', async () => {
  const memory = { slice: '<memory-slice>S</memory-slice>', full: '<project-memory digest="d">rule</project-memory>' }
  await runtime.dispatchTurn({ ...input(), resumeId: 'native-session', memory, contextUnchanged: true })
  const resumed = servers[0]!.requests('session/prompt')[0]!.params.prompt.at(-1).text
  // Nothing is known about what an earlier runtime left in the conversation
  expect(servers[0]!.requests('session/prompt')[0]!.params.prompt[0].text).toBe(agentInstructions({ environment: { access: 'readOnly', isolation: 'none' } }))
  expect(resumed).toBe(`${memory.full}\n\nInspect the canvas\n\n<session>\nTitle: "ACP test"\nUser-named; do not change.\n</session>\n\n${memory.slice}`)
  handlers['session/resume'] = () => ({ error: { code: -32602, message: 'Missing session' } })
  await runtime.dispatchTurn({ ...input(), resumeId: 'lost-session', memory, contextUnchanged: true })
  const replaced = servers.at(-1)!.requests('session/prompt')[0]!.params.prompt.at(-1).text
  expect(replaced.startsWith(`${memory.full}\n\nInspect the canvas\n\n<session>\nTitle: "ACP test"`)).toBe(true)
  expect(replaced.endsWith(memory.slice)).toBe(true)
})

it('does not create a new session when the resume connection exits', async () => {
  handlers['session/resume'] = () => {
    setImmediate(() => servers[0]!.exit())
    return HANG
  }
  await expect(runtime.dispatchTurn({ ...input(), resumeId: 'old-session' })).rejects.toMatchObject({ kind: 'rejected' })
  expect(servers[0]!.requests('session/new')).toEqual([])
})

const modelOptions = (currentValue: string) => [{ id: 'model', type: 'select', currentValue, options: [] }]

it.each(['session/load', 'session/resume'] as const)('probes defaults before %s and completes even when another session lifecycle after resume would drop all prompt output', async method => {
  profile.resume = method
  profile.config.model = 'model'
  handlers['session/new'] = () => ({ sessionId: 'default-probe', configOptions: modelOptions('opaque:default') })
  handlers[method] = () => ({ configOptions: modelOptions('opaque:selected') })
  handlers['session/set_config_option'] = ({ value }) => ({ configOptions: modelOptions(value) })
  handlers['session/prompt'] = () => {
    const server = servers.at(-1)!
    const resumed = server.received.findIndex(request => request.method === method)
    // Reproduce Agents whose active session switches away from the resumed session and loses its prompt stream.
    if (server.received.slice(resumed + 1, -1).some(request => ['session/new', 'session/close'].includes(request.method))) return HANG
    setImmediate(() => {
      server.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed reply' } })
      server.settlePrompt()
    })
    return HANG
  }
  const turn = { ...input(), resumeId: 'native-session' }
  await runtime.dispatchTurn(turn)
  await expect.poll(() => events.filter(event => event.type === 'turn_ended')).toEqual([
    { type: 'turn_ended', sessionId: turn.sessionId, turnId: turn.turnId, status: 'completed' },
  ])
  expect(events).toContainEqual(expect.objectContaining({ type: 'item', kind: 'assistant_text', payload: { text: 'Resumed reply' } }))
  expect(servers[0]!.received.map(request => request.method)).toEqual([
    'initialize', 'session/new', 'session/close', method, 'session/set_config_option', 'session/prompt', 'session/close',
  ])
  expect(servers[0]!.requests('session/new')[0]!.params.mcpServers).toEqual([])
  expect(servers[0]!.requests('session/close')[0]!.params.sessionId).toBe('default-probe')
  await runtime.dispatchTurn({ ...turn, turnId: 'next-turn' })
  await expect.poll(() => events.filter(event => event.type === 'turn_ended').length).toBe(2)
  expect(servers[1]!.received.map(request => request.method)).toEqual([
    'initialize', method, 'session/set_config_option', 'session/prompt', 'session/close',
  ])
  for (const server of servers) {
    expect(server.requests('session/set_config_option').map(request => request.params)).toEqual([
      { sessionId: 'native-session', configId: 'model', value: 'opaque:default' },
    ])
  }
})

it('uses the fresh session default after a failed resume without probing again', async () => {
  profile.config.model = 'model'
  handlers['session/new'] = ({ mcpServers }) => ({ sessionId: mcpServers.length ? 'native-session' : 'default-probe', configOptions: modelOptions(mcpServers.length ? 'opaque:fresh' : 'opaque:probe') })
  handlers['session/resume'] = () => ({ error: { code: -32602, message: 'Missing session' } })
  await runtime.dispatchTurn({ ...input(), resumeId: 'missing-session' })
  expect(servers[0]!.received.map(request => request.method)).toEqual([
    'initialize', 'session/new', 'session/close', 'session/resume', 'session/new', 'session/prompt',
  ])
  expect(servers[0]!.requests('session/set_config_option')).toEqual([])
})

it.each(['session/load', 'session/resume'] as const)('resumes with %s when a model-capable profile exposes no model option or default', async method => {
  profile.resume = method
  profile.config.model = 'model'
  await runtime.dispatchTurn({ ...input(), resumeId: 'native-session' })
  expect(servers[0]!.received.map(request => request.method)).toEqual([
    'initialize', 'session/new', 'session/close', method, 'session/prompt',
  ])
  expect(servers[0]!.requests('session/set_config_option')).toEqual([])
  servers[0]!.settlePrompt()
  await expect.poll(() => events.filter(event => event.type === 'turn_ended')).toEqual([expect.objectContaining({ status: 'completed' })])
})

it('rejects before prompting only when the resumed session needs a default the probe did not return', async () => {
  profile.config.model = 'model'
  handlers['session/resume'] = () => ({ configOptions: modelOptions('opaque:selected') })
  await expect(runtime.dispatchTurn({ ...input(), resumeId: 'native-session' })).rejects.toMatchObject({ kind: 'rejected', message: expect.stringContaining('did not return a default model') })
  expect(servers[0]!.requests('session/resume')).toHaveLength(1)
  expect(servers[0]!.requests('session/prompt')).toEqual([])
  expect(servers[0]!.requests('session/set_config_option')).toEqual([])
})

it.each([false, true])('skips the default probe with an explicit model when resumed is %s', async resumed => {
  profile.config.model = 'model'
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: modelOptions('opaque:default') })
  handlers['session/resume'] = () => ({ configOptions: modelOptions('opaque:default') })
  await runtime.dispatchTurn({ ...input(), resumeId: resumed ? 'native-session' : null, agentConfig: { model: 'opaque:default', effort: null, serviceTier: null } })
  expect(servers[0]!.requests('session/new')).toHaveLength(resumed ? 0 : 1)
  expect(servers[0]!.requests('session/close')).toEqual([])
})

it.each(['ask', 'default'])('confirms the permission option is %s before every prompt, including resumed turns', async ask => {
  profile.config.permission = { id: 'permissionMode', ask }
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: permissionOptions('auto') })
  handlers['session/resume'] = () => ({ configOptions: permissionOptions('auto') })
  handlers['session/set_config_option'] = () => ({ configOptions: permissionOptions(ask) })
  const turn = input()
  await runtime.dispatchTurn(turn)
  servers[0]!.settlePrompt()
  await expect.poll(() => events.filter(event => event.type === 'turn_ended').length).toBe(1)
  await runtime.dispatchTurn({ ...turn, turnId: 'next-turn', resumeId: 'native-session' })
  for (const server of servers) {
    expect(server.requests('session/set_config_option').map(request => request.params)).toEqual([{ sessionId: 'native-session', configId: 'permissionMode', value: ask }])
    expect(server.requests('session/prompt')).toHaveLength(1)
    const methods = server.received.map(request => request.method)
    expect(methods.indexOf('session/set_config_option')).toBeLessThan(methods.indexOf('session/prompt'))
  }
})

it('rejects startup without prompting when the asking permission setting fails', async () => {
  profile.config.permission = { id: 'permissionMode', ask: 'ask' }
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: permissionOptions('auto') })
  handlers['session/set_config_option'] = () => ({ error: { code: -32602, message: 'Asking mode unavailable' } })
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected' })
  expect(servers[0]!.requests('session/set_config_option')).toHaveLength(1)
  expect(servers[0]!.requests('session/prompt')).toEqual([])
})

it.each(['session/new', 'session/resume', 'session/load'] as const)('rejects startup without prompting when %s omits the permission option', async method => {
  profile.config.permission = { id: 'permissionMode', ask: 'ask' }
  if (method !== 'session/new') profile.resume = method
  const turn = { ...input(), resumeId: method === 'session/new' ? null : 'native-session' }
  await expect(runtime.dispatchTurn(turn)).rejects.toMatchObject({ kind: 'rejected', message: expect.stringContaining('did not provide permission configuration') })
  expect(servers[0]!.requests('session/set_config_option')).toEqual([])
  expect(servers[0]!.requests('session/prompt')).toEqual([])
  expect(db.select().from(s.agentInstances).all()).toEqual([expect.objectContaining({ sessionId: turn.sessionId, status: 'exited', exitReason: 'start_failed' })])
})

it.each(['auto', undefined])('rejects startup without prompting when the permission response reports %s', async currentValue => {
  profile.config.permission = { id: 'permissionMode', ask: 'ask' }
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: permissionOptions('auto') })
  handlers['session/set_config_option'] = () => ({ configOptions: currentValue === undefined ? [] : permissionOptions(currentValue) })
  const turn = input()
  await expect(runtime.dispatchTurn(turn)).rejects.toMatchObject({ kind: 'rejected', message: expect.stringContaining('did not confirm the asking permission mode') })
  expect(servers[0]!.requests('session/set_config_option').map(request => request.params)).toEqual([{ sessionId: 'native-session', configId: 'permissionMode', value: 'ask' }])
  expect(servers[0]!.requests('session/prompt')).toEqual([])
  expect(db.select().from(s.agentInstances).all()).toEqual([expect.objectContaining({ sessionId: turn.sessionId, status: 'exited', exitReason: 'start_failed' })])
})

it.each(['session/new', 'session/resume', 'session/load'] as const)('skips setting an already-asking permission option from %s', async method => {
  profile.config.permission = { id: 'permissionMode', ask: 'ask' }
  if (method !== 'session/new') profile.resume = method
  handlers[method] = () => ({ sessionId: 'native-session', configOptions: permissionOptions('ask') })
  await runtime.dispatchTurn({ ...input(), resumeId: method === 'session/new' ? null : 'native-session' })
  expect(servers[0]!.requests('session/set_config_option')).toEqual([])
  expect(servers[0]!.requests('session/prompt')).toHaveLength(1)
})

it('sends full instructions again when the work context changes on resume', async () => {
  const turn = { ...input(), workContext: { workItemId: 'child', parentId: 'parent', hasChildren: false } }
  await runtime.dispatchTurn(turn)
  servers[0]!.settlePrompt()
  await expect.poll(() => events.filter(event => event.type === 'turn_ended').length).toBe(1)
  const next = { ...turn, turnId: 'next-turn', resumeId: 'native-session', workContext: { ...turn.workContext, hasChildren: true } }
  await runtime.dispatchTurn(next)
  for (const [i, dispatch] of [turn, next].entries()) {
    expect(servers[i]!.requests('session/prompt')[0]!.params.prompt).toEqual([
      { type: 'text', text: agentInstructions({ environment: { access: 'readOnly', isolation: 'none' }, work: dispatch.workContext }) },
      { type: 'text', text: turnPrompt(dispatch) },
    ])
  }
  expect(servers[0]!.requests('session/close')).toHaveLength(1)
  expect(servers[0]!.signals).toEqual(['SIGKILL'])
})

it('leaves launch-channel instructions out of the prompt', async () => {
  profile.instructions = 'launch'
  const turn = input()
  await runtime.dispatchTurn(turn)
  expect(servers[0]!.requests('session/prompt')[0]!.params.prompt).toEqual([{ type: 'text', text: turnPrompt(turn) }])
})

it.each(['execute', 'edit', 'delete', 'move'])('denies mutating %s permissions in prompt-channel read-only fallback before requesting approval', async kind => {
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  for (const title of ['native-tool', 'mcp__vis__work_dispatch']) {
    const id = server.permission({ kind, title })
    await expect.poll(() => server.answers.get(id)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  }
  expect(approval).not.toHaveBeenCalled()
})

it.each(['other', 'fetch'])('denies unproven %s permissions in read-only fallback before requesting approval', async kind => {
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  const id = server.permission({ kind, title: 'native-tool' })
  await expect.poll(() => server.answers.get(id)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  expect(approval).not.toHaveBeenCalled()
})

it('still asks for approval for proven read permissions in read-only fallback', async () => {
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  const id = server.permission({ kind: 'read', title: 'native-tool' })
  await expect.poll(() => server.answers.get(id)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ kind: 'other' }))
})

it('preserves other-tool approval when the Agent enforces read-only itself', async () => {
  profile.readOnlyEnforcedByAgent = true
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  const id = server.permission({ kind: 'other', title: 'native-tool' })
  await expect.poll(() => server.answers.get(id)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ kind: 'other' }))
})

it('auto-accepts vis MCP confirmations and denies wrong-session requests without calling approval', async () => {
  profile.classifyTool = () => ({ kind: 'other', visTool: true })
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  const allowed = server.permission({ kind: 'other', title: 'mcp__vis__canvas_read' })
  const denied = server.permission({ kind: 'other', title: 'mcp__vis__canvas_read' }, 'different-session')
  await expect.poll(() => server.answers.get(allowed)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  await expect.poll(() => server.answers.get(denied)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  expect(approval).not.toHaveBeenCalled()
})

it('asks for approval for other tools in expanded mode even when their title looks like vis', async () => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  const id = server.permission({ kind: 'other', title: 'mcp__vis__canvas_read' })
  await expect.poll(() => server.answers.has(id)).toBe(true)
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ kind: 'other' }))
})

it('marks native fetch tools as web reads so auto mode can pass them, and nothing else (RFC 0048)', async () => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  const fetch = server.permission({ kind: 'fetch', title: 'web_fetch' })
  await expect.poll(() => server.answers.has(fetch)).toBe(true)
  expect(approval).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'network', webRead: true }))
  const other = server.permission({ kind: 'other', title: 'native-tool' })
  await expect.poll(() => server.answers.has(other)).toBe(true)
  expect(approval).toHaveBeenLastCalledWith(expect.not.objectContaining({ webRead: true }))
})

it.each(['execute', 'edit', 'delete', 'move'] as const)('routes profile-identified vis tools with mutating %s kind through approval', async kind => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))
  profile.classifyTool = () => ({ kind, cwd: dir, visTool: true })
  await runtime.dispatchTurn(input())
  const server = servers[0]!
  const id = server.permission({ kind, title: 'mcp__vis__canvas_read' })
  await expect.poll(() => server.answers.has(id)).toBe(true)
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ kind: kind === 'execute' ? 'command' : 'file_write' }))
})

it('sends cancel first and kills an unresponsive turn only after the grace period', async () => {
  const turn = input()
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  server.ignoreStdinEnd = true
  await runtime.interruptTurn(turn)
  expect(server.requests('session/cancel').map(request => request.params)).toEqual([{ sessionId: 'native-session' }])
  expect(server.signals).toEqual([])
  await expect.poll(() => server.signals).toEqual(['SIGKILL'])
  expect(events).toContainEqual({ type: 'turn_ended', sessionId: turn.sessionId, turnId: turn.turnId, status: 'interrupted' })
})

async function admitWithTimers(turn = input()) {
  const dispatched = runtime.dispatchTurn(turn)
  await vi.advanceTimersByTimeAsync(10)
  await dispatched
  return turn
}

it('fails an admitted silent turn after ten minutes and hard-stops its process without another session request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const turn = await admitWithTimers()
  await vi.advanceTimersByTimeAsync(599_999)
  expect(events.some(event => event.type === 'turn_ended')).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(events).toContainEqual(expect.objectContaining({ type: 'item', kind: 'notice', payload: { code: 'agent_inactive', message: expect.stringContaining('process was stopped') } }))
  expect(events.filter(event => event.type === 'turn_ended')).toEqual([
    { type: 'turn_ended', sessionId: turn.sessionId, turnId: turn.turnId, status: 'failed' },
  ])
  expect(servers[0]!.signals).toEqual(['SIGKILL'])
  expect(servers[0]!.requests('session/close')).toEqual([])
  expect(db.select().from(s.agentInstances).all()).toEqual([expect.objectContaining({ status: 'exited', exitReason: 'failed' })])
  await admitWithTimers({ ...turn, turnId: 'next-turn' })
})

it('waits longer for an open tool during a hand-over only, and as usual once the tool is done', async () => {
  options.inactivityTimeoutMs = 100
  options.handOverToolTimeoutMs = 1000
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const tool = (server: typeof servers[number], status: string) => server.update({ sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId: 'render', title: 'ffmpeg', kind: 'execute', status })
  const handOver = { role: 'lead' as const, limits: { image: 0, video: 0, audio: 0 } }

  await admitWithTimers()
  tool(servers[0]!, 'in_progress')
  await vi.advanceTimersByTimeAsync(100)
  expect(servers[0]!.signals).toEqual(['SIGKILL'])

  await admitWithTimers({ ...input(), turnId: 'handed', handOver })
  tool(servers[1]!, 'in_progress')
  await vi.advanceTimersByTimeAsync(999)
  expect(servers[1]!.signals).toEqual([])
  tool(servers[1]!, 'completed')
  await vi.advanceTimersByTimeAsync(99)
  expect(servers[1]!.signals).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(servers[1]!.signals).toEqual(['SIGKILL'])

  await admitWithTimers({ ...input(), turnId: 'stuck', handOver })
  tool(servers[2]!, 'in_progress')
  await vi.advanceTimersByTimeAsync(1000)
  expect(servers[2]!.signals).toEqual(['SIGKILL'])

  await admitWithTimers({ ...input(), turnId: 'pending', handOver })
  tool(servers[3]!, 'pending')
  await vi.advanceTimersByTimeAsync(100)
  expect(servers[3]!.signals).toEqual(['SIGKILL'])
})

it('gives a silent tool the rest of the long time when the author hands over while it runs', async () => {
  options.inactivityTimeoutMs = 100
  options.handOverToolTimeoutMs = 1000
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const turn = await admitWithTimers()
  servers[0]!.update({ sessionUpdate: 'tool_call', toolCallId: 'render', title: 'ffmpeg', kind: 'execute', status: 'in_progress' })
  await vi.advanceTimersByTimeAsync(50)
  db.insert(s.handOvers).values({ id: 'ho', leadSessionId: turn.sessionId, sessionIds: [turn.sessionId], status: 'active', limits: { image: 0, video: 0, audio: 0 }, startSeq: 0, startedAt: 1 }).run()
  db.update(s.sessions).set({ handOverId: 'ho' }).run()
  await vi.advanceTimersByTimeAsync(949)
  expect(servers[0]!.signals).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(servers[0]!.signals).toEqual(['SIGKILL'])
})

it('refuses an Agent that offers only always allow, and says so for the report only during a hand-over', async () => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))
  const ask = (server: typeof servers[number], id: number) => server.send({ id, method: 'session/request_permission', params: { sessionId: 'native-session', toolCall: { toolCallId: 'x', kind: 'execute', title: 'make film' },
    options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }] } })
  const answer = { outcome: { outcome: 'selected', optionId: 'no' } }
  const turn = input()
  await runtime.dispatchTurn(turn)
  ask(servers[0]!, 1)
  await expect.poll(() => servers[0]!.answers.get(1)).toEqual(answer)
  expect(events.some(event => event.type === 'refused')).toBe(false)
  await runtime.terminateTurn(turn)

  await runtime.dispatchTurn({ ...turn, turnId: 'handed', handOver: { role: 'lead', limits: { image: 0, video: 0, audio: 0 } } })
  approval.mockClear()
  ask(servers[1]!, 2)
  await expect.poll(() => servers[1]!.answers.get(2)).toEqual(answer)
  expect(approval).not.toHaveBeenCalled()
  expect(events).toContainEqual({ type: 'refused', sessionId: turn.sessionId, turnId: 'handed', reason: 'handover.always_only', subject: 'make film' })
})

it('gives no permanent answer in a turn that is taken over while it runs, also to a question that was open', async () => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))
  const turn = input()
  await runtime.dispatchTurn(turn)
  const ask = (id: number) => servers[0]!.send({ id, method: 'session/request_permission', params: { sessionId: 'native-session', toolCall: { toolCallId: 'x', kind: 'execute', title: 'make film' },
    options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'never', kind: 'reject_always' }] } })
  let answer!: (decision: 'allow_once') => void
  approval.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
  ask(1)
  await expect.poll(() => approval.mock.calls.length).toBe(1)

  db.insert(s.handOvers).values({ id: 'ho', leadSessionId: turn.sessionId, sessionIds: [turn.sessionId], status: 'active', limits: { image: 0, video: 0, audio: 0 }, startSeq: 0, startedAt: 1 }).run()
  db.update(s.sessions).set({ handOverId: 'ho' }).run()
  answer('allow_once')
  ask(2)
  for (const id of [1, 2]) await expect.poll(() => servers[0]!.answers.get(id)).toEqual({ outcome: { outcome: 'cancelled' } })
  expect(approval).toHaveBeenCalledTimes(1)
  expect(events.filter(event => event.type === 'refused')).toEqual([1, 2].map(() => ({ type: 'refused', sessionId: turn.sessionId, turnId: turn.turnId, reason: 'handover.always_only', subject: 'make film' })))
})

it('pauses inactivity for overlapping pending permissions and restarts the full interval after the last decision', async () => {
  options.inactivityTimeoutMs = 100
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const decisions: (() => void)[] = []
  approval.mockImplementation(() => new Promise(resolve => decisions.push(() => resolve('allow_once'))))
  await admitWithTimers()
  const server = servers[0]!
  server.permission({ kind: 'read', title: 'Read first file' })
  server.permission({ kind: 'read', title: 'Read second file' })
  await vi.advanceTimersByTimeAsync(500)
  expect(approval).toHaveBeenCalledTimes(2)
  expect(server.signals).toEqual([])
  decisions[0]!()
  await vi.advanceTimersByTimeAsync(500)
  expect(server.signals).toEqual([])
  decisions[1]!()
  await vi.advanceTimersByTimeAsync(99)
  expect(server.signals).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(server.signals).toEqual(['SIGKILL'])
})

it.each(['update', 'request'] as const)('resets inactivity on each Agent %s', async activity => {
  options.inactivityTimeoutMs = 100
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await admitWithTimers()
  const server = servers[0]!
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(90)
    if (activity === 'update') server.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Working' } })
    else server.send({ id: 1000 + i, method: 'unsupported/request', params: {} })
    await vi.advanceTimersByTimeAsync(0)
    expect(server.signals).toEqual([])
  }
  await vi.advanceTimersByTimeAsync(99)
  expect(server.signals).toEqual([])
  server.settlePrompt()
  await vi.advanceTimersByTimeAsync(500)
  expect(events.filter(event => event.type === 'turn_ended')).toEqual([expect.objectContaining({ status: 'completed' })])
  expect(events.some(event => event.type === 'item' && event.kind === 'notice')).toBe(false)
})

it('preserves interruption during the grace period when the inactivity deadline was about to expire', async () => {
  options.inactivityTimeoutMs = 100
  options.interruptGraceMs = 150
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const turn = await admitWithTimers()
  await vi.advanceTimersByTimeAsync(90)
  await runtime.interruptTurn(turn)
  servers[0]!.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Stopping' } })
  await vi.advanceTimersByTimeAsync(100)
  expect(servers[0]!.signals).toEqual([])
  expect(events.some(event => event.type === 'turn_ended')).toBe(false)
  await vi.advanceTimersByTimeAsync(50)
  expect(servers[0]!.signals).toEqual(['SIGKILL'])
  await vi.advanceTimersByTimeAsync(500)
  expect(events.filter(event => event.type === 'turn_ended')).toEqual([
    { type: 'turn_ended', sessionId: turn.sessionId, turnId: turn.turnId, status: 'interrupted' },
  ])
  expect(events.some(event => event.type === 'item' && event.kind === 'notice')).toBe(false)
})

it('probes configured model and effort IDs without prompts, then removes launch files and the probe directory', async () => {
  profile.config = { model: 'modelChoice', effort: 'thinkingEffort' }
  const config = (model = 'fast', effort = 'low') => [
    { id: 'modelChoice', type: 'select', currentValue: model, options: [{ value: 'fast', name: 'Fast' }, { value: 'careful', name: 'Careful' }] },
    { id: 'thinkingEffort', type: 'select', currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ]
  let probeCwd = ''
  let launchFile = ''
  profile.sessionFiles = prepared => {
    probeCwd = prepared.cwd
    launchFile = join(dir, `${prepared.sessionId}.config`)
    return [{ path: launchFile, content: 'scripted configuration' }]
  }
  handlers['session/new'] = () => ({ sessionId: 'probe', configOptions: config() })
  handlers['session/set_config_option'] = ({ configId, value }) => {
    expect(configId).toBe('modelChoice')
    return { configOptions: config(value, value === 'careful' ? 'high' : 'low') }
  }
  const models = await runtime.agentOptions('test-acp')
  expect(models.map(model => ({ id: model.id, isDefault: model.isDefault, defaultEffort: model.defaultEffort, efforts: model.efforts.map(effort => effort.id) }))).toEqual([
    { id: 'fast', isDefault: true, defaultEffort: 'low', efforts: ['low', 'high'] },
    { id: 'careful', isDefault: false, defaultEffort: 'high', efforts: ['low', 'high'] },
  ])
  expect(servers[0]!.requests('session/prompt')).toEqual([])
  expect(servers[0]!.requests('session/close')[0]!.params).toEqual({ sessionId: 'probe' })
  expect(existsSync(probeCwd)).toBe(false)
  expect(existsSync(launchFile)).toBe(false)
})

it('leaves out model choices the Agent refuses and fails only when it refuses all of them', async () => {
  profile.config = { model: 'modelChoice' }
  const config = (model = 'fast') => [{ id: 'modelChoice', type: 'select', currentValue: model, options: [{ value: 'fast', name: 'Fast' }, { value: 'broken', name: 'Broken' }] }]
  handlers['session/new'] = () => ({ sessionId: 'probe', configOptions: config() })
  handlers['session/set_config_option'] = ({ value }) => value === 'broken' ? { error: { code: -32603, message: 'Internal error' } } : { configOptions: config(value) }
  await expect(runtime.agentOptions('test-acp')).resolves.toMatchObject([{ id: 'fast', isDefault: true }])
  handlers['session/set_config_option'] = () => ({ error: { code: -32603, message: 'Internal error' } })
  await expect(runtime.agentOptions('test-acp')).rejects.toThrow('refused every advertised model')
})

it('returns no model options without launching when the profile has no model configuration', async () => {
  await expect(runtime.agentOptions('test-acp')).resolves.toEqual([])
  expect(servers).toEqual([])
})

it.each([-32601, -32603])('stops a probe that ignores stdin EOF when optional session/close returns %s', async code => {
  profile.config.model = 'model'
  const configOptions = [{ id: 'model', type: 'select', currentValue: 'model', options: [{ value: 'model', name: 'Model' }] }]
  handlers['session/new'] = () => {
    servers[0]!.ignoreStdinEnd = true
    return { sessionId: 'probe', configOptions }
  }
  handlers['session/set_config_option'] = () => ({ configOptions })
  handlers['session/close'] = () => ({ error: { code, message: 'Session close unavailable' } })
  await expect(runtime.agentOptions('test-acp')).resolves.toHaveLength(1)
  expect(servers[0]!.requests('session/close')[0]!.params).toEqual({ sessionId: 'probe' })
  expect(servers[0]!.stdin.writableEnded).toBe(true)
  expect(servers[0]!.signals).toEqual(['SIGTERM'])
  expect(servers[0]!.exited).toBe(true)
  expect(servers[0]!.requests('session/prompt')).toEqual([])
})

it('uses the profile default-effort rule before prompting', async () => {
  profile.config.effort = 'thinkingEffort'
  profile.defaultEffort = () => 'balanced'
  const option = (currentValue: string) => [{ id: 'thinkingEffort', type: 'select', currentValue, options: [] }]
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: option('low') })
  handlers['session/set_config_option'] = () => ({ configOptions: option('balanced') })
  await runtime.dispatchTurn(input())
  expect(servers[0]!.requests('session/set_config_option')[0]!.params).toEqual({ sessionId: 'native-session', configId: 'thinkingEffort', value: 'balanced' })
})


it('applies an explicitly configured child model and effort before its first ACP prompt', async () => {
  profile.config = { model: 'modelChoice', effort: 'thinkingEffort' }
  let model = 'fast', effort = 'low'
  const config = () => [
    { id: 'modelChoice', type: 'select', currentValue: model, options: [{ value: 'fast', name: 'Fast' }, { value: 'careful', name: 'Careful' }] },
    { id: 'thinkingEffort', type: 'select', currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ]
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: config() })
  handlers['session/set_config_option'] = ({ configId, value }) => {
    if (configId === 'modelChoice') model = value
    else effort = value
    return { configOptions: config() }
  }
  await runtime.dispatchTurn({ ...input(), workContext: { workItemId: 'child', parentId: 'parent', hasChildren: false }, agentConfig: { model: 'careful', effort: 'high', serviceTier: null } })
  const server = servers[0]!
  expect(server.requests('session/set_config_option').map(request => request.params)).toEqual([
    { sessionId: 'native-session', configId: 'modelChoice', value: 'careful' },
    { sessionId: 'native-session', configId: 'thinkingEffort', value: 'high' },
  ])
  const methods = server.received.map(request => request.method)
  expect(methods.lastIndexOf('session/set_config_option')).toBeLessThan(methods.indexOf('session/prompt'))
})

async function endedTurn(result: object, ...updates: object[]) {
  await runtime.dispatchTurn(input())
  const server = servers.at(-1)!
  for (const update of updates) server.update(update)
  server.send({ id: server.requests('session/prompt').at(-1)!.id, result: { stopReason: 'end_turn', ...result } })
  await expect.poll(() => events.find(event => event.type === 'turn_ended')).toBeDefined()
  return events.find(event => event.type === 'turn_ended')!
}

const promptUsage = { source: 'acp', inputTokens: 100, cachedInputTokens: 60, cacheWriteInputTokens: 10, outputTokens: 20, totalTokens: 120 }

function measuredTurn() {
  const turn = input()
  let now = 0
  const emit = vi.fn()
  const clock = new TurnClock({ sessionId: turn.sessionId, turnId: turn.turnId, emit, now: () => now })
  const start = vi.spyOn(clock, 'start')
  const close = vi.spyOn(clock, 'close')
  return { turn: { ...turn, clock }, clock, start, close, emit, at: (time: number) => { now = time } }
}
const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', messageId: 'response', content: { type: 'text', text } })
const terminal = () => events.find(event => event.type === 'turn_ended')

it.each(['launch', 'prompt'] as const)('measures raw pre-admission chunks once on the %s channel and excludes history and cleanup', async instructions => {
  profile.instructions = instructions
  const { turn, clock, start, close, emit, at } = measuredTurn()
  const text = vi.spyOn(clock, 'text')
  const thought = vi.spyOn(clock, 'thought')
  runtime = createAcpRuntime({ db, report: event => {
    // The native session and translator already exist here, but this turn's prompt has not been sent.
    if (event.type === 'resume_id') servers[0]!.update(chunk('history after handshake'))
    events.push(event)
  } }, options, profile)
  handlers['session/resume'] = () => {
    servers[0]!.update(chunk('history'))
    at(1000)
    return { configOptions: [] }
  }
  handlers['session/prompt'] = () => {
    const server = servers[0]!
    server.send({ method: 'session/update', params: { sessionId: 'other', update: chunk('wrong session') } })
    server.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', text: 'not a text block' } })
    at(1200)
    server.update({ ...chunk('thinking'), sessionUpdate: 'agent_thought_chunk' })
    // Synchronous notifications arrive before admission even when the runtime's timeout is very short.
    for (let i = 0; i < 40; i++) {
      at(1250 + 30 * i)
      server.update(chunk('word '))
    }
    return HANG
  }
  const cleanup = vi.fn(() => {
    at(8000)
    servers[0]!.update(chunk('late'))
    return {}
  })
  handlers['session/close'] = cleanup
  await runtime.dispatchTurn({ ...turn, resumeId: 'native-session' })
  expect(start).toHaveBeenCalledTimes(1)
  expect(thought).toHaveBeenCalledExactlyOnceWith('thinking')
  expect(text.mock.calls.map(([piece, id]) => [piece, id])).toEqual(Array.from({ length: 40 }, () => ['word ', 'response']))
  const replies = events.filter(event => event.type === 'item' && event.kind === 'assistant_text')
  expect(replies).toHaveLength(40)
  expect(replies.at(-1)).toMatchObject({ revision: 40, payload: { text: 'word '.repeat(40) } })
  expect(emit.mock.calls.some(([event]) => event.live > 0)).toBe(true)
  at(3000)
  servers[0]!.settlePrompt()
  await expect.poll(terminal).toMatchObject({ status: 'completed', timing: { firstOutputMs: 200, activeMs: 2000 } })
  expect(terminal()).not.toHaveProperty('usage')
  expect(text).toHaveBeenCalledTimes(40)
  expect(close).toHaveBeenCalledTimes(1)
  expect(close.mock.invocationCallOrder[0]!).toBeLessThan(cleanup.mock.invocationCallOrder[0]!)
  expect(emit.mock.calls.at(-1)?.[0].live).toBeNull()
})

it('starts one clock after a failed resume and timestamps an early result before transcript replay', async () => {
  const { turn, at, start } = measuredTurn()
  handlers['session/resume'] = () => {
    at(5000)
    return { error: { code: -32602, message: 'Lost session' } }
  }
  handlers['session/prompt'] = () => {
    at(5250)
    servers[0]!.update(chunk('early'))
    at(5750)
    return { stopReason: 'end_turn' }
  }
  runtime = createAcpRuntime({ db, report: event => {
    if (event.type === 'item') at(10_000)
    events.push(event)
  } }, options, profile)
  await runtime.dispatchTurn({ ...turn, resumeId: 'old' })
  await expect.poll(terminal).toMatchObject({ status: 'completed', timing: { firstOutputMs: 250, activeMs: 750 } })
  expect(start).toHaveBeenCalledTimes(1)
})

it('ends the visible segment immediately on a pending tool without charging pending time as a pause', async () => {
  const { turn, clock, at, emit } = measuredTurn()
  const pause = vi.spyOn(clock, 'pause')
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  for (const time of [100, 350, 600]) {
    at(time)
    server.update(chunk('word'))
  }
  expect(emit.mock.calls.at(-1)?.[0].live).toBe(4)
  server.update({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'pending' })
  expect(emit.mock.calls.at(-1)?.[0].live).toBeNull()
  expect(pause).not.toHaveBeenCalled()
  at(1200)
  server.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress' })
  at(1300)
  server.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' })
  at(2000)
  server.settlePrompt()
  await expect.poll(terminal).toMatchObject({ timing: { activeMs: 1900, firstOutputMs: 100 } })
})

it('merges tool patches before measuring transitions once, including overlapping tools before admission', async () => {
  const { turn, clock, at } = measuredTurn()
  const pause = vi.spyOn(clock, 'pause')
  const resume = vi.spyOn(clock, 'resume')
  handlers['session/prompt'] = () => {
    const server = servers[0]!
    const patch = (toolCallId: string, status?: string) => server.update({ sessionUpdate: 'tool_call_update', toolCallId, status })
    at(100)
    server.update({ sessionUpdate: 'tool_call', toolCallId: 'a', kind: 'read', title: 'Read notes', status: 'pending' })
    at(200)
    patch('a', 'in_progress')
    at(300)
    patch('a')
    patch('a', 'in_progress')
    at(400)
    server.update({ sessionUpdate: 'tool_call', toolCallId: 'b', status: 'in_progress' })
    at(800)
    patch('a', 'completed')
    patch('a', 'completed')
    at(1150)
    patch('b', 'failed')
    patch('b')
    at(1400)
    server.update(chunk('done'))
    return HANG
  }
  await runtime.dispatchTurn(turn)
  expect(pause.mock.calls.map(([key]) => key)).toEqual(['tool:a', 'tool:b'])
  expect(resume.mock.calls.map(([key]) => key)).toEqual(['tool:a', 'tool:b'])
  const server = servers[0]!
  const permission = server.permission({ toolCallId: 'a' })
  await expect.poll(() => server.answers.has(permission)).toBe(true)
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ summary: 'Read notes' }))
  at(2000)
  server.send({ id: server.requests('session/prompt')[0]!.id, result: { stopReason: 'end_turn', usage: promptUsage } })
  await expect.poll(terminal).toMatchObject({ status: 'completed', usage: promptUsage, timing: { firstOutputMs: 1400, activeMs: 1050 } })
})

it.each(['unmatched', 'unfinished', 'text while paused'] as const)('omits uncertain active time for %s tool updates', async cause => {
  const { turn, at } = measuredTurn()
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  at(100)
  server.update(chunk('reply'))
  at(300)
  if (cause !== 'unmatched') server.update({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'in_progress' })
  if (cause === 'text while paused') server.update(chunk('unexpected'))
  at(900)
  if (cause !== 'unfinished') server.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' })
  at(1500)
  server.settlePrompt()
  await expect.poll(terminal).toMatchObject({ status: 'completed', timing: { firstOutputMs: 100 } })
  expect(terminal()?.timing).not.toHaveProperty('activeMs')
})

it.each(['launch', 'prompt'] as const)('omits timing after compaction on the %s channel', async instructions => {
  profile.instructions = instructions
  const { turn, at } = measuredTurn()
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  at(100)
  server.update(chunk('reply'))
  server.update(contextSize(100_000))
  server.update(contextSize(30_000))
  at(1000)
  server.settlePrompt()
  await expect.poll(terminal).toMatchObject({ status: 'completed' })
  expect(terminal()).not.toHaveProperty('timing')
})

it.each(['session/new', 'session/prompt'])('closes exactly once on an early %s rejection', async method => {
  const { turn, start, close } = measuredTurn()
  handlers[method] = () => ({ error: { code: -32602, message: 'Refused' } })
  await expect(runtime.dispatchTurn(turn)).rejects.toMatchObject({ kind: 'rejected' })
  expect(start).toHaveBeenCalledTimes(method === 'session/new' ? 0 : 1)
  expect(close).toHaveBeenCalledTimes(1)
  expect(close.mock.calls[0]?.[0]).toBe('failed')
  expect(terminal()).toBeUndefined()
})

it('keeps tool results and text received after Stop until prompt settlement without measuring them', async () => {
  const { turn, clock } = measuredTurn()
  const text = vi.spyOn(clock, 'text')
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  server.update({ sessionUpdate: 'tool_call', toolCallId: 'save', status: 'in_progress' })
  await runtime.interruptTurn(turn)
  server.update({ sessionUpdate: 'tool_call_update', toolCallId: 'save', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'Saved' } }] })
  server.update(chunk('Done'))
  server.settlePrompt()
  await expect.poll(terminal).toMatchObject({ status: 'interrupted' })
  expect(events.filter(event => event.type === 'item')).toMatchObject([
    { kind: 'tool_call', payload: { toolUseId: 'save' } },
    { kind: 'tool_result', payload: { toolUseId: 'save', isError: false, text: 'Saved' } },
    { kind: 'assistant_text', payload: { text: 'Done' } },
  ])
  expect(text).not.toHaveBeenCalled()
})

it.each(['interrupt', 'terminate', 'exit', 'dispose', 'failure'] as const)('closes once and omits timing on %s', async ending => {
  const { turn, clock, at, close } = measuredTurn()
  const text = vi.spyOn(clock, 'text')
  await runtime.dispatchTurn(turn)
  const server = servers[0]!
  at(100)
  server.update(chunk('reply'))
  at(1000)
  if (ending === 'interrupt') {
    await runtime.interruptTurn(turn)
    server.update(chunk('after cancel'))
    server.settlePrompt()
  } else if (ending === 'terminate') await runtime.terminateTurn(turn)
  else if (ending === 'exit') server.exit()
  else if (ending === 'dispose') await runtime.dispose()
  else server.send({ id: server.requests('session/prompt')[0]!.id, error: { code: -32603, message: 'Failed' } })
  await expect.poll(terminal).toMatchObject({ status: ending === 'failure' ? 'failed' : 'interrupted' })
  expect(terminal()).not.toHaveProperty('timing')
  expect(close).toHaveBeenCalledTimes(1)
  expect(text).toHaveBeenCalledTimes(1)
})

it.each([
  ['input that includes the cache', { inputTokens: 100, cachedInputTokens: 60, cacheWriteInputTokens: 10, outputTokens: 20, totalTokens: 120 }, promptUsage],
  ['input that excludes the cache', { input_tokens: 30, cache_read_input_tokens: 60, cache_creation_input_tokens: 10, output_tokens: 20, total_tokens: 120 }, promptUsage],
  ['the ACP field names', { inputTokens: 30, cachedReadTokens: 60, cachedWriteTokens: 10, outputTokens: 20, totalTokens: 120, thoughtTokens: 5 }, { ...promptUsage, reasoningOutputTokens: 5 }],
])('records prompt usage given %s', async (_, usage, expected) => {
  expect(await endedTurn({ usage })).toMatchObject({ status: 'completed', usage: expected })
})

it.each([
  ['absent', undefined],
  ['not adding up to the total', { inputTokens: 100, outputTokens: 20, totalTokens: 500 }],
  ['claiming more cache than input', { inputTokens: 10, cachedInputTokens: 50, outputTokens: 5, totalTokens: 15 }],
  ['all zero', { inputTokens: 0, outputTokens: 0, totalTokens: 0 }],
  ['missing the total', { inputTokens: 100, outputTokens: 20 }],
])('records no usage when it is %s', async (_, usage) => {
  const ended = await endedTurn(usage ? { usage } : {})
  expect(ended).toMatchObject({ status: 'completed' })
  expect(ended).not.toHaveProperty('usage')
})

it('takes no usage from usage_update notifications, which report how full the context is', async () => {
  const ended = await endedTurn({}, { sessionUpdate: 'usage_update', used: 5000, size: 200_000 })
  expect(ended).not.toHaveProperty('usage')
  expect(events.filter(event => event.type === 'item')).toEqual([])
})

it('forwards profile sessionMeta on session/new and resume with MCP servers, but not on empty-MCP probes', async () => {
  profile.config = { model: 'modelChoice' }
  const modelOptions = [{ id: 'modelChoice', type: 'select', currentValue: 'fast', options: [{ value: 'fast', name: 'Fast' }] }]
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: modelOptions })
  handlers['session/resume'] = () => ({ configOptions: modelOptions })
  handlers['session/set_config_option'] = () => ({ configOptions: modelOptions })

  // Without sessionMeta, no _meta key is sent.
  await runtime.dispatchTurn(input())
  expect(servers[0]!.requests('session/new')[0]!.params).not.toHaveProperty('_meta')
  await runtime.dispose()

  const meta = { vendor: { eagerMcpServers: ['vis'] } }
  runtime = createAcpRuntime({ db, report: event => events.push(event), requestApproval: approval }, options, { ...profile, sessionMeta: meta })
  await runtime.agentOptions('test-acp')
  expect(servers.at(-1)!.requests('session/new')[0]!.params).not.toHaveProperty('_meta')

  await runtime.dispatchTurn(input())
  expect(servers.at(-1)!.requests('session/new')[0]!.params).toMatchObject({ _meta: meta })
  await runtime.dispose()

  // Fresh runtime with no cached defaultModel probes session/new with mcpServers: [] before resuming.
  runtime = createAcpRuntime({ db, report: event => events.push(event), requestApproval: approval }, options, { ...profile, sessionMeta: meta })
  await runtime.dispatchTurn({ ...input(), resumeId: 'native-session' })
  const resumed = servers.at(-1)!
  expect(resumed.requests('session/new')[0]!.params).not.toHaveProperty('_meta')
  expect(resumed.requests('session/resume')[0]!.params).toMatchObject({ sessionId: 'native-session', _meta: meta })
})

const turnsEnded = () => events.filter(event => event.type === 'turn_ended').length

/** One turn through to completion, resuming the native session unless told otherwise; returns the prompt parts. */
async function completedTurn(base: DispatchInput, overrides: Partial<DispatchInput> = {}, ...updates: object[]) {
  const ended = turnsEnded()
  await runtime.dispatchTurn({ ...base, turnId: `turn-${++sequence}`, resumeId: 'native-session', ...overrides })
  const server = servers.at(-1)!
  for (const update of updates) server.update(update)
  server.settlePrompt()
  await expect.poll(turnsEnded).toBe(ended + 1)
  return (server.requests('session/prompt')[0]!.params.prompt as { text: string }[]).map(part => part.text)
}

function sentKind(parts: string[]) {
  return parts[0]!.startsWith('<standing-rules>') ? 'reminder' : parts[0]!.startsWith('You work in a multi-agent') ? 'full' : 'none'
}

const expandedPlatform = () => vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'win32' }))

it('sends the full instructions once every ten turns and a reminder in between', async () => {
  const workContext = { workItemId: 'work', parentId: null, hasChildren: false }
  const projectContext = { rootPath: '/project', assetsPath: '/project/assets', skillsPath: '/project/skills', workDir: '/project/work', skills: [] }
  const base = { ...input(), workContext, projectContext }
  const environment = { access: 'readOnly' as const, isolation: 'none' as const }
  const first = await completedTurn(base, { resumeId: null })
  expect(first).toEqual([agentInstructions({ environment, work: workContext }), turnPrompt(base)])
  const second = await completedTurn(base, { contextUnchanged: true })
  expect(second).toEqual([instructionReminder({ environment, work: workContext, project: projectContext }), base.text])
  const kinds = [sentKind(first), sentKind(second)]
  for (let turn = 3; turn <= 2 * FULL_CONTEXT_TURNS + 1; turn++) kinds.push(sentKind(await completedTurn(base, { contextUnchanged: true })))
  expect(FULL_CONTEXT_TURNS).toBe(10)
  expect(kinds.flatMap((kind, i) => kind === 'full' ? [i + 1] : [])).toEqual([1, 11, 21])
  expect(kinds.filter(kind => kind === 'reminder')).toHaveLength(18)
  // A full turn restores the facts even when the caller believes the conversation still holds them
  expect(servers[10]!.requests('session/prompt')[0]!.params.prompt[1].text).toBe(turnPrompt(base))
})

it('sends full instructions again when the environment, the workspace, the hand-over or the conversation changes', async () => {
  const base = { ...input(), workContext: { workItemId: 'work', parentId: null, hasChildren: false } }
  const kind = async (overrides: Partial<DispatchInput> = {}) => sentKind(await completedTurn(base, overrides))
  const twice = async (overrides: Partial<DispatchInput> = {}) => [await kind(overrides), await kind(overrides)]

  expect(await twice()).toEqual(['full', 'reminder'])
  expandedPlatform()
  expect(await twice()).toEqual(['full', 'reminder'])
  vi.mocked(sandbox.prepareSandbox).mockImplementation(options => realPrepare({ ...options, platform: 'linux' }))
  expect(await twice()).toEqual(['full', 'reminder'])

  const parent = { workContext: { ...base.workContext, hasChildren: true } }
  expect(await twice(parent)).toEqual(['full', 'reminder'])
  expect(await twice()).toEqual(['full', 'reminder'])

  expandedPlatform()
  expect(await twice()).toEqual(['full', 'reminder'])
  const handOver = { role: 'lead' as const, limits: { image: 0, video: 0, audio: 0 } }
  expect(await twice({ handOver })).toEqual(['full', 'full'])
  expect(await twice()).toEqual(['full', 'reminder'])

  expect(await twice({ resumeId: 'other-session' })).toEqual(['full', 'reminder'])
  expect(await twice()).toEqual(['full', 'reminder'])

  // The replacement session happens to reuse the ID, so only the refusal says the conversation is new
  handlers['session/resume'] = () => ({ error: { code: -32602, message: 'Missing session' } })
  expect(await twice()).toEqual(['full', 'full'])
  expect(servers.at(-1)!.requests('session/new')).toHaveLength(1)
})

it.each(['failed', 'cancelled', 'interrupted', 'terminated', 'exited', 'rejected', 'unknown'] as const)('sends everything again after a turn that ends as %s', async ending => {
  const base = input()
  await completedTurn(base, { resumeId: null })
  expect(sentKind(await completedTurn(base))).toBe('reminder')
  const turn = { ...base, turnId: 'broken', resumeId: 'native-session' }
  if (ending === 'rejected' || ending === 'unknown') {
    handlers['session/prompt'] = () => {
      if (ending === 'rejected') return { error: { code: -32602, message: 'Invalid prompt' } }
      setImmediate(() => servers.at(-1)!.exit())
      return HANG
    }
    await expect(runtime.dispatchTurn(turn)).rejects.toMatchObject({ kind: ending })
    handlers['session/prompt'] = () => HANG
  } else {
    const ended = turnsEnded()
    await runtime.dispatchTurn(turn)
    const server = servers.at(-1)!
    const prompt = server.requests('session/prompt')[0]!
    if (ending === 'failed') server.send({ id: prompt.id, error: { code: -32603, message: 'Model unavailable' } })
    if (ending === 'cancelled') server.send({ id: prompt.id, result: { stopReason: 'cancelled' } })
    if (ending === 'interrupted') {
      await runtime.interruptTurn(turn)
      server.settlePrompt()
    }
    if (ending === 'terminated') await runtime.terminateTurn(turn)
    if (ending === 'exited') server.exit()
    await expect.poll(turnsEnded).toBe(ended + 1)
  }
  expect(sentKind(await completedTurn(base))).toBe('full')
  expect(sentKind(await completedTurn(base))).toBe('reminder')
})

it('sends changed facts beside the reminder without repeating the full instructions', async () => {
  const base = input()
  await completedTurn(base, { resumeId: null })
  const [instructions, prompt] = await completedTurn(base, { sessionTitle: 'Renamed' })
  expect(instructions!.startsWith('<standing-rules>')).toBe(true)
  expect(prompt).toContain('<session>\nTitle: "Renamed"')
})

const rules = renderMemoryPrefix({ prefix: [{ entryId: 'rule', kind: 'do_not', title: 'No faces', stale: false }], awaitingConfirmation: false, delivered: null }).text!
const changedRules = renderMemoryPrefix({ prefix: [{ entryId: 'rule', kind: 'do_not', title: 'No hands', stale: false }], awaitingConfirmation: false, delivered: null }).text!

it('repeats the do-not rules on every reminder turn, never beside a changed block', async () => {
  const base = { ...input(), memory: { full: rules } }
  const first = await completedTurn(base, { resumeId: null, memory: { block: rules, full: rules } })
  expect(first[1]!.startsWith(`${rules}\n\nInspect the canvas`)).toBe(true)
  expect(first[1]).not.toContain('<project-memory-reminder>')
  for (let turn = 0; turn < 2; turn++) {
    const [, prompt] = await completedTurn(base, { contextUnchanged: true })
    expect(prompt).toBe(`${doNotReminder(rules)}\n\nInspect the canvas`)
  }
  const changed = await completedTurn(base, { contextUnchanged: true, memory: { block: changedRules, full: changedRules } })
  expect(sentKind(changed)).toBe('reminder')
  expect(changed[1]).toBe(`${changedRules}\n\nInspect the canvas`)
})

it('gives the launch channel the do-not rules on resumed turns, the facts every turn and never standing rules', async () => {
  profile.instructions = 'launch'
  const base = { ...input(), memory: { full: rules }, contextUnchanged: true }
  const facts = turnPrompt({ ...base, memory: {}, contextUnchanged: false })
  expect(await completedTurn(base, { resumeId: null })).toEqual([`${rules}\n\n${facts}`])
  for (let turn = 0; turn < 2; turn++) expect(await completedTurn(base)).toEqual([`${doNotReminder(rules)}\n\n${facts}`])
  expect(await completedTurn(base, { memory: { block: changedRules, full: changedRules } })).toEqual([`${changedRules}\n\n${facts}`])
  handlers['session/resume'] = () => ({ error: { code: -32602, message: 'Missing session' } })
  expect(await completedTurn(base)).toEqual([`${rules}\n\n${facts}`])
})

const contextSize = (used: unknown) => ({ sessionUpdate: 'usage_update', used, size: 200_000 })

it('sends everything again once the reported context falls below 60% of its peak, without recording usage', async () => {
  const base = input()
  const kind = async (...used: unknown[]) => sentKind(await completedTurn(base, {}, ...used.map(contextSize)))
  expect(await kind(100_000)).toBe('full')
  // A later report raises the peak; exactly 60% of it and unreadable values are not a compaction
  expect(await kind(120_000)).toBe('reminder')
  expect(await kind(72_000, '10', -1, null)).toBe('reminder')
  expect(await kind()).toBe('reminder')
  expect(await kind(71_999)).toBe('reminder')
  expect(await kind(50_000)).toBe('full')
  // The new full turn starts a new peak, and a drop inside one turn counts too
  expect(await kind(40_000)).toBe('reminder')
  expect(await kind(90_000, 30_000, 95_000)).toBe('reminder')
  expect(await kind()).toBe('full')
  expect(events.filter(event => event.type === 'turn_ended' && 'usage' in event)).toEqual([])
  expect(events.filter(event => event.type === 'item')).toEqual([])
})

it('notices a compaction reported before the prompt is accepted', async () => {
  const base = input()
  await completedTurn(base, { resumeId: null }, contextSize(100_000))
  handlers['session/prompt'] = () => {
    setImmediate(() => servers.at(-1)!.update(contextSize(10_000)))
    return HANG
  }
  await completedTurn(base)
  handlers['session/prompt'] = () => HANG
  expect(sentKind(await completedTurn(base))).toBe('full')
})

it('preserves memory withdrawals on resumed full refreshes and drops them only on a fresh conversation', async () => {
  const base = { ...input(), workContext: { workItemId: 'w1', parentId: null, hasChildren: false } }
  const initial = renderMemoryPrefix({ prefix: [
    { entryId: 'old', kind: 'do_not', title: 'Old rule', stale: false },
    { entryId: 'keep', kind: 'do_not', title: 'Keep rule', stale: false },
  ], awaitingConfirmation: false, delivered: null }).text!
  await completedTurn(base, { resumeId: null, memory: { block: initial, full: initial } })

  const nextPrefix = [{ entryId: 'keep', kind: 'do_not' as const, title: 'Keep rule', stale: false }]
  const withWithdrawal = renderMemoryPrefix({ prefix: nextPrefix, awaitingConfirmation: false, delivered: { digest: 'd1', entryIds: ['old', 'keep'] } }).text!
  const withoutWithdrawal = renderMemoryPrefix({ prefix: nextPrefix, awaitingConfirmation: false, delivered: null }).text!
  expect(withWithdrawal).toContain('Withdrawn since the previous block: [old]')
  expect(withoutWithdrawal).not.toContain('Withdrawn')

  // hasChildren change forces a resumed full refresh: keep the withdrawal line intact.
  const resumedFull = await completedTurn(base, {
    workContext: { workItemId: 'w1', parentId: null, hasChildren: true },
    memory: { block: withWithdrawal, full: withoutWithdrawal },
  })
  expect(sentKind(resumedFull)).toBe('full')
  expect(resumedFull[1]).toContain('Withdrawn since the previous block: [old]')

  // A refused resume opens a fresh conversation: no prior history, so send memory.full without withdrawals.
  handlers['session/resume'] = () => ({ error: { code: -32602, message: 'Missing session' } })
  const fallbackFresh = await completedTurn(base, {
    workContext: { workItemId: 'w1', parentId: null, hasChildren: true },
    memory: { block: withWithdrawal, full: withoutWithdrawal },
  })
  expect(sentKind(fallbackFresh)).toBe('full')
  expect(fallbackFresh[1]).toContain('Keep rule')
  expect(fallbackFresh[1]).not.toContain('Withdrawn')
})

it('keeps the recorded conversation state when a retry fails before session/prompt', async () => {
  profile.config = { model: 'modelChoice' }
  const modelOptions = [{ id: 'modelChoice', type: 'select', currentValue: 'fast', options: [{ value: 'fast', name: 'Fast' }, { value: 'slow', name: 'Slow' }] }]
  handlers['session/new'] = () => ({ sessionId: 'native-session', configOptions: modelOptions })
  handlers['session/resume'] = () => ({ configOptions: modelOptions })
  const base = input()
  await completedTurn(base, { resumeId: null })

  handlers['session/set_config_option'] = () => ({ error: { code: -32603, message: 'Temporary option error' } })
  await expect(runtime.dispatchTurn({ ...base, resumeId: 'native-session', agentConfig: { model: 'slow', effort: null, serviceTier: null } })).rejects.toMatchObject({ kind: 'rejected' })

  handlers['session/set_config_option'] = () => ({ configOptions: modelOptions })
  const next = await completedTurn(base, { contextUnchanged: true })
  expect(sentKind(next)).toBe('reminder')
})

it('captures available_commands_update, filters blocked commands, and sends bare native commands without wrappers', async () => {
  handlers['session/new'] = () => {
    setImmediate(() => servers.at(-1)!.update({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'compact', description: 'Compact history' },
        { name: 'plan', description: 'Draft a plan', input: { hint: '[goal]' } },
        { name: 'model', description: 'Switch model' },
        { name: 'clear', description: 'Clear session' },
      ],
    }))
    return { sessionId: 'native-session' }
  }

  const probed = await runtime.agentCommands!(profile.kind)
  expect(probed).toEqual([
    { name: 'compact', description: 'Compact history', execution: 'prompt' },
    { name: 'plan', description: 'Draft a plan', argumentHint: '[goal]', execution: 'prompt' },
  ])

  const base = input()
  await runtime.dispatchTurn({ ...base, nativeCommand: { name: 'plan', args: 'act one' } })
  const promptReq = servers.at(-1)!.requests('session/prompt')[0]!
  expect(promptReq.params.prompt).toEqual([{ type: 'text', text: '/plan act one' }])
  await runtime.terminateTurn(base)
})
