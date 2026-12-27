import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createAssetStore } from '@vis/assets'
import { countHandOverOutputs, eq, handOverGeneration, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { assertHandOverRoom, handOverShots } from './hand-over'
import { createMockProvider } from './providers/mock'
import { createOpenAIProvider } from './providers/openai'
import { ProviderError, type ProviderAdapter } from './providers/types'
import { createGenerationService } from './service'

let db: SpaceDb
let dir: string
let clock: number
let slow: ProviderAdapter
const lead = { sessionId: 'lead', turnId: null, inputSnapshotId: null }
const child = { ...lead, sessionId: 'child', settingsResolved: true }
const image = (requestId: string, prompt = 'Dawn', n = 1) => ({ requestId, kind: 'image' as const, prompt, params: { n } })
/** As studiod closes one: the row and everything unsent in one transaction, the rest after it. */
const closeWith = (service: ReturnType<typeof createGenerationService>) => db.transaction(tx => { end(); return service.closeHandOver(tx, { handOverId: 'task' }) })()
const end = () => db.update(s.handOvers).set({ status: 'ended', endedAt: clock, endReason: 'author' }).run()
const used = () => countHandOverOutputs(db, 'task')
const jobs = () => db.select().from(s.generationJobs).all()
const status = (jobId: string, status: 'failed' | 'unknown') => db.update(s.generationJobs).set({ status }).where(eq(s.generationJobs.id, jobId)).run()

beforeEach(() => {
  clock = 1000
  dir = mkdtempSync(join(tmpdir(), 'vis-generation-'))
  db = openSpaceDb(join(dir, 'space.db'))
  for (const id of ['lead', 'child', 'ordinary']) db.insert(s.sessions).values({ id, title: id, agentKind: 'test', createdAt: 0 }).run()
  db.insert(s.handOvers).values({ id: 'task', leadSessionId: 'lead', sessionIds: ['lead', 'child'], status: 'active',
    limits: { image: 10, video: 1, audio: 0 }, startSeq: 0, startedAt: 0 }).run()
  for (const id of ['lead', 'child']) db.update(s.sessions).set({ handOverId: 'task' }).where(eq(s.sessions.id, id)).run()
})

afterEach(() => {
  db.$client.close()
  rmSync(dir, { recursive: true, force: true })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function setup(local = false) {
  const now = () => clock
  const mock = createMockProvider({ clock: now, latencyMs: 0 })
  const paid = {
    ...mock, type: 'test', id: 'paid', submit: vi.fn(mock.submit),
    paramsSchemaFor: () => z.object({ n: z.int().min(1).max(6).default(1) }),
  }
  const render = createMockProvider({ clock: now, latencyMs: 12_000 })
  slow = { ...render, id: 'slow', type: 'render', submit: vi.fn(render.submit), cancel: vi.fn(render.cancel!) }
  const quota = {
    reserve: vi.fn(), rollback: vi.fn(), tryStart: vi.fn(() => true), release: vi.fn(),
    usage: () => ({ date: 'today', image: 0, video: 0, audio: 0, agent: { image: 0, video: 0, audio: 0 } }),
  }
  const deliverOutput = vi.fn(() => ({ status: 'delivered' as const, nodeId: 'node', slotId: 'slot', slotRevision: 1 }))
  const make = () => createGenerationService({
    db, now, assets: createAssetStore({ blobsDir: join(dir, 'blobs'), now }), delivery: { deliverOutput },
    providers: [paid, { ...mock, id: 'local', type: 'render' }, slow], defaults: { image: { provider: 'paid' }, video: { provider: 'paid' } },
    ...(local ? { limits: { maxConcurrent: 1, dailyImage: 1, dailyVideo: 1, dailyAudio: 1 } } : { quota }),
  })
  return { service: make(), make, paid, quota, deliverOutput }
}

it('serializes six plus six across two sessions and leaves no reservation for the refusal', async () => {
  const { service, quota } = setup()
  const results = await Promise.allSettled([lead, child].map(async caller =>
    service.submit(caller, image(caller.sessionId, caller.sessionId, 6))))
  expect(results[0]?.status).toBe('fulfilled')
  expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'quota_exceeded',
    details: { reason: 'handover.limit', params: { kind: 'image', limit: 10, used: 6, requested: 6, left: 4 } } } })
  expect(used().image).toBe(6)
  expect(quota.reserve).toHaveBeenCalledTimes(1)
  expect(db.select().from(s.deliveryBindings).all()).toHaveLength(6)
})

