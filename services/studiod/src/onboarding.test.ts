import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import * as filesystem from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider, type ProviderAdapter } from '@vis/generation'
import { PROTOCOL_VERSION, type MethodName, type MethodParams, type MethodResult, type NodeView } from '@vis/protocol'
import { appSchema as a, eq, openAppDb, spaceSchema as s } from '@vis/storage'
import { initOnboarding, readOnboarding, readSamplePurge, sampleDirs, writeSamplePurge } from './onboarding-state'
import { createMemorySecretStore } from './secret-store'
import type { AgentRuntimeFactory, AgentRuntimes } from './space-host'
import { startStudiod, type Studiod } from './studiod'
import { telemetryServer } from './testing/telemetry-server'

vi.mock('node:fs/promises', { spy: true })
const realFilesystem = await vi.importActual<typeof filesystem>('node:fs/promises')
/** Holds one call for one path until released, so that something else can happen in between. */
function hold(name: 'realpath' | 'rm', path: string) {
  let arrive!: () => void, release!: () => void
  const reached = new Promise<void>(done => { arrive = done })
  const gate = new Promise<void>(done => { release = done })
  vi.mocked(filesystem[name] as (...args: any[]) => Promise<any>).mockImplementation(async (...args: any[]) => {
    if (String(args[0]) === path) { arrive(); await gate }
    return (realFilesystem[name] as (...args: any[]) => Promise<any>)(...args)
  })
  return { reached, release }
}

// RFC 0064 end to end: a real daemon and gateway, an Agent and a service that count what reaches them.
let dir: string
let studiod: Studiod | undefined
let sockets: Socket[]
let sequence = 0
const rid = () => `onboarding-${++sequence}`
const agentCalls: string[] = []
const agent = Object.assign((() => {
  agentCalls.push('created')
  return {
    async agentOptions() { agentCalls.push('agentOptions'); return [] },
    async ensureReady() { agentCalls.push('ensureReady') },
    async dispatchTurn() { agentCalls.push('dispatchTurn') },
    async terminateTurn() {}, async interruptTurn() {},
  }
}) as AgentRuntimeFactory, {})
const submitted: string[] = []
const mock = createMockProvider({ latencyMs: 0 })
const provider: ProviderAdapter = { ...mock, async submit(request, options) { submitted.push(request.prompt); return mock.submit(request, options) } }
const defaults = { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }

async function start(options: { runtimes?: AgentRuntimes; telemetry?: Parameters<typeof startStudiod>[0]['telemetry'] } = {}) {
  studiod = await startStudiod({ dataDir: dir, studiodVersion: '0.2.0', runtimes: options.runtimes ?? { codex: agent }, providers: [provider], defaults,
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    secretStore: createMemorySecretStore(), hostingSecretStore: createMemorySecretStore(), cloudSecretStore: createMemorySecretStore(), proxySecretStore: createMemorySecretStore() })
  return studiod
}
async function stop() { await studiod?.stop('user_quit'); studiod = undefined }
/** The stopped daemon's own records, as another start would find them. */
function edit(run: (db: ReturnType<typeof openAppDb>) => void) {
  const db = openAppDb(join(dir, 'app.db'))
  try { run(db) } finally { db.$client.close() }
}

