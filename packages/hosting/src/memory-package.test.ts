// RFC 0057 in project packages: memory travels as content, its local state stays behind, and level-36 packages
// from before memory existed still import through both the desktop and the hosted paths.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAssetStore } from '@vis/assets'
import { createCanvasService, readNodes } from '@vis/canvas-core'
import type { MemoryEntrySnapshot, ProjectPackageManifest } from '@vis/protocol'
import { eq, latestSpaceMigration, openSpaceDb, openSpaceDbAtMigration, openSqliteFile, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { exportProjectPackage, importProjectPackage, PackageRefused, rebuildPackage } from './index'

const root = mkdtempSync(join(tmpdir(), 'hosting-memory-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let dir: string
beforeEach(() => { dir = mkdtempSync(join(root, 'case-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const at = 1_800_000_000_000

/** A project with one memory entry in two revisions, a gone anchor, a quote source and every local memory table filled. */
async function project() {
  const db = openSpaceDb(join(dir, 'source.db'))
  const assets = createAssetStore({ blobsDir: join(dir, 'source-blobs') })
  const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  const { idMap } = canvas.apply({ kind: 'user' }, { requestId: 'nodes', ops: [
    { op: 'node.create', tempId: 'kept', kind: 'text', content: { text: 'The lantern stays unlit.' } },
    { op: 'node.create', tempId: 'gone', kind: 'text', content: { text: 'Draft' } },
  ] })
  canvas.apply({ kind: 'user' }, { requestId: 'delete', ops: [{ op: 'node.delete', nodeId: idMap.gone! }] })
  const kept = readNodes(db, [idMap.kept!])[0]!.slots[0]!
  db.insert(s.sessions).values({ id: 'session-1', agentKind: 'codex', title: 'Writer', createdAt: at }).run()
  db.insert(s.messages).values({ id: 'message-1', sessionId: 'session-1', text: 'keep the lantern unlit', deliveryState: 'delivered', createdAt: at, authorInput: true }).run()
  const snapshot = (statement: string): MemoryEntrySnapshot => ({
    kind: 'do_not', title: 'Lantern stays unlit', statement, rationale: '', authorQuote: 'keep the lantern unlit', rejectedOptions: [], scopeTags: [],
    status: 'pinned', locked: false, supersededBy: null, anchors: [
      { role: 'subject', optionIndex: null, targetKind: 'slot', targetId: kept.slotId, pinnedRevision: 1, quote: null, frozen: { label: 'Kept · main r1' } },
      { role: 'reference', optionIndex: null, targetKind: 'node', targetId: idMap.gone!, pinnedRevision: null, quote: null, frozen: { label: 'Gone draft' } },
    ],
  })
  db.insert(s.memoryEntries).values({ id: 'mem_1', kind: 'do_not', title: 'Lantern stays unlit', statement: 'Never light it', authorQuote: 'keep the lantern unlit',
    authorQuoteSource: { source: 'message', id: 'message-1' }, status: 'pinned', origin: 'proposal', proposedBy: 'codex', revision: 2, createdAt: at, updatedAt: at }).run()
  for (const [revision, statement] of [[1, 'Do not light it'], [2, 'Never light it']] as const) {
    db.insert(s.operations).values({ id: `op-mem-${revision}`, actorKind: 'user', actorUserId: 'local-person', description: 'Edit memory entry', createdAt: at }).run()
    db.insert(s.memoryRevisions).values({ entryId: 'mem_1', revision, snapshot: snapshot(statement), operationId: `op-mem-${revision}`, actorUserId: 'local-person', createdAt: at }).run()
  }
  for (const [ordinal, anchor] of snapshot('').anchors.entries()) {
    db.insert(s.memoryAnchors).values({ entryId: 'mem_1', ordinal, role: anchor.role, optionIndex: null, targetKind: anchor.targetKind, targetId: anchor.targetId, pinnedRevision: anchor.pinnedRevision, frozen: anchor.frozen }).run()
  }
  db.insert(s.memoryProposals).values({ id: 'memprop_1', requestId: 'r', sessionId: 'session-1', action: 'archive', targetEntryId: 'mem_1', baseRevision: 2, payload: {}, reason: 'Old', fingerprint: 'f', status: 'pending', createdAt: at }).run()
  db.insert(s.memoryTelemetry).values({ subjectKind: 'session', subjectId: 'session-1', metric: 'delivered', count: 1, detail: { digest: 'd', entryIds: ['mem_1'] } }).run()
  db.insert(s.memoryState).values({ id: 1, confirmedAt: at }).run()
  return { db, assets }
}

it.each([false, true])('keeps raw transcripts out of export staging with history %s', async includeHistory => {
  const { db, assets } = await project()
  const targetDir = join(dir, 'destination')
  mkdirSync(targetDir)
  const marker = 'private-transcript-marker'
  try {
    const { assetVersionId } = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('audio')), kind: 'audio', mime: 'audio/wav', origin: 'import' })
    db.insert(s.mediaTranscripts).values({
      id: 'speech', assetVersionId, startMs: 0, endMs: 500, engine: 'local', languageHint: '', truncated: false,
      transcript: { engine: 'local', durationMs: 500, segments: [{ startMs: 0, endMs: 500, text: marker }] },
      schemaVersion: 1, createdAt: at,
    }).run()
    const backup = db.$client.backup.bind(db.$client)
    const staged = () => join(targetDir, readdirSync(targetDir).find(name => name.endsWith('.partial'))!, 'project.db')
    const spy = vi.spyOn(db.$client, 'backup').mockImplementation(async path => {
      const result = await backup(path)
      expect(readFileSync(path).includes(marker)).toBe(true)
      expect(path).not.toBe(staged())
      return result
    })
    const now = vi.fn(() => {
      expect(readFileSync(staged()).includes(marker)).toBe(false)
      return at
    })
    await exportProjectPackage({ db, blobPath: assets.blobPath, targetDir, projectName: 'Film', includeHistory, productVersion: 'test', now })
    expect(spy).toHaveBeenCalledOnce()
    expect(now).toHaveBeenCalledOnce()
  } finally { db.$client.close() }
})

async function exported(includeHistory: boolean) {
  const { db, assets } = await project()
  try {
    return (await exportProjectPackage({ db, blobPath: assets.blobPath, targetDir: dir, projectName: 'Film', includeHistory, productVersion: 'test' })).path
  } finally { db.$client.close() }
}

const all = (db: SpaceDb, sql: string) => db.$client.prepare(sql).all()

it('exports memory as content and leaves proposals, telemetry, confirmation and local provenance behind', async () => {
  const pkg = await exported(false)
  const raw = openSqliteFile(join(pkg, 'project.db'), { readonly: true })
  try {
    expect(raw.prepare('SELECT revision, actor_user_id FROM memory_revisions').all()).toEqual([{ revision: 2, actor_user_id: null }])
    expect(raw.prepare('SELECT author_quote, author_quote_source, stale_reason FROM memory_entries').all()).toEqual([{ author_quote: 'keep the lantern unlit', author_quote_source: null, stale_reason: 'anchor_changed' }])
    expect(raw.prepare('SELECT ordinal, stale_reason FROM memory_anchors ORDER BY ordinal').all()).toEqual([{ ordinal: 0, stale_reason: null }, { ordinal: 1, stale_reason: 'gone' }])
    // The operation kept only by the current memory revision survives the prune; the older one goes with its revision
    expect(raw.prepare("SELECT id FROM operations WHERE id LIKE 'op-mem-%'").all()).toEqual([{ id: 'op-mem-2' }])
    for (const table of ['memory_proposals', 'memory_telemetry', 'memory_state']) expect(raw.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 })
  } finally { raw.close() }

  const target = join(dir, 'imported')
  await importProjectPackage({ packageDir: pkg, targetDir: target })
  const db = openSpaceDb(join(target, 'space.db'))
  try {
    expect(all(db, 'SELECT id, revision FROM memory_entries')).toEqual([{ id: 'mem_1', revision: 2 }])
    // No confirmation travels: the importing author confirms before agents see anything
    expect(all(db, 'SELECT * FROM memory_state')).toEqual([])
    expect(all(db, 'PRAGMA foreign_key_check')).toEqual([])
  } finally { db.$client.close() }
})

it('keeps memory history when asked and rebinds memory revision actors under author attribution', async () => {
  const pkg = await exported(true)
  const out = join(dir, 'hosted.db')
  await rebuildPackage({ inDir: pkg, outDbPath: out, actorPolicy: { kind: 'author', userId: 'author' }, blobs: { mode: 'copy', blobsDir: join(dir, 'hosted-blobs') } })
  const db = openSpaceDb(out)
  try {
    expect(all(db, 'SELECT revision, actor_user_id FROM memory_revisions ORDER BY revision')).toEqual([{ revision: 1, actor_user_id: 'author' }, { revision: 2, actor_user_id: 'author' }])
  } finally { db.$client.close() }
})

it('marks slot pins whose version did not travel in a history-free package', async () => {
  const { db, assets } = await project()
  let pkg: string
  try {
    const slot = all(db, "SELECT target_id AS id FROM memory_anchors WHERE ordinal = 0")[0] as { id: string }
    // The slot moves to revision 2; a new reference pins revision 1, which a history-free export leaves behind
    db.insert(s.operations).values({ id: 'op-slot-2', actorKind: 'user', createdAt: at }).run()
    db.insert(s.slotRevisions).values({ slotId: slot.id, revision: 2, textBody: 'The lantern is lit.', operationId: 'op-slot-2', createdAt: at }).run()
    db.update(s.slots).set({ currentRevision: 2 }).where(eq(s.slots.id, slot.id)).run()
    const reference = { role: 'reference', optionIndex: null, targetKind: 'slot', targetId: slot.id, pinnedRevision: 1, quote: null, frozen: { label: 'Kept · main r1' } } as const
    db.insert(s.memoryAnchors).values({ entryId: 'mem_1', ordinal: 2, ...reference }).run()
    db.$client.prepare("UPDATE memory_revisions SET snapshot = json_insert(snapshot, '$.anchors[#]', json(?)) WHERE revision = 2").run(JSON.stringify(reference))
    pkg = (await exportProjectPackage({ db, blobPath: assets.blobPath, targetDir: dir, projectName: 'Film', includeHistory: false, productVersion: 'test' })).path
  } finally { db.$client.close() }
  const raw = openSqliteFile(join(pkg, 'project.db'), { readonly: true })
  try {
    // The subject pin now trails the slot (changed); the reference's version is gone
    expect(raw.prepare('SELECT ordinal, stale_reason FROM memory_anchors ORDER BY ordinal').all()).toEqual([
      { ordinal: 0, stale_reason: 'changed' }, { ordinal: 1, stale_reason: 'gone' }, { ordinal: 2, stale_reason: 'gone' },
    ])
  } finally { raw.close() }
})

function tampered(source: string, sql: string) {
  const copy = join(dir, `tampered-${Math.random().toString(36).slice(2)}.visproject`)
  cpSync(source, copy, { recursive: true })
  const db = openSqliteFile(join(copy, 'project.db'))
  try { db.pragma('foreign_keys = OFF'); db.exec(sql) } finally { db.close() }
  const manifest = JSON.parse(readFileSync(join(copy, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  manifest.totalSize = statSync(join(copy, 'project.db')).size + manifest.blobs.reduce((sum, blob) => sum + blob.size, 0)
  writeFileSync(join(copy, 'manifest.json'), JSON.stringify(manifest))
  return copy
}

it.each([
  ['a missing current revision', 'DELETE FROM memory_revisions WHERE revision = 2', 'rows:memory_entries.revision'],
  ['a revision past the current one', "UPDATE memory_entries SET revision = 1", 'rows:memory_revisions.revision'],
  ['a snapshot that disagrees with its entry', "UPDATE memory_entries SET statement = 'Light it'", 'rows:memory_revisions.snapshot'],
  ['an anchor the snapshot does not hold', "UPDATE memory_anchors SET target_id = 'other' WHERE ordinal = 0", 'rows:memory_anchors.snapshot'],
  ['an anchor role the snapshot does not hold', "UPDATE memory_anchors SET role = 'reference' WHERE ordinal = 0", 'rows:memory_anchors.snapshot'],
  ['an anchor pin the snapshot does not hold', 'UPDATE memory_anchors SET pinned_revision = 5 WHERE ordinal = 0', 'rows:memory_anchors.snapshot'],
  ['an anchor quote the snapshot does not hold', `UPDATE memory_anchors SET quote = '{"find":"lantern"}' WHERE ordinal = 0`, 'rows:memory_anchors.snapshot'],
  ['a frozen label only the snapshot holds', `UPDATE memory_revisions SET snapshot = json_set(snapshot, '$.anchors[1].frozen.label', 'private draft name') WHERE revision = 2`, 'rows:memory_anchors.snapshot'],
  ['an extra frozen field only the snapshot holds', `UPDATE memory_revisions SET snapshot = json_set(snapshot, '$.anchors[1].frozen.description', 'private') WHERE revision = 2`, 'rows:memory_anchors.snapshot'],
  ['a memory proposal row', "INSERT INTO memory_proposals (id, request_id, session_id, action, payload, reason, fingerprint, status, endorsements, created_at) VALUES ('p', 'r', 's', 'create', '{}', 'x', 'f', 'pending', '[]', 1)", 'local_rows:memory_proposals'],
] as const)('refuses %s', async (_, sql, check) => {
  const pkg = tampered(await exported(true), sql)
  const error = await importProjectPackage({ packageDir: pkg, targetDir: join(dir, 'refused') }).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(PackageRefused)
  expect((error as PackageRefused).problem).toEqual({ reason: 'space.package_invalid', check })
})

/** Before the memory tables (0037), the local speech cache (0041) or timed review notes (0047). */
async function oldPackage(level: number) {
  const reference = await exported(false)
  const manifest = JSON.parse(readFileSync(join(reference, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  const pkg = join(dir, 'old.visproject')
  mkdirSync(pkg)
  const db = openSpaceDbAtMigration(join(pkg, 'project.db'), level)
  try {
    db.$client.prepare("INSERT INTO nodes (id, kind, x, y, w, h, z, created_at) VALUES ('node-old', 'text', 0, 0, 100, 100, 0, 1)").run()
    db.$client.exec('VACUUM')
  } finally { db.$client.close() }
  const old: ProjectPackageManifest = { ...manifest, storageMigration: level, counts: { nodes: 1, assets: 0, versions: 0 }, blobs: [], totalSize: statSync(join(pkg, 'project.db')).size }
  writeFileSync(join(pkg, 'manifest.json'), JSON.stringify(old))
  return pkg
}

it.each([36, 40, 46])('imports a level-%i package on the desktop path and migrates it forward', async level => {
  expect(latestSpaceMigration()).toBeGreaterThan(level)
  const target = join(dir, 'desktop')
  await importProjectPackage({ packageDir: await oldPackage(level), targetDir: target })
  const db = openSpaceDb(join(target, 'space.db'))
  try {
    expect(db.select().from(s.nodes).where(eq(s.nodes.id, 'node-old')).all()).toHaveLength(1)
    expect(all(db, 'SELECT count(*) AS n FROM media_transcripts')).toEqual([{ n: 0 }])
    expect(all(db, 'SELECT count(*) AS n FROM memory_entries')).toEqual([{ n: 0 }])
  } finally { db.$client.close() }
})

it.each([36, 40, 46].flatMap(level => [
  { level, actor: { kind: 'local' as const } },
  { level, actor: { kind: 'author' as const, userId: 'author' } },
]))('rebuilds a level-$level package on the hosted path under $actor.kind attribution', async ({ level, actor }) => {
  const out = join(dir, 'hosted-old.db')
  await rebuildPackage({ inDir: await oldPackage(level), outDbPath: out, actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, 'blobs-old') } })
  const db = openSqliteFile(out, { readonly: true })
  try {
    expect(db.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_entries'").get()).toEqual({ name: 'memory_entries' })
    expect(db.prepare('SELECT count(*) AS n FROM media_transcripts').get()).toEqual({ n: 0 })
  } finally { db.close() }
})

// -- RFC 0057 Phase 2 (level 38): links travel, run bookkeeping and the history index stay on this machine --------

async function projectWithLinksAndRuns() {
  const made = await project()
  const { db } = made
  const snap = db.select().from(s.memoryRevisions).where(eq(s.memoryRevisions.revision, 2)).get()!.snapshot
  db.insert(s.memoryEntries).values({ id: 'mem_2', kind: 'world_rule', title: 'Harbor town', statement: 'The town is a harbor', status: 'active', origin: 'author', revision: 1, createdAt: at, updatedAt: at }).run()
  db.insert(s.operations).values({ id: 'op-mem2-1', actorKind: 'user', description: 'Create memory entry', createdAt: at }).run()
  db.insert(s.memoryRevisions).values({ entryId: 'mem_2', revision: 1, operationId: 'op-mem2-1', createdAt: at,
    snapshot: { ...snap, kind: 'world_rule', title: 'Harbor town', statement: 'The town is a harbor', authorQuote: null, status: 'active', anchors: [] } }).run()
  db.insert(s.memoryLinks).values({ fromId: 'mem_1', toId: 'mem_2', relation: 'depends_on', createdAt: at }).run()
  db.insert(s.memoryRuns).values({ id: 'mrun_1', sessionId: 'session-1', trigger: 'manual', scope: { kind: 'project' }, budget: { maxItems: 200, maxChars: 60000, turnMs: 600000, usedItems: 3, usedChars: 900 }, startedAt: at }).run()
  db.insert(s.memoryRunChanges).values({ runId: 'mrun_1', groupId: 'memprop_1', subjectKind: 'link', subjectId: 'mem_1>mem_2:depends_on', before: null, after: { fromId: 'mem_1', toId: 'mem_2', relation: 'depends_on', createdAt: at } }).run()
  db.update(s.memoryState).set({ sessionId: 'session-1' }).run()
  return made
}

it('exports links as content, empties runs and run changes, and never packages the history index', async () => {
  const { db, assets } = await projectWithLinksAndRuns()
  // A derived index beside the database must not travel
  writeFileSync(join(dir, 'history-index.db'), 'derived')
  let pkg: string
  try {
    pkg = (await exportProjectPackage({ db, blobPath: assets.blobPath, targetDir: dir, projectName: 'Film', includeHistory: false, productVersion: 'test' })).path
  } finally { db.$client.close() }
  expect(readdirSync(pkg, { recursive: true }).map(String).filter(name => name.includes('history-index'))).toEqual([])
  const raw = openSqliteFile(join(pkg, 'project.db'), { readonly: true })
  try {
    expect(raw.prepare('SELECT from_id, to_id, relation FROM memory_links').all()).toEqual([{ from_id: 'mem_1', to_id: 'mem_2', relation: 'depends_on' }])
    for (const table of ['memory_runs', 'memory_run_changes', 'memory_state']) expect(raw.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 })
  } finally { raw.close() }
  const target = join(dir, 'imported-links')
  await importProjectPackage({ packageDir: pkg, targetDir: target })
  const imported = openSpaceDb(join(target, 'space.db'))
  try {
    expect(all(imported, 'SELECT from_id, to_id FROM memory_links')).toEqual([{ from_id: 'mem_1', to_id: 'mem_2' }])
    expect(all(imported, 'PRAGMA foreign_key_check')).toEqual([])
  } finally { imported.$client.close() }
})

it('refuses a package whose link names an entry that did not travel', async () => {
  const { db, assets } = await projectWithLinksAndRuns()
  let pkg: string
  try {
    pkg = (await exportProjectPackage({ db, blobPath: assets.blobPath, targetDir: dir, projectName: 'Film', includeHistory: true, productVersion: 'test' })).path
  } finally { db.$client.close() }
  const broken = tampered(pkg, "INSERT INTO memory_links (from_id, to_id, relation, created_at) VALUES ('mem_1', 'mem_missing', 'refines', 1)")
  const error = await importProjectPackage({ packageDir: broken, targetDir: join(dir, 'refused-link') }).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(PackageRefused)
  expect((error as PackageRefused).problem.reason).toBe('space.package_invalid')
})

/** A package written by a Phase 1 build: storage level 37, memory tables but no links or runs. */
async function level37Package() {
  const reference = await exported(false)
  const manifest = JSON.parse(readFileSync(join(reference, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  const pkg = join(dir, 'phase1.visproject')
  mkdirSync(pkg)
  const db = openSpaceDbAtMigration(join(pkg, 'project.db'), 37)
  try {
    const snapshot = JSON.stringify({ kind: 'world_rule', title: 'Harbor town', statement: 'The town is a harbor', rationale: '', authorQuote: null, rejectedOptions: [], scopeTags: [], status: 'active', locked: false, supersededBy: null, anchors: [] })
    db.$client.exec(`INSERT INTO nodes (id, kind, x, y, w, h, z, created_at) VALUES ('node-old', 'text', 0, 0, 100, 100, 0, 1);
      INSERT INTO operations (id, actor_kind, description, created_at) VALUES ('op-mem-old', 'user', 'Create memory entry', 1);
      INSERT INTO memory_entries (id, kind, title, statement, status, origin, revision, created_at, updated_at) VALUES ('mem_old', 'world_rule', 'Harbor town', 'The town is a harbor', 'active', 'author', 1, 1, 1);`)
    db.$client.prepare("INSERT INTO memory_revisions (entry_id, revision, snapshot, operation_id, created_at) VALUES ('mem_old', 1, ?, 'op-mem-old', 1)").run(snapshot)
    db.$client.exec('VACUUM')
  } finally { db.$client.close() }
  const old: ProjectPackageManifest = { ...manifest, storageMigration: 37, counts: { nodes: 1, assets: 0, versions: 0 }, blobs: [], totalSize: statSync(join(pkg, 'project.db')).size }
  writeFileSync(join(pkg, 'manifest.json'), JSON.stringify(old))
  return pkg
}

it('imports a level-37 package with memory but no links on the desktop path and migrates it forward', async () => {
  const target = join(dir, 'desktop-37')
  await importProjectPackage({ packageDir: await level37Package(), targetDir: target })
  const db = openSpaceDb(join(target, 'space.db'))
  try {
    expect(all(db, 'SELECT id FROM memory_entries')).toEqual([{ id: 'mem_old' }])
    expect(all(db, 'SELECT count(*) AS n FROM memory_links')).toEqual([{ n: 0 }])
    expect(all(db, 'SELECT count(*) AS n FROM memory_runs')).toEqual([{ n: 0 }])
    expect(all(db, 'PRAGMA foreign_key_check')).toEqual([])
  } finally { db.$client.close() }
})

it.each([{ kind: 'local' as const }, { kind: 'author' as const, userId: 'author' }])('rebuilds a level-37 package on the hosted path under $kind attribution', async actor => {
  const out = join(dir, 'hosted-37.db')
  await rebuildPackage({ inDir: await level37Package(), outDbPath: out, actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, 'blobs-37') } })
  const db = openSqliteFile(out, { readonly: true })
  try {
    expect(db.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_links'").get()).toEqual({ name: 'memory_links' })
    expect(db.prepare('SELECT id FROM memory_entries').all()).toEqual([{ id: 'mem_old' }])
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
  } finally { db.close() }
})

// -- RFC 0057 Phase 3 (level 39): series memory pins are local, Working habits never travel ----------------------

it('exports a series copy as plain memory with its series pins nulled, and imports it unlinked', async () => {
  const { db, assets } = await project()
  let pkg: string
  try {
    db.update(s.memoryEntries).set({ seriesMemoryId: 'seriesMemory_1', seriesRevision: 3, seriesBaseRevision: 2 }).where(eq(s.memoryEntries.id, 'mem_1')).run()
    pkg = (await exportProjectPackage({ db, blobPath: assets.blobPath, targetDir: dir, projectName: 'Film', includeHistory: false, productVersion: 'test' })).path
    // Export works on a copy: the project keeps its pins
    expect(all(db, 'SELECT series_memory_id FROM memory_entries')).toEqual([{ series_memory_id: 'seriesMemory_1' }])
  } finally { db.$client.close() }
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  expect(manifest.storageMigration).toBe(latestSpaceMigration())
  const raw = openSqliteFile(join(pkg, 'project.db'), { readonly: true })
  try {
    expect(raw.prepare('SELECT statement, series_memory_id, series_revision, series_base_revision FROM memory_entries').all())
      .toEqual([{ statement: 'Never light it', series_memory_id: null, series_revision: null, series_base_revision: null }])
    // Working habits live in app.db and have no table in a project
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'working_habit%'").all()).toEqual([])
  } finally { raw.close() }

  // A package that still names series pins imports them as null, on both paths
  const pinned = tampered(pkg, "UPDATE memory_entries SET series_memory_id = 'seriesMemory_elsewhere', series_revision = 9, series_base_revision = 1")
  const target = join(dir, 'imported-series')
  await importProjectPackage({ packageDir: pinned, targetDir: target })
  const imported = openSpaceDb(join(target, 'space.db'))
  try {
    expect(all(imported, 'SELECT id, series_memory_id, series_revision, series_base_revision FROM memory_entries'))
      .toEqual([{ id: 'mem_1', series_memory_id: null, series_revision: null, series_base_revision: null }])
    expect(all(imported, 'PRAGMA foreign_key_check')).toEqual([])
  } finally { imported.$client.close() }
  const out = join(dir, 'hosted-series.db')
  await rebuildPackage({ inDir: pinned, outDbPath: out, actorPolicy: { kind: 'author', userId: 'author' }, blobs: { mode: 'copy', blobsDir: join(dir, 'blobs-series') } })
  const hosted = openSqliteFile(out, { readonly: true })
  try {
    expect(hosted.prepare('SELECT series_memory_id, series_revision, series_base_revision FROM memory_entries').all())
      .toEqual([{ series_memory_id: null, series_revision: null, series_base_revision: null }])
  } finally { hosted.close() }
})

/** A package written by a Phase 2 build: storage level 38, links and runs but no series memory columns. */
async function level38Package() {
  const reference = await exported(false)
  const manifest = JSON.parse(readFileSync(join(reference, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  const pkg = join(dir, 'phase2.visproject')
  mkdirSync(pkg)
  const db = openSpaceDbAtMigration(join(pkg, 'project.db'), 38)
  try {
    const snapshot = (title: string) => JSON.stringify({ kind: 'world_rule', title, statement: title, rationale: '', authorQuote: null, rejectedOptions: [], scopeTags: [], status: 'active', locked: false, supersededBy: null, anchors: [] })
    db.$client.exec(`INSERT INTO nodes (id, kind, x, y, w, h, z, created_at) VALUES ('node-old', 'text', 0, 0, 100, 100, 0, 1);
      INSERT INTO operations (id, actor_kind, description, created_at) VALUES ('op-a', 'user', 'Create memory entry', 1), ('op-b', 'user', 'Create memory entry', 1);
      INSERT INTO memory_entries (id, kind, title, statement, status, origin, revision, created_at, updated_at) VALUES
        ('mem_a', 'world_rule', 'Harbor', 'Harbor', 'active', 'author', 1, 1, 1), ('mem_b', 'world_rule', 'Tide', 'Tide', 'active', 'author', 1, 1, 1);
      INSERT INTO memory_links (from_id, to_id, relation, created_at) VALUES ('mem_a', 'mem_b', 'depends_on', 1);`)
    for (const [id, op, title] of [['mem_a', 'op-a', 'Harbor'], ['mem_b', 'op-b', 'Tide']] as const) {
      db.$client.prepare('INSERT INTO memory_revisions (entry_id, revision, snapshot, operation_id, created_at) VALUES (?, 1, ?, ?, 1)').run(id, snapshot(title), op)
    }
    db.$client.exec('VACUUM')
  } finally { db.$client.close() }
  const old: ProjectPackageManifest = { ...manifest, storageMigration: 38, counts: { nodes: 1, assets: 0, versions: 0 }, blobs: [], totalSize: statSync(join(pkg, 'project.db')).size }
  writeFileSync(join(pkg, 'manifest.json'), JSON.stringify(old))
  return pkg
}

it('imports a level-38 package with links on the desktop path and migrates it to unpinned series columns', async () => {
  const target = join(dir, 'desktop-38')
  await importProjectPackage({ packageDir: await level38Package(), targetDir: target })
  const db = openSpaceDb(join(target, 'space.db'))
  try {
    expect(all(db, 'SELECT id, series_memory_id, series_revision, series_base_revision FROM memory_entries ORDER BY id')).toEqual([
      { id: 'mem_a', series_memory_id: null, series_revision: null, series_base_revision: null },
      { id: 'mem_b', series_memory_id: null, series_revision: null, series_base_revision: null },
    ])
    expect(all(db, 'SELECT from_id, to_id FROM memory_links')).toEqual([{ from_id: 'mem_a', to_id: 'mem_b' }])
    expect(all(db, 'PRAGMA foreign_key_check')).toEqual([])
  } finally { db.$client.close() }
})

it.each([{ kind: 'local' as const }, { kind: 'author' as const, userId: 'author' }])('rebuilds a level-38 package on the hosted path under $kind attribution', async actor => {
  const out = join(dir, 'hosted-38.db')
  await rebuildPackage({ inDir: await level38Package(), outDbPath: out, actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, 'blobs-38') } })
  const db = openSqliteFile(out, { readonly: true })
  try {
    expect(db.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
    expect(db.prepare('SELECT id, series_memory_id FROM memory_entries ORDER BY id').all()).toEqual([{ id: 'mem_a', series_memory_id: null }, { id: 'mem_b', series_memory_id: null }])
    expect(db.prepare('SELECT count(*) AS n FROM memory_links').get()).toEqual({ n: 1 })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
  } finally { db.close() }
})
