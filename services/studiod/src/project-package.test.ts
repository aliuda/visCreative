import { createHash } from 'node:crypto'
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAssetStore } from '@vis/assets'
import { createCanvasService, readNodes } from '@vis/canvas-core'
import { PACKAGE_COLUMNS, PACKAGE_CONTENT_TABLES, PROJECT_PACKAGE_LIMITS, type NodeView, type ProjectPackageManifest } from '@vis/protocol'
import { eq, latestSpaceMigration, openSpaceDb, openSqliteFile, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { copyBounded, exportProjectPackage, importProjectPackage, PACKAGE_BOOKKEEPING_TABLES, PACKAGE_LOCAL_TABLES, PackageRefused, safeDirectoryName } from './project-package'
import { createTimelineSnapshotService } from './timeline-snapshots'

const cleanups: string[] = []
afterEach(() => { for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const temp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); cleanups.push(dir); return dir }

let seq = 0
const rid = () => `package-test-${++seq}`

/** A project with every kind of portable content plus local-only state that must not travel. */
async function fixture() {
  const dir = temp('vis-package-src-')
  const db = openSpaceDb(join(dir, 'space.db'))
  const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
  const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  const at = 1_800_000_000_000
  db.insert(s.workItems).values({ id: 'work-1', title: 'Root', workDir: join(dir, 'work'), createdBy: { kind: 'user' }, statusChangedAt: at, createdAt: at }).run()
  db.insert(s.sessions).values({ id: 'session-1', agentKind: 'codex', title: 'Writer', workItemId: 'work-1', workDir: join(dir, 'work'), createdAt: at }).run()
  const agent = { kind: 'agent', sessionId: 'session-1' } as const
  const user = { kind: 'user' } as const

  const image = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('png bytes for the package test')), kind: 'image', mime: 'image/png', origin: 'import', width: 4, height: 4 })
  const video = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('mp4 bytes for the package test')), kind: 'video', mime: 'video/mp4', origin: 'import', width: 320, height: 240, durationMs: 2000 })
  const font = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('font bytes for the package test')), kind: 'font', mime: 'font/ttf', origin: 'import', fontFamily: 'Package Sans' })
  db.update(s.assets).set({ displayName: 'Hero still', category: 'character', labeledBy: 'user', userFields: ['displayName'] }).where(eq(s.assets.id, image.assetId)).run()
  db.insert(s.assetTags).values({ assetId: image.assetId, tag: 'Hero', normalized: 'hero' }).run()
  // A generated version keeps its content but loses the local job link.
  db.insert(s.generationJobs).values({ id: 'job-1', kind: 'image', provider: 'mock', model: 'mock-image', params: { prompt: 'secret prompt' }, status: 'succeeded', createdAt: at, updatedAt: at }).run()
  db.update(s.assetVersions).set({ sourceJobId: 'job-1' }).where(eq(s.assetVersions.id, image.assetVersionId)).run()

  const frame = canvas.apply(user, { requestId: rid(), ops: [{ op: 'frame.create', tempId: 'f', x: 0, y: 0, w: 2000, h: 1500, title: 'Act one' }] }).idMap.f!
  const created = canvas.apply(user, { requestId: rid(), ops: [
    { op: 'node.create', tempId: 'text', kind: 'text', x: 40, y: 80, w: 200, h: 120, title: 'Opening', category: 'shot', content: { text: 'first draft' } },
    { op: 'node.create', tempId: 'image', kind: 'image', x: 300, y: 80, w: 200, h: 200, prompt: 'a lighthouse at dawn', content: { assetVersionId: image.assetVersionId } },
    { op: 'node.create', tempId: 'video', kind: 'video', x: 600, y: 80, w: 320, h: 240, content: { assetVersionId: video.assetVersionId } },
    { op: 'node.create', tempId: 'script', kind: 'script', x: 40, y: 400, w: 400, h: 300 },
    { op: 'node.create', tempId: 'previz', kind: 'previz', x: 500, y: 400, w: 300, h: 200 },
    { op: 'node.create', tempId: 'scene', kind: 'scene', x: 900, y: 400, w: 300, h: 200 },
    { op: 'node.create', tempId: 'gone', kind: 'text', x: 3000, y: 3000, w: 100, h: 100, content: { text: 'deleted content must stay local' } },
  ] }).idMap
  const ids = { frame, text: created.text!, image: created.image!, video: created.video!, script: created.script!, previz: created.previz!, scene: created.scene!, gone: created.gone! }
  const main = (nodeId: string) => readNodes(db, [nodeId])[0]!.slots.find(slot => slot.slotKey === 'main')!
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: main(ids.text).slotId, body: 'second draft', expectedRevision: 1 }] })
  canvas.apply(agent, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: main(ids.text).slotId, body: 'agent polish', expectedRevision: 2 }] })
  canvas.apply({ kind: 'user', userId: 'host-user-7' }, { requestId: rid(), ops: [{ op: 'node.setInputs', nodeId: ids.image, inputNodeIds: [ids.text] }] })
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'script.replace', slotId: main(ids.script).slotId, expectedRevision: main(ids.script).revision, doc: {
    sessionId: 'session-1', style: 'warm', shots: [{ tempId: 's1', description: 'Wide shot of the coast', characterIds: [], propIds: [] }], assets: [],
  } }] })
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', x: 1200, y: 80, w: 400, h: 200, content: { timelineFrom: [ids.video] } }] })
  const timelineId = readNodes(db).find(node => node.kind === 'timeline')!.nodeId
  const timeline = main(timelineId)
  const doc = timeline.content.type === 'timeline' ? timeline.content.doc : undefined
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'timeline.set', slotId: timeline.slotId, expectedRevision: timeline.revision, doc: {
    ...doc!, textTracks: [{ id: 'captions', hidden: false, clips: [{ id: 'c1', startMs: 0, durationMs: 1000, text: 'Hello', style: { preset: 'subtitle', font: { assetVersionId: font.assetVersionId } }, fadeInMs: 0, fadeOutMs: 0 }] }],
  } }] })
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: ids.gone }] })
  // Named snapshots (RFC 0024 #45): two on the live timeline, one on a deleted timeline that must stay local.
  const snapshots = createTimelineSnapshotService(db, () => at)
  snapshots.create({ requestId: rid(), slotId: timeline.slotId, name: 'Rough cut', note: 'before captions' }, user)
  snapshots.create({ requestId: rid(), slotId: timeline.slotId, name: 'Agent option' }, { kind: 'agent', authorize: () => {} })
  const oldCut = canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.create', tempId: 'old', kind: 'timeline', x: 3000, y: 0, w: 400, h: 200 }] }).idMap.old!
  snapshots.create({ requestId: rid(), slotId: main(oldCut).slotId, name: 'Deleted timeline snapshot' }, user)
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: oldCut }] })

  // A setting linked from a series: its media already live in the project, only the link stays behind.
  db.insert(s.entities).values({ id: 'entity-hero', kind: 'character', name: 'Hero', description: 'Lead', refs: [{ assetVersionId: image.assetVersionId, sourceNodeId: ids.image }],
    createdAt: at, updatedAt: at, seriesEntityId: 'series-entity-1', seriesRevision: 3, seriesBaseRevision: 3, seriesMemberAssetIds: [image.assetId] }).run()
  db.insert(s.entityAssets).values({ entityId: 'entity-hero', assetId: image.assetId, role: 'image' }).run()
  db.insert(s.entities).values({ id: 'entity-old', kind: 'prop', name: 'Old prop', createdAt: at, updatedAt: at, deletedAt: at }).run()
  db.insert(s.textProposals).values({ id: 'proposal-1', slotId: main(ids.text).slotId, sessionId: 'session-1', baseRevision: 3, summary: 'tighten', edits: [], status: 'open', createdAt: at }).run()
  db.insert(s.workMessages).values({ id: 'message-1', workItemId: 'work-1', kind: 'brief', from: { kind: 'user' }, to: 'child', body: 'brief', createdAt: at }).run()
  return { dir, db, assets, ids: { ...ids, timeline: timelineId }, image, video, font }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

