import type { ShotAnalysis } from '@vis/protocol'
import { eq, spaceSchema, type SpaceDb } from '@vis/storage'

// RFC 0058 2.2: detected shots of a whole source, one derived local row per asset version.

const table = spaceSchema.mediaShotAnalyses

/** Raise when detection changes what a row means; rows of any other version are misses and get replaced */
export const SHOT_ANALYSIS_VERSION = 1

export function readShotAnalysis(db: Pick<SpaceDb, 'select'>, assetVersionId: string): ShotAnalysis | undefined {
  const row = db.select().from(table).where(eq(table.assetVersionId, assetVersionId)).get()
  return row?.schemaVersion === SHOT_ANALYSIS_VERSION ? row.analysis : undefined
}

export function saveShotAnalysis(db: SpaceDb, assetVersionId: string, analysis: ShotAnalysis, now = Date.now()) {
  const values = { schemaVersion: SHOT_ANALYSIS_VERSION, analysis, createdAt: now }
  db.insert(table).values({ assetVersionId, ...values }).onConflictDoUpdate({ target: table.assetVersionId, set: values }).run()
}