type Client = { call<M extends MethodName>(method: M, params: unknown): Promise<MethodResult<M>>; events: { method: string; params: any }[]; close(): void }
async function connectUi(client?: object): Promise<Client> {
  const socket = connect(studiod!.socketPath)
  sockets.push(socket)
  const pending = new Map<number, { resolve(value: any): void; reject(error: unknown): void }>()
  const events: Client['events'] = []
  let buffer = '', id = 0
  socket.setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (message.id === undefined) { events.push(message); continue }
      const entry = pending.get(message.id)!
      pending.delete(message.id)
      if (message.error) entry.reject(Object.assign(new Error(message.error.message), message.error.data))
      else entry.resolve(message.result)
    }
  })
  const call = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    pending.set(++id, { resolve, reject })
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  const { readFileSync } = await import('node:fs')
  await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: readFileSync(studiod!.tokenPath, 'utf8') }, ...(client ? { client } : {}) })
  return { call, events, close: () => socket.destroy() }
}
const open = async (ui: Client, locale: 'en' | 'zh-CN' = 'en') => {
  const { state } = await ui.call('onboarding.get', {})
  const opened = await ui.call('onboarding.openSample', { locale, expectedRevision: state.revision })
  await ui.call('events.subscribe', { spaceId: opened.sampleSpace!.spaceId })
  return { ...opened, spaceId: opened.sampleSpace!.spaceId }
}
const nodes = async (ui: Client): Promise<NodeView[]> => (await ui.call('canvas.get', {})).nodes

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-onboarding-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  vi.stubEnv('DO_NOT_TRACK', '')
  vi.stubEnv('VIS_TELEMETRY_DISABLED', '')
  sockets = []; agentCalls.length = 0; submitted.length = 0
})
afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  await stop()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('who sees the guide', () => {
  it('starts it on a fresh profile, with no default project to make first', async () => {
    await start()
    expect(studiod!.onboarding.startsWithSample()).toBe(true)
    expect(studiod!.spaces.list()).toEqual([])
    const ui = await connectUi()
    expect((await ui.call('onboarding.get', {})).state).toMatchObject({ status: 'unseen', reason: 'first_run', step: 1, revision: 1, sampleSpaceId: null })
  })

  it.each([
    ['only soft-deleted projects', (db: ReturnType<typeof openAppDb>) => { db.insert(a.spaces).values({ id: 'spc_old', name: 'Old', dir: 'spaces/spc_old', rootPath: '/gone', createdAt: 1, deletedAt: 2 }).run() }],
    ['a saved language', (db: ReturnType<typeof openAppDb>) => { db.insert(a.settings).values({ key: 'ui.locale', value: 'en' }).run() }],
    ['an answer about usage data', (db: ReturnType<typeof openAppDb>) => { db.insert(a.settings).values({ key: 'telemetry.consent', value: { choice: false, generation: 0, noticeVersion: 1 } }).run() }],
    ['nothing left at all, after a permanent deletion', () => {}],
  ])('leaves an upgrading author alone who has %s', async (_name, before) => {
    edit(before)
    await start()
    const ui = await connectUi()
    const { state, sampleSpace } = await ui.call('onboarding.get', {})
    expect(state).toMatchObject({ status: 'completed', reason: 'existing_user', sampleSpaceId: null })
    expect(sampleSpace).toBeNull()
    expect(studiod!.onboarding.startsWithSample()).toBe(false)
    expect(existsSync(join(dir, 'sample'))).toBe(false)
  })

  // The file check above answers first; each of the others has to be enough by itself
  it.each([
    ['a deleted project', (db: ReturnType<typeof openAppDb>) => { db.insert(a.spaces).values({ id: 'spc_old', name: 'Old', dir: 'spaces/spc_old', rootPath: '/gone', createdAt: 1, deletedAt: 2 }).run() }, 'existing_user'],
    ['a language', (db: ReturnType<typeof openAppDb>) => { db.insert(a.settings).values({ key: 'ui.locale', value: 'en' }).run() }, 'existing_user'],
    ['consent', (db: ReturnType<typeof openAppDb>) => { db.insert(a.settings).values({ key: 'telemetry.consent', value: { choice: null } }).run() }, 'existing_user'],
    ['an unrelated setting', (db: ReturnType<typeof openAppDb>) => { db.insert(a.settings).values({ key: 'other', value: 1 }).run() }, 'first_run'],
  ] as const)('takes %s alone as its answer', (_name, before, reason) => {
    edit(db => {
      before(db)
      expect(initOnboarding(db, dir, false, 5)).toMatchObject({ reason, status: reason === 'first_run' ? 'unseen' : 'completed', updatedAt: 5 })
    })
  })

  it('decides once, and an unreadable record never brings the guide back', async () => {
    await start(); await stop(); await start()
    expect((await (await connectUi()).call('onboarding.get', {})).state).toMatchObject({ status: 'unseen', revision: 1 })
    await stop()
    edit(db => { db.update(a.settings).set({ value: { version: 9 } }).where(eq(a.settings.key, 'ui.onboarding.v1')).run() })
    await start()
    expect((await (await connectUi()).call('onboarding.get', {})).state).toMatchObject({ status: 'completed', reason: 'existing_user' })
  })

  it('ends a first run with the first real project and keeps the sample', async () => {
    await start()
    const ui = await connectUi()
    const { spaceId } = await open(ui)
    await ui.call('space.create', { requestId: rid(), name: 'Harbour' })
    const { state } = await ui.call('onboarding.get', {})
    expect(state).toMatchObject({ status: 'completed', sampleSpaceId: spaceId })
    expect((await nodes(ui)).length).toBe(4)
    expect(ui.events.some(event => event.method === 'events.onboardingChanged' && event.params.revision === state.revision)).toBe(true)
  })
})

