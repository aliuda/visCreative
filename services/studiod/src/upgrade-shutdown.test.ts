// RFC 0065: a daemon agrees to stop for an update only when nothing runs, and starts nothing once it has agreed.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '@vis/generation'
import { PROTOCOL_VERSION, type ActivityCounts } from '@vis/protocol'
import { checkpointWal, openSqliteFile, spaceSchema as s } from '@vis/storage'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createAdmissionGate } from './admission'
import { listenCloudUploads } from './cloud-upload-server'
import { openSpaceHost, type AgentRuntimeFactory } from './space-host'
import { startStudiod, type Studiod } from './studiod'
import { createWorkBackups } from './writing-backup'

const ZERO: ActivityCounts = { activeTurns: 0, activeJobs: 0, activeMediaTasks: 0, activeScriptBatches: 0, activeHandOvers: 0, activeTransfers: 0, activeOperations: 0 }
let dir: string
let studiod: Studiod
let spaceId: string
let dispatched: string[]
const runtime: AgentRuntimeFactory = () => ({ async ensureReady() {}, async dispatchTurn(input) { dispatched.push(input.turnId) }, async terminateTurn() {}, async interruptTurn() {} })
const defaults = { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-upgrade-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  dispatched = []
  studiod = await startStudiod({ dataDir: dir, studiodVersion: '0.0.0-test', runtimes: { codex: runtime }, providers: [createMockProvider({ latencyMs: 60_000 })], defaults })
  spaceId = studiod.spaces.create('Upgrade').spaceId
})
afterEach(async () => {
  await studiod.stop('user_quit')
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

type Reply = { id?: number; result?: any; error?: { data?: { code: string; reason?: string; params?: Record<string, number> } } }
async function connection(hello = true) {
  const socket = connect(studiod.socketPath)
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setEncoding('utf8')
  const pending = new Map<number, (reply: Reply) => void>()
  let buffer = ''
  let next = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const reply = JSON.parse(buffer.slice(0, end)) as Reply
      buffer = buffer.slice(end + 1)
      if (reply.id !== undefined) pending.get(reply.id)?.(reply)
    }
  })
  /** All of them in one write, so the daemon handles them in this order without a pause. */
  const together = (...calls: [method: string, params?: unknown][]) => {
    const replies = calls.map(() => { const id = ++next; return { id, reply: new Promise<Reply>(resolve => pending.set(id, resolve)) } })
    socket.write(calls.map(([method, params], i) => `${JSON.stringify({ jsonrpc: '2.0', id: replies[i]!.id, method, params: params ?? {} })}\n`).join(''))
    return replies.map(({ reply }) => reply)
  }
  const call = (method: string, params?: unknown) => together([method, params])[0]!
  const greet = () => call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: readFileSync(studiod.tokenPath, 'utf8') } })
  const server = hello ? (await greet()).result : undefined
  return { call, together, greet, server, close: () => new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.destroy() }) }
}
const UPGRADE = ['runtime.shutdown', { reason: 'upgrade' }] as const
const stopped = () => Promise.race([studiod.stopped, new Promise(resolve => setTimeout(() => resolve('running'), 150))])
const db = () => studiod.spaces.get(spaceId)!.db
// One step that waits: the scheduler ends a running batch in which nothing is left to do
function addBatch(id: string, status: string) {
  db().insert(s.scriptBatches).values({ id, view: { batchId: id, status, shots: [{ shotId: 'shot-1', steps: [{ role: 'first', status: 'queued' }] }], createdAt: Date.now() } as never, execution: { plan: { steps: [], revisions: {} }, params: {}, submissions: {}, extractions: {} } as never, updatedAt: Date.now() }).run()
}

describe('An idle daemon', () => {
  it('says who it is, counts nothing, and agrees', async () => {
    const c = await connection()
    expect(c.server.upgrade).toEqual({ guard: 1, pid: process.pid })
    expect((await c.call('runtime.activity')).result).toEqual(ZERO)
    expect((await c.call(...UPGRADE)).result).toEqual({ accepted: true })
    expect(await studiod.stopped).toBe('upgrade')
  })

  it('starts nothing after it agreed, on this connection or a new one', async () => {
    const waiting = await connection(false)
    const c = await connection()
    const [accepted, list, activity, again, greeting] = await Promise.all([...c.together([...UPGRADE], ['space.list'], ['runtime.activity'], [...UPGRADE]), new Promise<Reply>(resolve => {
      // Written after the shutdown was, but before the daemon has closed anything
      setImmediate(() => { void waiting.greet().then(resolve); setTimeout(() => resolve({ error: { data: { code: 'closed' } } }), 500) })
    })])
    expect(accepted!.result).toEqual({ accepted: true })
    for (const refused of [list, activity, again]) expect(refused!.error?.data).toMatchObject({ code: 'unavailable', reason: 'runtime.upgrading' })
    expect(greeting!.result).toBeUndefined()
  })

  it('leaves no WAL behind in the databases it closes', async () => {
    const file = join(dir, 'spaces', spaceId, 'space.db')
    db().$client.exec('CREATE TABLE upgrade_probe (value INTEGER); INSERT INTO upgrade_probe VALUES (7)')
    const c = await connection()
    await c.call(...UPGRADE)
    await studiod.stopped
    expect(existsSync(`${file}-wal`) && statSync(`${file}-wal`).size > 0).toBe(false)
    const reader = openSqliteFile(file, { readonly: true })
    try { expect(reader.prepare('SELECT value FROM upgrade_probe').pluck().get()).toBe(7) } finally { reader.close() }
  })
})

