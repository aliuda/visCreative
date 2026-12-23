// RFC 0058 2.2 in project packages: shot labels travel as content with their owner, the analysis cache stays behind,
// and packages from before migration 45 still import.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
import { createAssetStore } from '@vis/assets'
import type { ProjectPackageManifest } from '@vis/protocol'
import { openSpaceDb, openSpaceDbAtMigration, openSqliteFile, spaceSchema as s } from '@vis/storage'
import { exportProjectPackage, importProjectPackage } from './index'

const root = mkdtempSync(join(tmpdir(), 'hosting-shot-labels-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let dir: string
beforeEach(() => { dir = mkdtempSync(join(root, 'case-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const at = 1_800_000_000_000

async function exported(includeHistory = true) {
  const db = openSpaceDb(join(dir, 'source.db'))
  const assets = createAssetStore({ blobsDir: join(dir, 'source-blobs') })
  const { assetVersionId } = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('video')), kind: 'video', mime: 'video/mp4', origin: 'import' })
  const still = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('still')), kind: 'image', mime: 'image/png', origin: 'import' }).assetVersionId
  db.insert(s.sessions).values({ id: 'session-local', agentKind: 'codex', title: 'Logger', createdAt: at }).run()
  const label = { assetVersionId, revision: 1, createdAt: at, updatedAt: at }
  db.insert(s.mediaShotLabels).values([
    { ...label, id: 'by-agent', startMs: 0, endMs: 1000, text: 'Gulls over the pier', editedBy: 'agent', sessionId: 'session-local' },
    { ...label, id: 'by-user', startMs: 1000, endMs: 2000, text: 'Keep this look', editedBy: 'user', revision: 3 },
  ]).run()
  db.insert(s.mediaShotAnalyses).values({ assetVersionId, schemaVersion: 1, createdAt: at, analysis: { durationMs: 2000, shots: [], unavailable: ['blur'], truncated: false } }).run()
  mkdirSync(join(dir, 'out'))
  const { path } = await exportProjectPackage({ db, blobPath: hash => assets.blobPath(hash), projectName: 'Pier', targetDir: join(dir, 'out'), includeHistory, productVersion: 'test' })
  db.$client.close()
  return { path, assetVersionId, still }
}

/** Change the packaged database and keep the manifest consistent, as a hostile package would */
function tamper(path: string, sql: string) {
  const file = join(path, 'project.db')
  const before = statSync(file).size
  const db = openSqliteFile(file)
  db.pragma('foreign_keys = OFF')
  db.exec(sql)
  db.close()
  const manifest = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  writeFileSync(join(path, 'manifest.json'), JSON.stringify({ ...manifest, totalSize: manifest.totalSize - before + statSync(file).size }))
}

it.each([true, false])('moves labels with their owner and leaves local state behind, with history %s', async includeHistory => {
  const { path, assetVersionId } = await exported(includeHistory)
  expect(readFileSync(join(path, 'project.db')).includes('session-local')).toBe(false)
  await importProjectPackage({ packageDir: path, targetDir: join(dir, 'imported') })
  const db = openSpaceDb(join(dir, 'imported', 'space.db'))
  try {
    expect(db.select().from(s.mediaShotLabels).all().map(({ id, text, editedBy, sessionId, revision, assetVersionId: version }) => ({ id, text, editedBy, sessionId, revision, version }))).toEqual([
      { id: 'by-agent', text: 'Gulls over the pier', editedBy: 'agent', sessionId: null, revision: 1, version: assetVersionId },
      { id: 'by-user', text: 'Keep this look', editedBy: 'user', sessionId: null, revision: 3, version: assetVersionId },
    ])
    expect(db.select().from(s.mediaShotAnalyses).all()).toEqual([])
  } finally { db.$client.close() }
})

it.each([
  ['a range that ends before it starts', () => 'UPDATE media_shot_labels SET start_ms = 5000'],
  ['a label on a still', (still: string) => `UPDATE media_shot_labels SET asset_version_id = '${still}'`],
  ['an unknown owner', () => `UPDATE media_shot_labels SET edited_by = 'system'`],
  ['an oversized text', () => `UPDATE media_shot_labels SET text = printf('%.*c', 501, 'x')`],
])('refuses %s', async (_name, sql) => {
  const { path, still } = await exported()
  tamper(path, sql(still))
  await expect(importProjectPackage({ packageDir: path, targetDir: join(dir, 'imported') })).rejects.toMatchObject({ problem: { reason: 'space.package_invalid', check: expect.stringContaining('media_shot_labels') } })
})

it('migrates a level 44 database forward without touching its rows', () => {
  const file = join(dir, 'old.db')
  const old = openSpaceDbAtMigration(file, 44)
  old.$client.prepare("INSERT INTO sessions (id, agent_kind, title, created_at) VALUES ('kept', 'codex', 'Kept', 1)").run()
  old.$client.close()
  const db = openSpaceDb(file)
  try {
    expect(db.$client.prepare("SELECT title FROM sessions WHERE id = 'kept'").get()).toEqual({ title: 'Kept' })
    expect(db.select().from(s.mediaShotLabels).all()).toEqual([])
  } finally { db.$client.close() }
})