it('charges four pictures independently of video, checks the whole batch, and still enforces daily limits', () => {
  const { service } = setup(true)
  service.submit(lead, image('four', 'Dawn', 4))
  expect(() => assertHandOverRoom(db, 'task', { image: 6, video: 2, audio: 1 })).toThrow(expect.objectContaining({
    details: { reason: 'handover.limit', params: { kind: 'video', limit: 1, used: 0, requested: 2, left: 1 } },
  }))
  service.submit(child, { requestId: 'clip', kind: 'video', prompt: 'Dawn' })
  expect(() => service.submit(child, image('new', 'Dusk'))).toThrow(expect.objectContaining({
    details: expect.objectContaining({ reason: 'generation.agent_daily_limit' }),
  }))
  expect(used()).toEqual({ image: 4, video: 1, audio: 0 })
})

it('replays receipts across turns and sessions even at the daily limit and stores each new request ID', () => {
  const { service } = setup(true)
  for (const id of ['one', 'two']) {
    db.insert(s.messages).values({ id, sessionId: lead.sessionId, text: '', deliveryState: 'delivered', createdAt: 0 }).run()
    db.insert(s.turns).values({ id, messageId: id, sessionId: lead.sessionId, status: 'completed' }).run()
  }
  const first = service.submit({ ...lead, turnId: 'one' }, image('first'))
  expect(service.submit({ ...lead, turnId: 'two' }, { requestId: 'second', kind: 'image', prompt: 'Dawn' })).toEqual(first)
  status(first.jobId, 'unknown')
  expect(service.submit(child, image('third'))).toEqual(first)
  end()
  expect(service.submit(child, image('third'))).toEqual(first)
  expect(jobs()).toHaveLength(1)
})

it('keeps failed and unknown outputs charged but permits a new try after failure or cancellation', async () => {
  const { service } = setup()
  const first = service.submit(lead, image('first', 'Dawn', 4))
  status(first.jobId, 'failed')
  const retry = service.submit(child, image('second', 'Dawn', 4))
  expect(retry.jobId).not.toBe(first.jobId)
  await service.cancel(child, { requestId: 'cancel', jobId: retry.jobId })
  const third = service.submit(child, image('third', 'Dawn', 4))
  expect(third.jobId).not.toBe(retry.jobId)
  status(third.jobId, 'unknown')
  expect(used().image).toBe(8)
  expect(() => service.submit(lead, image('fourth', 'Night', 3))).toThrow(expect.objectContaining({ code: 'quota_exceeded' }))
})

it('distinguishes pinned revisions and target slots and finds shot roles across batch and single requests', () => {
  const { service } = setup()
  db.insert(s.operations).values({ id: 'op', actorKind: 'user', createdAt: 0 }).run()
  for (const role of ['first', 'last'] as const) {
    db.insert(s.nodes).values({ id: role, kind: 'image', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 0, shot: { role, shotId: 'a', scriptNodeId: 'script' } }).run()
    db.insert(s.slots).values({ id: role, nodeId: role, slotKey: 'main', contentType: 'image', currentRevision: 2 }).run()
    for (const revision of [1, 2]) db.insert(s.slotRevisions).values({ slotId: role, revision, operationId: 'op', createdAt: 0 }).run()
  }
  const request = (id: string, slotId: string, revision: number) => ({ ...image(id),
    inputs: [{ slotId: 'first', revision }], targets: [{ kind: 'slot' as const, slotId, outputIndex: 0 }] })
  const first = service.submit(lead, request('one', 'first', 1))
  expect(service.submit(child, request('two', 'first', 1))).toEqual(first)
  const next = service.submit(child, request('three', 'first', 2))
  const last = service.submit(child, request('four', 'last', 2))
  expect(used().image).toBe(3)
  status(first.jobId, 'failed')
  status(next.jobId, 'unknown')
  expect(handOverShots(db, 'task', 'script')).toEqual(new Set(['a:first', 'a:last']))
  expect(handOverShots(db, 'task', 'other')).toEqual(new Set())
  status(last.jobId, 'failed')
  expect(handOverShots(db, 'task', 'script')).toEqual(new Set(['a:first']))
})

