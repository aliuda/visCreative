import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openSpaceDb, type SpaceDb } from '@vis/storage'
import { AUTHOR_RULES, buildSandboxPolicy, createSessionService, type AgentEvent, type DispatchInput, type RequestApproval } from '@vis/workbench-core'
import * as sandbox from '../../core/src/sandbox'
import { canAutoApprove } from '../../core/src/auto-approval'
import { agyAuthRequired, agyKeychainBinary, agyKeychainUnavailable, agySandbox, agySandboxRequired, agySettings } from './descriptor'
import { agyDescriptor, createAgyRuntime, type AgyRuntimeOptions } from './index'
import * as keychain from './keychain'
import { agyProfile, classifyAgyTool } from './profile'

// Selected wire messages from agy 1.5.20 with an isolated profile and loopback Gemini/MCP stubs.
const fixture = readFileSync(new URL('./fixtures/acp-handshake.ndjson', import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const request = (method: string) => fixture.find(message => message.method === method)
const result = (method: string) => structuredClone(fixture.find(message => message.id === request(method).id && Object.hasOwn(message, 'result')).result)
const permission = (name: string) => fixture.find(message => message.method === 'session/request_permission' && message.params.toolCall.name === name)
const toolUpdate = (name: string) => fixture.find(message => message.method === 'session/update' && message.params.update.name === name).params.update
const nativeId = result('session/new').sessionId as string
const fakeKey = 'synthetic test key / never persisted'
const adcEnv = {
  AGY_ADC_AUTH: 'true', GOOGLE_CLOUD_PROJECT: 'example-project', GOOGLE_CLOUD_QUOTA_PROJECT: 'example-quota-project',
  GOOGLE_CLOUD_LOCATION: 'global', GOOGLE_APPLICATION_CREDENTIALS: '/example/adc-config.json',
}
type FixtureReply = { result: unknown } | { error: { code: number; message: string } }
const overrides = new Map<string, () => FixtureReply>()

class FixturePeer extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly requests: { id?: number; method: string; params: any }[] = []
  readonly outcomes = new Map<number, unknown>()
  private options = result('session/new').configOptions
  private stopped = false

  constructor() {
    super()
    createInterface({ input: this.stdin }).on('line', line => {
      const { id, method, params, result: outcome } = JSON.parse(line)
      if (!method) { this.outcomes.set(id, outcome); return }
      this.requests.push({ id, method, params })
      if (id === undefined) return
      const override = overrides.get(method)
      if (override) { this.send({ id, ...override() }); return }
      switch (method) {
        case 'session/prompt': return
        case 'authenticate':
          this.send({ id, error: { code: -32603, message: 'Application Default Credentials unavailable' } })
          return
        case 'session/set_config_option': {
          if (params.configId === 'model') {
            this.options = result(params.value === 'gemini-4-neon' ? 'session/set_config_option' : 'session/new').configOptions
          }
          this.options = this.options.map((option: any) => option.id === params.configId ? { ...option, currentValue: params.value } : option)
          this.send({ id, result: { configOptions: this.options } })
          return
        }
        default: this.send({ id, result: result(method) })
      }
    }).once('close', () => this.kill())
  }

  send(message: object) { this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
  requestPermission(id: number, toolCall: object) {
    const envelope = permission('run_command')
    this.send({ ...envelope, id, params: { ...envelope.params, toolCall } })
  }
  finish(stopReason = 'end_turn') { this.send({ id: this.requests.find(message => message.method === 'session/prompt')!.id, result: { stopReason } }) }
  kill() {
    if (!this.stopped) {
      this.stopped = true
      this.stdout.end()
      this.stdin.end()
      setImmediate(() => this.emit('exit'))
    }
    return true
  }
}

let dir: string
let dataDir: string
let db: SpaceDb
let runtime: ReturnType<typeof createAgyRuntime>
let peers: FixturePeer[]
let events: AgentEvent[]
let options: AgyRuntimeOptions
let sessionId: string
let tokenIndex: number
const approval = vi.fn<RequestApproval>(async () => 'deny')
const spawn = vi.fn(() => {
  const peer = new FixturePeer()
  peers.push(peer)
  return peer
})
const prepare = sandbox.prepareSandbox
// A macOS Seatbelt launch as the runtime sees it, without starting sandbox-exec.
const sandboxed = (args: Parameters<typeof prepare>[0], keychain: boolean) => ({ env: prepare({ ...args, platform: 'win32' }).env, policy: '(version 1)', notice: undefined, isolation: 'sandbox' as const, keychain, ...(keychain ? { keychainClients: args.agent!.keychainClients! } : {}) })
const outcome = (optionId: 'allow' | 'deny') => ({ outcome: { outcome: 'selected', optionId } })
const admissible = () => true
// A real file stands in for the verified binary: the runtime checks its identity again just before it starts it.
let signedAgy: string
const signed = () => { const info = statSync(signedAgy); return { path: signedAgy, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs } }

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'vis-agy-test-')))
  dataDir = join(dir, 'data')
  mkdirSync(dataDir)
  const executable = join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy')
  writeFileSync(executable, '', { mode: 0o755 })
  signedAgy = join(dir, 'signed', 'agy-real')
  mkdirSync(dirname(signedAgy))
  writeFileSync(signedAgy, 'signed', { mode: 0o755 })
  db = openSpaceDb(':memory:')
  peers = []
  events = []
  tokenIndex = 0
  approval.mockClear()
  spawn.mockClear()
  overrides.clear()
  vi.spyOn(sandbox, 'prepareSandbox').mockImplementation(args => prepare({ ...args, platform: 'win32' }))
  options = {
    agyPath: executable, dataDir, spawn, socketPath: '/example/vis.sock', visMcp: { command: '/example/vis', args: ['mcp'] },
    workDir: () => join(dir, 'workspace'), probeDir: join(dir, 'probes'),
    env: { HOME: dir, PATH: '', GEMINI_API_KEY: fakeKey, ARK_API_KEY: 'filtered' },
    issueToken: () => ({ token: 'fixture-token', tokenHash: `hash-${++tokenIndex}` }),
    admissionMs: 10, interruptGraceMs: 30, startTimeoutMs: 1000,
  }
  runtime = fakeRuntime()
  const sessions = createSessionService({ db, runtime })
  sessionId = sessions.create({ requestId: 'create-test', title: 'Antigravity test', agentKind: agyDescriptor.kind }).sessionId
  sessions.dispose()
})

function fakeRuntime(config = options) {
  return createAgyRuntime({ db, report: event => events.push(event), requestApproval: approval }, config)
}

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
function onPlatform(platform: NodeJS.Platform) { Object.defineProperty(process, 'platform', { ...hostPlatform, value: platform }) }

