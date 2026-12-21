import { chmodSync, cpSync, createWriteStream, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAssetStore } from '@vis/assets'
import { createCanvasService } from '@vis/canvas-core'
import { openSpaceDb, openSqliteFile } from '@vis/storage'
import { PROJECT_PACKAGE_LIMITS, type ProjectPackageManifest } from '@vis/protocol'
import { buildPackage, copyBounded, exportProjectPackage, importProjectPackage, inspectProject, PackageRefused, rebuildPackage, SUPPORTED_STORAGE_MIGRATION, validateRebuiltProject, type ActorPolicy } from './index'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream), mkdirSync: vi.fn(fs.mkdirSync), mkdtempSync: vi.fn(fs.mkdtempSync) }
})
const fs = await vi.importActual<typeof import('node:fs')>('node:fs')

const root = mkdtempSync(join(tmpdir(), 'hosting-packages-'))
const source = join(root, 'source.db')
let base: string
let manifest: ProjectPackageManifest
let dir: string
let pkg: string
const policies: ActorPolicy[] = [{ kind: 'local' }, { kind: 'author', userId: 'author' }]
const blobFile = () => join(pkg, 'blobs', manifest.blobs[0]!.sha256.slice(0, 2), manifest.blobs[0]!.sha256)
function changeDb(path: string, sql: string) {
  const db = openSqliteFile(path)
  try { db.pragma('foreign_keys = OFF'); db.exec(sql) } finally { db.close() }
}
beforeAll(async () => {
  const db = openSpaceDb(source)
  try {
    const assets = createAssetStore({ blobsDir: join(root, 'source-blobs') })
    const { assetVersionId } = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('image')), kind: 'image', mime: 'image/png', origin: 'import' })
    createCanvasService({ db, role: { spaceKind: 'project' } }).apply({ kind: 'user', userId: 'original' }, { requestId: 'one', ops: [{ op: 'node.create', tempId: 'test', kind: 'image', content: { assetVersionId } }] })
    const result = await exportProjectPackage({ db, blobPath: assets.blobPath, targetDir: root, projectName: 'Film', includeHistory: true, productVersion: 'test' })
    base = result.path
    manifest = result.manifest
  } finally { db.$client.close() }
})
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  dir = mkdtempSync(join(root, 'case-'))
  pkg = join(dir, 'input')
  cpSync(base, pkg, { recursive: true })
})
afterEach(() => {
  vi.resetAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe.each(policies)('package rebuild under $kind attribution', actor => {
  const rebuild = () => rebuildPackage({ inDir: pkg, outDbPath: join(dir, 'space.db'), actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, 'output-blobs') } })
  const dbCases = [
    ['schema', 'CREATE TABLE extra (x)'],
    ['migrations', "UPDATE __drizzle_migrations SET hash = 'different' WHERE rowid = (SELECT min(rowid) FROM __drizzle_migrations)"],
    ['local_rows', "INSERT INTO idempotency_keys(request_id,method,fingerprint,created_at) VALUES ('req','method','digest',1)"],
    ['rows', 'UPDATE nodes SET deleted_at = 1'],
    ['references', "UPDATE asset_versions SET asset_id = 'absent'"],
    // RFC 0059 1B: source provenance is all three columns or none, and only on a text node with a text main slot
    ['partial source provenance', "UPDATE nodes SET source_work_id = 'space_work'"],
    ['source provenance on a non-text node', "UPDATE nodes SET source_work_id = 'space_work', source_chapter_id = 'node_chapter', source_revision = 1"],
  ] as const
  it.each(dbCases)('checks %s on both input and rebuilt databases', async (_, sql) => {
    await rebuild()
    const dbPath = join(dir, 'space.db')
    changeDb(dbPath, sql)
    expect(() => validateRebuiltProject(dbPath, { expectedBlobs: manifest.blobs, actor })).toThrow(PackageRefused)
    rmSync(dbPath)
    changeDb(join(pkg, 'project.db'), sql)
    await expect(rebuild()).rejects.toThrow(PackageRefused)
    expect(existsSync(dbPath)).toBe(false)
  })
  it('refuses a source copy whose text slot has no revision, which G5 would leave empty forever (RFC 0059 1B)', async () => {
    await rebuild()
    const dbPath = join(dir, 'space.db')
    const empty = (provenance: string) => "INSERT INTO nodes (id, kind, x, y, w, h, z, created_at" + (provenance ? ', source_work_id, source_chapter_id, source_revision' : '') + ") VALUES ('node_empty', 'text', 0, 0, 10, 10, 1, 1" + provenance + "); INSERT INTO slots (id, node_id, slot_key, content_type, current_revision) VALUES ('slot_empty', 'node_empty', 'main', 'text', 0)"
    const opts = { expectedBlobs: manifest.blobs, actor }
    // The same empty text node without provenance is an ordinary, valid row
    changeDb(dbPath, empty(''))
    expect(validateRebuiltProject(dbPath, opts).ok).toBe(true)
    changeDb(dbPath, "UPDATE nodes SET source_work_id = 'space_work', source_chapter_id = 'node_chapter', source_revision = 1 WHERE id = 'node_empty'")
    expect(() => validateRebuiltProject(dbPath, opts)).toThrow('nodes.source')
  })
  it.each(['missing db', 'missing blob', 'hash', 'traversal', 'manifest list', 'sidecar', 'link'])('refuses %s', async problem => {
    if (problem === 'missing db') rmSync(join(pkg, 'project.db'))
    if (problem === 'missing blob') rmSync(blobFile())
    if (problem === 'hash') writeFileSync(blobFile(), 'other')
    if (problem === 'traversal') writeFileSync(join(pkg, 'manifest.json'), JSON.stringify({ ...manifest, blobs: [{ sha256: '../outside', size: 5 }] }))
    if (problem === 'manifest list') writeFileSync(join(pkg, 'manifest.json'), JSON.stringify({ ...manifest, blobs: [] }))
    if (problem === 'sidecar') writeFileSync(join(pkg, 'project.db-wal'), '')
    if (problem === 'link') { mkdirSync(join(dir, 'outside')); symlinkSync(join(dir, 'outside'), join(pkg, 'link'), 'junction') }
    await expect(rebuild()).rejects.toThrow(PackageRefused)
    expect(existsSync(join(dir, 'space.db'))).toBe(false)
  })
  it('validates the adopted file against the exact manifest, enforces attribution and reads MIME from the database', async () => {
    const dbPath = join(dir, 'space.db')
    expect(() => validateRebuiltProject(dbPath, { expectedBlobs: [], actor })).toThrow(PackageRefused)
    await rebuild()
    expect(validateRebuiltProject(dbPath, { expectedBlobs: manifest.blobs, actor })).toEqual({ ok: true, blobs: [{ ...manifest.blobs[0], kind: 'image', mime: 'image/png' }] })
    for (const expectedBlobs of [[], [...manifest.blobs, ...manifest.blobs], [{ ...manifest.blobs[0]!, size: 99 }], [{ sha256: '../outside', size: 5 }]]) {
      expect(() => validateRebuiltProject(dbPath, { expectedBlobs, actor })).toThrow(PackageRefused)
    }
    expect(inspectProject(dbPath)).toMatchObject({ storageMigration: SUPPORTED_STORAGE_MIGRATION, actorUserIds: actor.kind === 'author' ? ['author'] : [] })
    changeDb(dbPath, "UPDATE operations SET actor_user_id = 'other'")
    expect(() => validateRebuiltProject(dbPath, { expectedBlobs: manifest.blobs, actor })).toThrow(PackageRefused)
  })
  it('requires fresh sequence state for adoption and accepts ordinary package hardlinks', async () => {
    for (const path of [join(pkg, 'manifest.json'), join(pkg, 'project.db'), blobFile()]) {
      linkSync(path, join(dir, 'linked-' + basename(path)))
    }
    await rebuild()
    const file = join(dir, 'space.db')
    for (const table of ['events', 'undo_entries']) {
      changeDb(file, "INSERT INTO sqlite_sequence(name, seq) VALUES ('" + table + "', 9223372036854775807)")
      expect(() => validateRebuiltProject(file, { expectedBlobs: manifest.blobs, actor })).toThrow('sqlite_sequence')
      changeDb(file, "DELETE FROM sqlite_sequence WHERE name = '" + table + "'")
    }
    expect(validateRebuiltProject(file, { expectedBlobs: manifest.blobs, actor }).ok).toBe(true)
  })
  it('refuses a rebuilt database link, an unexpected sidecar and a corrupt header', async () => {
    const dbPath = join(dir, 'space.db')
    await rebuild()
    const link = join(dir, 'linked.db')
    if (process.platform === 'win32') symlinkSync(pkg, link, 'junction')
    else symlinkSync(dbPath, link, 'file')
    const opts = { expectedBlobs: manifest.blobs, actor }
    expect(() => validateRebuiltProject(link, opts)).toThrow(PackageRefused)
    writeFileSync(dbPath + '-wal', '')
    expect(() => validateRebuiltProject(dbPath, opts)).toThrow(PackageRefused)
    rmSync(dbPath + '-wal')
    writeFileSync(dbPath, 'invalid database header')
    expect(() => validateRebuiltProject(dbPath, opts)).toThrow(PackageRefused)
  })
  it('builds a manifest and database without copying blobs and consults the external inventory', async () => {
    const outDir = join(dir, 'thin')
    await buildPackage({ dbPath: source, outDir, actorPolicy: 'clear', copyBlobs: false, includeHistory: false })
    expect(existsSync(join(outDir, 'blobs'))).toBe(false)
    const input = { inDir: outDir, outDbPath: join(dir, 'thin.db'), actorPolicy: actor }
    await expect(rebuildPackage({ ...input, blobs: { mode: 'external', present: () => false } })).rejects.toThrow(PackageRefused)
    expect(readdirSync(dir).some(name => name.startsWith('.rebuild-'))).toBe(false)
    await rebuildPackage({ ...input, blobs: { mode: 'external', present: (sha, size) => sha === manifest.blobs[0]!.sha256 && size === 5 } })
    expect(readFileSync(input.outDbPath).length).toBeGreaterThan(0)
  })
})