it('distinguishes a first frame from the same pinned image used as an ordinary reference', () => {
  const { service } = setup()
  db.update(s.handOvers).set({ limits: { image: 0, video: 2, audio: 0 } }).run()
  db.insert(s.operations).values({ id: 'op', actorKind: 'user', createdAt: 0 }).run()
  db.insert(s.blobs).values({ hash: 'blob', byteSize: 1, createdAt: 0 }).run()
  db.insert(s.assets).values({ id: 'asset', kind: 'image', origin: 'import', createdAt: 0 }).run()
  db.insert(s.assetVersions).values({ id: 'version', assetId: 'asset', blobHash: 'blob', version: 1, mime: 'image/png', createdAt: 0 }).run()
  db.insert(s.nodes).values({ id: 'ref', kind: 'image', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 0 }).run()
  db.insert(s.slots).values({ id: 'slot', nodeId: 'ref', slotKey: 'main', contentType: 'image', currentRevision: 1 }).run()
  db.insert(s.slotRevisions).values({ slotId: 'slot', revision: 1, operationId: 'op', assetVersionId: 'version', createdAt: 0 }).run()
  const video = { kind: 'video' as const, prompt: 'Dawn' }
  const first = { slotId: 'slot' }
  const frame = service.submit(lead, { ...video, requestId: 'frame', frames: { first } })
  expect(service.submit(child, { ...video, requestId: 'reference', inputs: [first] }).jobId).not.toBe(frame.jobId)
  expect(service.submit(child, { ...video, requestId: 'again', frames: { first: { ...first, revision: 1 } } })).toEqual(frame)
  expect(used().video).toBe(2)
})

it('rejects paid requests after End, leaves free renders alone and preserves ordinary and taken-back sessions', () => {
  const { service, quota } = setup()
  end()
  const ended = expect.objectContaining({ code: 'forbidden', details: { reason: 'handover.ended', params: {} } })
  expect(() => service.submit(lead, image('ended'))).toThrow(ended)
  expect(() => assertHandOverRoom(db, 'task', { image: 0, video: 0, audio: 0 })).toThrow(ended)
  service.submit(child, { ...image('render'), provider: 'local' })
  db.update(s.sessions).set({ handOverId: null }).where(eq(s.sessions.id, lead.sessionId)).run()
  for (const id of ['ordinary', 'lead']) {
    for (const n of [1, 2]) service.submit({ ...lead, sessionId: id }, image(id + n))
  }
  expect(jobs().map(job => job.handOverId)).toEqual([null, null, null, null, null])
  expect(quota.reserve).toHaveBeenCalledTimes(4)
})

it('checks End before taking concurrency even without notification and gives queued outputs back', async () => {
  const { service, quota, paid } = setup()
  quota.tryStart.mockReturnValueOnce(false)
  const { jobId } = service.submit(lead, image('queue', 'Dawn', 4))
  await service.pump()
  expect(await service.get({ jobId })).toMatchObject({ queueReason: 'concurrency_limit' })
  end()
  clock += 3000
  await service.pump()
  expect(quota.tryStart).toHaveBeenCalledTimes(1)
  expect(quota.release).toHaveBeenCalledWith(jobId)
  expect(paid.submit).not.toHaveBeenCalled()
  expect(used().image).toBe(0)
  expect(handOverGeneration(db, 'task').image.cancelled).toBe(4)
})

it('checks End before retrying a confirmed transient failure', async () => {
  const { service, paid } = setup()
  paid.submit.mockRejectedValueOnce(new ProviderError('transient', 'Try again'))
  const { jobId } = service.submit(lead, image('retry'))
  await service.pump()
  end()
  clock += 5000
  await service.pump()
  expect(paid.submit).toHaveBeenCalledTimes(1)
  expect(await service.get({ jobId })).toMatchObject({ status: 'cancelled' })
  // The service confirmed that the first request had no effect, so nothing was bought
  expect(used().image).toBe(0)
})

it('rechecks after asynchronous lookup and immediately before send', async () => {
  const { service, paid } = setup()
  const lookup = deferred<null>()
  paid.findTaskByIdempotencyKey = () => lookup.promise
  service.submit(lead, image('lookup'))
  const pumping = service.pump()
  end()
  lookup.resolve(null)
  await pumping
  expect(paid.submit).not.toHaveBeenCalled()
  expect(jobs()[0]?.status).toBe('cancelled')
})

it('cannot send if End cancelled the attempt during request preparation', async () => {
  const { service, paid } = setup()
  paid.prepareRequest = request => {
    closeWith(service)
    return request
  }
  const first = service.submit(lead, image('prepare'))
  await service.pump()
  expect(paid.submit).not.toHaveBeenCalled()
  expect(await service.get(first)).toMatchObject({ status: 'cancelled' })
})