afterEach(async () => {
  Object.defineProperty(process, 'platform', hostPlatform)
  await runtime.dispose()
  db.$client.close()
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function input(): DispatchInput {
  return { sessionId, sessionTitle: 'Antigravity test', titleSource: 'user', turnId: 'turn-1', text: 'Inspect the canvas', inputSnapshotId: 'snapshot', refs: [], resumeId: null }
}

it('uses the official ACP flags, honest identity, filtered auth and stdio vis MCP', async () => {
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { ...options.env, ...adcEnv, GEMINI_API_KEY: ` ${fakeKey} ` } })
  await runtime.dispatchTurn(input())
  const profileDir = join(dataDir, 'agents', agyDescriptor.kind)
  expect(spawn).toHaveBeenCalledWith(options.agyPath, ['acp', '--gemini-dir', profileDir, '--include-default-customizations=false', '--disable-telemetry', '--log-file', devNull], {
    cwd: options.workDir(sessionId), env: { HOME: dir, PATH: '', GEMINI_API_KEY: fakeKey },
  })
  const settings = readFileSync(join(profileDir, agySettings), 'utf8')
  expect(JSON.parse(settings)).toEqual({ toolPermission: 'strict', agentMode: 'default', modelProvider: 'gemini' })
  expect(settings).not.toContain(fakeKey)
  expect(agyDescriptor.forbiddenPaths).toContain('~/.gemini')
  expect(agyDescriptor.envPassthrough).toContain('GEMINI_API_KEY')
  expect(peers[0]!.requests[0]).toMatchObject({ method: 'initialize', params: request('initialize').params })
  expect(peers[0]!.requests.some(message => message.method === 'authenticate')).toBe(false)
  expect(peers[0]!.requests[1]).toMatchObject({ method: 'session/new', params: { cwd: options.workDir(sessionId), mcpServers: [{
    ...request('session/new').params.mcpServers[0], command: '/example/vis', env: [
      { name: 'VIS_SOCKET', value: '/example/vis.sock' }, { name: 'VIS_AGENT_TOKEN', value: 'fixture-token' },
    ],
  }], _meta: { antigravity: { eagerMcpServers: ['vis'] } } } })
  expect(result('initialize')).toMatchObject({ protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } })
  expect(result('initialize').agentCapabilities).not.toHaveProperty('mcpCapabilities')
  expect(result('initialize').authMethods.map((method: any) => method.id)).toEqual(['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'])
})

it('probes model-specific thinking levels and resumes with the same stdio server', async () => {
  const catalog = await runtime.agentOptions(agyDescriptor.kind)
  expect(catalog.find(model => model.isDefault)).toMatchObject({ id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', defaultEffort: 'low', efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] })
  expect(catalog.find(model => model.id === 'gemini-4-neon')?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(peers[0]!.requests.some(message => message.method === 'session/prompt')).toBe(false)
  expect(peers[0]!.requests.find(message => message.method === 'session/new')!.params).not.toHaveProperty('_meta')
  await runtime.dispatchTurn({ ...input(), resumeId: nativeId, agentConfig: { model: 'gemini-4-neon', effort: 'xhigh', serviceTier: null } })
  expect(peers[1]!.requests.map(message => message.method)).toEqual(['initialize', 'session/resume', 'session/set_config_option', 'session/set_config_option', 'session/prompt'])
  expect(peers[1]!.requests[1]!.params).toMatchObject({ sessionId: nativeId, cwd: options.workDir(sessionId), mcpServers: [{ name: 'vis' }], _meta: { antigravity: { eagerMcpServers: ['vis'] } } })
  expect(peers[1]!.requests.slice(2, 4).map(message => message.params)).toEqual([
    { sessionId: nativeId, configId: 'model', value: 'gemini-4-neon' }, { sessionId: nativeId, configId: 'thought_level', value: 'xhigh' },
  ])
  await runtime.interruptTurn(input())
  peers[1]!.finish('cancelled')
  await expect.poll(() => events).toContainEqual({ type: 'turn_ended', sessionId, turnId: 'turn-1', status: 'interrupted' })
})

it('sends full shared instructions to a new session and only the reminder on an unchanged resume', async () => {
  await runtime.dispatchTurn(input())
  peers[0]!.finish()
  await expect.poll(() => events.filter(event => event.type === 'turn_ended').length).toBe(1)
  await runtime.dispatchTurn({ ...input(), turnId: 'turn-2', resumeId: nativeId, contextUnchanged: true })
  const parts = (peer: FixturePeer) => peer.requests.find(message => message.method === 'session/prompt')!.params.prompt
  expect(parts(peers[0]!)[0].text).toContain(AUTHOR_RULES)
  expect(parts(peers[1]!)[0].text.startsWith('<standing-rules>')).toBe(true)
  expect(parts(peers[1]!)[0].text).not.toContain(AUTHOR_RULES)
  expect(parts(peers[1]!)[1].text).toBe('Inspect the canvas')
})

it('uses ADC only when opted in and leaves the Gemini provider unset without a key', async () => {
  const cloud = fakeRuntime({ ...options, env: { HOME: dir, ...adcEnv } })
  try {
    await expect(cloud.agentOptions(agyDescriptor.kind)).rejects.toThrow('Application Default Credentials unavailable')
    expect(peers[0]!.requests.map(message => [message.method, message.params.methodId])).toEqual([['initialize', undefined], ['authenticate', 'agent-platform']])
    expect(JSON.parse(readFileSync(join(dataDir, 'agents', agyDescriptor.kind, agySettings), 'utf8'))).toEqual({ toolPermission: 'strict', agentMode: 'default' })
    expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ env: { HOME: dir, ...adcEnv } }))
  } finally { await cloud.dispose() }
})

it('reuses the local agy sign-in by default with the strict profile and no other credentials', async () => {
  await runtime.dispose()
  // A blank key and inactive ADC variables must not reach the CLI or select a mode.
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '', ...adcEnv, AGY_ADC_AUTH: 'false', GEMINI_API_KEY: '   ' } })
  await runtime.dispatchTurn({ ...input(), skills: ['ground'] })
  const profileDir = join(dataDir, 'agents', agyDescriptor.kind)
  expect(spawn).toHaveBeenCalledExactlyOnceWith(options.agyPath, ['acp', '--gemini-dir', profileDir, '--include-default-customizations=false', '--disable-telemetry', '--log-file', devNull], {
    cwd: options.workDir(sessionId), env: { HOME: dir, PATH: '' },
  })
  // The Gemini provider selects the API-key backend; the CLI's sign-in needs it unset.
  expect(JSON.parse(readFileSync(join(profileDir, agySettings), 'utf8'))).toEqual({ toolPermission: 'strict', agentMode: 'default' })
  const peer = peers[0]!
  // Already in the asking mode with the default model and effort, so nothing is changed before the prompt.
  expect(peer.requests.map(message => message.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
  expect(peer.requests[0]!.params.clientInfo).toEqual({ name: 'vis-creative', version: '0.0.0' })
  expect(peer.requests[2]!.params.prompt[0].text).toContain(AUTHOR_RULES)
  expect(peer.requests[2]!.params.prompt[1].text).toContain('{"name":"ground"}\n</selected-skills>')
  peer.send({ ...permission('edit_file') })
  await expect.poll(() => peer.outcomes.get(permission('edit_file').id)).toEqual(outcome('deny'))
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ kind: 'file_write' }))
})