async function exportFixture(f: Fixture, includeHistory = true) {
  const out = temp('vis-package-out-')
  const result = await exportProjectPackage({ db: f.db, blobPath: hash => f.assets.blobPath(hash), projectName: 'Coast / Film', targetDir: out, includeHistory, productVersion: 'test-1' })
  return { out, ...result }
}

async function importInto(packageDir: string) {
  const root = temp('vis-package-dst-')
  const targetDir = join(root, 'space')
  await importProjectPackage({ packageDir, targetDir })
  return { root, targetDir, db: openSpaceDb(join(targetDir, 'space.db')) }
}

const close = (...dbs: SpaceDb[]) => { for (const db of dbs) db.$client.close() }
const rows = (db: SpaceDb, table: string) => (db.$client.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n

/** Fields that legitimately differ after a move: local session ids on writers and the script's owning session. */
function portable(nodes: NodeView[]) {
  return nodes.map(node => ({ ...node, slots: node.slots.map(slot => ({
    ...slot,
    ...(slot.writer ? { writer: { actor: slot.writer.actor } } : {}),
    content: slot.content.type === 'script' ? { ...slot.content, doc: { ...slot.content.doc, sessionId: null } } : slot.content,
  })) }))
}

describe('project packages (RFC 0054)', () => {
  it.each([true, false])('removes local transcript bytes with includeHistory=%s', async includeHistory => {
    const f = await fixture()
    try {
      const text = 'private unreleased dialogue'
      f.db.insert(s.mediaTranscripts).values({
        id: 'speech', assetVersionId: f.video.assetVersionId, engine: 'local', languageHint: '',
        startMs: 0, endMs: 2000, truncated: false, schemaVersion: 1, createdAt: 1,
        transcript: { engine: 'local', durationMs: 2000, segments: [{ startMs: 0, endMs: 1000, text }] },
      }).run()
      const pkg = await exportFixture(f, includeHistory)
      expect(readFileSync(join(pkg.path, 'project.db')).includes(text)).toBe(false)
      expect(rows(f.db, 'media_transcripts')).toBe(1)
    } finally { close(f.db) }
  })

  it('classifies every space.db table and documents every portable column', () => {
    const db = openSpaceDb(':memory:')
    try {
      const tables = (db.$client.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as { name: string }[]).map(row => row.name)
      expect([...tables].sort()).toEqual([...PACKAGE_CONTENT_TABLES, ...PACKAGE_LOCAL_TABLES, ...PACKAGE_BOOKKEEPING_TABLES].sort())
      for (const table of PACKAGE_CONTENT_TABLES) {
        const columns = (db.$client.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map(row => row.name)
        expect(Object.keys(PACKAGE_COLUMNS[table]).sort(), table).toEqual(columns.sort())
      }
    } finally { close(db) }
  })

  it('round-trips canvas content, history, assets, labels, entities and fonts, and leaves local state behind', async () => {
    const f = await fixture()
    const { path, manifest, out } = await exportFixture(f)
    expect(path).toBe(join(out, 'Coast - Film.visproject'))
    expect(readdirSync(out)).toEqual(['Coast - Film.visproject'])
    expect(manifest).toMatchObject({ formatVersion: 1, productVersion: 'test-1', storageMigration: latestSpaceMigration(), projectName: 'Coast / Film', options: { includeHistory: true } })
    expect(manifest.blobs.map(blob => blob.sha256).sort()).toEqual([f.image, f.video, f.font].map(v => f.db.select().from(s.assetVersions).where(eq(s.assetVersions.id, v.assetVersionId)).get()!.blobHash).sort())
    expect(manifest.totalSize).toBe(statSync(join(path, 'project.db')).size + manifest.blobs.reduce((sum, blob) => sum + blob.size, 0))

    // The package itself carries no local rows and no deleted content, even in free pages.
    const raw = openSqliteFile(join(path, 'project.db'), { readonly: true })
    try {
      for (const table of PACKAGE_LOCAL_TABLES) expect((raw.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n, table).toBe(0)
    } finally { raw.close() }
    const bytes = readFileSync(join(path, 'project.db')).toString('latin1')
    expect(bytes).not.toContain('deleted content must stay local')
    expect(bytes).not.toContain('secret prompt')
    expect(bytes).not.toContain('session-1')
    expect(bytes).not.toContain('host-user-7')

    const imported = await importInto(path)
    try {
      const before = readNodes(f.db)
      const after = readNodes(imported.db)
      expect(portable(after)).toEqual(portable(before))
      expect(after.map(node => node.nodeId)).not.toContain(f.ids.gone)
      expect(after.find(node => node.nodeId === f.ids.text)!.frameId).toBe(f.ids.frame)
      expect(after.find(node => node.nodeId === f.ids.image)!.slots.some(slot => slot.slotKey === 'prompt')).toBe(true)
      // History moves: three text revisions, the agent one still marked as Agent but without a session.
      const textSlot = after.find(node => node.nodeId === f.ids.text)!.slots.find(slot => slot.slotKey === 'main')!
      const history = imported.db.select({ revision: s.slotRevisions.revision, body: s.slotRevisions.textBody, kind: s.operations.actorKind, sessionId: s.operations.actorSessionId, userId: s.slotRevisions.actorUserId })
        .from(s.slotRevisions).innerJoin(s.operations, eq(s.operations.id, s.slotRevisions.operationId)).where(eq(s.slotRevisions.slotId, textSlot.slotId)).all()
      expect(history.map(h => [h.revision, h.body, h.kind, h.sessionId, h.userId])).toEqual([[1, 'first draft', 'user', null, null], [2, 'second draft', 'user', null, null], [3, 'agent polish', 'agent', null, null]])
      expect(textSlot.writer).toEqual({ actor: 'agent' })
      expect(imported.db.$client.prepare('SELECT count(*) AS n FROM operations WHERE actor_user_id IS NOT NULL OR actor_session_id IS NOT NULL').get()).toEqual({ n: 0 })
      expect(imported.db.$client.prepare('SELECT count(*) AS n FROM slot_revisions WHERE actor_user_id IS NOT NULL').get()).toEqual({ n: 0 })
      const script = after.find(node => node.nodeId === f.ids.script)!.slots[0]!.content
      expect(script.type === 'script' && script.doc.sessionId).toBe(null)
      expect(script.type === 'script' && script.doc.shots[0]!.description).toBe('Wide shot of the coast')

      // Assets, blobs, labels and fonts.
      const version = imported.db.select().from(s.assetVersions).where(eq(s.assetVersions.id, f.image.assetVersionId)).get()!
      expect(version.sourceJobId).toBe(null)
      expect(readFileSync(join(imported.targetDir, 'blobs', version.blobHash.slice(0, 2), version.blobHash), 'utf8')).toBe('png bytes for the package test')
      expect(imported.db.select().from(s.assets).where(eq(s.assets.id, f.image.assetId)).get()).toMatchObject({ displayName: 'Hero still', category: 'character', labeledBy: 'user', userFields: ['displayName'] })
      expect(imported.db.select().from(s.assetTags).all()).toEqual([{ assetId: f.image.assetId, tag: 'Hero', normalized: 'hero' }])
      expect(imported.db.select().from(s.assetVersions).where(eq(s.assetVersions.id, f.font.assetVersionId)).get()!.fontFamily).toBe('Package Sans')

      // The linked series setting arrives as a standalone setting with its media; the deleted one stays behind.
      // The script's style setting is created by the canvas itself and moves like any other setting.
      expect(imported.db.select().from(s.entities).all().map(entity => entity.kind).sort()).toEqual(['character', 'style'])
      expect(imported.db.select().from(s.entities).where(eq(s.entities.id, 'entity-hero')).all()).toEqual([expect.objectContaining({ id: 'entity-hero', name: 'Hero', seriesEntityId: null, seriesRevision: null, seriesBaseRevision: null, seriesMemberAssetIds: [],
        refs: [{ assetVersionId: f.image.assetVersionId, sourceNodeId: f.ids.image }] })])
      expect(imported.db.select().from(s.entityAssets).all()).toEqual([{ entityId: 'entity-hero', assetId: f.image.assetId, role: 'image', addedByProposalId: null }])

      // Named timeline snapshots move with history; the deleted timeline's snapshot stays behind.
      const snapshotRows = (db: SpaceDb) => db.select({ id: s.timelineSnapshots.id, slotId: s.timelineSnapshots.slotId, name: s.timelineSnapshots.name, note: s.timelineSnapshots.note, doc: s.timelineSnapshots.timelineDoc, actor: s.timelineSnapshots.actorKind })
        .from(s.timelineSnapshots).all().filter(row => row.name !== 'Deleted timeline snapshot').sort((a, b) => a.name.localeCompare(b.name))
      expect(snapshotRows(imported.db)).toEqual(snapshotRows(f.db))
      expect(snapshotRows(imported.db).map(row => [row.name, row.actor])).toEqual([['Agent option', 'agent'], ['Rough cut', 'user']])
      expect(rows(imported.db, 'timeline_snapshots')).toBe(2)

      // Nothing local survives the rebuild (the product writes its own migration marker on open).
      for (const table of PACKAGE_LOCAL_TABLES.filter(table => table !== 'contract_migrations')) expect(rows(imported.db, table), table).toBe(0)
      expect(existsSync(join(imported.targetDir, '.package'))).toBe(false)
    } finally { close(f.db, imported.db) }
  })

  it('exports only current versions without history and imports them cleanly', async () => {
    const f = await fixture()
    const { path, manifest } = await exportFixture(f, false)
    expect(manifest.options.includeHistory).toBe(false)
    const imported = await importInto(path)
    try {
      expect(portable(readNodes(imported.db))).toEqual(portable(readNodes(f.db)))
      const stale = imported.db.$client.prepare('SELECT count(*) AS n FROM slot_revisions r JOIN slots s ON s.id = r.slot_id WHERE r.revision <> s.current_revision').get()
      expect(stale).toEqual({ n: 0 })
      expect(rows(imported.db, 'slot_revisions')).toBe(manifest.counts.versions)
      expect(manifest.counts.versions).toBeLessThan(rows(f.db, 'slot_revisions'))
      // Snapshots are timeline history, so a package without history carries none
      expect(rows(imported.db, 'timeline_snapshots')).toBe(0)
      // The canvas keeps working on the rebuilt project: the next edit follows the current revision.
      const textSlot = readNodes(imported.db, [f.ids.text])[0]!.slots.find(slot => slot.slotKey === 'main')!
      createCanvasService({ db: imported.db, role: { spaceKind: 'project' } }).apply({ kind: 'user' }, { requestId: rid(), ops: [{ op: 'slot.setText', slotId: textSlot.slotId, body: 'after import', expectedRevision: textSlot.revision }] })
      expect(readNodes(imported.db, [f.ids.text])[0]!.slots.find(slot => slot.slotKey === 'main')!.content).toEqual({ type: 'text', body: 'after import' })
    } finally { close(f.db, imported.db) }
  })

  it('names a second export of the same project without overwriting the first', async () => {
    const f = await fixture()
    try {
      const out = temp('vis-package-out-')
      const options = { db: f.db, blobPath: (hash: string) => f.assets.blobPath(hash), projectName: 'Coast', targetDir: out, includeHistory: true, productVersion: 'test-1' }
      const first = await exportProjectPackage(options)
      const second = await exportProjectPackage(options)
      expect([first.path, second.path]).toEqual([join(out, 'Coast.visproject'), join(out, 'Coast (2).visproject')])
    } finally { close(f.db) }
  })
})

// -- Refusals ---------------------------------------------------------

/** Make a writable copy of an exported package and tamper with it. */
function tamper(source: string, edit: { db?: (db: ReturnType<typeof openSqliteFile>) => void; manifest?: (m: ProjectPackageManifest) => void; files?: (dir: string, m: ProjectPackageManifest) => void; keepManifestSize?: boolean }) {
  const dir = join(temp('vis-package-bad-'), 'bad.visproject')
  mkdirSync(dir)
  const copyTree = (from: string, to: string) => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.isDirectory()) { mkdirSync(join(to, entry.name)); copyTree(join(from, entry.name), join(to, entry.name)) }
      else writeFileSync(join(to, entry.name), readFileSync(join(from, entry.name)))
    }
  }
  copyTree(source, dir)
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  if (edit.db) {
    const db = openSqliteFile(join(dir, 'project.db'))
    db.pragma('foreign_keys = OFF')
    try { edit.db(db) } finally { db.close() }
  }
  edit.files?.(dir, manifest)
  // Tampering with the database keeps the manifest consistent, so the check under test is the one that refuses.
  if (!edit.keepManifestSize) manifest.totalSize = statSync(join(dir, 'project.db')).size + manifest.blobs.reduce((sum, blob) => sum + blob.size, 0)
  edit.manifest?.(manifest)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  return dir
}

