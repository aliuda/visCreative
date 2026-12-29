// For tests of RFC 0062 end to end: a real daemon and gateway, fake Agents and a fake paid service that counts what reaches it.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { createFfmpegMedia } from '@vis/assets'
import { newId } from '@vis/domain'
import { createMockProvider, ProviderError, type ProviderAdapter } from '@vis/generation'
import { type HandOverReport, type HandOverSummary, type NodeView, PROTOCOL_VERSION, type SessionSummary } from '@vis/protocol'
import { eq, spaceSchema as s } from '@vis/storage'
import { type AgentEvent, DispatchError, type DispatchInput, type HandOverReadiness, type RequestApproval } from '@vis/workbench-core'
import { issueAgentToken } from '../auth'
import { createMemorySecretStore } from '../secret-store'
import type { AgentRuntimeFactory } from '../space-host'
import { startStudiod, type Studiod } from '../studiod'
import { expectNoStrayTurns, watchTurns } from './hand-over-turns'

type Step = 'ready' | 'dispatch' | 'interrupt'
type End = 'completed' | 'failed' | 'interrupted'
export type Turn = DispatchInput & { token: string; report(event: AgentEvent): void; requestApproval: RequestApproval; end(status?: End): void }

/** What a test reads and sets. */
export const env = {} as {
  dir: string
  studiod: Studiod
  spaceId: string
  turns: Turn[]
  sent: string[]
  hold: boolean
  readiness: HandOverReadiness
  /** Makes the next starts of the Agent fail before it has the message */
  refuseStart: number
  /** Runs before the Agent is asked to get ready, to take a message or to stop; see gate */
  before: ((step: Step) => Promise<void>) | undefined
  /** The same service before and after a restart of the app */
  vendor: ProviderAdapter
  /** Stands still when set, so two things carry the same time */
  clock: number | undefined
  /** Holds local media processing back; it sees the signal of the task */
  processing: ((signal: AbortSignal | undefined) => Promise<void>) | undefined
}
let id = 0
export const rid = () => `r${++id}`

const runtime: AgentRuntimeFactory = ({ spaceId, db, report, requestApproval }) => {
  const live = new Map<string, Turn>()
  return {
    async handOverReadiness() { return env.readiness },
    async ensureReady() { await env.before?.('ready'); if (env.refuseStart > 0) { env.refuseStart--; throw new Error('Cannot start') } },
    async dispatchTurn(input) {
      await env.before?.('dispatch')
      const { token, tokenHash } = issueAgentToken(spaceId)
      const instanceId = newId('agentInstance')
      db.insert(s.agentInstances).values({ id: instanceId, sessionId: input.sessionId, status: 'ready', tokenHash, startedAt: Date.now() }).run()
      db.update(s.turns).set({ instanceId }).where(eq(s.turns.id, input.turnId)).run()
      const turn: Turn = { ...input, token, report, requestApproval, end(status = 'completed') {
        live.delete(input.turnId)
        db.update(s.agentInstances).set({ status: 'exited', exitedAt: Date.now(), exitReason: 'turn_ended' }).where(eq(s.agentInstances.id, instanceId)).run()
        report({ type: 'turn_ended', sessionId: input.sessionId, turnId: input.turnId, status })
      } }
      live.set(input.turnId, turn)
      env.turns.push(turn)
    },
    async terminateTurn({ turnId }) { live.get(turnId)?.end('interrupted') },
    async interruptTurn({ turnId }) { await env.before?.('interrupt'); live.get(turnId)?.end('interrupted') },
  }
}