it('claims group-accessible external rebuild staging exclusively and removes only its own directory', async () => {
  rmSync(join(pkg, 'blobs'), { recursive: true })
  const outDir = join(dir, 'out')
  const stagingPrefix = join(outDir, '.rebuild-')
  const outDbPath = join(outDir, 'space.db')
  mkdirSync(outDir)
  const posix = process.platform !== 'win32'
  if (posix) {
    chmodSync(outDir, 0o2770)
    chmodSync(join(pkg, 'project.db'), 0o600)
  }

  vi.clearAllMocks()
  const mkdir = vi.mocked(mkdirSync)
  mkdir.mockImplementationOnce((candidate, options) => {
    fs.mkdirSync(candidate)
    return fs.mkdirSync(candidate, options)
  })
  const previousUmask = posix ? process.umask(0o007) : undefined
  try {
    await rebuildPackage({
      inDir: pkg, outDbPath, actorPolicy: { kind: 'local' },
      blobs: { mode: 'external', present: () => {
        const [collision, scratch] = mkdir.mock.calls.slice(0, 2).map(([candidate]) => String(candidate))
        expect(collision).not.toBe(scratch)
        for (const candidate of [collision, scratch]) {
          expect(candidate?.startsWith(stagingPrefix)).toBe(true)
          expect(mkdirSync).toHaveBeenCalledWith(candidate, { mode: 0o770 })
        }
        const project = join(scratch!, 'project')
        const input = join(project, '.package')
        const copy = join(input, 'project.db')
        const options = vi.mocked(createWriteStream).mock.calls.find(([file]) => file === copy)?.[1]
        expect(options).toMatchObject({ flags: 'wx' })
        const mode = typeof options === 'object' ? options.mode : undefined
        expect((mode ?? 0o666) & ~0o007).toBe(0o660)
        if (posix) {
          expect([scratch!, project, input].map(path => statSync(path).mode & 0o777)).toEqual([0o770, 0o770, 0o770])
          expect(statSync(copy).mode & 0o777).toBe(0o660)
        }
        return true
      } },
    })
  } finally {
    if (previousUmask !== undefined) process.umask(previousUmask)
  }
  expect(mkdtempSync).not.toHaveBeenCalledWith(stagingPrefix)
  expect(readdirSync(outDir).sort()).toEqual([basename(String(mkdir.mock.calls[0]![0])), 'space.db'])
})