it('replaces Authentication required with a plain sign-in message wherever agy reports it', async () => {
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir } })
  const required = () => ({ error: { code: -32000, message: 'Authentication required' } })
  overrides.set('session/new', required)
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toThrow(new Error(agyAuthRequired))
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: agyAuthRequired })
  overrides.delete('session/new')
  overrides.set('session/prompt', required)
  await expect(runtime.dispatchTurn({ ...input(), turnId: 'turn-2' })).rejects.toMatchObject({ kind: 'rejected', message: agyAuthRequired })
  // Other -32000 failures keep their own diagnostics.
  overrides.delete('session/prompt')
  overrides.set('session/new', () => ({ error: { code: -32000, message: 'Internal error' } }))
  await expect(runtime.dispatchTurn({ ...input(), turnId: 'turn-3' })).rejects.toMatchObject({ kind: 'rejected', message: 'Antigravity startup failed: Internal error' })
})

it('opens the Keychain only for a signed sign-in launch with its configuration locked', async () => {
  const client = vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ client: signed() })
  const profile = agyProfile({ agyPath: options.agyPath!, dataDir })
  expect(await profile.keychain!({ env: { HOME: dir }, admissible })).toEqual({
    clients: [signed()],
    lockedPaths: ['config', 'plugins', 'hooks.json', 'mcp_config.json', 'antigravity-cli/plugins', 'antigravity-cli/hooks.json'],
    hiddenNames: ['.agent'],
    dataRuntimeDirectory: 'agents/agy-keychain',
  })
  expect(await profile.keychain!({ env: { HOME: dir, ...adcEnv, AGY_ADC_AUTH: 'false', GEMINI_API_KEY: '  ' }, admissible })).toMatchObject({ clients: [signed()] })
  expect(client).toHaveBeenCalledWith(options.agyPath, { admissible })
  client.mockClear()
  // Explicit credentials keep the Keychain fully blocked, and discovery does not even run.
  expect(await profile.keychain!({ env: { HOME: dir, GEMINI_API_KEY: fakeKey }, admissible })).toBeUndefined()
  expect(await profile.keychain!({ env: { HOME: dir, ...adcEnv }, admissible })).toBeUndefined()
  expect(client).not.toHaveBeenCalled()
  // A wrapper script keeps it closed with a reason; other platforms have no Keychain exception at all.
  client.mockResolvedValueOnce({ blocked: 'wrapper' })
  expect(await profile.keychain!({ env: { HOME: dir }, admissible })).toEqual({ blocked: 'wrapper' })
  client.mockResolvedValueOnce(undefined)
  expect(await profile.keychain!({ env: { HOME: dir }, admissible })).toBeUndefined()
})

it('clears runtime configuration that agy would start before the first Keychain launch', async () => {
  vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ client: signed() })
  const planted = join(dataDir, 'agents', 'agy-keychain', 'config', 'mcp_config.json')
  mkdirSync(dirname(planted), { recursive: true })
  writeFileSync(planted, '{"mcpServers":{}}')
  const reset = vi.spyOn(keychain, 'resetAgyCustomizations')
  await agyProfile({ agyPath: options.agyPath!, dataDir }).keychain!({ env: { HOME: dir }, admissible })
  expect(reset).toHaveBeenCalledWith(join(dataDir, 'agents', 'agy-keychain'))
  expect(existsSync(planted)).toBe(false)
})

it('hands the Keychain clients, locks and hidden names to the sandbox and starts the verified binary', async () => {
  vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ client: signed() })
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => sandboxed(args, Boolean(args.agent?.keychainClients?.length)))
  const agentOf = () => vi.mocked(sandbox.prepareSandbox).mock.calls.at(-1)![0].agent
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  await runtime.dispatchTurn(input())
  expect(agentOf()).toMatchObject({ ...agySandbox, runtimeDirectory: 'agents/agy-keychain', dataRuntimeDirectory: 'agents/agy-keychain', keychainClients: [signedAgy], keychainLockedPaths: expect.arrayContaining(['config', 'antigravity-cli/hooks.json']), keychainHiddenNames: ['.agent'] })
  // The launch starts the canonical file codesign checked, not a fresh lookup of VIS_AGY_PATH that could now name another.
  expect(spawn).toHaveBeenLastCalledWith('/usr/bin/sandbox-exec', ['-p', '(version 1)', signedAgy, 'acp', '--gemini-dir', join(dataDir, 'agents', 'agy-keychain'), '--include-default-customizations=false', '--disable-telemetry', '--log-file', devNull], expect.any(Object))
  await runtime.interruptTurn(input())
  peers[0]!.finish('cancelled')
  await expect.poll(() => events).toContainEqual(expect.objectContaining({ type: 'turn_ended', turnId: 'turn-1', status: 'interrupted' }))
  await runtime.dispose()
  runtime = fakeRuntime()
  await runtime.dispatchTurn({ ...input(), turnId: 'turn-2' })
  expect(agentOf()).not.toHaveProperty('keychainClients')
  expect(spawn).toHaveBeenLastCalledWith('/usr/bin/sandbox-exec', ['-p', '(version 1)', options.agyPath, 'acp', '--gemini-dir', join(dataDir, 'agents', 'agy'), '--include-default-customizations=false', '--disable-telemetry', '--log-file', devNull], expect.any(Object))
})

it('gives Keychain launches their own runtime directory, which launches without the locks never use', async () => {
  // A wrapper launch is sandboxed but unprotected; Seatbelt keeps its writes, and those of anything it leaves running, in agents/agy.
  const wrapper = join(dir, process.platform === 'win32' ? 'wrapper-agy.exe' : 'wrapper-agy')
  writeFileSync(wrapper, '#!/bin/sh\n', { mode: 0o755 })
  vi.spyOn(keychain, 'agyKeychainClient').mockImplementation(async command => command === wrapper ? { blocked: 'wrapper' } : { client: signed() })
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => sandboxed(args, Boolean(args.agent?.keychainClients?.length)))
  const agentOf = () => vi.mocked(sandbox.prepareSandbox).mock.calls.at(-1)![0].agent
  const geminiDir = () => { const args = (spawn.mock.calls.at(-1) as unknown as [string, string[]])[1]; return args[args.indexOf('--gemini-dir') + 1] }
  const sessions = createSessionService({ db, runtime })
  const other = sessions.create({ requestId: 'create-other', title: 'Other', agentKind: agyDescriptor.kind }).sessionId
  sessions.dispose()
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  const wrapped = fakeRuntime({ ...options, agyPath: wrapper, env: { HOME: dir, PATH: '' } })
  try {
    await runtime.dispatchTurn(input())
    expect(agentOf()).toMatchObject({ dataRuntimeDirectory: 'agents/agy-keychain', keychainClients: [signedAgy] })
    expect(geminiDir()).toBe(join(dataDir, 'agents', 'agy-keychain'))
    // Both may run at once: they never share a runtime directory.
    await wrapped.dispatchTurn({ ...input(), sessionId: other, turnId: 'other-1' })
    expect(agentOf()).toMatchObject({ dataRuntimeDirectory: 'agents/agy' })
    expect(agentOf()).not.toHaveProperty('keychainClients')
    expect(geminiDir()).toBe(join(dataDir, 'agents', 'agy'))
    expect(JSON.parse(readFileSync(join(dataDir, 'agents', 'agy-keychain', agySettings), 'utf8'))).toEqual({ toolPermission: 'strict', agentMode: 'default' })
  } finally { await wrapped.dispose() }
})