describe('the starter sample', () => {
  it('is made once for two windows, keeps the project kind and stays out of every public list', async () => {
    await start()
    const [first, second] = [await connectUi(), await connectUi()]
    const [one, two] = await Promise.all([first.call('onboarding.openSample', { locale: 'zh-CN' }), second.call('onboarding.openSample', { locale: 'en' })])
    expect(one.sampleSpace).toEqual(two.sampleSpace)
    const { spaceId, rootPath, kind } = one.sampleSpace!
    expect(kind).toBe('project')
    expect(rootPath).toBe(join(dir, 'sample', spaceId, 'project'))
    expect(one.state).toMatchObject({ status: 'in_progress', seeded: true, sampleSpaceId: spaceId })
    const { snapshot } = await first.call('events.subscribe', { spaceId }) as { snapshot: { nodes: NodeView[] } }
    expect(snapshot.nodes.map(node => node.kind).sort()).toEqual(['frame', 'image', 'image', 'text'])
    expect((await first.call('asset.list', {})).items).toHaveLength(3)
    expect((await first.call('space.list', {})).spaces).toEqual([])
    expect((await first.call('space.listDeleted', {})).spaces).toEqual([])
    expect((await first.call('work.list', { scope: 'all' })).items).toEqual([])
    expect(await first.call('work.slots', {})).toEqual({ used: 0, bySpace: [], queue: [] })
    // Its folder and name are not taken: a real project may be called the same
    const real = await first.call('space.create', { requestId: rid(), name: one.sampleSpace!.name })
    expect(real.rootPath).toMatch(/projects/)
    expect((await first.call('space.list', {})).spaces.map(space => space.spaceId)).toEqual([real.spaceId])
  })

  it('lets the author edit, and their Undo stops at their own first change', async () => {
    await start()
    const ui = await connectUi()
    const { state } = await open(ui)
    expect(await ui.call('canvas.undo', { requestId: rid() })).toEqual({ nothing: true })
    const placed = await ui.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'x', kind: 'image', content: { assetVersionId: state.sampleUmbrellaAssetVersionId! } }] })
    // The window follows the sample's events like any project's
    await vi.waitFor(() => expect(ui.events.find(event => event.method === 'events.event' && event.params.type === 'node.created')?.params.payload.slots[0]).toMatchObject({
      slotKey: 'main', content: { type: 'asset', assetVersionId: state.sampleUmbrellaAssetVersionId } }))
    expect(placed.idMap.x).toBeTruthy()
    await ui.call('canvas.undo', { requestId: rid() })
    expect(await nodes(ui)).toHaveLength(4)
    expect(await ui.call('canvas.undo', { requestId: rid() })).toEqual({ nothing: true })
  })

  it('finishes an interrupted seeding without doubling anything', async () => {
    await start()
    const ui = await connectUi()
    const { spaceId, state } = await open(ui)
    await stop()
    // The state a crash between registering and publishing leaves behind
    edit(db => { db.update(a.settings).set({ value: { ...readOnboarding(db, dir)!, seeded: false, sampleUmbrellaAssetVersionId: null } }).where(eq(a.settings.key, 'ui.onboarding.v1')).run() })
    await start()
    const again = await connectUi()
    // Another language now: what is there already stays as it is
    const reopened = await open(again, 'zh-CN')
    expect(reopened.spaceId).toBe(spaceId)
    expect(reopened.state).toMatchObject({ seeded: true, sampleUmbrellaAssetVersionId: state.sampleUmbrellaAssetVersionId })
    expect(await nodes(again)).toHaveLength(4)
    expect((await again.call('asset.list', {})).items).toHaveLength(3)
    await stop()
    // Its files are gone, and with them everything the record promises
    for (const folder of sampleDirs(dir, spaceId)) rmSync(folder, { recursive: true, force: true })
    await start()
    const last = await connectUi()
    expect((await open(last)).spaceId).toBe(spaceId)
    expect(await nodes(last)).toHaveLength(4)
  })

  it('refuses everything that runs, spends, shares or deletes, however the call reaches it', async () => {
    await start()
    const ui = await connectUi()
    const { spaceId } = await open(ui)
    const outside = await connectUi()
    const image = (await nodes(ui)).find(node => node.kind === 'image')!
    const target = { kind: 'slot', slotId: image.slots[0]!.slotId, expectedRevision: image.slots[0]!.revision, outputIndex: 0 }
    // Run against the open project, or name it, one level down as well
    const refused: [MethodName, object][] = [
      ['generation.submit', { requestId: rid(), kind: 'image', prompt: 'x', targets: [target] }],
      ['generation.regenerate', { requestId: rid(), jobId: 'job_x' }],
      ['script.batch.start', { requestId: rid(), scriptNodeId: image.nodeId, media: 'frames' }],
      ['work.create', { requestId: rid(), spaceId, title: 'Paint', brief: 'Paint the alley', chat: { agentKind: 'codex' } }],
      ['work.agentOptions', { agentKind: 'codex' }],
      ['work.activate', { requestId: rid(), workItemId: 'work_x' }],
      ['work.list', { spaceId }],
      ['session.create', { requestId: rid(), agentKind: 'codex' }],
      ['session.agentOptions', { sessionId: 'ses_x' }],
      ['session.sendMessage', { requestId: rid(), spaceId, sessionId: 'ses_x', text: 'Hi', refs: [] }],
      ['handOver.plan', { sessionId: 'ses_x' }],
      ['media.process', { requestId: rid(), operation: 'image.crop', nodeId: image.nodeId, slotId: image.slots[0]!.slotId, expectedRevision: 1, params: { x: 0, y: 0, w: 10, h: 10 } }],
      ['asset.import', { requestId: rid(), path: '/tmp/x.png' }],
      ['skill.list', {}],
      ['skill.stage', { fromSpaceId: spaceId, names: ['x'] }],
      ['fs.listSkills', { spaceId }],
      ['space.exportPreview', { spaceId, includeHistory: false }],
      ['space.exportPackage', { requestId: rid(), spaceId, targetDir: '/tmp', includeHistory: false }],
      ['space.setSeries', { requestId: rid(), spaceId, series: { name: 'Trilogy' } }],
      ['work.setSlotLimit', { spaceId, limit: 2 }],
      ['writing.createWork', { requestId: rid(), name: 'Novel', source: { kind: 'manuscript', spaceId, nodeId: 'node_x', revision: 1 } }],
    ]
    // Parameters are checked before the sample is, so a refusal for those would prove nothing: the reason is compared
    const reasons = await Promise.all(refused.map(async ([method, params]) => [method, await ui.call(method, params).then(() => 'accepted', error => error.reason === 'sample.local_only' ? error.reason : `${error.reason}: ${error.message}`)]))
    expect(reasons).toEqual(refused.map(([method]) => [method, 'sample.local_only']))
    for (const [method, params] of refused.filter(([, params]) => JSON.stringify(params).includes(spaceId))) {
      await expect(outside.call(method, params), method).rejects.toMatchObject({ reason: 'sample.local_only' })
    }
    for (const [method, params] of [['space.deletePlan', { spaceId }], ['space.delete', { requestId: rid(), spaceId }], ['space.restore', { requestId: rid(), spaceId }], ['space.purge', { requestId: rid(), spaceId, deleteProjectDir: true }]] as [MethodName, object][]) {
      await expect(ui.call(method, params), method).rejects.toMatchObject({ code: 'forbidden', reason: 'sample.use_dedicated_removal' })
    }
    expect([agentCalls, submitted]).toEqual([[], []])
    expect(await nodes(ui)).toHaveLength(4)
  })

  it.each([
    ['its identity record', (_db: ReturnType<typeof openAppDb>) => {}],
    ['its row alone', (db: ReturnType<typeof openAppDb>) => { db.delete(a.settings).where(eq(a.settings.key, 'ui.onboarding.samples')).run() }],
  ])('stays a sample when the guide comes from a newer version, known by %s', async (_name, lose) => {
    await start()
    const { spaceId } = await open(await connectUi())
    await studiod!.spaces.create('Harbour')
    await stop()
    edit(db => {
      const { sampleSpaceId: _known, ...guide } = readOnboarding(db, dir)!
      db.update(a.settings).set({ value: { ...guide, version: 2, sample: { id: spaceId } } }).where(eq(a.settings.key, 'ui.onboarding.v1')).run()
      lose(db)
    })
    await start()
    expect(agentCalls.length).toBe(1)
    const ui = await connectUi()
    expect(studiod!.spaces.list().map(space => space.name)).toEqual(['Harbour'])
    expect((await ui.call('work.slots', {})).bySpace.map(slot => slot.spaceId)).not.toContain(spaceId)
    await ui.call('events.subscribe', { spaceId })
    await expect(ui.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'x' })).rejects.toMatchObject({ reason: 'sample.local_only' })
    await expect(ui.call('work.create', { requestId: rid(), spaceId, title: 'x', chat: { agentKind: 'codex' } })).rejects.toMatchObject({ reason: 'sample.local_only' })
    await expect(ui.call('space.delete', { requestId: rid(), spaceId })).rejects.toMatchObject({ reason: 'sample.use_dedicated_removal' })
    expect(() => studiod!.spaces.get(spaceId)!.sessions.create({ requestId: rid(), agentKind: 'codex' } as MethodParams<'session.create'>)).toThrow(/local only/)
    expect(submitted).toEqual([])
    // It can still be opened, as the same one, and removed
    const { state } = await ui.call('onboarding.get', {})
    expect(state).toMatchObject({ status: 'completed', sampleSpaceId: spaceId })
    const again = await ui.call('onboarding.openSample', { expectedRevision: state.revision })
    expect(again.sampleSpace!.spaceId).toBe(spaceId)
    expect(await nodes(ui)).toHaveLength(4)
    await ui.call('onboarding.removeSample', { expectedRevision: again.state.revision })
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
  })

  it('refuses at the services too, so no other way in could run it', async () => {
    await start()
    const ui = await connectUi()
    const { spaceId } = await open(ui)
    const { spaces } = studiod!
    const host = spaces.get(spaceId)!
    const local = expect.objectContaining({ details: expect.objectContaining({ reason: 'sample.local_only' }) })
    const user = { sessionId: null, turnId: null, inputSnapshotId: null }
    const tries: (() => unknown)[] = [
      () => host.generation.submit(user, { requestId: rid(), kind: 'image', prompt: 'x' } as MethodParams<'generation.submit'>),
      () => host.generation.regenerate(user, { requestId: rid(), jobId: 'job_x' } as MethodParams<'generation.regenerate'>),
      () => host.scriptBatches.start({} as MethodParams<'script.batch.start'>),
      () => host.work.create({ requestId: rid(), title: 'x', brief: 'y', chat: { agentKind: 'codex' } } as MethodParams<'work.create'>),
      () => host.work.activateQueued('work_x'),
      () => host.work.agentOptions({ agentKind: 'codex' }),
      () => host.sessions.create({ requestId: rid(), agentKind: 'codex' } as MethodParams<'session.create'>),
      () => host.sessions.sendMessage({} as MethodParams<'session.sendMessage'>),
      () => host.handOver.start({} as MethodParams<'handOver.start'>),
      () => spaces.assertProjectSpace(spaceId),
      () => spaces.deletePlan({ spaceId }),
      () => spaces.series.setSeries({ requestId: rid(), spaceId, series: { name: 'x' } } as MethodParams<'space.setSeries'>),
      () => spaces.series.prepareRestore(spaceId),
    ]
    for (const attempt of tries) {
      const error = await Promise.resolve().then(attempt).then(() => undefined, error => error)
      if (/deletePlan/.test(String(attempt))) expect(error).toMatchObject({ details: { reason: 'sample.use_dedicated_removal' } })
      else expect(error, String(attempt)).toEqual(local)
    }
    expect(host.autoOrganize(() => true)).toBeNull()
    expect(host.db.select().from(s.generationJobs).all()).toEqual([])
    expect([agentCalls, submitted]).toEqual([[], []])
  })

  it('reports nothing to telemetry, also for an author who agreed', async () => {
    const server = await telemetryServer()
    try {
      await start({ telemetry: { endpoint: server.endpoint, buildChannel: 'release', firstFlushMs: 60_000, slowWriteMs: Infinity } })
      const ui = await connectUi({ surface: 'desktop_mac', appVersion: '0.2.0', telemetry: 'allowed' })
      await ui.call('preferences.set', { locale: null, telemetry: { choice: true, noticeVersion: 99 } })
      const rows = async () => (await ui.call('telemetry.status', {})).rows.map(row => JSON.stringify(row)).filter(row => /project_operation|generation|export/.test(row))
      const { state } = await open(ui)
      await ui.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'x', kind: 'text', content: { text: 'x' } }] })
      const moved = await ui.call('onboarding.advance', { expectedRevision: state.revision, step: 2, completedStep: 1 })
      await ui.call('onboarding.finish', { expectedRevision: moved.state.revision, outcome: 'dismissed' })
      expect(await rows()).toEqual([])
      // The same calls on a real project are counted, so the empty list above means something
      const real = await ui.call('space.create', { requestId: rid(), name: 'Real' })
      await ui.call('events.subscribe', { spaceId: real.spaceId })
      expect((await rows()).length).toBeGreaterThan(0)
    } finally { await stop(); await server.close() }
  })
})