describe('Work refuses the update and goes on', () => {
  const refusedWith = async (counts: Partial<ActivityCounts>) => {
    const c = await connection()
    const reply = await c.call(...UPGRADE)
    expect(reply.error?.data).toMatchObject({ code: 'busy', reason: 'runtime.upgrade_busy', params: { ...ZERO, ...counts } })
    expect(await stopped()).toBe('running')
    // The refusal froze nothing
    expect((await c.call('space.list')).result.spaces).toHaveLength(1)
    await c.close()
  }

  it('an Agent turn', async () => {
    const host = studiod.spaces.get(spaceId)!
    const { sessionId } = host.sessions.create({ requestId: 'create-1' })
    host.sessions.sendMessage({ requestId: 'send-1', sessionId, text: 'Go', refs: [] })
    await vi.waitFor(() => expect(dispatched).toHaveLength(1))
    await refusedWith({ activeTurns: 1 })
    expect(studiod.gateway.activity().activeTurns).toBe(1)
  })

  it('a generation job', async () => {
    studiod.spaces.get(spaceId)!.generation.submit({ sessionId: null, turnId: null, inputSnapshotId: null }, { requestId: 'job-1', kind: 'image', prompt: 'A pond', inputs: [], params: {} })
    await refusedWith({ activeJobs: 1 })
  })

  it('an export or another local media task', async () => {
    const at = Date.now()
    db().insert(s.mediaTasks).values({ id: 'media_1', requestId: 'media-1', status: 'running', operation: 'timeline.export', nodeId: 'n', slotId: 's', expectedRevision: 1, sourceLayoutRevision: 1, sourceAssetVersionId: null, sessionId: null, params: {}, createdAt: at, updatedAt: at } as never).run()
    await refusedWith({ activeMediaTasks: 1 })
  })

  it('a running script batch, but not one that is paused or waits for approval', async () => {
    addBatch('batch_paused', 'paused')
    addBatch('batch_waiting', 'pending_approval')
    expect(studiod.gateway.activity()).toEqual(ZERO)
    db().$client.exec(`UPDATE script_batches SET view = json_set(view, '$.status', 'running') WHERE id = 'batch_paused'`)
    await refusedWith({ activeScriptBatches: 1 })
    db().$client.exec(`UPDATE script_batches SET view = json_set(view, '$.status', 'paused') WHERE id = 'batch_paused'`)
    const c = await connection()
    expect((await c.call(...UPGRADE)).result).toEqual({ accepted: true })
  })

  it('a hand-over', async () => {
    vi.spyOn(studiod.spaces.get(spaceId)!.handOver, 'active').mockReturnValue(true)
    await refusedWith({ activeHandOvers: 1 })
  })

  it('an import in the middle of its rebuild, also on the connection that asks', async () => {
    let finish!: () => void
    vi.spyOn(studiod.spaces, 'importPackage').mockImplementation(() => new Promise((_resolve, reject) => { finish = () => reject(new Error('Stopped')) }))
    const c = await connection()
    const [importing, refused] = c.together(['space.importPackage', { requestId: 'import-1', path: join(dir, 'package') }], [...UPGRADE])
    expect((await refused!).error?.data).toMatchObject({ code: 'busy', reason: 'runtime.upgrade_busy', params: { ...ZERO, activeOperations: 1 } })
    expect((await c.call('runtime.activity')).result).toEqual({ ...ZERO, activeOperations: 1 })
    finish()
    await importing
    expect((await c.call(...UPGRADE)).result).toEqual({ accepted: true })
  })

  it('a second page, until it is gone', async () => {
    const page = await connection()
    const c = await connection()
    expect((await c.call(...UPGRADE)).error?.data).toMatchObject({ code: 'busy', reason: 'runtime.upgrade_other_client' })
    await page.close()
    await vi.waitFor(async () => expect((await c.call(...UPGRADE)).result).toEqual({ accepted: true }))
  })

  it('does not hold back a plain quit', async () => {
    addBatch('batch_running', 'running')
    const c = await connection()
    expect((await c.call('runtime.shutdown', { reason: 'user_quit' })).result).toEqual({ accepted: true })
  })
})

