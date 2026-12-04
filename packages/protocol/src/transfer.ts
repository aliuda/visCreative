import { z } from 'zod'
import { AssetKind, Id, RequestId } from './common'
import { CloudErrorParams, CloudReason } from './cloud'
import { ExportPreview } from './project-package'
import { classifyUploadName, CLOUD_FILE_LIMITS } from './upload'

export const CLOUD_PART_SIZE = 8 * 1024 ** 2
export const CloudHash = z.string().regex(/^[a-f0-9]{64}$/)
const Count = z.int().nonnegative()
const LocalId = z.string().uuid()
export const CloudFileDigest = z.object({ sha256: CloudHash, size: Count })
export const CloudDownloadResult = z.object({
  manifest: CloudFileDigest, db: CloudFileDigest, blobCount: Count, totalSize: Count,
})
export const CloudOpStatus = z.object({
  opId: CloudHash, kind: z.enum(['upload', 'transfer', 'download', 'restore']),
  state: z.enum(['open', 'queued', 'running', 'ready', 'succeeded', 'failed', 'cancelled', 'expired']),
  projectId: CloudHash.optional(), createdAt: z.string(), expiresAt: z.string(),
  progress: z.object({
    phase: z.enum(['assembling', 'validating', 'storing', 'registering', 'rebuilding', 'publishing', 'building', 'restoring']),
    done: Count, total: Count,
  }).optional(),
  files: z.object({ total: Count, toSend: Count, received: Count, bytesToSend: Count, bytesReceived: Count }).optional(),
  result: z.union([CloudDownloadResult, z.object({ assetId: Id, assetVersionId: Id }),
    z.object({ projectId: CloudHash }), z.object({ preRestoreFile: z.string().nullable() })]).optional(),
  error: z.object({ code: z.string(), reason: CloudReason, params: CloudErrorParams.optional() }).optional(),
})
export type CloudOpStatus = z.infer<typeof CloudOpStatus>
export const CloudStartResponse = z.object({
  op: CloudOpStatus, grant: z.object({
    dataKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), dataBase: z.string(),
    partSize: z.literal(CLOUD_PART_SIZE), expiresAt: z.string(),
  }).optional(),
})
export const CloudTransferStarted = CloudStartResponse.extend({
  projectId: CloudHash, files: z.object({ total: Count, toSend: Count, skipped: Count, bytesToSend: Count }),
})
export const CloudFilePage = z.object({
  files: z.array(z.object({ fileNo: Count, role: z.enum(['asset', 'manifest', 'db', 'blob']),
    sha256: CloudHash.optional(), size: Count, partCount: Count, missingParts: z.array(Count) })).max(1000),
  next: Count.nullable(),
})
export const CloudPartReceipt = z.object({ fileNo: Count, partNo: Count, size: Count, fileComplete: z.boolean() })
// The wire counts Unicode scalar values for names and MIME, and UTF-16 units for upload filenames.
const scalarText = (limit: number) => z.string().min(1).refine(s => s.length <= 2 * limit && !/\p{Surrogate}/u.test(s) && [...s].length <= limit)
const projectName = z.string().transform(s => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')).pipe(scalarText(80).regex(/^[^\p{Cc}]+$/u))
const action = { clientActionId: RequestId.optional() }
export const CloudUploadIntent = z.strictObject({
  ...action, projectId: CloudHash, name: z.string().min(1).refine(s => s.length <= 255 && !/\p{Surrogate}/u.test(s)).regex(/^[^/\\\0]+$/),
  size: z.int().positive(), kind: AssetKind, mime: scalarText(127).regex(/^[^\0]+$/),
}).refine(p => classifyUploadName(p.name) === p.kind && p.size <= CLOUD_FILE_LIMITS[p.kind], 'Invalid upload kind or size')
const LocalProgress = z.object({ bytesDone: Count, bytesTotal: Count })
export const CloudTransferStatus = z.object({
  id: LocalId, op: CloudOpStatus, local: LocalProgress,
  canTrashSource: z.boolean(), importedSpaceId: Id.optional(),
})
export const CloudTransferPreview = z.object({
  preview: ExportPreview, warnings: ExportPreview.shape.warnings, fonts: ExportPreview.shape.fonts,
  portable: ExportPreview.shape.moves, staysLocal: ExportPreview.shape.stays,
  oversizedFiles: z.array(z.object({ kind: AssetKind, sha256: CloudHash, size: Count, limit: Count })),
  overLimit: z.boolean(), totalSize: Count, manifestBytes: Count,
})
const IdParams = z.strictObject({ id: LocalId })
const Started = z.strictObject({ id: LocalId, op: CloudOpStatus })
export const transfer = {
  uploadStart: { params: CloudUploadIntent, result: z.strictObject({ uploadId: LocalId, localUrl: z.string() }) },
  uploadStatus: { params: z.strictObject({ uploadId: LocalId }), result: z.object({ op: CloudOpStatus, local: LocalProgress }) },
  transferPreview: { params: z.strictObject({ spaceId: Id, includeHistory: z.boolean() }), result: CloudTransferPreview },
  transferStart: { params: z.strictObject({ ...action, spaceId: Id, includeHistory: z.boolean(), teamId: z.string().min(1).max(140).regex(/^[a-zA-Z0-9:_-]+$/), name: projectName }), result: Started },
  downloadStart: { params: z.strictObject({ ...action, projectId: CloudHash, includeHistory: z.boolean() }), result: Started },
  transferStatus: { params: IdParams, result: CloudTransferStatus },
  transferResume: { params: IdParams, result: CloudTransferStatus },
  transferCancel: { params: IdParams, result: z.union([CloudTransferStatus, z.strictObject({ id: LocalId, locallyCancelled: z.literal(true) })]) },
  downloadImport: { params: IdParams, result: z.strictObject({ spaceId: Id }) },
  transferTrashSource: { params: z.strictObject({ id: LocalId, confirm: z.literal(true) }), result: z.strictObject({ ok: z.literal(true) }) },
} as const
export type TransferMethodName = `cloud.${keyof typeof transfer}`
export const isTransferMethod = (name: string): name is TransferMethodName => name.startsWith('cloud.') && Object.hasOwn(transfer, name.slice(6))