/** A paid service: every submit is recorded, and nothing is delivered while `hold` is set. */
function paid(): ProviderAdapter {
  // Without a way to look a lost request up, its fate stays unknown
  const { findTaskByIdempotencyKey: _find, ...mock } = createMockProvider({ latencyMs: 0 })
  return { ...mock, id: 'paid', type: 'paid-test' as never, pollIntervalMs: 10,
    async submit(request, options) {
      env.sent.push(`${request.kind}:${request.prompt}`)
      if (request.prompt.startsWith('Refused')) throw new ProviderError('rejected', 'The service refuses this prompt')
      // The connection breaks after the request went out: nobody knows whether it was charged
      if (request.prompt.startsWith('Lost')) throw new Error('socket hang up')
      return mock.submit(request, options)
    },
    async getTask(taskId) { return env.hold ? { state: 'running' } : mock.getTask(taskId) },
  }
}

/** One pixel, for the frame a strict shot takes from the clip before it. */
const FRAME = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=', 'base64')

export async function boot() {
  const frame = join(env.dir, 'frame.png')
  writeFileSync(frame, FRAME)
  const media = { ...createFfmpegMedia(), process: async (_path: string, _operation: string, _params: unknown, opts?: { signal?: AbortSignal }) => { await env.processing?.(opts?.signal); return { outputs: [{ kind: 'image' as const, mime: 'image/png', width: 1, height: 1, path: frame }], dispose: async () => {} } } }
  env.studiod = await startStudiod({ dataDir: env.dir, now: () => env.clock ?? Date.now(), studiodVersion: 'test', runtimes: { codex: runtime }, providers: [env.vendor, createMockProvider({ latencyMs: 0 })], media,
    defaults: { image: { provider: 'paid' }, video: { provider: 'paid' }, audio: { provider: 'paid' } },
    // No test may reach the real entries of this computer
    secretStore: createMemorySecretStore(), hostingSecretStore: createMemorySecretStore(), cloudSecretStore: createMemorySecretStore(), proxySecretStore: createMemorySecretStore() })
  const { spaces } = env.studiod
  const create = spaces.create.bind(spaces)
  spaces.create = (...args) => {
    const made = create(...args)
    watchTurns(spaces.get(made.spaceId)!.db)
    return made
  }
}
const checkTurns = () => { for (const { db } of env.studiod.spaces.opened()) expectNoStrayTurns(db) }