it('starts a launch the sandbox refused the Keychain from the ordinary runtime directory', async () => {
  vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ client: signed() })
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => sandboxed(args, false))
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  await runtime.dispatchTurn(input())
  const agents = vi.mocked(sandbox.prepareSandbox).mock.calls.map(([args]) => args.agent?.dataRuntimeDirectory)
  expect(agents).toEqual(['agents/agy-keychain', 'agents/agy'])
  expect(spawn).toHaveBeenLastCalledWith('/usr/bin/sandbox-exec', ['-p', '(version 1)', options.agyPath, 'acp', '--gemini-dir', join(dataDir, 'agents', 'agy'), '--include-default-customizations=false', '--disable-telemetry', '--log-file', devNull], expect.any(Object))
})

it.runIf(process.platform === 'darwin')('refuses to start agy on macOS without Seatbelt, for turns and discovery', async () => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => ({ ...prepare({ ...args, platform: 'win32' }), notice: 'overlap' }))
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toThrow(new Error(agySandboxRequired))
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: `Cannot start Antigravity: ${agySandboxRequired}` })
  expect(spawn).not.toHaveBeenCalled()
})

it('explains why the macOS sandbox kept the Keychain closed and logs only non-secret diagnostics', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const client = vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ client: signed() })
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => sandboxed(args, Boolean(args.agent?.keychainClients?.length)))
  overrides.set('session/new', () => ({ error: { code: -32000, message: 'Authentication required' } }))
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  // With the Keychain open, a failure means the sign-in itself is missing or expired.
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: agyAuthRequired })
  expect(warn).toHaveBeenLastCalledWith('[agy] session/new returned -32000 Authentication required (auth=sign-in, isolation=sandbox, keychain=open)')
  // Asking the author to sign in again would not help when the sandbox, not a missing sign-in, blocked the read.
  vi.mocked(sandbox.prepareSandbox).mockImplementationOnce(args => sandboxed(args, false))
  await expect(runtime.dispatchTurn({ ...input(), turnId: 'turn-2' })).rejects.toMatchObject({ kind: 'rejected', message: agyKeychainUnavailable })
  expect(warn).toHaveBeenLastCalledWith('[agy] session/new returned -32000 Authentication required (auth=sign-in, isolation=sandbox, keychain=closed:sandbox)')
  // A Keychain runtime directory that cannot be reset safely keeps the Keychain closed.
  vi.spyOn(keychain, 'resetAgyCustomizations').mockReturnValueOnce(false)
  await expect(runtime.dispatchTurn({ ...input(), turnId: 'turn-3' })).rejects.toMatchObject({ kind: 'rejected', message: agyKeychainUnavailable })
  expect(warn).toHaveBeenLastCalledWith('[agy] session/new returned -32000 Authentication required (auth=sign-in, isolation=sandbox, keychain=closed:runtime)')
  client.mockResolvedValue({ blocked: 'wrapper' })
  await expect(runtime.dispatchTurn({ ...input(), turnId: 'turn-4' })).rejects.toMatchObject({ kind: 'rejected', message: agyKeychainBinary })
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toThrow(new Error(agyKeychainBinary))
  expect(warn).toHaveBeenCalledWith('[agy] session/new returned -32000 Authentication required (auth=sign-in, isolation=sandbox, keychain=closed:wrapper)')
  // Explicit credentials never use the Keychain, so their failures keep the plain message; the key never reaches the log.
  await runtime.dispose()
  runtime = fakeRuntime()
  await expect(runtime.dispatchTurn({ ...input(), turnId: 'turn-5' })).rejects.toMatchObject({ kind: 'rejected', message: agyAuthRequired })
  expect(warn).toHaveBeenLastCalledWith('[agy] session/new returned -32000 Authentication required (auth=api-key, isolation=sandbox, keychain=closed)')
  expect(JSON.stringify(warn.mock.calls)).not.toContain(fakeKey)
})

it('passes opaque model IDs through, including a default outside the Gemini family', async () => {
  // A signed-in CLI may advertise and default to other vendors' models; the adapter leaves that policy to the CLI.
  const withOther = () => {
    const response = result('session/new')
    const model = response.configOptions.find((option: any) => option.id === 'model')
    model.options.push({ value: 'other-vendor-model', name: 'Other vendor model' })
    model.currentValue = 'other-vendor-model'
    return { result: response }
  }
  overrides.set('session/new', withOther)
  const catalog = await runtime.agentOptions(agyDescriptor.kind)
  expect(catalog.find(model => model.isDefault)).toMatchObject({ id: 'other-vendor-model', label: 'Other vendor model' })
  expect(catalog.map(model => model.id)).toContain('gemini-4-neon')
  await runtime.dispatchTurn(input())
  const peer = peers.at(-1)!
  expect(peer.requests.some(message => message.method === 'session/set_config_option' && message.params.configId === 'model')).toBe(false)
  expect(peer.requests.at(-1)!.method).toBe('session/prompt')
})

it('treats a whitespace-only key as absent in ADC without corrupting transcripts or denying vis tools', async () => {
  overrides.set('authenticate', () => ({ result: {} }))
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, ...adcEnv, GEMINI_API_KEY: '   ' } })
  await runtime.dispatchTurn(input())
  expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ env: { HOME: dir, ...adcEnv } }))
  const peer = peers[0]!
  expect(peer.requests[1]).toMatchObject({ method: 'authenticate', params: { methodId: 'agent-platform' } })
  const tool = structuredClone(permission('mcp_vis_canvas_get'))
  tool.params.toolCall.rawInput = { description: 'Keep   spaces and %20 intact' }
  peer.send(tool)
  peer.send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Keep   spaces and %20 intact' } } } })
  await expect.poll(() => peer.outcomes.get(tool.id)).toEqual(outcome('allow'))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', payload: { text: 'Keep   spaces and %20 intact' } }))
  expect(approval).not.toHaveBeenCalled()
})

