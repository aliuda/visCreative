import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agyAvailability, agyDescriptor } from '@vis/agent-agy'
import { openSpaceDb } from '@vis/storage'
import { createSessionService, prepareSandbox, type AgentEvent } from '@vis/workbench-core'
import { listAgents, registerAgents } from './agents'
import { agyRuntime } from './agy'

// The fake agent below is not signed by Google, so only the signature check is replaced; everything else is the real
// studiod factory, profile, runtime, sandbox and sandbox-exec.
vi.mock('../../../packages/workbench/agy/src/keychain', async original => {
  const actual = await original<typeof import('../../../packages/workbench/agy/src/keychain')>()
  const verified = (command: string) => {
    const path = realpathSync.native(command)
    const info = statSync(path)
    return { client: { path, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs } }
  }
  return { ...actual, agyKeychainClient: async (command: string) => process.platform === 'darwin' ? verified(command) : undefined }
})

it('registers Antigravity and lets the picker track executable availability', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-agy-registration-'))
  try {
    const path = join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy')
    const env = { VIS_AGY_PATH: path }
    const factory = agyRuntime({ dataDir: dir, socketPath: join(dir, 'vis.sock'), visMcp: { command: '/example/vis', args: ['mcp'] }, env })
    const agents = registerAgents([{ descriptor: agyDescriptor, runtime: factory, availability: () => agyAvailability({ env }) }])
    expect(factory.descriptor).toEqual(agyDescriptor)
    expect(Object.keys(agents)).toEqual([agyDescriptor.kind])
    expect(listAgents(agents)).toEqual([{ ...agyDescriptor, available: false, reason: 'executable_missing' }])
    writeFileSync(path, '', { mode: 0o755 })
    expect(listAgents(agents)).toEqual([{ ...agyDescriptor, available: true }])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// A minimal ACP agent that reports what its own process may do: whether Seatbelt confines its writes, and whether the
// Keychain-mode rules (which hide every .agent* name) are in force.
const fakeAgent = (dataDir: string) => `
const fs = require('node:fs')
const readline = require('node:readline')
const denied = action => { try { action(); return false } catch (error) { return ['EPERM', 'EACCES'].includes(error.code) } }
const sandbox = denied(() => fs.writeFileSync(${JSON.stringify(join(dataDir, 'outside.txt'))}, 'x')) ? 'sandboxed' : 'unconfined'
const keychain = denied(() => fs.mkdirSync(process.cwd() + '/.agents-probe')) ? 'keychain' : 'no-keychain'
const state = sandbox + ' ' + keychain
const configOptions = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'probe', options: [{ value: 'probe', name: state }] },
  { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
]
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined || !method) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [] } })
  if (method === 'session/new') return send({ id, result: { sessionId: 'native', configOptions } })
  if (method === 'session/set_config_option') return send({ id, result: { configOptions } })
  if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: state } } } })
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  send({ id, result: {} })
}).once('close', () => process.exit(0))
`

it.runIf(process.platform === 'darwin')('runs model discovery under Seatbelt in the studiod layout and keeps later turns on the Keychain path', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-agy-studiod-')))
  const dataDir = join(root, 'data')
  const spaceId = 'space-agy'
  // The layout space-host gives every factory: <dataDir>/spaces/<id>, with sessions/<sessionId> as each session's workDir.
  const dir = join(dataDir, 'spaces', spaceId)
  mkdirSync(dir, { recursive: true })
  const agent = join(root, 'bin', 'agy')
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'bin', 'fake-agy.cjs'), fakeAgent(dataDir))
  writeFileSync(agent, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, 'bin', 'fake-agy.cjs'))} "$@"\n`)
  chmodSync(agent, 0o755)
  const db = openSpaceDb(':memory:')
  const events: AgentEvent[] = []
  const factory = agyRuntime({ dataDir, socketPath: join(root, 'vis.sock'), visMcp: { command: '/example/vis', args: ['mcp'] }, env: { HOME: join(root, 'home'), PATH: '/usr/bin:/bin' }, agyPath: agent })
  const runtime = factory({ spaceId, dir, db, workDir: id => join(dir, 'sessions', id), report: event => events.push(event), stream: () => {}, requestApproval: async () => 'deny', forbiddenPaths: agyDescriptor.forbiddenPaths })
  try {
    // Discovery used to run unconfined under agents/agy-probes, where it could leave configuration for the Keychain launches.
    const models = await runtime.agentOptions!(agyDescriptor.kind, {})
    expect(models.map(model => model.label)).toEqual(['sandboxed keychain'])
    const sessions = createSessionService({ db, runtime })
    const sessionId = sessions.create({ requestId: 'create-agy', title: 'Antigravity', agentKind: agyDescriptor.kind }).sessionId
    sessions.dispose()
    await runtime.dispatchTurn({ sessionId, sessionTitle: 'Antigravity', titleSource: 'user', turnId: 'turn-1', text: 'Hello', inputSnapshotId: 'snapshot', refs: [], resumeId: null })
    await expect.poll(() => events.find(event => event.type === 'turn_ended'), { timeout: 20_000 }).toMatchObject({ status: 'completed' })
    expect(events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', payload: { text: 'sandboxed keychain' } }))
  } finally {
    await runtime.dispose?.()
    db.$client.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)

it.runIf(process.platform === 'darwin')('names the installed agy to every launch with full reach, found again each time', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-agy-trusted-')))
  try {
    const dataDir = join(root, 'data')
    const cwd = join(dataDir, 'spaces', 'own', 'sessions', 'work')
    const path = join(root, 'bin', 'agy')
    for (const dir of [cwd, join(root, 'bin')]) mkdirSync(dir, { recursive: true })
    const env = { HOME: join(root, 'home'), PATH: join(root, 'bin') }
    agyRuntime({ dataDir, socketPath: join(root, 'vis.sock'), visMcp: { command: '/example/vis', args: ['mcp'] }, env })
    const policy = () => prepareSandbox({ cwd, dataDir, env, available: () => true, agent: { envPassthrough: [], runtimeDirectory: '.codex' }, reach: 'full', dryRun: true }).policy!
    expect(policy()).not.toContain(path)
    writeFileSync(path, '', { mode: 0o755 })
    expect(policy()).toContain(`(deny file-write* (literal ${JSON.stringify(path)}))`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
