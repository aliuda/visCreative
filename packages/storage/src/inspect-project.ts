import type { AssetKind } from '@vis/protocol'
import { openSpaceDbReadOnly, type SpaceDb } from './open'

type BlobRow = { sha256: string; size: number | null; kind: AssetKind | null; count: number }

/** Inspect one consistent snapshot, including archived assets and historical versions. */
export function inspectProject(source: SpaceDb | string) {
  const db = typeof source === 'string' ? openSpaceDbReadOnly(source) : source
  const sqlite = db.$client
  try {
    return sqlite.transaction(() => {
      const storageMigration = sqlite.prepare('SELECT count(*) - 1 FROM __drizzle_migrations').pluck().get() as number
      const rows = sqlite.prepare(`
        SELECT v.blob_hash AS sha256, b.byte_size AS size, a.kind, count(*) AS count
        FROM asset_versions v LEFT JOIN blobs b ON b.hash = v.blob_hash LEFT JOIN assets a ON a.id = v.asset_id
        GROUP BY v.blob_hash, a.kind ORDER BY v.blob_hash, a.kind
      `).all() as BlobRow[]
      const blobs: { sha256: string; size: number; kinds: AssetKind[]; referenceCount: number }[] = []
      for (const row of rows) {
        if (row.size === null || row.kind === null) throw new Error('An asset version references a missing asset or blob')
        const previous = blobs.at(-1)
        if (previous?.sha256 === row.sha256) {
          previous.kinds.push(row.kind)
          previous.referenceCount += row.count
        } else blobs.push({ sha256: row.sha256, size: row.size, kinds: [row.kind], referenceCount: row.count })
      }
      // Actor columns first appeared together at migration 36.
      const actorUserIds = storageMigration < 36 ? [] : sqlite.prepare(`
        SELECT actor_user_id FROM operations WHERE actor_user_id IS NOT NULL
        UNION SELECT actor_user_id FROM slot_revisions WHERE actor_user_id IS NOT NULL
        UNION SELECT actor_user_id FROM undo_entries WHERE actor_user_id IS NOT NULL ORDER BY 1
      `).pluck().all() as string[]
      return { storageMigration, blobs, actorUserIds }
    })()
  } finally {
    if (typeof source === 'string') sqlite.close()
  }
}
