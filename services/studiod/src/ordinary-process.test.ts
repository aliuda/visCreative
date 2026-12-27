import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createAgyRuntime } from '@vis/agent-agy'
import { createClaudeRuntime, type QueryFn } from '@vis/agent-claude'
import { createCodebuddyRuntime } from '@vis/agent-codebuddy'
import { createCodexRuntime } from '@vis/agent-codex'
import { createDeepseekRuntime } from '@vis/agent-deepseek'
import { createMinimaxRuntime } from '@vis/agent-minimax'
import { openSpaceDb } from '@vis/storage'
import { type AgentEvent, createSessionService, spawnAgentProcess } from '@vis/workbench-core'

// The background server belongs to the same group, but inherits none of the Agent's stdio.
// Only the server owns the socket. Closing it lets the server exit without signalling an orphan by pid.
const fake = `
const { spawn } = require('node:child_process')
const server = spawn(process.execPath, ['-e', "require('node:net').connect('server.sock', () => process.send('ready'))"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
server.once('message', () => {
  server.disconnect()
  server.unref()
  if (process.argv[2] === 'claude') {
    process.stdout.write('ready')
    if (process.argv[3] === 'exit') process.exit(0)
    return process.stdin.resume()
  }
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line)
    if (method === 'turn/interrupt' || method === 'session/cancel') return process.exit(0)
    if (id == null || (method === 'session/prompt' && process.argv[3] === 'stop')) return
    const result = method === 'thread/start' ? { thread: { id: 'thread' } }
      : method === 'turn/start' ? { turn: { id: 'turn' } }
      : method === 'session/new' ? { sessionId: 'session', configOptions: ['mode', 'permissionMode'].map(id => ({ id, type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] })) }
      : method === 'session/prompt' ? { stopReason: 'end_turn' } : { protocolVersion: 1 }
    send({ id, result })
    if (method === 'turn/start' && process.argv[3] !== 'stop') send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } })
  })
})
`

// Each adapter cleans up a still-live Agent at the end of a turn. The Claude SDK can also finish
// iteration after the process has already exited. In that order the server survives.
const kinds = ['codex', 'claude', 'deepseek', 'agy', 'minimax-code', 'codebuddy'] as const
const cases = kinds.flatMap(kind => [{ kind, mode: 'complete' }, { kind, mode: 'stop' }])
cases.push({ kind: 'claude', mode: 'exit' })
it.runIf(process.platform === 'darwin').each(cases)('$kind ordinary turn with $mode', async ({ kind, mode }) => {
  const root = realpathSync.native(mkdtempSync('/tmp/vis-normal-'))
  const dir = join(root, 'work')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  for (const path of [dir, home, dataDir]) mkdirSync(path)
  const db = openSpaceDb(':memory:')
  const listener = createServer()
  listener.listen(join(dir, 'server.sock'))
  await once(listener, 'listening')
  let server: Socket | undefined
  listener.on('connection', socket => { server = socket })
  const script = join(dir, 'fake.cjs')
  writeFileSync(script, fake)
  const executable = process.execPath
  let status: string | undefined
  const ctx = { db, report: (event: AgentEvent) => { if (event.type === 'turn_ended') status = event.status } }
  const spawn = () => spawnAgentProcess(executable, [script, kind, mode], { cwd: dir, env: {} })
  const common = {
    spawn, probeDir: dir, workDir: () => dir, env: { HOME: home, PATH: '/usr/bin:/bin', GEMINI_API_KEY: 'fixture', ANTHROPIC_AUTH_TOKEN: 'fixture' },
    issueToken: () => ({ token: 'fixture', tokenHash: 'fixture' }), socketPath: join(dir, 'unused.sock'),
    visMcp: { command: '/example/vis', args: [] }, cliBinDir: dir, admissionMs: 10, interruptGraceMs: 100,
  }
  const query: QueryFn = ({ options }) => {
    const child = options!.spawnClaudeCodeProcess!({ command: executable, args: [], cwd: dir, env: {}, signal: options!.abortController!.signal })
    const ready = once(child.stdout, 'data')
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
    return Object.assign((async function* () {
      await ready
      yield { type: 'system', subtype: 'init', session_id: 'fixture', uuid: 'init' }
      if (mode === 'stop') await exited
      yield { type: 'result', subtype: 'success', is_error: false, uuid: 'result' }
      if (mode === 'exit') await exited
    })(), { interrupt: async () => { child.stdin.end() } }) as unknown as ReturnType<QueryFn>
  }
  const runtime = {
    codex: () => createCodexRuntime(ctx, { ...common, codexPath: executable }),
    claude: () => createClaudeRuntime(ctx, { ...common, query }),
    deepseek: () => createDeepseekRuntime(ctx, { ...common, dshPath: executable, overlayPath: join(dir, 'overlay.yml') }),
    'minimax-code': () => createMinimaxRuntime(ctx, { ...common, mcodePath: executable }),
    codebuddy: () => createCodebuddyRuntime(ctx, { ...common, codebuddyPath: executable }),
    agy: () => createAgyRuntime(ctx, { ...common, dataDir, agyPath: executable }),
  }[kind]()
  const sessions = createSessionService({ db, runtime })
  try {
    const { sessionId } = sessions.create({ requestId: 'create', title: 'Start server', agentKind: kind })
    await runtime.dispatchTurn({ sessionId, turnId: 'turn', sessionTitle: 'Test', titleSource: 'user', text: 'Start a server', inputSnapshotId: 'snapshot', refs: [], resumeId: null })
    if (mode === 'stop') {
      await expect.poll(() => server?.destroyed).toBe(false)
      await runtime.interruptTurn({ sessionId, turnId: 'turn' })
    }
    await expect.poll(() => status).toBe(mode === 'stop' ? 'interrupted' : 'completed')
    await runtime.dispose()
    if (mode === 'exit') expect(server?.destroyed).toBe(false)
    else await expect.poll(() => server?.destroyed).toBe(true)
  } finally {
    sessions.dispose()
    await runtime.dispose()
    server?.destroy()
    listener.close()
    db.$client.close()
    rmSync(root, { recursive: true, force: true })
  }
})