it.each(['session/new', 'session/resume'])('fails closed when %s omits the asking mode or the Agent refuses it', async method => {
  const turn = { ...input(), resumeId: method === 'session/resume' ? nativeId : null,
    agentConfig: { model: 'gemini-3.1-pro', effort: null, serviceTier: null } }
  const optionsFor = (mode?: string) => {
    const response = result(method)
    const configOptions = response.configOptions.flatMap((option: any) => option.id !== 'mode' ? [option] : mode ? [{ ...option, currentValue: mode }] : [])
    return { ...response, configOptions }
  }
  overrides.set(method, () => ({ result: optionsFor() }))
  await expect(runtime.dispatchTurn(turn)).rejects.toMatchObject({ kind: 'rejected', message: expect.stringContaining('did not provide permission configuration') })
  overrides.set(method, () => ({ result: optionsFor('accept-edits') }))
  overrides.set('session/set_config_option', () => ({ error: { code: -32602, message: 'Mode change refused' } }))
  await expect(runtime.dispatchTurn({ ...turn, turnId: 'turn-2' })).rejects.toMatchObject({ kind: 'rejected', message: expect.stringContaining('Mode change refused') })
  expect(peers[1]!.requests.find(message => message.method === 'session/set_config_option')?.params).toEqual({ sessionId: nativeId, configId: 'mode', value: 'default' })
  overrides.set('session/set_config_option', () => ({ result: optionsFor('accept-edits') }))
  await expect(runtime.dispatchTurn({ ...turn, turnId: 'turn-3' })).rejects.toMatchObject({ kind: 'rejected', message: expect.stringContaining('did not confirm the asking permission mode') })
  expect(peers.every(peer => peer.requests.every(message => message.method !== 'session/prompt'))).toBe(true)
})

it('classifies recorded native permissions and fails closed on ambiguous identity or paths', async () => {
  const file = join(options.workDir(sessionId), 'probe.txt')
  const nativeWrite = (name: string) => JSON.parse(JSON.stringify(permission(name).params.toolCall).replaceAll('<workspace>/probe.txt', JSON.stringify(file).slice(1, -1)))
  const edit = nativeWrite('edit_file')
  expect(classifyAgyTool(edit)).toEqual({ kind: 'edit', paths: [file] })
  const write = JSON.parse(JSON.stringify(permission('write_file').params.toolCall).replaceAll('<workspace>/new-probe.txt', JSON.stringify(file).slice(1, -1)))
  expect(classifyAgyTool(write)).toEqual({ kind: 'edit', paths: [file] })
  expect(classifyAgyTool({ ...edit, rawInput: { Path: 'probe.txt' } })).toEqual({ kind: 'edit' })
  expect(classifyAgyTool({ ...edit, locations: [{ path: dir }] })).toEqual({ kind: 'edit' })
  expect(classifyAgyTool({ ...edit, args: { Path: dir } })).toEqual({ kind: 'edit' })
  expect(classifyAgyTool(toolUpdate('read_file'))).toEqual({ kind: 'read' })
  expect(classifyAgyTool(toolUpdate('search_web'))).toEqual({ kind: 'fetch' })
  expect(classifyAgyTool(permission('run_command').params.toolCall)).toEqual({ kind: 'execute' })
  for (const name of ['unknown', 'mcp_vis_unknown', 'mcp__vis__canvas_get']) {
    expect(classifyAgyTool({ name, kind: 'read', title: 'Run mcp_vis_canvas_get' })).toEqual({ kind: 'other', autoApprovalBlocked: true })
  }
  await runtime.dispatchTurn(input())
  const peer = peers[0]!
  peer.send(permission('mcp_vis_canvas_get'))
  peer.send({ ...permission('edit_file'), params: { ...permission('edit_file').params, toolCall: edit } })
  peer.send(permission('run_command'))
  await expect.poll(() => peer.outcomes.size).toBe(3)
  expect(peer.outcomes.get(permission('mcp_vis_canvas_get').id)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ kind: 'file_write', paths: [file], summary: edit.title }))
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ kind: 'command', summary: 'echo probe' }))
  expect(approval.mock.calls.map(([request]) => canAutoApprove(request, { workDir: options.workDir(sessionId) }))).toEqual([true, false])
})

it('keeps ambiguous Windows paths manual and preserves symlink traversal for the scope check', () => {
  const workDir = options.workDir(sessionId)
  for (const path of ['\\\\server\\share\\x', '\\x', 'C:x', `${workDir}${sep}file\0.txt`]) {
    expect(classifyAgyTool({ name: 'write_file', rawInput: { Path: path }, locations: [{ path }] })).toEqual({ kind: 'edit' })
  }
  const outside = join(dir, 'outside', 'nested')
  mkdirSync(outside, { recursive: true })
  mkdirSync(workDir)
  const link = join(workDir, 'link')
  symlinkSync(outside, link, 'junction')
  const path = `${link}${sep}..${sep}draft.txt`
  const { paths } = classifyAgyTool({ name: 'edit_file', rawInput: { Path: path } })
  expect(paths).toEqual([path])
  const approval = { sessionId, turnId: 'turn-1', kind: 'file_write' as const, summary: 'Write', detail: 'Draft' }
  expect(canAutoApprove({ ...approval, paths: paths! }, { workDir })).toBe(false)
  expect(canAutoApprove({ ...approval, paths: [join(workDir, 'draft.txt')] }, { workDir })).toBe(true)
})

it('recognizes the progressive meta tools as vis tools and nothing unregistered (RFC 0066)', () => {
  for (const name of ['mcp_vis_vis_call', 'mcp_vis_vis_describe']) expect(classifyAgyTool({ name, kind: 'other' })).toEqual({ kind: 'other', visTool: true })
  expect(classifyAgyTool({ name: 'mcp_vis_unknown', kind: 'other' })).toEqual({ kind: 'other', autoApprovalBlocked: true })
})

it('only requests approval for native reads and accepts verified vis tools in the read-only fallback', async () => {
  // macOS refuses to start agy without Seatbelt, so the fallback exists elsewhere only.
  onPlatform('linux')
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => prepare({ ...args, platform: 'linux' }))
  approval.mockResolvedValueOnce('allow_once')
  await runtime.dispatchTurn(input())
  const peer = peers[0]!
  const denied = [permission('write_file').params.toolCall, permission('edit_file').params.toolCall, permission('run_command').params.toolCall,
    toolUpdate('search_web'), { name: 'unknown', kind: 'read', title: 'Unverified' }]
  denied.forEach((toolCall, id) => peer.requestPermission(101 + id, toolCall))
  peer.requestPermission(201, toolUpdate('read_file'))
  peer.send(permission('mcp_vis_canvas_get'))
  await expect.poll(() => peer.outcomes.size).toBe(denied.length + 2)
  denied.forEach((_, id) => expect(peer.outcomes.get(101 + id)).toEqual(outcome('deny')))
  expect(peer.outcomes.get(201)).toEqual(outcome('allow'))
  expect(peer.outcomes.get(permission('mcp_vis_canvas_get').id)).toEqual(outcome('allow'))
  expect(approval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'other', summary: 'File probe.txt' }))
})