it('keeps copy-mode rebuild staging private and removes it after publishing', async () => {
  const stagingPrefix = join(dir, '.rebuild-')
  vi.mocked(mkdtempSync).mockImplementationOnce(prefix => {
    const path = fs.mkdtempSync(prefix)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o700)
    return path
  })
  await rebuildPackage({ inDir: pkg, outDbPath: join(dir, 'space.db'), actorPolicy: { kind: 'local' },
    blobs: { mode: 'copy', blobsDir: join(dir, 'output-blobs') } })
  expect(mkdtempSync).toHaveBeenCalledWith(stagingPrefix)
  expect(readdirSync(dir).some(name => name.startsWith('.rebuild-'))).toBe(false)
})

it('validates a long revision history one row at a time and checks the final revision', async () => {
  const file = join(dir, 'space.db')
  const actor = { kind: 'local' } as const
  await rebuildPackage({ inDir: pkg, outDbPath: file, actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, 'blobs') } })
  // The payloads total 128 MiB. SQLite generates them on disk, outside the validator's JS heap.
  changeDb(file, `UPDATE slots SET content_type = 'text', current_revision = 256;
    UPDATE slot_revisions SET text_body = printf('%.*c', 524288, 'x'), asset_version_id = NULL;
    WITH RECURSIVE nums(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM nums WHERE i < 256)
    INSERT INTO slot_revisions(slot_id, revision, text_body, operation_id, created_at)
    SELECT slot_id, i, text_body, operation_id, created_at FROM slot_revisions, nums WHERE revision = 1`)
  const options = { expectedBlobs: manifest.blobs, actor }
  expect(validateRebuiltProject(file, options).ok).toBe(true)
  changeDb(file, 'UPDATE slots SET current_revision = 255')
  expect(() => validateRebuiltProject(file, options)).toThrow('slots.current_revision')
}, 30_000)