/** A fresh daemon with one project for every test. */
export function useHandOverDaemon() {
  beforeEach(async () => {
    env.dir = mkdtempSync(join(tmpdir(), 'vis-hand-over-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(env.dir, 'projects'))
    env.turns = []; env.sent = []; env.hold = false; env.readiness = { ready: true }; env.refuseStart = 0; env.before = undefined; env.clock = undefined; env.processing = undefined
    env.vendor = paid()
    await boot()
    env.spaceId = env.studiod.spaces.create('Film').spaceId
  })
  afterEach(async () => {
    try { checkTurns() } finally { await env.studiod.stop('user_quit') }
    rmSync(env.dir, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })
}

export async function client(credential: object) {
  const socket = connect(env.studiod.socketPath)
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setEncoding('utf8')
  const pending = new Map<number, (message: any) => void>()
  let buffer = '', next = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1)
      if ('id' in message) pending.get(message.id)?.(message)
    }
  })
  const call = async (method: string, params: unknown = {}): Promise<any> => {
    const reply = await new Promise<any>(resolve => { const key = ++next; pending.set(key, resolve); socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: key, method, params })}\n`) })
    if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.data?.code, reason: reply.error.data?.reason, params: reply.error.data?.params })
    return reply.result
  }
  await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential })
  return { call, close: () => socket.destroy() }
}
export async function author() {
  const c = await client({ kind: 'ui', token: readFileSync(env.studiod.tokenPath, 'utf8') })
  await c.call('events.subscribe', { spaceId: env.spaceId })
  return c
}
export const host = () => env.studiod.spaces.get(env.spaceId)!
export const nextTurn = async (sessionId: string, after = 0) => {
  await vi.waitFor(() => expect(env.turns.filter(turn => turn.sessionId === sessionId).length).toBeGreaterThan(after), { timeout: 5000 })
  const turn = env.turns.filter(turn => turn.sessionId === sessionId)[after]!
  // The daemon records acceptance after the fake returns; approvals and Stop need that
  await host().sessions.idle()
  return { turn, agent: await client({ kind: 'agent', token: turn.token }) }
}
export const summary = async (c: Awaited<ReturnType<typeof author>>, sessionId: string): Promise<SessionSummary> => (await c.call('session.list')).sessions.find((item: SessionSummary) => item.sessionId === sessionId)
export const limits = (image = 0, video = 0, audio = 0) => ({ image, video, audio })
export const picture = (prompt: string, extra: object = {}) => ({ requestId: rid(), kind: 'image', prompt, ...extra })

export async function handedOver(max = limits(10, 10)) {
  const c = await author()
  const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  const started: HandOverSummary = await c.call('handOver.start', { requestId: rid(), sessionId: session.sessionId, limits: max, working: false })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Make the film', refs: [] })
  const { turn, agent } = await nextTurn(session.sessionId)
  return { c, session, handOverId: started.handOverId, turn, agent, report: (): Promise<HandOverReport> => c.call('handOver.report', { handOverId: started.handOverId }) }
}
export const child = async (agent: Awaited<ReturnType<typeof client>>, title: string, extra: object = {}) => {
  const result = await agent.call('work.dispatch', { requestId: rid(), title, brief: 'Do it', agentKind: 'codex', ...extra })
  const sessionId = result.item.sessions[0].sessionId as string
  return { workItemId: result.item.workItemId as string, sessionId, ...await nextTurn(sessionId) }
}
export const command = (turn: Turn) => turn.requestApproval({ sessionId: turn.sessionId, turnId: turn.turnId, kind: 'command', summary: 'rm', detail: 'rm -rf ~/Desktop/old', cwd: '/', autoApprovalBlocked: true })

/** Three separate shots without pictures; shots holds their IDs in order. */
export async function script(c: Awaited<ReturnType<typeof author>>, transition = 'cut'): Promise<{ scriptNodeId: string; shots: string[] }> {
  const { idMap } = await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'script', kind: 'script' }] })
  const main = async () => (await c.call('canvas.get')).nodes.find((node: { nodeId: string }) => node.nodeId === idMap.script).slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')
  await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'script.replace', slotId: (await main()).slotId, expectedRevision: 1, doc: { assets: [],
    shots: ['a', 'b', 'c'].map(name => ({ tempId: name, transition: name === 'a' ? 'cut' : transition, description: name, framePrompt: `Frame ${name}`, videoPrompt: `Clip ${name}`, characterIds: [], propIds: [] })) } }] })
  return { scriptNodeId: idMap.script, shots: (await main()).content.doc.shots.map((shot: { id: string }) => shot.id) }
}
export const batchDone = async (agent: Awaited<ReturnType<typeof client>>, batchId: string) => {
  await vi.waitFor(async () => expect((await agent.call('script.batch.get', { batchId })).status).not.toBe('running'), { timeout: 8000 })
  return agent.call('script.batch.get', { batchId })
}

/** A picture the author made and, with a shot, set as that shot's first frame. */
export async function authorPicture(c: Awaited<ReturnType<typeof author>>, prompt: string, shot?: { scriptNodeId: string; shotId: string }) {
  const { jobId } = await c.call('generation.submit', picture(prompt))
  await vi.waitFor(async () => expect((await c.call('generation.get', { jobId })).status).toBe('succeeded'), { timeout: 5000 })
  const node: NodeView = (await c.call('canvas.get')).nodes.find((node: NodeView) => node.nodeId === host().db.select().from(s.deliveryBindings).where(eq(s.deliveryBindings.jobId, jobId)).get()!.nodeId)
  const content = node.slots.find(slot => slot.slotKey === 'main')!.content
  if (content.type !== 'asset') throw new Error('No picture')
  if (shot) await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: node.nodeId, title: `My ${prompt}`, shot: { ...shot, role: 'first' } }] })
  return { nodeId: node.nodeId, assetVersionId: content.assetVersionId }
}

/** A session with an earlier child, both idle. `wake` sends the author's reply to that child, so it works again. */
export async function withOlderChild() {
  const c = await author()
  const session: SessionSummary = await c.call('session.create', { requestId: rid(), agentKind: 'codex' })
  await c.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Plan', refs: [] })
  const before = await nextTurn(session.sessionId)
  const old = await child(before.agent, 'Old')
  before.turn.end()
  await c.call('session.stop', { requestId: rid(), sessionId: old.sessionId, turnId: old.turn.turnId })
  await host().sessions.idle()
  const wake = async () => {
    await c.call('work.reply', { requestId: rid(), workItemId: old.workItemId, body: 'Go on' })
    await c.call('session.resumeQueue', { requestId: rid(), sessionId: old.sessionId })
    Object.assign(old, await nextTurn(old.sessionId, 1))
  }
  return { c, session, old, wake }
}
export const send = (c: Awaited<ReturnType<typeof author>>, sessionId: string, text: string, extra: object = {}) => c.call('session.sendMessage', { requestId: rid(), sessionId, text, refs: [], ...extra })

/** Holds the next such step back. `open` lets it through, or fails it as an Agent that never got the message. */
export function gate(step: Step) {
  let entered!: () => void, open!: () => void, fail!: (error: Error) => void
  const reached = new Promise<void>(resolve => { entered = resolve })
  const opened = new Promise<void>((resolve, reject) => { open = resolve; fail = reject })
  opened.catch(() => {})
  env.before = async at => {
    if (at !== step) return
    env.before = undefined
    entered()
    await opened
  }
  return { reached, open, refuse: () => fail(new DispatchError('rejected', 'Failed while starting')) }
}

/** The database as it is right after the next hand-over, or part of one, is closed: nothing that follows the commit has run. */
export function imageAtClose(): { read(): Buffer; turns(): string[] } {
  const { scriptBatches, db } = host()
  const { closeHandOver } = scriptBatches
  let image: Buffer | undefined, turns: string[] = []
  vi.spyOn(scriptBatches, 'closeHandOver').mockImplementation((t, scope) => {
    const release = closeHandOver(t, scope)
    return () => { if (!image) { image = db.$client.serialize(); turns = db.select().from(s.turns).all().map(turn => turn.id) } release() }
  })
  return { read: () => { if (!image) throw new Error('Nothing was closed'); return image }, turns: () => turns }
}
export const imageNow = (): Buffer => host().db.$client.serialize()

/** The app dies with this database and starts again. */
export async function crash(image: Buffer) {
  checkTurns()
  const path = host().db.$client.name
  await env.studiod.stop('user_quit')
  for (const suffix of ['-wal', '-shm']) rmSync(path + suffix, { force: true })
  writeFileSync(path, image)
  await boot()
  return author()
}

/** The app dies right after the transaction that closes a hand-over: nothing that follows it runs. */
export async function endAndCrash(h: Awaited<ReturnType<typeof handedOver>>) {
  const { scriptBatches, mediaTasks, generation, sessions } = host()
  for (const part of [scriptBatches, mediaTasks, generation]) {
    const { closeHandOver } = part
    vi.spyOn(part, 'closeHandOver').mockImplementationOnce((t, scope) => { closeHandOver(t, scope); return () => {} })
  }
  vi.spyOn(sessions, 'stop').mockResolvedValue({ accepted: true })
  await h.c.call('handOver.end', { requestId: rid(), handOverId: h.handOverId })
  await env.studiod.stop('user_quit')
  await boot()
  return author()
}

/** The lead works on a report from its child. */
export async function onReport(max = limits(2)) {
  const h = await handedOver(max)
  const kid = await child(h.agent, 'Kid')
  await kid.agent.call('work.report', { requestId: rid(), kind: 'done', body: 'Report sent' })
  kid.turn.end()
  return { h, kid, leads: () => env.turns.filter(turn => turn.sessionId === h.session.sessionId) }
}
