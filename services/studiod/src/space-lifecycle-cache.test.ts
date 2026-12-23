import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appSchema as a, eq, openAppDb } from '@vis/storage'
import { mediaIndexFiles } from './media-search'
import { createSpaceLifecycle } from './space-lifecycle'

let dir: string
let db: ReturnType<typeof openAppDb>
let onClose: () => void
let lifecycle: ReturnType<typeof createSpaceLifecycle>
const pending = { lifecycle: 'space.delete', spaceId: 'space_cached', finished: false }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-lifecycle-cache-'))
  db = openAppDb(join(dir, 'app.db'))
  onClose = () => {}
  lifecycle = createSpaceLifecycle({ db, dataDir: dir, projectsDir: join(dir, 'projects'), now: Date.now,
    open: () => undefined, close: async () => { onClose() }, drain() {},
  })
})

afterEach(() => {
  db.$client.close()
  rmSync(dir, { recursive: true, force: true })
})

it.each(['same', 'other'] as const)('caches unchanged recovery records and invalidates on %s-connection writes', writer => {
  const select = vi.spyOn(db, 'select')
  expect(lifecycle.pendingDelete('space_cached')).toBe(false)
  for (let index = 0; index < 10; index++) expect(lifecycle.pendingDelete('space_cached')).toBe(false)
  expect(select).toHaveBeenCalledTimes(1)
  const other = writer === 'other' ? openAppDb(join(dir, 'app.db')) : undefined
  try {
    const target = other ?? db
    target.insert(a.idempotencyKeys).values({ requestId: 'delete-cache', fingerprint: 'test', result: pending }).run()
    expect(lifecycle.pendingDelete('space_cached')).toBe(true)
    target.update(a.idempotencyKeys).set({ result: { ...pending, finished: true } }).where(eq(a.idempotencyKeys.requestId, 'delete-cache')).run()
    expect(lifecycle.pendingDelete('space_cached')).toBe(false)
    expect(select).toHaveBeenCalledTimes(3)
  } finally { other?.$client.close() }
})

it('does not retain pending recovery records from a rolled-back transaction', () => {
  expect(lifecycle.pendingDelete('space_cached')).toBe(false)
  expect(() => db.transaction(tx => {
    tx.insert(a.idempotencyKeys).values({ requestId: 'rollback-cache', fingerprint: 'test', result: pending }).run()
    expect(lifecycle.pendingDelete('space_cached')).toBe(true)
    throw new Error('Rollback test transaction')
  })).toThrow('Rollback test transaction')
  expect(lifecycle.pendingDelete('space_cached')).toBe(false)
})

it.each(['a resumed delete', 'startup recovery'] as const)('removes all three media index files on %s, after the project closed', async path => {
  const files = mediaIndexFiles(join(dir, 'space-dir'))
  mkdirSync(join(dir, 'space-dir'))
  for (const file of files) writeFileSync(file, 'derived')
  db.insert(a.spaces).values({ id: 'space_cached', name: 'Cached', dir: 'space-dir', rootPath: join(dir, 'root'), createdAt: 1, deletedAt: 2 }).run()
  db.insert(a.idempotencyKeys).values({ requestId: 'delete-index', fingerprint: 'test', result: { ...pending, stops: [], cancelledJobs: [] } }).run()
  expect(files).toHaveLength(3)
  if (path === 'startup recovery') await lifecycle.recoverDeletes()
  else {
    // The open index must be closed first, or Windows refuses to delete it
    const atClose: boolean[] = []
    onClose = () => { atClose.push(...files.map(existsSync)) }
    await lifecycle.restore({ requestId: 'restore-index', spaceId: 'space_cached' })
    expect(atClose).toEqual([true, true, true])
  }
  expect(files.filter(existsSync)).toEqual([])
  expect(lifecycle.pendingDelete('space_cached')).toBe(false)
})