async function refusal(packageDir: string) {
  const root = temp('vis-package-dst-')
  const targetDir = join(root, 'space')
  const error = await importProjectPackage({ packageDir, targetDir }).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(PackageRefused)
  // No partial project is left behind.
  expect(readdirSync(root)).toEqual([])
  return (error as PackageRefused).problem
}

describe('untrusted package refusals (RFC 0054)', () => {
  let source: string
  let f: Fixture
  const setup = async () => {
    f = await fixture()
    source = (await exportFixture(f)).path
    close(f.db)
  }

  it.each([
    ['an extra table', { db: (db: ReturnType<typeof openSqliteFile>) => db.exec('CREATE TABLE extra (x)') }, 'schema'],
    ['a local transcript', { db: (db: ReturnType<typeof openSqliteFile>) => db.exec(`
      INSERT INTO media_transcripts (id, asset_version_id, start_ms, end_ms, engine, language_hint, truncated, transcript, schema_version, created_at)
      SELECT 'speech', id, 0, 1000, 'local', '', 0, '{}', 1, 1 FROM asset_versions LIMIT 1
    `) }, 'local_rows:media_transcripts'],
    ['a trigger', { db: (db: ReturnType<typeof openSqliteFile>) => db.exec(`CREATE TRIGGER evil AFTER INSERT ON nodes BEGIN DELETE FROM assets; END`) }, 'schema'],
    ['a view', { db: (db: ReturnType<typeof openSqliteFile>) => db.exec('CREATE VIEW peek AS SELECT * FROM nodes') }, 'schema'],
    ['a changed column definition', { db: (db: ReturnType<typeof openSqliteFile>) => db.exec('ALTER TABLE nodes ADD COLUMN extra text') }, 'schema'],
    ['a row in an excluded table', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`INSERT INTO idempotency_keys (request_id, method, fingerprint, created_at) VALUES ('r', 'm', 'f', 1)`).run() }, 'local_rows:idempotency_keys'],
    ['a session row', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`INSERT INTO sessions (id, agent_kind, title, created_at) VALUES ('s', 'codex', 't', 1)`).run() }, 'local_rows:sessions'],
    // RFC 0059: chapters belong to works, which never package
    ['a chapter row', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`INSERT INTO chapters (node_id, position, updated_at) SELECT id, 0, 1 FROM nodes WHERE kind = 'text' LIMIT 1`).run() }, 'local_rows:chapters'],
    ['an invalid timeline document', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET timeline_doc = '{"version":1,"tracks":[{"bogus":true}]}' WHERE timeline_doc IS NOT NULL`).run() }, 'rows:slot_revisions.timeline_doc'],
    ['an invalid script document', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET script_doc = '{"version":2}' WHERE script_doc IS NOT NULL`).run() }, 'rows:slot_revisions.script_doc'],
    ['an invalid scene document', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET scene_doc = '{"version":1,"objects":"nope"}' WHERE scene_doc IS NOT NULL`).run() }, 'rows:slot_revisions.scene_doc'],
    ['malformed JSON', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET previz_doc = '{not json' WHERE previz_doc IS NOT NULL`).run() }, 'rows:slot_revisions.previz_doc'],
    ['content of the wrong kind for its slot', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET text_body = 'x' WHERE timeline_doc IS NOT NULL`).run() }, 'rows:slot_revisions.text_body'],
    ['a deleted node', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE nodes SET deleted_at = 1 WHERE kind = 'text'`).run() }, 'rows:nodes.deleted_at'],
    ['a dangling reference', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE node_inputs SET input_node_id = 'missing-node'`).run() }, 'references'],
    // Cross-table invariants the schema cannot state.
    ['a frame document on a card', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE nodes SET frame = (SELECT frame FROM nodes WHERE kind = 'frame') WHERE kind = 'text'`).run() }, 'rows:nodes.frame'],
    ['a frame without its frame document', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE nodes SET frame = NULL WHERE kind = 'frame'`).run() }, 'rows:nodes.frame'],
    ['a node inside itself', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE nodes SET frame_id = id WHERE kind = 'text'`).run() }, 'references:frame'],
    ['membership in a card that is not a frame', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE nodes SET frame_id = (SELECT id FROM nodes WHERE kind = 'image') WHERE kind = 'text'`).run() }, 'references:frame'],
    ['frames inside each other in a loop', { db: (db: ReturnType<typeof openSqliteFile>) => {
      db.prepare(`INSERT INTO nodes (id, kind, x, y, w, h, z, layout_revision, frame, frame_id, purpose, format, created_at)
        SELECT 'frame-loop', kind, x, y, w, h, z, layout_revision, frame, id, purpose, format, created_at FROM nodes WHERE kind = 'frame'`).run()
      db.prepare(`UPDATE nodes SET frame_id = 'frame-loop' WHERE kind = 'frame' AND id <> 'frame-loop'`).run()
    } }, 'references:frame'],
    ['a node used as its own input', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE node_inputs SET input_node_id = node_id`).run() }, 'references:inputs'],
    ['a current revision past the newest one', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slots SET current_revision = current_revision + 1 WHERE id = (SELECT slot_id FROM slot_revisions WHERE revision = 3 LIMIT 1)`).run() }, 'rows:slots.current_revision'],
    ['a current revision behind the newest one', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slots SET current_revision = 1 WHERE id = (SELECT slot_id FROM slot_revisions WHERE revision = 3 LIMIT 1)`).run() }, 'rows:slots.current_revision'],
    ['an empty slot that has revisions', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slots SET current_revision = 0 WHERE id = (SELECT slot_id FROM slot_revisions WHERE revision = 3 LIMIT 1)`).run() }, 'rows:slots.current_revision'],
    ['a current revision that is missing', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`DELETE FROM slot_revisions WHERE revision = 3 AND slot_id = (SELECT slot_id FROM slot_revisions WHERE revision = 3 LIMIT 1)`).run() }, 'rows:slots.current_revision'],
    ['a previz panel pointing at a missing asset version', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET previz_doc = ? WHERE previz_doc IS NOT NULL`).run(JSON.stringify({
      version: 1, rev: 1, aspectRatio: '16:9', panels: [{ id: 'p1', rev: 0, underlay: null, sketch: null, image: 'missing-version', note: '', durationSec: null, shot: null, use: 'composition', frameRole: null, blockout: null }],
    })) }, 'references:previz'],
    ['a scene model pointing at a missing asset version', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET scene_doc = ? WHERE scene_doc IS NOT NULL`).run(JSON.stringify({
      version: 1, rev: 1, views: [], objects: [{ id: 'o1', name: 'Model', transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, hidden: false, createdBy: 'user', userTouched: false, source: { type: 'model', assetVersionId: 'missing-version' } }],
    })) }, 'references:scene'],
    ['a scene still pointing at a missing asset version', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE slot_revisions SET scene_doc = ? WHERE scene_doc IS NOT NULL`).run(JSON.stringify({
      version: 1, rev: 1, objects: [], views: [{ id: 'v1', name: 'Wide', camera: { position: [0, 1, 5], target: [0, 1, 0], roll: 0, focalLengthMm: 35 }, aspectRatio: '16:9', still: 'missing-version' }],
    })) }, 'references:scene'],
    ['a timeline snapshot whose clip names a missing asset version', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE timeline_snapshots SET timeline_doc = json_set(timeline_doc, '$.tracks[0].clips[0].source.assetVersionId', 'missing-version')`).run() }, 'references:timeline'],
    ['a timeline snapshot on a slot that is not a timeline', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE timeline_snapshots SET slot_id = (SELECT s.id FROM slots s JOIN nodes n ON n.id = s.node_id WHERE n.kind = 'text' AND s.slot_key = 'main')`).run() }, 'rows:timeline_snapshots.slot'],
    ['a timeline snapshot for a missing slot', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE timeline_snapshots SET slot_id = 'missing-slot'`).run() }, 'references'],
    ['an overlong snapshot name', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE timeline_snapshots SET name = ?`).run('x'.repeat(81)) }, 'rows:timeline_snapshots.name'],
    ['a setting reference to a missing asset version', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE entities SET refs = '[{"assetVersionId":"missing-version"}]' WHERE id = 'entity-hero'`).run() }, 'references:entity'],
    ['a setting waiting on a missing node', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE entities SET pending_source_node_id = 'missing-node' WHERE id = 'entity-hero'`).run() }, 'references:entity'],
    ['a blob row no asset version uses', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`INSERT INTO blobs (hash, byte_size, created_at) VALUES (?, 4, 1)`).run('ab'.repeat(32)) }, 'blobs:unreferenced'],
    ['JSON nested too deeply', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE nodes SET generation = ? WHERE kind = 'image'`).run(`${'['.repeat(PROJECT_PACKAGE_LIMITS.maxJsonDepth + 1)}${']'.repeat(PROJECT_PACKAGE_LIMITS.maxJsonDepth + 1)}`) }, 'rows:nodes.generation'],
    ['oversized generation settings', { db: (db: ReturnType<typeof openSqliteFile>) => db.prepare(`UPDATE nodes SET generation = ? WHERE kind = 'image'`).run(JSON.stringify({ note: 'x'.repeat(PROJECT_PACKAGE_LIMITS.maxGenerationBytes) })) }, 'rows:nodes.generation'],
  ] as const)('refuses %s', async (_name, edit, check) => {
    await setup()
    expect(await refusal(tamper(source, edit))).toEqual({ reason: 'space.package_invalid', check })
  })

  it('refuses a missing blob, a blob with the wrong hash and mismatched counts', async () => {
    await setup()
    const first = (m: ProjectPackageManifest) => m.blobs[0]!.sha256
    expect(await refusal(tamper(source, { files: (dir, m) => rmSync(join(dir, 'blobs', first(m).slice(0, 2), first(m))) }))).toEqual({ reason: 'space.package_invalid', check: 'blobs:missing' })
    // Same size, different bytes.
    expect(await refusal(tamper(source, { files: (dir, m) => {
      const file = join(dir, 'blobs', first(m).slice(0, 2), first(m))
      const bytes = readFileSync(file); bytes[0] = bytes[0]! ^ 0xff; writeFileSync(file, bytes)
    } }))).toEqual({ reason: 'space.package_invalid', check: 'blobs:hash' })
    expect(await refusal(tamper(source, { manifest: m => { m.counts.nodes += 1 } }))).toEqual({ reason: 'space.package_invalid', check: 'counts' })
    expect(await refusal(tamper(source, { manifest: m => { m.counts.versions -= 1 } }))).toEqual({ reason: 'space.package_invalid', check: 'counts' })
    // The file goes too, so the package's files agree with the manifest and only the database disagrees.
    expect(await refusal(tamper(source, { files: (dir, m) => { const blob = m.blobs.pop()!; rmSync(join(dir, 'blobs', blob.sha256.slice(0, 2), blob.sha256)) } }))).toEqual({ reason: 'space.package_invalid', check: 'blobs:manifest' })
    expect(await refusal(tamper(source, { manifest: m => { m.totalSize += 1 } }))).toEqual({ reason: 'space.package_invalid', check: 'counts:size' })
    // A path-shaped hash never reaches the file system.
    expect(await refusal(tamper(source, { manifest: m => { m.blobs[0]!.sha256 = '../../escape' } }))).toEqual({ reason: 'space.package_invalid', check: 'manifest:shape' })
  })

  it('refuses packages from a newer product as too new', async () => {
    await setup()
    expect(await refusal(tamper(source, { manifest: m => { m.storageMigration = latestSpaceMigration() + 1 } }))).toEqual({ reason: 'space.package_too_new', check: 'storage' })
    expect(await refusal(tamper(source, { manifest: m => { m.formatVersion = 2 } }))).toEqual({ reason: 'space.package_too_new', check: 'format' })
  })

  it('refuses packages over the size and node limits as too large', async () => {
    await setup()
    expect(await refusal(tamper(source, { manifest: m => { m.counts.nodes = PROJECT_PACKAGE_LIMITS.maxNodes + 1 } }))).toEqual({ reason: 'space.package_too_large', check: 'nodes' })
    // A sparse file reaches the database limit without writing gigabytes.
    expect(await refusal(tamper(source, { keepManifestSize: true, files: dir => {
      const file = join(dir, 'project.db')
      const fd = openSync(file, 'r+')
      try { ftruncateSync(fd, PROJECT_PACKAGE_LIMITS.maxDatabaseBytes + 1) } finally { closeSync(fd) }
    } }))).toEqual({ reason: 'space.package_too_large', check: 'database' })
  })

  it('refuses a corrupted SQLite file, a missing database and a broken manifest', async () => {
    await setup()
    expect(await refusal(tamper(source, { files: dir => {
      const file = join(dir, 'project.db')
      const bytes = readFileSync(file)
      // Keep the header so the corruption is found by SQLite itself, past the first page.
      for (let i = 4096; i < bytes.length; i += 7) bytes[i] = 0xa5
      writeFileSync(file, bytes)
    } }))).toMatchObject({ reason: 'space.package_invalid', check: expect.stringMatching(/^database:(integrity|unreadable)$|^schema$/) })
    expect(await refusal(tamper(source, { files: dir => writeFileSync(join(dir, 'project.db'), 'not a database at all, just text') }))).toEqual({ reason: 'space.package_invalid', check: 'database:header' })
    expect(await refusal(tamper(source, { keepManifestSize: true, files: dir => rmSync(join(dir, 'project.db')) }))).toEqual({ reason: 'space.package_invalid', check: 'database:missing' })
    const broken = tamper(source, {})
    writeFileSync(join(broken, 'manifest.json'), '{')
    expect(await refusal(broken)).toEqual({ reason: 'space.package_invalid', check: 'manifest:json' })
    expect(await refusal(join(temp('vis-package-none-'), 'missing'))).toEqual({ reason: 'space.package_invalid', check: 'manifest:missing' })
  })

  it('verifies blob bytes while copying them', async () => {
    await setup()
    const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8')) as ProjectPackageManifest
    for (const blob of manifest.blobs) {
      expect(createHash('sha256').update(readFileSync(join(source, 'blobs', blob.sha256.slice(0, 2), blob.sha256))).digest('hex')).toBe(blob.sha256)
    }
  })

  it('refuses any file the format does not define', async () => {
    await setup()
    const firstBlob = (dir: string, m: ProjectPackageManifest) => join(dir, 'blobs', m.blobs[0]!.sha256.slice(0, 2), m.blobs[0]!.sha256)
    const unexpected = { reason: 'space.package_invalid', check: 'files:unexpected' }
    expect(await refusal(tamper(source, { files: dir => writeFileSync(join(dir, 'notes.txt'), 'hi') }))).toEqual(unexpected)
    expect(await refusal(tamper(source, { files: dir => writeFileSync(join(dir, 'project.db-wal'), '') }))).toEqual(unexpected)
    expect(await refusal(tamper(source, { files: dir => writeFileSync(join(dir, 'blobs', 'loose'), 'x') }))).toEqual(unexpected)
    expect(await refusal(tamper(source, { files: dir => mkdirSync(join(dir, 'blobs', 'zz')) }))).toEqual(unexpected)
    // A file named like a blob but not listed rides along unreviewed, so it is refused too.
    expect(await refusal(tamper(source, { files: dir => { mkdirSync(join(dir, 'blobs', 'cd'), { recursive: true }); writeFileSync(join(dir, 'blobs', 'cd', 'cd'.repeat(32)), 'x') } }))).toEqual(unexpected)
    // A blob under the wrong prefix directory.
    expect(await refusal(tamper(source, { files: (dir, m) => {
      const wrong = m.blobs[0]!.sha256.startsWith('00') ? '01' : '00'
      mkdirSync(join(dir, 'blobs', wrong), { recursive: true })
      renameSync(firstBlob(dir, m), join(dir, 'blobs', wrong, m.blobs[0]!.sha256))
    } }))).toEqual(unexpected)
    // A directory where the database belongs.
    expect(await refusal(tamper(source, { keepManifestSize: true, files: dir => { rmSync(join(dir, 'project.db')); mkdirSync(join(dir, 'project.db')) } }))).toEqual(unexpected)
  })

  it('refuses links in place of the blob folders and files', async ({ skip }) => {
    await setup()
    const outside = temp('vis-package-outside-')
    const unexpected = { reason: 'space.package_invalid', check: 'files:unexpected' }
    // Directory junctions need no privilege on Windows; elsewhere they are ordinary directory links.
    expect(await refusal(tamper(source, { files: dir => {
      renameSync(join(dir, 'blobs'), join(outside, 'blobs'))
      symlinkSync(join(outside, 'blobs'), join(dir, 'blobs'), 'junction')
    } }))).toEqual(unexpected)
    expect(await refusal(tamper(source, { files: (dir, m) => {
      const prefix = m.blobs[0]!.sha256.slice(0, 2)
      renameSync(join(dir, 'blobs', prefix), join(outside, prefix))
      symlinkSync(join(outside, prefix), join(dir, 'blobs', prefix), 'junction')
    } }))).toEqual(unexpected)
    // File links need a privilege Windows may withhold; the directory cases above already cover a link escape there.
    let linked: string
    try {
      linked = tamper(source, { files: (dir, m) => {
        const file = join(dir, 'blobs', m.blobs[0]!.sha256.slice(0, 2), m.blobs[0]!.sha256)
        const away = join(outside, 'blob-target')
        renameSync(file, away)
        symlinkSync(away, file, 'file')
      } })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return skip()
      throw error
    }
    expect(await refusal(linked)).toEqual(unexpected)
  })

  it('refuses packages over the total size limit', async () => {
    await setup()
    expect(await refusal(tamper(source, { manifest: m => { m.totalSize = PROJECT_PACKAGE_LIMITS.maxTotalBytes + 1 } }))).toEqual({ reason: 'space.package_too_large', check: 'total' })
    expect(await refusal(tamper(source, { manifest: m => { m.blobs[0]!.size = PROJECT_PACKAGE_LIMITS.maxTotalBytes } }))).toEqual({ reason: 'space.package_too_large', check: 'total' })
  })

  it('stops copying a file the moment it grows past its expected size', async () => {
    const dir = temp('vis-package-grow-')
    const source = join(dir, 'big')
    writeFileSync(source, Buffer.alloc(8 * 1024 ** 2, 1))
    const refused = new PackageRefused({ reason: 'space.package_invalid', check: 'blobs:size' })
    const error = await copyBounded(source, join(dir, 'copy'), 1024 ** 2, () => refused).then(() => undefined, (e: unknown) => e)
    expect(error).toBe(refused)
    // The copy never holds more than the limit plus one read chunk.
    expect(statSync(join(dir, 'copy'), { throwIfNoEntry: false })?.size ?? 0).toBeLessThan(2 * 1024 ** 2)
  })
})

describe('package and project folder names (RFC 0054)', () => {
  it.each([
    ['C:escape', 'C-escape'],
    ['D:pwn', 'D-pwn'],
    ['foo:ads', 'foo-ads'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['COM1', '_COM1'],
    ['..', 'project'],
    ['Trailing. . ', 'Trailing'],
    ['  .hidden', 'hidden'],
    ['a/b\\c', 'a-b-c'],
    ['tab\there', 'tab-here'],
    ['Console', 'Console'],
    ['', 'project'],
    ['Harbor at dawn: part "one" <a|b>?*', 'Harbor at dawn- part -one- -a-b---'],
    ['del\x7fete\n', 'del-ete-'],
    ['CON .txt', '_CON .txt'],
    ['com\xB2', '_com\xB2'],
    ['LPT9.', '_LPT9'],
    ['conin$', '_conin$'],
    ['COM0', 'COM0'],
    ['COM10', 'COM10'],
    ['null', 'null'],
    ['. . .', 'project'],
    ['\u7EB8\u9E22\uFF1A\u7B2C\u4E00\u96C6', '\u7EB8\u9E22\uFF1A\u7B2C\u4E00\u96C6'],
  ])('turns %j into %j', (name, expected) => {
    expect(safeDirectoryName(name)).toBe(expected)
  })

  it('keeps long names to one bounded segment', () => {
    const safe = safeDirectoryName(`${'x'.repeat(119)}.  tail`)
    expect(safe.length).toBeLessThanOrEqual(120)
    expect(safe).not.toMatch(/[.\s]$/)
    // A reserved name that appears only once the rest is cut off, and dots that only then come last
    expect(safeDirectoryName(`CON${' '.repeat(120)}tail`)).toBe('_CON')
    expect(safeDirectoryName(`${'x'.repeat(118)}...tail`)).toBe('x'.repeat(118))
    // The cut never leaves half a character
    expect(safeDirectoryName(`${'x'.repeat(119)}\u{1F600}`)).toBe('x'.repeat(119))
  })

  it('keeps names in every script short enough for file systems that count bytes', () => {
    const bytes = (value: string) => Buffer.byteLength(value)
    for (const [label, name, expected] of [
      ['Chinese', '\u6F6E'.repeat(100), '\u6F6E'.repeat(66)],
      ['emoji', '\u{1F600}'.repeat(100), '\u{1F600}'.repeat(50)],
      ['Cyrillic', '\u0416'.repeat(150), '\u0416'.repeat(100)],
      ['mixed', `a${'\u6F6E'.repeat(100)}`, `a${'\u6F6E'.repeat(66)}`],
      ['dots at the cut', `${'\u6F6E'.repeat(65)}. . .${'\u6F6E'.repeat(9)}`, '\u6F6E'.repeat(65)],
    ] as const) {
      const safe = safeDirectoryName(name)
      expect(safe, label).toBe(expected)
      expect(bytes(`${safe} (99).visproject`), label).toBeLessThanOrEqual(255)
    }
    expect(safeDirectoryName('\u6F6E'.repeat(66))).toBe('\u6F6E'.repeat(66))
    expect(safeDirectoryName('x'.repeat(120))).toBe('x'.repeat(120))
  })

  it('writes every export inside the chosen folder whatever the project is called', async () => {
    const f = await fixture()
    try {
      const out = temp('vis-package-out-')
      for (const projectName of ['C:escape', 'D:pwn', 'foo:ads', 'CON', 'NUL.txt', '..', 'Trailing. . ']) {
        const { path } = await exportProjectPackage({ db: f.db, blobPath: hash => f.assets.blobPath(hash), projectName, targetDir: out, includeHistory: false, productVersion: 'test-1' })
        expect(dirname(path), projectName).toBe(out)
      }
      expect(readdirSync(out).sort()).toEqual(['C-escape.visproject', 'D-pwn.visproject', 'Trailing.visproject', '_CON.visproject', '_NUL.txt.visproject', 'foo-ads.visproject', 'project.visproject'].sort())
    } finally { close(f.db) }
  })
})
