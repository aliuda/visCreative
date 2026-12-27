import { expect, it } from 'vitest'
import { countHandOverOutputs, handOverGeneration } from './hand-over'
import { openSpaceDb } from './open'
import * as s from './schema/space'

it('counts requested outputs once per job and reports partial, extra, stranded and uncertain results separately', () => {
  const db = openSpaceDb(':memory:')
  try {
    db.insert(s.sessions).values({ id: 'lead', agentKind: 'test', title: '', createdAt: 0 }).run()
    db.insert(s.handOvers).values({ id: 'task', leadSessionId: 'lead', sessionIds: ['lead'], status: 'active',
      limits: { image: 15, video: 2, audio: 1 }, startSeq: 0, startedAt: 0 }).run()
    const base = { provider: 'test', model: 'test', createdAt: 0, updatedAt: 0, kind: 'image', handOverId: 'task', quotaDate: '2026-12-24', params: {} } as const
    db.insert(s.generationJobs).values([
      { ...base, id: 'partial', status: 'unknown', params: { n: 4 } },
      { ...base, id: 'failed', status: 'failed', params: { n: 2 } },
      { ...base, id: 'pending', status: 'finalizing', params: { n: 2 } },
      { ...base, id: 'short', status: 'succeeded', params: { n: 2 } },
      { ...base, id: 'before', status: 'cancelled', params: { n: 4 } },
      { ...base, id: 'after', status: 'cancelled' },
      { ...base, id: 'extra', status: 'succeeded', kind: 'video' },
      { ...base, id: 'other', status: 'queued', handOverId: null },
      { ...base, id: 'free', status: 'running', kind: 'audio', quotaDate: null },
      { ...base, id: 'stranded', status: 'succeeded', kind: 'audio', quotaDate: null },
    ]).run()
    for (const attemptNo of [1, 2]) db.insert(s.generationAttempts).values({
      id: String(attemptNo), jobId: 'after', attemptNo, status: 'cancelled', startedAt: 0,
    }).run()
    db.insert(s.blobs).values({ hash: 'blob', byteSize: 1, createdAt: 0 }).run()
    db.insert(s.assets).values({ id: 'asset', kind: 'image', origin: 'generation', createdAt: 0 }).run()
    db.insert(s.assetVersions).values({ id: 'version', assetId: 'asset', blobHash: 'blob', version: 1, mime: 'image/png', createdAt: 0 }).run()
    for (const jobId of ['partial', 'pending', 'short', 'extra', 'stranded']) {
      db.insert(s.generationOutputs).values({ jobId, outputIndex: 0, assetVersionId: 'version', createdAt: 0 }).run()
    }
    db.insert(s.generationOutputs).values({ jobId: 'extra', outputIndex: 1, assetVersionId: 'version', createdAt: 0 }).run()
    db.insert(s.deliveryBindings).values({ id: 'binding', jobId: 'stranded', outputIndex: 0, targetKind: 'new_node', status: 'target_missing' }).run()
    expect(countHandOverOutputs(db, 'task')).toEqual({ image: 11, video: 1, audio: 0 })
    expect(handOverGeneration(db, 'task')).toEqual({
      image: { requested: 15, delivered: 3, library: 0, failed: 3, unknown: 4, cancelled: 4, pending: 1, extra: 0 },
      video: { requested: 1, delivered: 1, library: 0, failed: 0, unknown: 0, cancelled: 0, pending: 0, extra: 1 },
      // Free ones are listed but never count
      audio: { requested: 2, delivered: 0, library: 1, failed: 0, unknown: 0, cancelled: 0, pending: 1, extra: 0 },
    })
  } finally { db.$client.close() }
})