it('does not let a missing lookup after a lost reply authorize a second paid call', async () => {
  const { service, paid } = setup()
  paid.submit.mockRejectedValueOnce(new ProviderError('timeout', 'Lost reply'))
  const first = service.submit(lead, image('first'))
  await service.pump()
  clock += 2000
  await service.pump()
  expect(paid.submit).toHaveBeenCalledOnce()
  expect(await service.get(first)).toMatchObject({ status: 'unknown' })
  expect(service.submit(child, image('repeat'))).toEqual(first)
})

it('recovers an accepted task by lookup after End and restart and replays its original receipt', async () => {
  const { service, make, paid, deliverOutput } = setup()
  const submit = paid.submit.getMockImplementation()!
  paid.submit.mockImplementationOnce(async (...args) => {
    await submit(...args)
    throw new ProviderError('timeout', 'Lost reply')
  })
  const first = service.submit(lead, image('first'))
  await service.pump()
  expect(service.submit(child, image('repeat'))).toEqual(first)
  end()
  await service.stop()
  const restarted = make()
  try {
    restarted.start()
    await restarted.pump()
    clock += 3000
    await restarted.pump()
    expect(await restarted.get(first)).toMatchObject({ status: 'succeeded' })
    expect(paid.submit).toHaveBeenCalledOnce()
    expect(deliverOutput).toHaveBeenCalledOnce()
  } finally { await restarted.stop() }
})

it('on restart cancels queued work and never resends a possibly submitted attempt', async () => {
  const { service, make, paid, quota } = setup()
  const lost = service.submit(lead, image('lost'))
  db.update(s.generationJobs).set({ status: 'running' }).run()
  db.insert(s.generationAttempts).values({ id: 'attempt', jobId: lost.jobId, status: 'submitting', attemptNo: 1, startedAt: clock }).run()
  const queued = service.submit(child, image('queued', 'Dusk'))
  end()
  await service.stop()
  db.$client.close()
  db = openSpaceDb(join(dir, 'space.db'))
  const restarted = make()
  try {
    restarted.start()
    await restarted.pump()
    expect(paid.submit).not.toHaveBeenCalled()
    expect(quota.tryStart).not.toHaveBeenCalled()
    expect(await restarted.get(lost)).toMatchObject({ status: 'unknown' })
    expect(await restarted.get(queued)).toMatchObject({ status: 'cancelled' })
    expect(used().image).toBe(1)
  } finally { await restarted.stop() }
})

it('cancels only unsent jobs at End and delivers a send that has not yet returned', async () => {
  const { service, paid, deliverOutput } = setup()
  const sent = deferred<void>()
  const reply = deferred<void>()
  const submit = paid.submit.getMockImplementation()!
  paid.submit.mockImplementationOnce(async (...args) => {
    const result = await submit(...args)
    sent.resolve()
    await reply.promise
    return result
  })
  const first = service.submit(lead, image('sent'))
  const pumping = service.pump()
  await sent.promise
  const queued = service.submit(child, image('queued', 'Dusk'))
  closeWith(service)
  expect(jobs().map(job => job.status)).toEqual(['running', 'cancelled'])
  closeWith(service)
  expect(await service.get(queued)).toMatchObject({ status: 'cancelled' })
  reply.resolve()
  await pumping
  clock += 3000
  await service.pump()
  expect(await service.get(first)).toMatchObject({ status: 'succeeded' })
  expect(deliverOutput).toHaveBeenCalledOnce()
  expect(paid.submit).toHaveBeenCalledOnce()
})

it('sends nothing after End while an adapter still prepares its request', async () => {
  const entered = deferred<void>(), resume = deferred<void>()
  const posts: unknown[] = []
  const adapter = createOpenAIProvider({ id: 'paid', baseUrl: 'https://invalid.example', imageModels: [{ id: 'gpt-image-2', label: 'fake' }], dataDir: dir,
    getKey: async () => { entered.resolve(); await resume.promise; return 'dummy' },
    fetch: async url => { posts.push(url); return new Response('', { status: 400 }) } })
  const service = createGenerationService({ db, now: () => clock, assets: createAssetStore({ blobsDir: join(dir, 'blobs'), now: () => clock }), delivery: { deliverOutput: vi.fn() }, providers: [adapter], defaults: { image: { provider: 'paid' } } })
  service.submit(lead, image('openai'))
  const pumping = service.pump()
  await entered.promise
  closeWith(service)
  resume.resolve()
  await pumping
  expect(posts).toEqual([])
  expect(jobs()[0]!.status).toBe('cancelled')
  expect(used().image).toBe(0)
})

