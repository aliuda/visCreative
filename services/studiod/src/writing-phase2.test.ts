import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newId } from '@vis/domain'
import { PROTOCOL_VERSION, SAMPLE_ADMITTED } from '@vis/protocol'
import { eq, openAppDb, spaceSchema as s } from '@vis/storage'
import { issueAgentToken } from './auth'
import { createSpaceRegistry, type AgentRuntimeFactory } from './space-host'
import { startStudiod } from './studiod'
import { createWritingPins } from './writing-pins'
import { chapterRead, computeDailyWordProgress, createWork, dailyProgress } from './writing-work'

let dir: string
let db: ReturnType<typeof openAppDb>
let registry: ReturnType<typeof createSpaceRegistry>
let pins: ReturnType<typeof createWritingPins>
let serial = 0
const rid = () => `phase2-${++serial}`
const user = { kind: 'user' as const }
const hostOptions = { runtimes: {}, providers: [], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-writing-phase2-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  db = openAppDb(join(dir, 'app.db'))
  registry = createSpaceRegistry({ appDb: db, dataDir: dir, host: hostOptions })
  pins = createWritingPins({ appDb: db, spaces: registry })
})

afterEach(async () => {
  await registry.closeAll()
  db.$client.close()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('computeDailyWordProgress (pure)', () => {
  it('calculates net words written today across created, edited, shortened and untouched chapters', () => {
    const since = 1_700_000_000_000
    expect(computeDailyWordProgress([
      { currentWords: 500, currentCreatedAt: since - 1, baselineWords: 500 },
      { currentWords: 320, currentCreatedAt: since, baselineWords: null },
      { currentWords: 250, currentCreatedAt: since + 1000, baselineWords: 100 },
      { currentWords: 350, currentCreatedAt: since + 2000, baselineWords: 400 },
    ], since)).toEqual({ netWords: 420, chaptersTouched: 3 })
  })

  it('returns zero when no chapters were modified today', () => {
    const since = 1_700_000_000_000
    expect(computeDailyWordProgress([
      { currentWords: 1000, currentCreatedAt: since - 5000, baselineWords: 1000 },
    ], since)).toEqual({ netWords: 0, chaptersTouched: 0 })
    expect(computeDailyWordProgress([], since)).toEqual({ netWords: 0, chaptersTouched: 0 })
  })
})

describe('writing.chapterRead and writing.dailyProgress', () => {
  it('reads current and historical revisions in a work space and refuses working documents or other works', () => {
    const work = createWork(db, registry, {
      requestId: rid(), name: 'Novel',
      source: { kind: 'file', fileName: 'a.md', body: '# 第一章\n\n清晨有雾。\n\n# 第二章\n\n午后放晴。' },
      split: { level: 1, chapters: [{ index: 0, title: '第一章' }, { index: 1, title: '第二章' }] },
    })
    const otherWork = createWork(db, registry, { requestId: rid(), name: 'Other', source: { kind: 'empty' } })
    const host = registry.get(work.workId)!
    const ch1Id = work.chapterIds[0]!
    const ch1Slot = host.canvas.get({ nodeIds: [ch1Id] }).nodes[0]!.slots.find(slot => slot.slotKey === 'main')!.slotId
    host.canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: ch1Slot, expectedRevision: 1, body: '清晨有雾，远处有船。' }] })
    const draftId = host.canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'd', kind: 'text', purpose: 'working', title: 'Notes', content: { text: 'secret note' } }] }).idMap.d!

    const current = chapterRead(host, { chapterId: ch1Id }, pins)
    expect(current).toMatchObject({
      workId: work.workId, chapterId: ch1Id, slotId: ch1Slot, title: '第一章', position: 0,
      status: 'draft', revision: 2, currentRevision: 2, words: 8, body: '清晨有雾，远处有船。',
    })
    expect(chapterRead(host, { workId: work.workId, chapterId: ch1Id }, pins)).toEqual(current)

    const rev1 = chapterRead(host, { chapterId: ch1Id, revision: 1 }, pins)
    expect(rev1).toMatchObject({ revision: 1, currentRevision: 2, words: 4, body: '清晨有雾。' })

    expect(() => chapterRead(host, { chapterId: ch1Id, revision: 99 }, pins)).toThrow(expect.objectContaining({
      code: 'not_found', details: expect.objectContaining({ reason: 'writing.revision_missing' }),
    }))
    expect(() => chapterRead(host, { chapterId: draftId }, pins)).toThrow(expect.objectContaining({
      code: 'not_found', details: expect.objectContaining({ reason: 'writing.chapter_missing' }),
    }))
    expect(() => chapterRead(host, { workId: otherWork.workId, chapterId: ch1Id }, pins)).toThrow(expect.objectContaining({
      code: 'forbidden', details: expect.objectContaining({ reason: 'writing.work_not_attached' }),
    }))
  })

  it('reads an attached closed work read-only from a project without opening, migrating, or modifying it, and refuses unattached works', async () => {
    const work = createWork(db, registry, {
      requestId: rid(), name: 'Letters',
      source: { kind: 'file', fileName: 'a.md', body: '# Opening\n\nOne two three.' },
      split: { level: 1, chapters: [{ index: 0, title: 'Opening' }] },
    })
    const ch1Id = work.chapterIds[0]!
    const workHost = registry.get(work.workId)!
    const draftId = workHost.canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'd', kind: 'text', purpose: 'working', title: 'Scratch', content: { text: 'private' } }] }).idMap.d!
    const project = registry.create('Adaptation')

    expect(() => chapterRead(registry.get(project.spaceId)!, { workId: work.workId, chapterId: ch1Id }, pins)).toThrow(expect.objectContaining({
      code: 'forbidden', details: expect.objectContaining({ reason: 'writing.work_not_attached' }),
    }))
    expect(() => chapterRead(registry.get(project.spaceId)!, { chapterId: ch1Id }, pins)).toThrow(expect.objectContaining({
      code: 'invalid_params', details: expect.objectContaining({ reason: 'writing.work_id_required' }),
    }))

    pins.attach({ projectSpaceId: project.spaceId, workId: work.workId })
    await registry.closeAll()
    registry = createSpaceRegistry({ appDb: db, dataDir: dir, host: hostOptions })
    pins = createWritingPins({ appDb: db, spaces: registry })

    const workDbFile = join(dir, 'spaces', work.workId, 'space.db')
    const bytesBefore = readFileSync(workDbFile)
    const projectHost = registry.get(project.spaceId)!

    const result = chapterRead(projectHost, { workId: work.workId, chapterId: ch1Id }, pins)
    expect(result).toMatchObject({ workId: work.workId, chapterId: ch1Id, title: 'Opening', position: 0, revision: 1, currentRevision: 1, words: 3, body: 'One two three.' })
    expect(registry.opened().map(h => h.spaceId)).not.toContain(work.workId)
    expect(readFileSync(workDbFile).equals(bytesBefore)).toBe(true)

    expect(() => chapterRead(projectHost, { workId: work.workId, chapterId: draftId }, pins)).toThrow(expect.objectContaining({
      code: 'not_found', details: expect.objectContaining({ reason: 'writing.chapter_missing' }),
    }))

    await registry.delete({ requestId: rid(), spaceId: work.workId })
    expect(() => chapterRead(projectHost, { workId: work.workId, chapterId: ch1Id }, pins)).toThrow(expect.objectContaining({
      code: 'not_found', details: expect.objectContaining({ reason: 'writing.work_unavailable' }),
    }))
  })

  it('derives daily word progress from existing chapter slot revisions without new tables or writes', () => {
    const clock = 1_700_000_000_000
    const work = createWork(db, registry, {
      requestId: rid(), name: 'Serial',
      source: { kind: 'file', fileName: 's.md', body: '# One\n\nalpha beta\n\n# Two\n\ngamma delta epsilon' },
      split: { level: 1, chapters: [{ index: 0, title: 'One' }, { index: 1, title: 'Two' }] },
    })
    const host = registry.get(work.workId)!
    const [ch1, ch2] = work.chapterIds as [string, string]
    const slot1 = host.canvas.get({ nodeIds: [ch1] }).nodes[0]!.slots[0]!.slotId
    const slot2 = host.canvas.get({ nodeIds: [ch2] }).nodes[0]!.slots[0]!.slotId

    host.db.$client.prepare('UPDATE slot_revisions SET created_at = ?').run(clock - 10_000)
    expect(dailyProgress(host, { since: clock })).toEqual({ netWords: 0, chaptersTouched: 0 })

    host.canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: slot1, expectedRevision: 1, body: 'alpha beta one two three' }] })
    host.canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'w', kind: 'text', purpose: 'working', title: 'Scratch', content: { text: 'ten words ignored here' } }] })
    host.db.$client.prepare('UPDATE slot_revisions SET created_at = ? WHERE slot_id = ? AND revision = 2').run(clock + 100, slot1)

    expect(dailyProgress(host, { since: clock })).toEqual({ netWords: 3, chaptersTouched: 1 })

    host.canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: slot2, expectedRevision: 1, body: 'gamma delta' }] })
    host.canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: slot1, expectedRevision: 2, body: 'alpha beta one two three four' }] })
    host.db.$client.prepare('UPDATE slot_revisions SET created_at = ? WHERE slot_id = ? AND revision = 2').run(clock + 200, slot2)
    host.db.$client.prepare('UPDATE slot_revisions SET created_at = ? WHERE slot_id = ? AND revision = 3').run(clock + 300, slot1)

    expect(dailyProgress(host, { since: clock })).toEqual({ netWords: 3, chaptersTouched: 2 })
  })

  it('enforces gateway caller rules for writing.chapterRead (agent active turn, spaceId refusal) and writing.dailyProgress (ui-only)', async () => {
    const dispatched: { token: string }[] = []
    const runtime: AgentRuntimeFactory = ({ spaceId, db: spaceDb }) => ({
      ensureReady: async () => {},
      dispatchTurn: async input => {
        const { token, tokenHash } = issueAgentToken(spaceId)
        const instanceId = newId('agentInstance')
        spaceDb.insert(s.agentInstances).values({ id: instanceId, sessionId: input.sessionId, status: 'ready', tokenHash, startedAt: Date.now() }).run()
        spaceDb.update(s.turns).set({ instanceId }).where(eq(s.turns.id, input.turnId)).run()
        dispatched.push({ token })
      },
      interruptTurn: async () => {},
      terminateTurn: async () => {},
    })
    const daemonDir = mkdtempSync(join(tmpdir(), 'vis-phase2-gw-'))
    const studiod = await startStudiod({
      dataDir: daemonDir,
      studiodVersion: '0.0.0-test',
      runtimes: { codex: runtime },
      providers: [],
      defaults: hostOptions.defaults,
    })

    const openConn = async (role: 'ui' | 'agent', token: string) => {
      const sock = connect(studiod.socketPath)
      await new Promise<void>(resolve => sock.once('connect', resolve))
      let buf = ''
      let seq = 0
      const pending = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>()
      sock.on('data', chunk => {
        buf += chunk.toString()
        for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
          const msg = JSON.parse(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!
            pending.delete(msg.id)
            if (msg.error) p.reject(msg.error)
            else p.resolve(msg.result)
          }
        }
      })
      const call = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
        const id = ++seq
        pending.set(id, { resolve, reject })
        sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
      await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: role, token } })
      return { call, close: () => sock.destroy() }
    }

    const ui = await openConn('ui', readFileSync(studiod.tokenPath, 'utf8'))
    try {
      const project = await ui.call('space.create', { requestId: rid(), name: 'Proj', rootPath: join(daemonDir, 'p1') })
      const work = await ui.call('writing.createWork', {
        requestId: rid(), name: 'Book',
        source: { kind: 'file', fileName: 'b.md', body: '# Ch1\n\nHello world.' },
        split: { level: 1, chapters: [{ index: 0, title: 'Ch1' }] },
      })
      await ui.call('writing.attach', { projectSpaceId: project.spaceId, workId: work.workId })
      await ui.call('events.subscribe', { spaceId: project.spaceId })
      const session = await ui.call('session.create', { requestId: rid(), agentKind: 'codex' })
      await ui.call('session.sendMessage', { requestId: rid(), sessionId: session.sessionId, text: 'Read ch1', refs: [] })
      await vi.waitFor(() => expect(dispatched.length).toBe(1))

      const agent = await openConn('agent', dispatched[0]!.token)
      try {
        const ch = await agent.call('writing.chapterRead', { workId: work.workId, chapterId: work.chapterIds[0] })
        expect(ch).toMatchObject({ workId: work.workId, chapterId: work.chapterIds[0], title: 'Ch1', body: 'Hello world.' })
        await expect(agent.call('writing.chapterRead', { spaceId: work.workId, workId: work.workId, chapterId: work.chapterIds[0] }))
          .rejects.toMatchObject({ data: expect.objectContaining({ reason: 'runtime.agent_project_forbidden' }) })
        await expect(agent.call('writing.dailyProgress', { since: 0 }))
          .rejects.toMatchObject({ data: expect.objectContaining({ reason: 'runtime.caller_forbidden' }) })
      } finally { agent.close() }

      const viaSpaceId = await ui.call('writing.chapterRead', { spaceId: work.workId, chapterId: work.chapterIds[0] })
      expect(viaSpaceId.body).toBe('Hello world.')
      await expect(ui.call('writing.dailyProgress', { since: 0 }))
        .rejects.toMatchObject({ data: expect.objectContaining({ reason: 'writing.space_kind_refused' }) })
      expect(SAMPLE_ADMITTED.has('writing.chapterRead')).toBe(false)
      expect(SAMPLE_ADMITTED.has('writing.dailyProgress')).toBe(false)
    } finally {
      ui.close()
      await studiod.stop('user_quit')
      rmSync(daemonDir, { recursive: true, force: true })
    }
  })
})