describe('the guide', () => {
  it('moves only for the window that saw the latest state', async () => {
    await start()
    const ui = await connectUi()
    const { state } = await open(ui)
    const moved = await ui.call('onboarding.advance', { expectedRevision: state.revision, step: 2, completedStep: 1 })
    expect(moved.state).toMatchObject({ step: 2, completedSteps: [1], revision: state.revision + 1 })
    for (const [method, params] of [
      ['onboarding.advance', { step: 3 }], ['onboarding.finish', { outcome: 'dismissed' }], ['onboarding.openSample', {}], ['onboarding.removeSample', {}],
    ] as [MethodName, object][]) {
      await expect(ui.call(method, { ...params, expectedRevision: state.revision }), method).rejects.toMatchObject({ code: 'revision_conflict', reason: 'onboarding.changed', currentRevision: moved.state.revision })
    }
    // Repeating what is already so changes nothing
    expect((await ui.call('onboarding.advance', { expectedRevision: moved.state.revision, step: 2, completedStep: 1 })).state.revision).toBe(moved.state.revision)
  })

  it.each(['completed', 'dismissed'] as const)('once %s keeps the sample and does not reopen', async outcome => {
    await start()
    const ui = await connectUi()
    const { state, spaceId } = await open(ui)
    const ended = await ui.call('onboarding.finish', { expectedRevision: state.revision, outcome })
    expect(ended).toMatchObject({ state: { status: outcome, sampleSpaceId: spaceId }, sampleSpace: { spaceId } })
    await expect(ui.call('onboarding.advance', { expectedRevision: ended.state.revision, step: 1 })).rejects.toMatchObject({ reason: 'onboarding.not_active' })
    await expect(ui.call('onboarding.finish', { expectedRevision: ended.state.revision, outcome: outcome === 'completed' ? 'dismissed' : 'completed' })).rejects.toMatchObject({ reason: 'onboarding.not_active' })
    // A replay opens the same sample and leaves the status alone
    expect((await ui.call('onboarding.openSample', { expectedRevision: ended.state.revision })).state).toMatchObject({ status: outcome, revision: ended.state.revision })
    expect(await nodes(ui)).toHaveLength(4)
    expect(studiod!.onboarding.startsWithSample()).toBe(true)
  })

  it.each([
    ['detected', [{ available: true }, undefined, { available: false }]],
    ['unknown', [undefined, { available: false }]],
    ['missing', [{ available: false }]],
    ['missing', []],
  ] as const)('reports the Agent as %s for checks %j', async (expected, checks) => {
    const runtimes = Object.fromEntries(checks.map((check, index) => [`agent${index}`, Object.assign((() => { throw new Error('not opened') }) as unknown as AgentRuntimeFactory, check ? { availability: () => check } : {})]))
    await start({ runtimes })
    // The built-in services never count as one the author set up
    expect(await (await connectUi()).call('onboarding.readiness', {})).toEqual({ readiness: { provider: 'missing', agent: expected, targetProviderId: null } })
  })

  it('finds a service with its key and points at the one that still needs it', async () => {
    await start()
    const ui = await connectUi()
    const service = (id: string) => ({ id, type: 'openai', label: id, baseUrl: 'https://api.openai.com/v1', imageModels: [{ id: 'gpt-image-1', label: 'Image' }], videoModels: [], audioModels: [] })
    const { limits } = await ui.call('providers.list', {})
    await ui.call('providers.update', { config: { providers: [service('first'), service('second')], defaults: {}, limits } })
    expect((await ui.call('onboarding.readiness', {})).readiness).toMatchObject({ provider: 'missing', targetProviderId: 'first' })
    await ui.call('providers.setKey', { providerId: 'first', apiKey: 'not-a-real-key' })
    expect((await ui.call('onboarding.readiness', {})).readiness).toMatchObject({ provider: 'detected', targetProviderId: 'second' })
  })
})