describe('Starts that come from inside', () => {
  it('a queued message begins no turn once frozen, and starts at the next launch', async () => {
    const admission = createAdmissionGate()
    const options = { kind: 'project' as const, runtimes: { codex: runtime }, providers: [createMockProvider()], defaults }
    const folder = join(dir, 'direct')
    const host = openSpaceHost('direct', folder, { ...options, admission })
    const { sessionId } = host.sessions.create({ requestId: 'create-1' })
    host.db.update(s.sessions).set({ queuePaused: true }).run()
    host.sessions.sendMessage({ requestId: 'send-1', sessionId, text: 'Later', refs: [] })
    expect(admission.freezeIfIdle(() => ZERO)).toEqual({ frozen: true })
    host.sessions.resumeQueue({ requestId: 'resume-1', sessionId })
    await host.sessions.idle()
    expect(host.db.select().from(s.turns).all()).toHaveLength(0)
    expect(host.db.select().from(s.messages).all().map(message => message.deliveryState)).toEqual(['draft'])
    // The same check stops a job in the transaction that would create it
    expect(() => host.generation.submit({ sessionId: null, turnId: null, inputSnapshotId: null }, { requestId: 'job-1', kind: 'image', prompt: 'A pond', inputs: [], params: {} })).toThrow('updating')
    expect(host.db.select().from(s.generationJobs).all()).toHaveLength(0)
    await host.close()
    const next = openSpaceHost('direct', folder, options)
    try {
      next.sessions.resumeQueue({ requestId: 'resume-2', sessionId })
      await vi.waitFor(() => expect(dispatched).toHaveLength(1))
    } finally { await next.close() }
  })

  it('an upload is counted before it is received, and refused once frozen', async () => {
    const admission = createAdmissionGate()
    const id = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b'
    let received!: () => void
    const receiving = new Promise<void>(resolve => { received = resolve })
    let counted!: (operations: number) => void
    const started = new Promise<number>(resolve => { counted = resolve })
    const socketPath = studiodEndpoint(dir)
    const server = await listenCloudUploads(socketPath, 'secret', { async receive() { counted(admission.operations()); await receiving } }, admission)
    const post = () => new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: `${socketPath}.uploads`, path: `/cloud-uploads/${id}`, method: 'POST', headers: { Authorization: 'Bearer secret' } }, res => { res.resume(); resolve(res.statusCode!) })
      req.on('error', reject)
      req.end('bytes')
    })
    try {
      const first = post()
      expect(await Promise.race([started, first])).toBe(1)
      expect(admission.freezeIfIdle(() => ({ ...ZERO, activeOperations: admission.operations() }))).toMatchObject({ frozen: false })
      received()
      expect(await first).toBe(204)
      await vi.waitFor(() => expect(admission.operations()).toBe(0))
      expect(admission.freezeIfIdle(() => ({ ...ZERO, activeOperations: admission.operations() }))).toEqual({ frozen: true })
      expect(await post()).toBe(503)
    } finally { server.close() }
  })

  it('a rolling backup counts while it runs, and starts none once frozen', async () => {
    const admission = createAdmissionGate()
    let opened = 0
    const backups = createWorkBackups({ appDb: {} as never, dataDir: dir, admission, spaces: { opened: () => { opened = admission.operations(); return [] } } as never })
    await backups.rollingTick()
    expect(opened).toBe(1)
    // A pass that found nothing is not the last one
    opened = 0
    await backups.rollingTick()
    expect(opened).toBe(1)
    admission.freezeIfIdle(() => ZERO)
    opened = 0
    await backups.rollingTick()
    expect(opened).toBe(0)
  })
})

it('a checkpoint that is busy says so and leaves the WAL for the next open', () => {
  const file = join(dir, 'busy.db')
  const writer = openSqliteFile(file)
  const reader = openSqliteFile(file)
  try {
    writer.pragma('journal_mode = WAL')
    writer.exec('CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (1)')
    reader.exec('BEGIN')
    reader.prepare('SELECT * FROM t').all()
    writer.exec('INSERT INTO t VALUES (2)')
    expect(checkpointWal(writer)).toBe('busy')
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0)
    reader.exec('COMMIT')
    expect(checkpointWal(writer)).toBe('done')
  } finally { reader.close(); writer.close() }
  expect(checkpointWal(writer)).toBe('failed')
})
