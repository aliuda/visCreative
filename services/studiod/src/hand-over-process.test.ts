import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { codexRuntime } from './codex'
import { expectNoStrayTurns, watchTurns } from './fixtures/hand-over-turns'
import { openSpaceHost } from './space-host'

it.runIf(process.platform === 'darwin').each(['End', 'Stop lead', 'Stop'])('%s stops a tool even when Codex exits on interrupt', async action => {
  const root = realpathSync.native(mkdtempSync('/tmp/vis-tree-'))
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  const codexPath = join(root, 'fake-codex')
  mkdirSync(home)
  // Only the tool owns this connection. Its closure proves the tool exited even if the Agent has gone.
  const path = join(root, 'tool.sock')
  const started = join(root, 'started')
  const marker = join(root, 'completed')
  const server = createServer()
  server.listen(path)
  await once(server, 'listening')
  let tool: Socket | undefined
  server.on('connection', socket => { tool = socket })
  writeFileSync(codexPath, `#!${process.execPath}
    const { spawn } = require('node:child_process')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      if (id === undefined) return
      const reply = result => process.stdout.write(JSON.stringify({ id, result, jsonrpc: '2.0' }) + '\\n')
      if (method === 'thread/start') return reply({ thread: { id: 'thread' } })
      if (method === 'turn/start') {
        const tool = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('node:net').connect(process.argv[1])", ${JSON.stringify(path)}], { stdio: 'ignore' })
        tool.on('exit', () => process.exit(0))
        if (${action === 'Stop lead'}) spawn('/bin/sh', ['-c', 'touch "$1"; sleep 1; touch "$2"', 'tool', ${JSON.stringify(started)}, ${JSON.stringify(marker)}], { stdio: 'ignore' })
        return reply({ turn: { id: 'turn', status: 'inProgress' } })
      }
      if (method === 'turn/interrupt') process.exit(0)
      reply({})
    })
  `, { mode: 0o755 })
  const codex = codexRuntime({ dataDir, codexPath, env: { HOME: home, PATH: '/usr/bin:/bin' }, socketPath: join(root, 'daemon.sock'), visMcp: { command: '/example/vis', args: [] } })
  const host = openSpaceHost('test', join(dataDir, 'spaces', 'test'), { kind: 'project', providers: [], defaults: {}, runtimes: { codex } })
  watchTurns(host.db)
  try {
    const { sessionId } = host.sessions.create({ requestId: 'create', agentKind: 'codex' })
    const current = () => host.sessions.list({}).sessions[0]!
    const handed = action !== 'Stop' && await host.handOver.start({ requestId: 'start', sessionId, limits: { image: 0, video: 0, audio: 0 }, working: false })
    host.sessions.sendMessage({ requestId: 'send', sessionId, text: 'Start', refs: [] })
    await host.sessions.idle()
    await expect.poll(() => tool?.destroyed, { timeout: 3000 }).toBe(false)
    if (action === 'Stop lead') {
      await expect.poll(() => existsSync(started), { interval: 1 }).toBe(true)
      await host.handOver.stopLead({ requestId: 'stop', sessionId, turnId: current().activeTurnId! })
      // A shell can start its next command when its current child is killed. Check past the write deadline.
      await new Promise(resolve => setTimeout(resolve, 1100))
      expect(existsSync(marker)).toBe(false)
    } else if (handed) await host.handOver.end({ requestId: 'end', handOverId: handed.handOverId })
    else await host.sessions.stop({ requestId: 'stop', sessionId, turnId: current().activeTurnId! })
    await expect.poll(() => current().activeTurnId).toBeNull()
    await expect.poll(() => tool?.destroyed).toBe(true)
    expectNoStrayTurns(host.db)
  } finally {
    tool?.destroy()
    server.close()
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
})
