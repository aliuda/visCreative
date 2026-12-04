import type { MethodResult } from './methods'
import type { CloudOpStatus } from './transfer'

const id = 'f81d4fae-7dec-41d0-a765-00a0c91e6bf6'
const projectId = 'b'.repeat(64)
const shared = { opId: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z' }
const preview = {
  projectName: 'Film', moves: { nodes: 3, frames: 1, slots: 3, currentVersions: 3, olderVersions: 2, assets: 1, assetVersions: 1, entities: 0, fonts: 1 },
  stays: { sessions: 1, workItems: 1, workMessages: 0, generationJobs: 0, mediaTasks: 0, scriptBatches: 0, proposals: 0, libraryRuns: 0, events: 5, undoEntries: 2 },
  blobBytes: 8192, fonts: [{ assetId: 'font', family: 'Example Sans', label: 'Example Sans', usedByTimelines: true }],
  warnings: [{ source: 'node' as const, kind: 'email' as const, id: 'note', label: 'Credits', history: false, excerpt: 'm…@example.com' }], warningsTruncated: false, series: false,
}
export const transferChecklistFixture = { preview, portable: preview.moves, staysLocal: preview.stays, warnings: preview.warnings,
  fonts: preview.fonts, oversizedFiles: [], overLimit: false, totalSize: 1048576, manifestBytes: 2048 } satisfies MethodResult<'cloud.transferPreview'>
export const manifestSizeBlockFixture = { ...transferChecklistFixture, manifestBytes: 8 * 1024 ** 2 + 1, overLimit: true }
type Status = MethodResult<'cloud.transferStatus'>
const status = (op: Partial<CloudOpStatus>, fields?: Partial<Status>): Status => ({
  id, op: { ...shared, projectId, kind: 'transfer', state: 'open', ...op },
  canTrashSource: false, local: { bytesDone: 4096, bytesTotal: 8192 }, ...fields,
})
export const transferDialogFixtures = {
  progress: status({ state: 'running', progress: { phase: 'rebuilding', done: 1, total: 4 } }),
  resume: status({ state: 'open' }),
  rebind: status({ state: 'open', files: { total: 3, toSend: 2, received: 1, bytesToSend: 8192, bytesReceived: 4096 } }),
  cancel: status({ state: 'cancelled' }),
  trashAllowed: status({ state: 'succeeded', result: { projectId } }, { canTrashSource: true }),
  trashBlocked: status({ state: 'succeeded', result: { projectId } }),
  downloadReady: status({ kind: 'download', state: 'ready', result: { db: { sha256: 'c'.repeat(64), size: 65536 },
    manifest: { sha256: 'd'.repeat(64), size: 1024 }, blobCount: 0, totalSize: 65536 } }),
  downloadImported: status({ kind: 'download', state: 'succeeded' }, { importedSpaceId: 'space-imported' }),
}
export const downloadImportReplayFixture = { spaceId: 'space-imported' } satisfies MethodResult<'cloud.downloadImport'>
/** Feed these structured failures through the locale's ui-kit reason dictionary. */
export const transferReasonFixtures = [
  { code: 'content_too_large', reason: 'cloud.package_too_large', params: { check: 'manifest' } },
  { code: 'quota_exceeded', reason: 'cloud.storage_quota', params: { usedBytes: 8192, limitBytes: 8192, neededBytes: 4096 } },
  { code: 'data_forbidden', reason: 'cloud.access_ended' },
  { code: 'quota_exceeded', reason: 'cloud.file_too_large', params: { kind: 'font', limit: 30 * 1024 ** 2 } },
  { code: 'quota_exceeded', reason: 'cloud.export_quota', params: { usedMinutes: 60, limitMinutes: 60 } },
  { code: 'quota_exceeded', reason: 'cloud.transfer_limit', params: { limit: 3 } },
  { code: 'project_limit', reason: 'cloud.project_limit', params: { limit: 200 } },
  { code: 'package_invalid', reason: 'cloud.package_invalid', params: { check: 'rows' } },
  { code: 'package_invalid', reason: 'cloud.package_too_new' },
  { code: 'op_expired', reason: 'cloud.data_expired' },
  { code: 'op_conflict', reason: 'cloud.parts_missing', params: { fileNo: 2, count: 1 } },
  { code: 'invalid_params', reason: 'cloud.part_size', params: { expected: 8388608 } },
  { code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { fileNo: 2, partNo: 0 } },
  { code: 'invalid_params', reason: 'cloud.media_invalid', params: { check: 'kind' } },
] satisfies NonNullable<CloudOpStatus['error']>[]
