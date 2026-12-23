// RFC 0058 2.4 in project packages: what a source is recognized by travels with its version, never a folder of the
// author's disk, and projects from before migration 46 still open and import.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
import { createAssetStore } from '@vis/assets'
import type { ProjectPackageManifest } from '@vis/protocol'
import { openSpaceDb, openSpaceDbAtMigration, openSqliteFile, spaceSchema as s } from '@vis/storage'
import { exportProjectPackage, importProjectPackage } from './index'

const root = mkdtempSync(join(tmpdir(), 'hosting-relink-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let dir: string
beforeEach(() => { dir = mkdtempSync(join(root, 'case-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function exported(includeHistory = true) {
  const db = openSpaceDb(join(dir, 'source.db'))
  const assets = createAssetStore({ blobsDir: join(dir, 'source-blobs') })
  const add = async (bytes: string, extra: { sourceFilename?: string; startTimecode?: string }) =>
    assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from(bytes)), kind: 'video', mime: 'video/quicktime', origin: 'import', durationMs: 10_000, ...extra }).assetVersionId
  const ids = [
    await add('camera', { sourceFilename: '/footage/day-one/A001_C002.mov', startTimecode: '01:00:00;02' }),
    await add('no timecode', { sourceFilename: 'D:\\footage\\B001.mov', startTimecode: '' }),
    await add('older', {}),
    await add('odd tag', { sourceFilename: 'C001.mov', startTimecode: 'not a timecode' }),
  ]
  mkdirSync(join(dir, 'out'))
  const { path } = await exportProjectPackage({ db, blobPath: hash => assets.blobPath(hash), projectName: 'Pier', targetDir: join(dir, 'out'), includeHistory, productVersion: 'test' })
  db.$client.close()
  return { path, ids }
}

/** Change the packaged database and keep the manifest consistent, as a hostile package would */
function tamper(path: string, sql: string) {
  const file = join(path, 'project.db')
  const before = statSync(file).size
  const db = openSqliteFile(file)
  db.exec(sql)
  db.close()
  const manifest = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  writeFileSync(join(path, 'manifest.json'), JSON.stringify({ ...manifest, totalSize: manifest.totalSize - before + statSync(file).size }))
}

it.each([true, false])('moves file names and timecode without any folder, with history %s', async includeHistory => {
  const { path, ids } = await exported(includeHistory)
  expect(readFileSync(join(path, 'project.db')).includes('day-one')).toBe(false)
  await importProjectPackage({ packageDir: path, targetDir: join(dir, 'imported') })
  const db = openSpaceDb(join(dir, 'imported', 'space.db'))
  try {
    const rows = new Map(db.select().from(s.assetVersions).all().map(row => [row.id, [row.sourceFilename, row.startTimecode]]))
    expect(ids.map(id => rows.get(id))).toEqual([['A001_C002.mov', '01:00:00;02'], ['B001.mov', ''], [null, null], ['C001.mov', null]])
  } finally { db.$client.close() }
})

it.each([
  ['a folder in a file name', `UPDATE asset_versions SET source_filename = '/footage/a.mov' WHERE source_filename IS NOT NULL`, 'source_filename'],
  ['an oversized file name', `UPDATE asset_versions SET source_filename = printf('%.*c', 256, 'x')`, 'source_filename'],
  ['a timecode that is something else', `UPDATE asset_versions SET start_timecode = 'me@example.com'`, 'start_timecode'],
])('refuses %s', async (_name, sql, column) => {
  const { path } = await exported()
  tamper(path, sql)
  await expect(importProjectPackage({ packageDir: path, targetDir: join(dir, 'imported') })).rejects.toMatchObject({ problem: { reason: 'space.package_invalid', check: `rows:asset_versions.${column}` } })
})

it('opens a level 45 project with every source unread and its rows unchanged', () => {
  const file = join(dir, 'old.db')
  const old = openSpaceDbAtMigration(file, 45)
  old.$client.exec(`INSERT INTO blobs (hash, byte_size, created_at) VALUES ('${'a'.repeat(64)}', 1, 1);
    INSERT INTO assets (id, kind, origin, display_name, created_at) VALUES ('asset', 'video', 'import', 'Pier.mov', 1);
    INSERT INTO asset_versions (id, asset_id, version, blob_hash, mime, duration_ms, fps, created_at) VALUES ('kept', 'asset', 1, '${'a'.repeat(64)}', 'video/mp4', 1000, 25, 1)`)
  old.$client.close()
  const db = openSpaceDb(file)
  try {
    expect(db.select().from(s.assetVersions).get()).toMatchObject({ id: 'kept', durationMs: 1000, fps: 25, sourceFilename: null, startTimecode: null })
    expect(db.$client.pragma('foreign_key_check')).toEqual([])
  } finally { db.$client.close() }
})