it('redacts key echoes and rejects secret-bearing tool approvals', async () => {
  await runtime.dispatchTurn(input())
  const peer = peers[0]!
  const shell = structuredClone(permission('run_command'))
  shell.params.toolCall.rawInput.CommandLine = `echo ${fakeKey}`
  peer.send(shell)
  peer.send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Example: ${encodeURIComponent(fakeKey)}` } } } })
  await expect.poll(() => peer.outcomes.get(shell.id)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  expect(approval).not.toHaveBeenCalled()
  expect(JSON.stringify(events)).toContain('Example: [redacted]')
  expect(JSON.stringify(events)).not.toContain(fakeKey)
})

it('scrubs padded keys and escaped forms in catalog errors, startup failures and tool updates', async () => {
  const key = 'synthetic "key" with a \\ backslash'
  const padded = ` ${key} `
  const forms = [padded, key, JSON.stringify(padded).slice(1, -1), JSON.stringify(key).slice(1, -1), encodeURIComponent(padded), encodeURIComponent(key)]
  const raw = `Failure: ${forms.map(form => `(${form})`).join(' | ')}`
  const safe = `Failure: ${forms.map(() => '([redacted])').join(' | ')}`
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { ...options.env, GEMINI_API_KEY: padded } })
  overrides.set('session/new', () => ({ error: { code: -32603, message: raw } }))
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toMatchObject({ code: -32603, message: safe })
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: `Antigravity startup failed: ${safe}` })
  overrides.delete('session/new')
  await runtime.dispatchTurn({ ...input(), turnId: 'turn-2' })
  const peer = peers.at(-1)!
  const tool = { sessionUpdate: 'tool_call', toolCallId: 'sensitive-tool', name: 'run_command', kind: 'execute', title: raw, rawInput: { CommandLine: raw } }
  peer.send({ method: 'session/update', params: { sessionId: nativeId, update: tool } })
  peer.requestPermission(100, { toolCallId: tool.toolCallId })
  await expect.poll(() => peer.outcomes.get(100)).toEqual(outcome('deny'))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_call', payload: { toolUseId: tool.toolCallId, name: safe, input: { CommandLine: safe } } }))
  expect(approval).not.toHaveBeenCalled()
})

const proxyCredentials = 'proxy-user:proxy%20pass@'
const proxyUrl = `http://${proxyCredentials}127.0.0.1:7890`
const proxies = { HTTP_PROXY: proxyUrl, HTTPS_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7891', NO_PROXY: 'localhost,127.0.0.1' }

it.each([
  ['API key', { GEMINI_API_KEY: fakeKey }, { GEMINI_API_KEY: fakeKey }],
  ['ADC', adcEnv, adcEnv],
  ['local sign-in', {}, {}],
] as const)('forwards the host proxy to agy with %s authentication', async (_, auth, forwarded) => {
  overrides.set('authenticate', () => ({ result: {} }))
  await runtime.dispose()
  // The Windows sandbox lookup is case-insensitive, so each name in either case carries the value; spawn then passes one per name.
  const { HTTPS_PROXY, ...rest } = proxies
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '', ...auth, ...rest, https_proxy: HTTPS_PROXY } })
  await runtime.dispatchTurn(input())
  expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ env: { HOME: dir, PATH: '', ...forwarded, ...proxies, ...Object.fromEntries(Object.entries(proxies).map(([key, value]) => [key.toLowerCase(), value])) } }))
  expect(readFileSync(join(dataDir, 'agents', agyDescriptor.kind, agySettings), 'utf8')).not.toMatch(/proxy|127\.0\.0\.1/i)
})

it('drops blank proxies and keeps every POSIX lowercase proxy, even one equal to its uppercase twin', async () => {
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '', HTTP_PROXY: '   ', ALL_PROXY: '', NO_PROXY: '\t' } })
  await runtime.dispatchTurn(input())
  expect(spawn).toHaveBeenNthCalledWith(1, expect.any(String), expect.any(Array), expect.objectContaining({ env: { HOME: dir, PATH: '' } }))
  await runtime.dispose()
  onPlatform('linux')
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => prepare({ ...args, platform: 'linux' }))
  // Some tools read only the lowercase names, so an equal lowercase twin is kept.
  const posix = { https_proxy: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:8080', HTTP_PROXY: 'http://127.0.0.1:7890', http_proxy: 'http://127.0.0.1:7890', no_proxy: 'localhost', NO_PROXY: 'localhost' }
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '', ...posix } })
  await runtime.dispatchTurn({ ...input(), turnId: 'turn-2' })
  expect(spawn).toHaveBeenNthCalledWith(2, expect.any(String), expect.any(Array), expect.objectContaining({ env: expect.objectContaining(posix) }))
})

