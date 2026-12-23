// RFC 0058 2.2: time-ranged shot descriptions on a video version. Who may change what is applyShotLabelOps in the
// protocol; this service supplies the caller, the stored rows and the event. Labels are not canvas content, so a write
// makes no canvas revision, operation or undo entry.
import { ulid, VisError } from '@vis/domain'
import { requireAgentWriteSession } from '@vis/library-core'
import { applyShotLabelOps, type MethodParams, type MethodResult, type ShotLabel, type ShotLabelReason } from '@vis/protocol'
import { appendEvent, asc, eq, runIdempotent, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'
import { readShotAnalysis } from './shot-analysis-store'

/** Decided by the gateway from the connection, never from params */
export type ShotLabelActor = { kind: 'user' } | { kind: 'agent'; sessionId: string }

const REFUSALS: Record<ShotLabelReason, { code: 'forbidden' | 'invalid_params' | 'not_found' | 'revision_conflict'; message: string }> = {
  'media.label_author_owned': { code: 'forbidden', message: 'The author wrote or edited this shot label; an Agent cannot change, delete or overlap it' },
  'media.label_overlap': { code: 'invalid_params', message: 'This time range already has a shot label; update that label instead' },
  'media.label_not_found': { code: 'not_found', message: 'The shot label does not exist on this version' },
  'media.label_revision_conflict': { code: 'revision_conflict', message: 'The shot label has changed; read it again and retry' },
  'media.label_limit': { code: 'invalid_params', message: 'This version has reached its shot label limit' },
  'media.time_out_of_bounds': { code: 'invalid_params', message: 'The label range must lie within the source duration' },
}

export function readShotLabels(tx: Pick<SpaceTx, 'select'>, assetVersionId: string): ShotLabel[] {
  const t = s.mediaShotLabels
  return tx.select().from(t).where(eq(t.assetVersionId, assetVersionId)).orderBy(asc(t.startMs), asc(t.endMs), asc(t.id)).all()
    .map(({ id, startMs, endMs, text, editedBy, revision, updatedAt }) => ({ labelId: id, assetVersionId, startMs, endMs, text, editedBy, revision, updatedAt }))
}

function videoVersion(tx: SpaceTx, assetVersionId: string) {
  const version = tx.select({ kind: s.assets.kind, durationMs: s.assetVersions.durationMs }).from(s.assetVersions)
    .innerJoin(s.assets, eq(s.assets.id, s.assetVersions.assetId)).where(eq(s.assetVersions.id, assetVersionId)).get()
  if (!version) throw VisError.of('not_found', 'media.source_not_found', { assetVersionId }, 'The asset version does not exist')
  if (version.kind !== 'video') throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'Shot labels require a video version')
  return version
}

export function createShotLabelService(db: SpaceDb, now = Date.now) {
  return {
    list({ assetVersionId }: MethodParams<'media.shotLabels'>): MethodResult<'media.shotLabels'> {
      return db.transaction(tx => {
        videoVersion(tx, assetVersionId)
        return { labels: readShotLabels(tx, assetVersionId) }
      })
    },
    write(params: MethodParams<'media.labelShots'>, actor: ShotLabelActor): MethodResult<'media.labelShots'> {
      return runIdempotent(db, { requestId: params.requestId, method: 'media.labelShots', params: { ...params, actor: actor.kind } }, tx => {
        if (actor.kind === 'agent') requireAgentWriteSession(tx, actor.sessionId)
        const { assetVersionId } = params
        const version = videoVersion(tx, assetVersionId)
        // The registered duration can be a few milliseconds short of what was decoded, and the last shot runs to the
        // decoded end, so a label on that shot must fit.
        const known = [version.durationMs, readShotAnalysis(tx, assetVersionId)?.durationMs].filter(ms => typeof ms === 'number')
        const at = now()
        const applied = applyShotLabelOps(readShotLabels(tx, assetVersionId), params.ops, {
          assetVersionId, actor: actor.kind, now: at, newId: () => `shotLabel_${ulid(at)}`,
          ...(known.length ? { durationMs: Math.max(...known) } : {}),
        })
        if (!applied.ok) {
          const { code, message } = REFUSALS[applied.reason]
          throw VisError.of(code, applied.reason, { opIndex: applied.opIndex, ...(applied.labelId ? { labelId: applied.labelId } : {}) }, message)
        }
        const written = new Set(applied.written)
        const labels = applied.labels.filter(label => written.has(label.labelId))
        const sessionId = actor.kind === 'agent' ? actor.sessionId : null
        for (const id of applied.deleted) tx.delete(s.mediaShotLabels).where(eq(s.mediaShotLabels.id, id)).run()
        for (const { labelId, startMs, endMs, text, editedBy, revision, updatedAt } of labels) {
          const values = { startMs, endMs, text, editedBy, revision, updatedAt, sessionId }
          tx.insert(s.mediaShotLabels).values({ id: labelId, assetVersionId, createdAt: at, ...values })
            .onConflictDoUpdate({ target: s.mediaShotLabels.id, set: values }).run()
        }
        appendEvent(tx, { type: 'media.labelsChanged', entityType: 'assetVersion', entityId: assetVersionId, payload: { assetVersionId } }, at)
        return { labels, deletedLabelIds: applied.deleted }
      }, now)
    },
  }
}

export type ShotLabelService = ReturnType<typeof createShotLabelService>