describe('removing the sample', () => {
  it('asks before closing it in another window, then leaves no trace', async () => {
    await start()
    const [ui, other, media] = [await connectUi(), await connectUi(), await connectUi()]
    const { state, spaceId } = await open(ui)
    await open(other)
    // The web host follows the sample to serve its pictures; that is no window
    await media.call('events.subscribe', { spaceId })
    await expect(ui.call('onboarding.removeSample', { expectedRevision: state.revision })).rejects.toMatchObject({ code: 'busy', reason: 'sample.open_elsewhere', params: { count: 1 } })
    expect(await nodes(other)).toHaveLength(4)
    const removed = await ui.call('onboarding.removeSample', { expectedRevision: state.revision, forceDetachPeers: true })
    expect(removed).toMatchObject({ sampleSpace: null, state: { status: 'dismissed', sampleSpaceId: null, sampleUmbrellaAssetVersionId: null, seeded: false } })
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
    expect((await ui.call('space.listDeleted', {})).spaces).toEqual([])
    await expect(other.call('canvas.get', {})).rejects.toMatchObject({ reason: 'runtime.no_space' })
    await vi.waitFor(() => expect(other.events.some(event => event.method === 'events.onboardingChanged' && event.params.revision === removed.state.revision)).toBe(true))
    // Asked for again, it is a new one
    const again = await ui.call('onboarding.openSample', { expectedRevision: removed.state.revision })
    expect(again.sampleSpace!.spaceId).not.toBe(spaceId)
    expect(again.state.status).toBe('dismissed')
  })

  it('refuses while a real project lies inside its folder', async () => {
    await start()
    const ui = await connectUi()
    const { spaceId } = await open(ui)
    const inside = join(dir, 'sample', spaceId, 'mine')
    mkdirSync(inside, { recursive: true })
    await ui.call('space.create', { requestId: rid(), name: 'Mine', rootPath: inside })
    const { state } = await ui.call('onboarding.get', {})
    await expect(ui.call('onboarding.removeSample', { expectedRevision: state.revision })).rejects.toMatchObject({ reason: 'sample.contains_project' })
    expect(existsSync(inside)).toBe(true)
    expect(await nodes(ui)).toHaveLength(4)
  })

  it('finishes at the next start, before anything opens, when the app stopped halfway', async () => {
    await start()
    const { spaceId } = await open(await connectUi())
    await stop()
    // Recorded, some files gone and the row still there: a database that is missing would otherwise stop the start
    edit(db => writeSamplePurge(db, { spaceId, dir: `spaces/${spaceId}`, rootPath: join(dir, 'sample', spaceId, 'project'), startedAt: 1 }))
    rmSync(join(dir, 'spaces', spaceId, 'space.db'))
    // Whatever the record says, only the sample's own folders go
    const bystander = join(dir, 'keep.txt')
    writeFileSync(bystander, 'x')
    await start()
    const { state, sampleSpace } = await (await connectUi()).call('onboarding.get', {})
    expect(state).toMatchObject({ status: 'dismissed', sampleSpaceId: null, seeded: false })
    expect(sampleSpace).toBeNull()
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
    expect(existsSync(bystander)).toBe(true)
    await stop()
    edit(db => {
      expect(db.select().from(a.spaces).all()).toEqual([])
      expect(db.select().from(a.settings).where(eq(a.settings.key, 'ui.onboarding.samplePurge')).all()).toEqual([])
    })
  })

  /** A guide that has ended: from here on nothing but the sample itself moves the revision. */
  async function ended(ui: Client) {
    const { state, spaceId } = await open(ui)
    return { spaceId, folder: sampleDirs(dir, spaceId)[0]!, revision: (await ui.call('onboarding.finish', { expectedRevision: state.revision, outcome: 'completed' })).state.revision }
  }
  const pending = () => { let found; edit(db => { found = readSamplePurge(db) }); return found }

  it('asks again about a window that arrives while the folders are looked at', async () => {
    await start()
    const [ui, late] = [await connectUi(), await connectUi()]
    const { spaceId, folder, revision } = await ended(ui)
    const lookup = hold('realpath', folder)
    const removal = ui.call('onboarding.removeSample', { expectedRevision: revision }).then(() => 'removed', error => error.reason)
    await lookup.reached
    await late.call('onboarding.get', {})
    await late.call('events.subscribe', { spaceId })
    lookup.release()
    expect(await removal).toBe('sample.open_elsewhere')
    expect(pending()).toBeUndefined()
    // Nothing was touched, and the late window still has it
    expect(await nodes(late)).toHaveLength(4)
  })

  it('registers no project while the folders are looked at, inside them or not', async () => {
    await start()
    const [ui, other] = [await connectUi(), await connectUi()]
    const { spaceId, folder, revision } = await ended(ui)
    const inside = join(folder, 'mine')
    const lookup = hold('realpath', folder)
    const removal = ui.call('onboarding.removeSample', { expectedRevision: revision })
    await lookup.reached
    await expect(other.call('space.create', { requestId: rid(), name: 'Mine', rootPath: inside })).rejects.toMatchObject({ code: 'busy', reason: 'space.mutation_in_progress' })
    lookup.release()
    await removal
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
    expect(studiod!.spaces.list()).toEqual([])
  })

  it('refuses when the guide moves on while the folders are looked at', async () => {
    await start()
    const [ui, other] = [await connectUi(), await connectUi()]
    const { state, spaceId } = await open(ui)
    const lookup = hold('realpath', sampleDirs(dir, spaceId)[0]!)
    const removal = ui.call('onboarding.removeSample', { expectedRevision: state.revision }).then(() => 'removed', error => error.reason)
    await lookup.reached
    await other.call('onboarding.advance', { expectedRevision: state.revision, step: 2 })
    lookup.release()
    expect(await removal).toBe('onboarding.changed')
    expect(await nodes(ui)).toHaveLength(4)
  })

  it('lets nobody in once the removal is on record, until it is finished', async () => {
    await start()
    const [ui, late] = [await connectUi(), await connectUi()]
    const { spaceId, folder, revision } = await ended(ui)
    const deletion = hold('rm', folder)
    const removal = ui.call('onboarding.removeSample', { expectedRevision: revision })
    await deletion.reached
    await expect(late.call('events.subscribe', { spaceId })).rejects.toMatchObject({ reason: 'space.deleted' })
    // Asking for the sample waits for the old one to be gone, then makes another
    const next = late.call('onboarding.openSample', {})
    deletion.release()
    await removal
    const { sampleSpace } = await next
    expect(sampleSpace!.spaceId).not.toBe(spaceId)
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
    await late.call('events.subscribe', { spaceId: sampleSpace!.spaceId })
    expect(await nodes(late)).toHaveLength(4)
  })

  it('stays closed after a refused deletion and keeps projects out of what is still to go', async () => {
    await start()
    const ui = await connectUi()
    const { spaceId, folder, revision } = await ended(ui)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(filesystem.rm).mockImplementation(async (path, options) => {
      if (String(path) === folder) throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      return realFilesystem.rm(path, options)
    })
    await expect(ui.call('onboarding.removeSample', { expectedRevision: revision })).rejects.toMatchObject({ code: 'busy', reason: 'sample.removal_unfinished' })
    await expect(ui.call('events.subscribe', { spaceId })).rejects.toMatchObject({ reason: 'space.deleted' })
    await expect(ui.call('space.create', { requestId: rid(), name: 'Mine', rootPath: join(folder, 'mine') })).rejects.toMatchObject({ reason: 'sample.removal_unfinished' })
    const real = await ui.call('space.create', { requestId: rid(), name: 'Elsewhere' })
    // The next start cannot delete it either, and starts all the same
    await stop(); await start()
    expect(studiod!.spaces.list().map(space => space.spaceId)).toEqual([real.spaceId])
    vi.mocked(filesystem.rm).mockImplementation(realFilesystem.rm)
    const again = await connectUi()
    expect((await again.call('onboarding.removeSample', { expectedRevision: revision })).state.sampleSpaceId).toBeNull()
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
  })

  it('looks at the folders again at the next start and leaves a project that has moved in', async () => {
    await start()
    const { spaceId, folder } = await ended(await connectUi())
    await stop()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const inside = join(folder, 'mine')
    mkdirSync(inside, { recursive: true })
    writeFileSync(join(inside, 'cut.txt'), 'x')
    edit(db => {
      writeSamplePurge(db, { spaceId, dir: `spaces/${spaceId}`, rootPath: join(folder, 'project'), startedAt: 1 })
      // Deleted counts too: its author can still restore it
      db.insert(a.spaces).values({ id: 'spc_mine', name: 'Mine', dir: 'spaces/spc_mine', rootPath: inside, createdAt: 1, deletedAt: 2 }).run()
    })
    await start()
    expect(existsSync(join(inside, 'cut.txt'))).toBe(true)
    const ui = await connectUi()
    await expect(ui.call('events.subscribe', { spaceId })).rejects.toMatchObject({ reason: 'space.deleted' })
    await expect(ui.call('onboarding.openSample', {})).rejects.toMatchObject({ reason: 'sample.contains_project' })
    // Out of the way, the next start finishes
    await stop()
    edit(db => { db.update(a.spaces).set({ rootPath: join(dir, 'moved') }).where(eq(a.spaces.id, 'spc_mine')).run() })
    await start()
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
  })

  it('never deletes a real project that a damaged record names', async () => {
    await start()
    const real = studiod!.spaces.create('Harbour')
    studiod!.spaces.get(real.spaceId)
    await stop()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    edit(db => writeSamplePurge(db, { spaceId: real.spaceId, dir: `spaces/${real.spaceId}`, rootPath: real.rootPath, startedAt: 1 }))
    await start()
    expect(studiod!.spaces.list().map(space => space.spaceId)).toEqual([real.spaceId])
    expect(existsSync(join(dir, 'spaces', real.spaceId, 'space.db'))).toBe(true)
    expect(pending()).toBeUndefined()
  })
})

