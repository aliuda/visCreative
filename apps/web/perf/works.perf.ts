import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it, vi } from 'vitest'
import { spaceSchema as s, sql } from '../../../packages/storage/src/index'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { removeTempDir } from '../e2e/platform'

// RFC 0059 §1.5 scale check: a 300-chapter, 1,000,000-character work over real SQLite, no browser, agents or providers.
// It reports the cold snapshot, outline, chapter reads, saves, event growth and reconnect replay; it never fails on a number.
const out = process.env.VIS_PERF_OUT ?? '/tmp/vis-perf'
const CHAPTERS = 300
const paragraph = '清晨的雾沿着河岸缓缓升起。林舟推开旧书店的木门，发现柜台上放着一封没有署名的信。\n\n'
const chapterBody = paragraph.repeat(Math.ceil(1_000_000 / CHAPTERS / paragraph.length)).slice(0, Math.floor(1_000_000 / CHAPTERS))
const book = Array.from({ length: CHAPTERS }, (_, index) => `## 第${index + 1}章\n\n${chapterBody}`).join('\n\n')
let dir: string
let daemon: Studiod
let link: StudiodLink
const metrics: Record<string, unknown> = {}
const p = (values: number[], fraction: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * fraction))]
const timed = async <T>(run: () => Promise<T>) => { const start = performance.now(); const value = await run(); return { ms: performance.now() - start, value } }
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

describe('RFC 0059 work at scale', () => {
  beforeAll(async () => {
    mkdirSync(out, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-works-perf-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'works-perf', runtimes: {}, secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } } })
    link = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    metrics.environment = { date: new Date().toISOString(), cpu: cpus()[0]?.model, cores: cpus().length, ramBytes: totalmem(), node: process.version, chapters: CHAPTERS, characters: book.length, utf8Bytes: Buffer.byteLength(book) }
  })
  afterAll(async () => {
    writeFileSync(join(out, 'works-perf.json'), JSON.stringify(metrics, null, 2))
    link?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); if (dir) removeTempDir(dir)
  })

  it('creates, opens, saves and replays a large work', async () => {
    const created = await timed(() => link.call('writing.createWork', { requestId: crypto.randomUUID(), name: 'Scale', source: { kind: 'file', fileName: 'scale.md', body: book }, split: { level: 2, chapters: Array.from({ length: CHAPTERS }, (_, index) => ({ index, title: `第${index + 1}章` })) } }))
    const { workId, chapterIds } = created.value as { workId: string; chapterIds: string[] }
    metrics.createWorkMs = created.ms

    const cold: number[] = []
    let snapshot: unknown
    for (let run = 0; run < 5; run++) {
      const result = await timed(() => link.call('events.subscribe', { spaceId: workId }))
      cold.push(result.ms); snapshot = result.value
    }
    metrics.coldSubscribe = { samples: cold, median: p(cold, .5), bytes: bytes(snapshot) }
    // What the same subscribe would carry with bodies, as a project snapshot does
    const all = await timed(() => link.call('canvas.get', {}))
    metrics.allBodies = { ms: all.ms, bytes: bytes(all.value) }

    const outline = await timed(() => link.call('writing.outline', {}))
    metrics.outline = { ms: outline.ms, bytes: bytes(outline.value) }
    const reads: number[] = []
    for (const nodeId of chapterIds.slice(0, 20)) reads.push((await timed(() => link.call('canvas.get', { nodeIds: [nodeId] }))).ms)
    metrics.chapterRead = { median: p(reads, .5), p95: p(reads, .95) }

    const host = daemon.spaces.get(workId)!
    const events = () => host.db.select({ rows: sql<number>`count(*)`, payload: sql<number>`coalesce(sum(length(${s.events.payload})), 0)`, seq: sql<number>`max(${s.events.seq})` }).from(s.events).get()!
    const before = events()
    const { nodes } = await link.call('canvas.get', { nodeIds: [chapterIds[150]!] }) as { nodes: { slots: { slotId: string; revision: number; content: { body: string } }[] }[] }
    const slot = nodes[0]!.slots[0]!
    let revision = slot.revision
    const saves: number[] = []
    for (let run = 0; run < 50; run++) {
      const body = `${slot.content.body}\n\n${paragraph.repeat(run + 1)}`
      saves.push((await timed(() => link.call('canvas.apply', { requestId: crypto.randomUUID(), ops: [{ op: 'slot.setText', slotId: slot.slotId, body, expectedRevision: revision }] }))).ms)
      revision++
    }
    const after = events()
    metrics.saves = { count: saves.length, median: p(saves, .5), p95: p(saves, .95), eventRows: after.rows - before.rows, eventPayloadBytes: after.payload - before.payload, totalEventRows: after.rows, totalEventPayloadBytes: after.payload }
    const replay = await timed(() => link.call('events.subscribe', { spaceId: workId, afterSeq: before.seq }))
    metrics.reconnectReplay = { ms: replay.ms, bytes: bytes(replay.value) }

    const moves: number[] = []
    for (let run = 0; run < 10; run++) moves.push((await timed(() => link.call('writing.chapterMove', { requestId: crypto.randomUUID(), nodeId: chapterIds[run]!, beforeNodeId: null }))).ms)
    metrics.chapterMoveToEnd = { median: p(moves, .5), p95: p(moves, .95) }
  })
})