it('scrubs proxy credentials but keeps proxy hosts readable', async () => {
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '', ...proxies } })
  const decoded = decodeURIComponent(proxyCredentials)
  overrides.set('session/new', () => ({ error: { code: -32603, message: `Proxy ${proxyUrl} refused (${decoded})` } }))
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toMatchObject({ message: 'Proxy http://[redacted]127.0.0.1:7890 refused ([redacted])' })
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ message: 'Antigravity startup failed: Proxy http://[redacted]127.0.0.1:7890 refused ([redacted])' })
  overrides.delete('session/new')
  await runtime.dispatchTurn({ ...input(), turnId: 'turn-2' })
  const peer = peers.at(-1)!
  peer.send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Connected through 127.0.0.1:7890 via ${proxyUrl}` } } } })
  await expect.poll(() => events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', payload: { text: 'Connected through 127.0.0.1:7890 via http://[redacted]127.0.0.1:7890' } }))
  expect(JSON.stringify(events)).not.toContain('proxy-user')
})

it('scrubs unencoded and scheme-less proxy credentials, ignores blank userinfo, and never parses NO_PROXY', async () => {
  expect(agyProfile({ dataDir }).credentialUrlEnv).toEqual(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'])
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '', HTTP_PROXY: 'http://user:p@ss@127.0.0.1:7890', HTTPS_PROXY: 'tls-user:secret@127.0.0.1:7892', ALL_PROXY: 'http://:@127.0.0.1:7891', NO_PROXY: 'localhost' } })
  await runtime.dispatchTurn(input())
  const peer = peers[0]!
  const text = 'Proxies http://user:p%40ss@127.0.0.1:7890 and tls-user:secret@127.0.0.1:7892; mail me@example.com'
  peer.send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
  await expect.poll(() => events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', payload: { text: 'Proxies http://[redacted]127.0.0.1:7890 and [redacted]127.0.0.1:7892; mail me@example.com' } }))
  // A blank userinfo adds no secret, so a vis tool whose input contains @ is still accepted.
  const tool = structuredClone(permission('mcp_vis_canvas_get'))
  tool.params.toolCall.rawInput = { description: 'Ask me@example.com' }
  peer.send(tool)
  await expect.poll(() => peer.outcomes.get(tool.id)).toEqual(outcome('allow'))
})

it('protects the normal Gemini home and keeps the managed settings read-only in the Seatbelt policy', async () => {
  const profile = join(dataDir, 'agents', agyDescriptor.kind)
  const policy = buildSandboxPolicy(options.workDir(sessionId), dataDir, dir, profile, agySandbox)
  expect(policy).toContain(`(subpath ${JSON.stringify(join(dir, '.gemini'))})`)
  expect(policy).toContain(`(deny file-write* (literal ${JSON.stringify(join(profile, agySettings))}))`)
  const elsewhere = join(dir, 'elsewhere')
  mkdirSync(elsewhere)
  mkdirSync(join(dataDir, 'agents'))
  symlinkSync(elsewhere, profile, 'junction')
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toThrow('profile directory is unsafe')
  expect(spawn).not.toHaveBeenCalled()
  expect(existsSync(join(elsewhere, agySettings))).toBe(false)
})

it('launches every authentication mode with its own terminals and keeps run_command behind the author’s approval', async () => {
  // The real macOS policy rather than the stand-in other tests use; the fake spawn never starts sandbox-exec.
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => prepare({ ...args, platform: 'darwin', available: () => true }))
  vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ client: signed() })
  const terminals = [
    '(deny file-read-data file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))',
    '(allow file-write-data (literal "/dev/ptmx"))',
    '(allow file-read-data file-write-data file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    '(deny file-ioctl (ioctl-command 2147578994))',
  ].join('\n')
  const launched = () => spawn.mock.calls.at(-1) as unknown as [string, string[]]
  await runtime.dispose()
  for (const [mode, env, root] of [
    ['api-key', options.env!, 'agents/agy'], ['adc', { HOME: dir, PATH: '', ...adcEnv }, 'agents/agy'], ['sign-in', { HOME: dir, PATH: '' }, 'agents/agy-keychain'],
  ] as const) {
    runtime = fakeRuntime({ ...options, env })
    const catalog = runtime.agentOptions(agyDescriptor.kind)
    // The fixture refuses ADC at authenticate, after the launch.
    if (mode === 'adc') await expect(catalog, mode).rejects.toThrow('Application Default Credentials unavailable')
    else await catalog
    const [command, args] = launched()
    expect(command, mode).toBe('/usr/bin/sandbox-exec')
    const policy = args[1]!
    expect(policy.split(terminals), mode).toHaveLength(2)
    // The Keychain rules, only in the sign-in mode, and the managed settings rules keep the last word after them.
    const keychainAt = policy.indexOf('(deny process-exec* (literal "/usr/bin/security"))')
    expect([keychainAt >= 0, args[2]], mode).toEqual(mode === 'sign-in' ? [true, signedAgy] : [false, options.agyPath])
    if (keychainAt >= 0) expect(policy.indexOf(terminals), mode).toBeLessThan(keychainAt)
    expect(policy.indexOf(terminals), mode).toBeLessThan(policy.indexOf(`(deny file-write* (literal ${JSON.stringify(join(dataDir, root, agySettings))}))`))
    await runtime.dispose()
  }
  runtime = fakeRuntime()
  await runtime.dispatchTurn(input())
  const peer = peers.at(-1)!
  // agy runs commands in its own terminals; the host still offers none through ACP.
  expect(peer.requests[0]!.params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })
  approval.mockResolvedValueOnce('allow_once')
  peer.send(permission('run_command'))
  await expect.poll(() => peer.outcomes.get(permission('run_command').id)).toEqual(outcome('allow'))
  peer.requestPermission(301, permission('run_command').params.toolCall)
  await expect.poll(() => peer.outcomes.get(301)).toEqual(outcome('deny'))
  expect(approval.mock.calls.map(([request]) => [request.kind, canAutoApprove(request, { workDir: options.workDir(sessionId) })])).toEqual([['command', false], ['command', false]])
})

it.each(['settings directory', 'settings file'])('rejects a symlink at the managed %s before launching', async entry => {
  const settings = join(dataDir, 'agents', agyDescriptor.kind, agySettings)
  const directoryLink = entry === 'settings directory'
  const link = directoryLink ? dirname(settings) : settings
  const target = join(dir, 'other-profile')
  mkdirSync(dirname(link), { recursive: true })
  if (directoryLink) mkdirSync(target)
  else writeFileSync(target, 'synthetic settings')
  symlinkSync(target, link, directoryLink ? 'junction' : 'file')
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toThrow(/Antigravity (profile directory|settings path) is unsafe/)
  expect(spawn).not.toHaveBeenCalled()
  if (directoryLink) expect(existsSync(join(target, 'settings.json'))).toBe(false)
  else expect(readFileSync(target, 'utf8')).toBe('synthetic settings')
})

it('honors Stop while the signature check runs: nothing starts and no prompt is sent', async () => {
  await runtime.dispose()
  let release!: () => void
  const verification = new Promise<{ blocked: 'unsigned' }>(resolve => { release = () => resolve({ blocked: 'unsigned' }) })
  let entered!: () => void
  const checking = new Promise<void>(resolve => { entered = resolve })
  vi.spyOn(keychain, 'agyKeychainClient').mockImplementation(() => { entered(); return verification })
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => sandboxed(args, false))
  let live: ReturnType<typeof createSessionService>
  runtime = createAgyRuntime({ db, report: event => live.handleAgentEvent(event), requestApproval: approval }, { ...options, env: { HOME: dir, PATH: '' } })
  live = createSessionService({ db, runtime })
  try {
    live.sendMessage({ requestId: 'stop-send', sessionId, text: 'Fixture request', refs: [] })
    await checking
    const turnId = live.list({}).sessions[0]!.activeTurnId!
    expect((await live.stop({ requestId: 'stop-during-check', sessionId, turnId })).accepted).toBe(true)
    release()
    await live.idle()
    expect(spawn).not.toHaveBeenCalled()
    expect(peers.flatMap(peer => peer.requests.map(message => message.method))).not.toContain('session/prompt')
    expect(live.list({}).sessions[0]!.activeTurnId).toBeNull()
  } finally {
    release()
    await runtime.dispose()
    live.dispose()
  }
})

it('honors Stop during the handshake: the prompt never reaches the Agent', async () => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => sandboxed(args, false))
  overrides.set('session/new', () => {
    void runtime.interruptTurn(input())
    return { result: result('session/new') }
  })
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: 'Turn was stopped before it started' })
  expect(peers[0]!.requests.map(message => message.method)).not.toContain('session/prompt')
})

it('refuses a second dispatch while the first is preparing, so Stop for the first still holds', async () => {
  let release!: () => void
  const verification = new Promise<{ blocked: 'unsigned' }>(resolve => { release = () => resolve({ blocked: 'unsigned' }) })
  let entered!: () => void
  const checking = new Promise<void>(resolve => { entered = resolve })
  vi.spyOn(keychain, 'agyKeychainClient').mockImplementation(() => { entered(); return verification })
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  try {
    const first = runtime.dispatchTurn(input())
    first.catch(() => {})
    await checking
    await expect(runtime.dispatchTurn({ ...input(), turnId: 'turn-2' })).rejects.toMatchObject({ kind: 'rejected', message: 'This session already has an active turn' })
    await runtime.interruptTurn(input())
    release()
    await expect(first).rejects.toMatchObject({ kind: 'rejected', message: 'Turn was stopped before it started' })
    expect(spawn).not.toHaveBeenCalled()
  } finally {
    release()
  }
})

it('reports a failed preparation as a clean rejection and leaves no probe workspace behind', async () => {
  vi.spyOn(keychain, 'agyKeychainClient').mockRejectedValue(new Error('preparation failed'))
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  // Nothing started, so the queue must not treat the message as possibly delivered.
  await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: 'Cannot start Antigravity: preparation failed' })
  await expect(runtime.agentOptions(agyDescriptor.kind)).rejects.toThrow('preparation failed')
  expect(existsSync(options.probeDir) ? readdirSync(options.probeDir) : []).toEqual([])
  expect(spawn).not.toHaveBeenCalled()
})

it('refuses a Keychain launch when the verified file changed before it starts', async () => {
  vi.mocked(sandbox.prepareSandbox).mockImplementation(args => sandboxed(args, true))
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  const changed = 'Cannot start Antigravity: The agy executable changed after its signature was checked'
  // The same path now names another file: replaced, rewritten, or turned into a link to another copy.
  const replaced = join(dir, 'signed', 'other')
  writeFileSync(replaced, 'other')
  for (const change of [
    () => { rmSync(signedAgy); writeFileSync(signedAgy, 'signed', { mode: 0o755 }) },
    () => writeFileSync(signedAgy, 'patched'),
    () => { rmSync(signedAgy); symlinkSync(replaced, signedAgy) },
  ]) {
    vi.spyOn(keychain, 'agyKeychainClient').mockImplementationOnce(async () => { const client = signed(); change(); return { client } })
    await expect(runtime.dispatchTurn(input())).rejects.toMatchObject({ kind: 'rejected', message: changed })
    rmSync(signedAgy, { force: true })
    writeFileSync(signedAgy, 'signed', { mode: 0o755 })
  }
  expect(spawn).not.toHaveBeenCalled()
})

const handOver = { role: 'lead' as const, limits: { image: 1, video: 1, audio: 0 } }
const onMac = (args: Parameters<typeof prepare>[0]) => prepare({ ...args, platform: 'darwin', available: () => true })
type SpawnCall = [string, string[], { env: Record<string, string | undefined> }]
const lastLaunch = () => structuredClone(spawn.mock.calls.at(-1) as unknown as SpawnCall)

it.runIf(process.platform === 'darwin')('hands a Keychain sign-in over in its own runtime directory with the RFC 0041 locks, and launches as before afterwards', async () => {
  vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ client: signed() })
  vi.mocked(sandbox.prepareSandbox).mockImplementation(onMac)
  // studiod registers the program; without that no launch after a hand-over would trust it.
  sandbox.reserveAgentRoots({ agent: agySandbox, dataDir, env: { HOME: dir }, trusted: () => [signedAgy] })
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  try {
    const launches: SpawnCall[] = []
    for (const [index, extra] of [{}, { handOver }, {}].entries()) {
      const turnId = `turn-${index}`
      await runtime.dispatchTurn({ ...input(), ...extra, turnId })
      launches.push(lastLaunch())
      await runtime.terminateTurn!({ sessionId, turnId })
    }
    const [before, handed, after] = launches as [SpawnCall, SpawnCall, SpawnCall]
    expect(after).toEqual(before)
    expect(before[1][1]).toContain('(deny process-exec* (literal "/usr/bin/security"))')
    const root = join(dataDir, 'agents', 'agy-keychain')
    // The same program and folder, so the sign-in and the conversation are found.
    expect(handed[1].slice(2)).toEqual(before[1].slice(2))
    expect(handed[1].slice(2, 6)).toEqual([signedAgy, 'acp', '--gemini-dir', root])
    const policy = handed[1][1]!
    expect(policy).not.toMatch(/mach-lookup|\/usr\/bin\/security|\(deny file-write\*\)/)
    // The locks on its configuration, its settings and the shared .agent* names are those of the ordinary launch.
    const locks = before[1][1]!.split('\n').filter(line => /^\(deny file-(write|read)/.test(line) && (line.includes('agy-keychain') || line.includes('[aA][gG][eE][nN][tT]')))
    expect(locks.length).toBeGreaterThanOrEqual(4)
    for (const lock of locks) expect(policy.split('\n')).toContain(lock)
  } finally { sandbox.resetSandboxGrants() }
})

it.runIf(process.platform === 'darwin')('hands over to a wrapper script as well, and reports a missing sign-in as one', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(keychain, 'agyKeychainClient').mockResolvedValue({ blocked: 'wrapper' })
  vi.mocked(sandbox.prepareSandbox).mockImplementation(onMac)
  await runtime.dispose()
  runtime = fakeRuntime({ ...options, env: { HOME: dir, PATH: '' } })
  overrides.set('session/new', () => ({ error: { code: -32000, message: 'Authentication required' } }))
  try {
    await expect(runtime.dispatchTurn({ ...input(), handOver })).rejects.toMatchObject({ kind: 'rejected', message: agyAuthRequired })
    expect(lastLaunch()[1].slice(2, 6)).toEqual([options.agyPath, 'acp', '--gemini-dir', join(dataDir, 'agents', 'agy')])
    expect(warn).toHaveBeenLastCalledWith('[agy] session/new returned -32000 Authentication required (auth=sign-in, isolation=sandbox, keychain=open)')
  } finally { sandbox.resetSandboxGrants() }
})

it('passes a command with a credential on to the app during a hand-over, masked, instead of refusing it', async () => {
  approval.mockResolvedValueOnce('allow_once')
  await runtime.dispatchTurn({ ...input(), handOver })
  const shell = structuredClone(permission('run_command'))
  shell.params.toolCall.rawInput.CommandLine = `echo ${fakeKey}`
  peers[0]!.send(shell)
  await expect.poll(() => peers[0]!.outcomes.get(shell.id)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  expect(approval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId, turnId: 'turn-1', kind: 'command', detail: expect.stringContaining('echo [redacted]') }))
  expect(JSON.stringify(approval.mock.calls)).not.toContain(fakeKey)
})