it('copies only from its checked handle when a package pathname is replaced', async () => {
  const path = join(dir, 'input-file')
  const output = join(dir, 'copied')
  writeFileSync(path, 'accepted bytes')
  const copying = copyBounded(path, output, 64, () => new PackageRefused({ reason: 'space.package_too_large', check: 'bytes' }), dir)
  renameSync(path, path + '.old')
  writeFileSync(path, 'different bytes')
  await copying
  expect(readFileSync(output, 'utf8')).toBe('accepted bytes')
  truncateSync(join(pkg, 'manifest.json'), 8 * 1024 ** 2 + 1)
  await expect(rebuildPackage({ inDir: pkg, outDbPath: join(dir, 'space.db'), actorPolicy: { kind: 'local' },
    blobs: { mode: 'external', present: () => true } })).rejects.toThrow('manifest')
})

it('checks the combined SQLite byte length before decoding a wide row', async () => {
  const file = join(dir, 'space.db')
  const actor = { kind: 'local' } as const
  await rebuildPackage({ inDir: pkg, outDbPath: file, actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, 'blobs') } })
  const half = Math.ceil(PROJECT_PACKAGE_LIMITS.maxRowBytes / 2)
  changeDb(file, 'UPDATE assets SET display_name = zeroblob(' + half + '), category = zeroblob(' + half + ')')
  expect(() => validateRebuiltProject(file, { expectedBlobs: manifest.blobs, actor })).toThrow('rows:row_size')
}, 30_000)

it('round-trips a 66 MiB UTF-8 text revision through Desktop package export and import', async () => {
  const units = 22 * 1024 ** 2
  const db = openSpaceDb(join(dir, 'source.db'))
  let archive: string
  try {
    createCanvasService({ db, role: { spaceKind: 'project' } }).apply({ kind: 'user' }, { requestId: 'create-text', ops: [
      { op: 'node.create', tempId: 'wide', kind: 'text', content: { text: 'draft' } },
    ] })
    db.$client.prepare('UPDATE slot_revisions SET text_body = ?').run(String.fromCharCode(0x754c).repeat(units))
    const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
    archive = (await exportProjectPackage({ db, blobPath: assets.blobPath, projectName: 'Text', targetDir: dir, includeHistory: true, productVersion: 'test' })).path
  } finally { db.$client.close() }
  const targetDir = join(dir, 'imported')
  await importProjectPackage({ packageDir: archive, targetDir })
  const imported = openSqliteFile(join(targetDir, 'space.db'))
  try {
    expect(imported.prepare('SELECT length(text_body) AS units, octet_length(text_body) AS bytes, trim(text_body, char(0x754c)) AS other FROM slot_revisions').get())
      .toEqual({ units, bytes: 3 * units, other: '' })
  } finally { imported.close() }
}, 30_000)