describe('which project is the sample', () => {
  const GUIDE = 'ui.onboarding.v1', SAMPLES = 'ui.onboarding.samples'
  const put = (db: ReturnType<typeof openAppDb>, key: string, value: unknown) => { db.update(a.settings).set({ value }).where(eq(a.settings.key, key)).run() }
  /** Sample A and the author's project B, which has something to lose: a card and its undo entry. */
  async function two() {
    await start()
    const ui = await connectUi()
    const { spaceId: sample } = await open(ui)
    const { spaceId: real } = await ui.call('space.create', { requestId: rid(), name: 'Harbour' })
    await ui.call('events.subscribe', { spaceId: real })
    await ui.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'x', kind: 'text', content: { text: 'Dawn' } }] })
    const { revision } = (await ui.call('onboarding.get', {})).state
    return { sample, real, revision, before: contents(real) }
  }
  function contents(spaceId: string) {
    const host = studiod!.spaces.get(spaceId)!
    return { nodes: host.canvas.get({}).nodes, undo: host.db.select().from(s.undoEntries).all(), assets: host.db.select().from(s.assets).all() }
  }
  /** B is listed, unchanged on disk, and its author's last change can still be undone. */
  async function untouched(real: string, before: ReturnType<typeof contents>) {
    expect(studiod!.spaces.list().map(space => space.spaceId)).toEqual([real])
    expect(existsSync(join(dir, 'spaces', real, 'space.db'))).toBe(true)
    expect(contents(real)).toEqual(before)
    expect(before.undo).toHaveLength(1)
  }
  async function undoes(ui: Client, real: string) {
    await ui.call('events.subscribe', { spaceId: real })
    expect(await ui.call('canvas.undo', { requestId: rid() })).toHaveProperty('operationId')
    expect(await nodes(ui)).toEqual([])
  }

  it.each([
    ['the guide is missing', (db: ReturnType<typeof openAppDb>) => { db.delete(a.settings).where(eq(a.settings.key, GUIDE)).run() }],
    ['the guide names a project of the author', (db: ReturnType<typeof openAppDb>, real: string) => { put(db, GUIDE, { ...readOnboarding(db, dir)!, sampleSpaceId: real }) }],
    ['the guide names no project', (db: ReturnType<typeof openAppDb>) => { put(db, GUIDE, { ...readOnboarding(db, dir)!, sampleSpaceId: null }) }],
  ])('finds the one sample again when %s, and replay and removal leave the project alone', async (_name, damage) => {
    const { sample, real, revision, before } = await two()
    await stop()
    edit(db => damage(db, real))
    await start()
    const ui = await connectUi()
    const { state, sampleSpace } = await ui.call('onboarding.get', {})
    expect([state.sampleSpaceId, sampleSpace?.spaceId, state.status]).toEqual([sample, sample, 'completed'])
    // What a window agreed to before the repair no longer applies
    expect(state.revision).toBeGreaterThan(revision)
    await expect(ui.call('onboarding.removeSample', { expectedRevision: revision })).rejects.toMatchObject({ reason: 'onboarding.changed' })
    const replayed = await ui.call('onboarding.openSample', { expectedRevision: state.revision })
    expect(replayed).toMatchObject({ sampleSpace: { spaceId: sample }, state: { seeded: true, sampleUmbrellaAssetVersionId: expect.any(String) } })
    // The same sample, with nothing added to it, and no second one
    await ui.call('events.subscribe', { spaceId: sample })
    expect(await nodes(ui)).toHaveLength(4)
    expect([...studiod!.spaces.sampleIds!()]).toEqual([sample])
    await untouched(real, before)
    await ui.call('onboarding.removeSample', { expectedRevision: replayed.state.revision })
    expect(sampleDirs(dir, sample).filter(existsSync)).toEqual([])
    await untouched(real, before)
    await undoes(ui, real)
  })

  it('refuses when a project of the author is recorded as the sample in both places', async () => {
    const { sample, real, before } = await two()
    await stop()
    edit(db => {
      put(db, GUIDE, { ...readOnboarding(db, dir)!, sampleSpaceId: real })
      put(db, SAMPLES, [real])
      // And the sample itself is no longer recognizable
      db.update(a.spaces).set({ rootPath: join(dir, 'elsewhere') }).where(eq(a.spaces.id, sample)).run()
    })
    await start()
    const ui = await connectUi()
    const { state, sampleSpace } = await ui.call('onboarding.get', {})
    expect([state.sampleSpaceId, sampleSpace]).toEqual([null, null])
    for (const method of ['onboarding.openSample', 'onboarding.removeSample'] as const) {
      await expect(ui.call(method, { expectedRevision: state.revision }), method).rejects.toMatchObject({ code: 'forbidden', reason: 'sample.ambiguous' })
    }
    expect(contents(real)).toEqual(before)
  })

  it('takes neither of two samples unless the guide names one', async () => {
    const { sample, real, before } = await two()
    await stop()
    edit(db => {
      db.insert(a.spaces).values({ id: 'spc_twin', name: 'Twin', dir: join('spaces', 'spc_twin'), rootPath: join(dir, 'sample', 'spc_twin', 'project'), createdAt: 1 }).run()
      put(db, GUIDE, { ...readOnboarding(db, dir)!, sampleSpaceId: real })
    })
    await start()
    const ui = await connectUi()
    const { state } = await ui.call('onboarding.get', {})
    expect(state.sampleSpaceId).toBeNull()
    await expect(ui.call('onboarding.removeSample', { expectedRevision: state.revision })).rejects.toMatchObject({ reason: 'sample.ambiguous' })
    await expect(ui.call('onboarding.openSample', {})).rejects.toMatchObject({ reason: 'sample.ambiguous' })
    await untouched(real, before)
    await stop()
    edit(db => put(db, GUIDE, { ...readOnboarding(db, dir)!, sampleSpaceId: sample }))
    await start()
    expect((await (await connectUi()).call('onboarding.get', {})).state.sampleSpaceId).toBe(sample)
  })

  it('checks again in the transaction that records the removal', async () => {
    const { sample, real, revision, before } = await two()
    const ui = await connectUi()
    const lookup = hold('realpath', sampleDirs(dir, sample)[0]!)
    const removal = ui.call('onboarding.removeSample', { expectedRevision: revision }).then(() => 'removed', error => error.reason)
    await lookup.reached
    // The same revision, and still no longer provably the sample
    edit(db => put(db, SAMPLES, [real]))
    lookup.release()
    expect(await removal).toBe('sample.ambiguous')
    expect(sampleDirs(dir, sample).filter(existsSync)).toHaveLength(2)
    edit(db => { expect(readSamplePurge(db)).toBeUndefined() })
    expect(contents(real)).toEqual(before)
  })

  it('follows a data directory that was moved', async () => {
    await start()
    const { spaceId } = await open(await connectUi())
    await stop()
    const old = dir
    dir = `${old}-moved`
    renameSync(old, dir)
    await start()
    const ui = await connectUi()
    const { state, sampleSpace } = await ui.call('onboarding.get', {})
    expect(sampleSpace).toMatchObject({ spaceId, rootPath: join(dir, 'sample', spaceId, 'project') })
    await ui.call('onboarding.removeSample', { expectedRevision: state.revision })
    expect(sampleDirs(dir, spaceId).filter(existsSync)).toEqual([])
  })
})