it.each([[true, 'cancelled', 0], [false, 'succeeded', 1]] as const)('checks again before an adapter repeats a request (ended: %s)', async (ended, status, count) => {
  const { service, paid } = setup()
  const submit = paid.submit.getMockImplementation()!
  const posts: string[] = []
  Object.assign(paid, { marksSending: true })
  paid.submit.mockImplementationOnce(async (request, options) => {
    options.sending!()
    posts.push('refused by a rate limit')
    if (ended) closeWith(service)
    options.sending!()
    posts.push('repeated')
    return submit(request, options)
  })
  const { jobId } = service.submit(lead, image('twice'))
  await service.pump()
  clock += 3000
  await service.pump()
  expect(posts).toHaveLength(ended ? 1 : 2)
  expect(await service.get({ jobId })).toMatchObject({ status })
  expect(used().image).toBe(count)
})

it('gives an attempt back that End met before its first lookup', async () => {
  const { service, paid } = setup()
  const lookup = deferred<null>()
  paid.findTaskByIdempotencyKey = () => lookup.promise
  service.submit(lead, image('lookup'))
  const pumping = service.pump()
  closeWith(service)
  lookup.resolve(null)
  await pumping
  expect(paid.submit).not.toHaveBeenCalled()
  expect(handOverGeneration(db, 'task').image).toMatchObject({ requested: 1, cancelled: 1, unknown: 0 })
  expect(used().image).toBe(0)
})

it('holds a batch to the hand-over it began in, whatever its session belongs to now', () => {
  const { service } = setup()
  end()
  db.update(s.sessions).set({ handOverId: null }).run()
  expect(() => service.submit({ ...lead, handOverId: 'task' }, image('late step'))).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'handover.ended' }) }))
  expect(service.submit(lead, image('ordinary'))).toMatchObject({ status: 'queued' })
})

it('drops free jobs that have not started, and counts none of them', () => {
  const { service } = setup()
  service.submit(lead, { ...image('free'), provider: 'local' })
  expect(used().image).toBe(0)
  closeWith(service)
  expect(jobs()[0]).toMatchObject({ handOverId: 'task', status: 'cancelled' })
})

it('stops a local render that has started, and does not start it again after a crash', async () => {
  const { service, make } = setup()
  const { jobId } = service.submit(lead, { ...image('render'), provider: 'slow' })
  await service.pump()
  expect((await service.get({ jobId })).status).toBe('running')
  closeWith(service)
  expect(slow.cancel).toHaveBeenCalledOnce()
  clock += 20_000
  await service.pump()
  expect((await service.get({ jobId })).status).toBe('cancelled')
  expect(handOverGeneration(db, 'task').image).toMatchObject({ requested: 1, cancelled: 1, unknown: 0 })

  // The process died after the attempt was stored and before the renderer had it
  db.update(s.handOvers).set({ status: 'active', endedAt: null }).run()
  const crashed = service.submit(lead, { ...image('crash', 'Dusk'), provider: 'slow' })
  db.update(s.generationJobs).set({ status: 'running' }).where(eq(s.generationJobs.id, crashed.jobId)).run()
  db.insert(s.generationAttempts).values({ id: 'attempt', jobId: crashed.jobId, attemptNo: 1, status: 'submitting', startedAt: clock }).run()
  const restarted = make()
  closeWith(restarted)
  restarted.start()
  await restarted.pump()
  expect((await restarted.get(crashed)).status).toBe('cancelled')
  expect(slow.submit).toHaveBeenCalledOnce()
  await restarted.stop()
})

it('counts another take of a finished job, and refuses it at the limit', async () => {
  const { service } = setup()
  const first = service.submit(lead, image('first', 'Dawn', 6))
  status(first.jobId, 'failed')
  db.update(s.generationJobs).set({ params: { prompt: 'Dawn', n: 4 }, status: 'succeeded' }).run()
  // The same request would be answered with the first job; asking for another take is not the same request
  const again = service.regenerate(child, { requestId: 'again', jobId: first.jobId })
  expect(again.jobId).not.toBe(first.jobId)
  expect(used().image).toBe(8)
  db.update(s.generationJobs).set({ status: 'succeeded' }).run()
  expect(() => service.regenerate(lead, { requestId: 'more', jobId: first.jobId })).toThrow(expect.objectContaining({ code: 'quota_exceeded', details: expect.objectContaining({ reason: 'handover.limit' }) }))
})