it('bounds distinct descriptors for a single hash with many version MIME values', async () => {
  const file = join(dir, 'space.db')
  const actor = { kind: 'local' } as const
  await rebuildPackage({ inDir: pkg, outDbPath: file, actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, 'blobs') } })
  changeDb(file, `WITH RECURSIVE nums(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM nums WHERE i < ${PROJECT_PACKAGE_LIMITS.maxBlobMetadataTuples})
    INSERT INTO asset_versions(id, asset_id, version, blob_hash, mime, created_at)
    SELECT 'version-' || i, v.asset_id, i + 1, v.blob_hash, 'image/subtype' || i, 1 FROM nums JOIN asset_versions v ON v.version = 1`)
  expect(() => validateRebuiltProject(file, { expectedBlobs: manifest.blobs, actor })).toThrow('blobs:metadata_count')
}, 30_000)

it('strips MCP agent lanes and delegate identity from a package and rebuilds without a storage change (N28)', async () => {
  const db = openSpaceDb(join(dir, 'delegate.db'))
  let archive: string
  try {
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
    const delegate = { userId: 'owner', grantId: `mg_${'a'.repeat(26)}` }
    const { slotRevisions } = canvas.applyDelegate(delegate, { requestId: 'mcp-one', ops: [{ op: 'node.create', tempId: 'tmp-a', kind: 'text', x: 0, y: 0, content: { text: 'agent draft' } }] })
    canvas.applyDelegate(delegate, { requestId: 'mcp-two', ops: [{ op: 'slot.setText', slotId: Object.keys(slotRevisions)[0]!, body: 'agent rewrite', expectedRevision: 1 }] })
    canvas.apply({ kind: 'user', userId: 'owner' }, { requestId: 'human', ops: [{ op: 'node.create', tempId: 'h', kind: 'text', x: 2000, y: 0, content: { text: 'mine' } }] })
    expect(db.$client.prepare("SELECT count(*) FROM undo_entries WHERE actor_user_id LIKE 'mcp:%'").pluck().get()).toBe(2)
    archive = (await exportProjectPackage({ db, blobPath: () => join(dir, 'none'), projectName: 'Delegate', targetDir: dir, includeHistory: true, productVersion: 'test' })).path
  } finally { db.$client.close() }
  const packaged = openSqliteFile(join(archive, 'project.db'))
  try {
    expect(packaged.prepare('SELECT count(*) FROM undo_entries').pluck().get()).toBe(0)
    expect(packaged.prepare('SELECT actor_kind, actor_session_id, actor_user_id FROM operations ORDER BY actor_kind').all())
      .toEqual([{ actor_kind: 'agent', actor_session_id: null, actor_user_id: null }, { actor_kind: 'agent', actor_session_id: null, actor_user_id: null }, { actor_kind: 'user', actor_session_id: null, actor_user_id: null }])
    expect(packaged.prepare('SELECT count(*) FROM slot_revisions WHERE actor_user_id IS NOT NULL').pluck().get()).toBe(0)
    expect(packaged.prepare('SELECT count(*) - 1 FROM __drizzle_migrations').pluck().get()).toBe(SUPPORTED_STORAGE_MIGRATION)
  } finally { packaged.close() }
  const manifestFile = JSON.parse(readFileSync(join(archive, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  for (const actor of policies) {
    const file = join(dir, `rebuilt-${actor.kind}.db`)
    await rebuildPackage({ inDir: archive, outDbPath: file, actorPolicy: actor, blobs: { mode: 'copy', blobsDir: join(dir, `blobs-${actor.kind}`) } })
    expect(validateRebuiltProject(file, { expectedBlobs: manifestFile.blobs, actor }).ok).toBe(true)
    // The agent's writes keep their writer kind but carry no person and no lane, so no grant can claim them after import
    const rebuilt = openSqliteFile(file)
    try {
      expect(rebuilt.prepare("SELECT count(*) FROM operations WHERE actor_kind = 'agent' AND actor_user_id IS NULL").pluck().get()).toBe(2)
      expect(rebuilt.prepare('SELECT count(*) FROM undo_entries').pluck().get()).toBe(0)
    } finally { rebuilt.close() }
  }
}, 30_000)
