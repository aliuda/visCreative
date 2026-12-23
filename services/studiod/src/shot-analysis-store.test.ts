import { afterEach, beforeEach, expect, it } from 'vitest'
import type { ShotAnalysis } from '@vis/protocol'
import { openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { readShotAnalysis, saveShotAnalysis, SHOT_ANALYSIS_VERSION } from './shot-analysis-store'

let db: SpaceDb
beforeEach(() => {
  db = openSpaceDb(':memory:')
  db.insert(s.blobs).values({ hash: 'h', byteSize: 1, createdAt: 1 }).run()
  db.insert(s.assets).values({ id: 'asset', kind: 'video', origin: 'import', createdAt: 1 }).run()
  db.insert(s.assetVersions).values({ id: 'clip', assetId: 'asset', version: 1, blobHash: 'h', mime: 'video/mp4', createdAt: 1 }).run()
})
afterEach(() => { db.$client.close() })

const analysis = (durationMs: number): ShotAnalysis => ({
  durationMs, unavailable: ['blur'], truncated: false,
  shots: [{ startMs: 0, endMs: durationMs, keyframeMs: 10, blackMs: 0, blur: null, shakePercent: 0.2 }],
})

it('starts at version 1 and reads back what it stored', () => {
  expect(SHOT_ANALYSIS_VERSION).toBe(1)
  expect(readShotAnalysis(db, 'clip')).toBeUndefined()
  saveShotAnalysis(db, 'clip', analysis(1000))
  expect(readShotAnalysis(db, 'clip')).toEqual(analysis(1000))
})

it('treats a row of another schema version as a miss and replaces it', () => {
  for (const schemaVersion of [SHOT_ANALYSIS_VERSION + 1, 0]) {
    db.delete(s.mediaShotAnalyses).run()
    db.insert(s.mediaShotAnalyses).values({ assetVersionId: 'clip', schemaVersion, analysis: analysis(1), createdAt: 1 }).run()
    expect(readShotAnalysis(db, 'clip')).toBeUndefined()
    saveShotAnalysis(db, 'clip', analysis(2000), 5)
    expect(db.select().from(s.mediaShotAnalyses).all()).toEqual([{ assetVersionId: 'clip', schemaVersion: SHOT_ANALYSIS_VERSION, analysis: analysis(2000), createdAt: 5 }])
  }
})
