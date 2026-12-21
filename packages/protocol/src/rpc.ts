import { z } from 'zod'
import { CloudErrorParams, CloudReason } from './cloud'
import { Id, MediaKind, Revision } from './common'
import { WorkMessageView, WorkStatus } from './work'

// JSON-RPC error.data.code; see RFC 0003 "Error codes".
export const ErrorCode = z.enum([
  'invalid_params',
  'not_found',
  'forbidden',
  'revision_conflict',
  'idempotency_conflict',
  'request_not_replayable',
  'busy',
  'unavailable',
  'provider_error',
  'job_terminal',
  'quota_exceeded',
  'invalid_transition',
  'already_resolved',
  // Desktop transfers relay these cloud response codes to the local UI.
  'origin_forbidden', 'role_forbidden', 'data_forbidden', 'project_not_found', 'project_deleted',
  'op_not_found', 'op_conflict', 'project_limit', 'op_expired', 'content_too_large',
  'package_invalid', 'upload_limit', 'download_limit',
])
export type ErrorCode = z.infer<typeof ErrorCode>

export const RevisionConflict = z.object({
  slotId: Id,
  expectedRevision: Revision,
  currentRevision: Revision,
})
export type RevisionConflict = z.infer<typeof RevisionConflict>

export const ErrorData = z.object({
  code: ErrorCode,
  conflicts: z.array(RevisionConflict).optional(),
  // Remote transfer diagnostics retain the wire code beside the product's application error.
  cloudCode: z.string().optional(),
  cloudStatus: z.int().min(400).max(599).optional(),
  retryAfterMs: z.number().nonnegative().optional(),
  transferId: z.string().uuid().optional(),
  // Work item revision conflict; slot conflicts still use conflicts.
  expectedRevision: Revision.optional(),
  currentRevision: Revision.optional(),
  kind: MediaKind.optional(),
  count: z.int().nonnegative().optional(),
  limit: z.int().nonnegative().optional(),
  // invalid_transition: current status and unfinished child work items
  status: WorkStatus.optional(),
  incompleteChildren: z.array(Id).optional(),
  // already_resolved: the first reply or recall that resolved this message
  resolution: WorkMessageView.optional(),
  // 0018: the UI translates errors into the current language using this; falls back to message when reason is absent.
  reason: z.union([CloudReason, z.string().regex(/^(?!cloud\.)[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/)]).optional(),
  hint: z.string().optional(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  // 0058 1.3 timeline.review_required: each refused op of the batch (at most 20), so an Agent knows what to propose instead
  refused: z.array(z.strictObject({
    index: z.int().nonnegative(), op: z.string(), nodeId: Id.optional(), slotId: Id.optional(), revision: Revision.optional(),
    reason: z.enum(['author_edited', 'history_missing']),
  })).max(20).optional(),
}).refine(data => !data.reason?.startsWith('cloud.') || !data.params || CloudErrorParams.safeParse(data.params).success, 'Invalid cloud error parameters')
export type ErrorData = z.infer<typeof ErrorData>

// All business errors map to this single JSON-RPC error code; see data.code for the specific cause.
export const RPC_APPLICATION_ERROR = -32000

export type RpcRequest = { jsonrpc: '2.0'; id: string | number; method: string; params?: unknown }
export type RpcNotification = { jsonrpc: '2.0'; method: string; params?: unknown }
export type RpcSuccess = { jsonrpc: '2.0'; id: string | number; result: unknown }
export type RpcFailure = {
  jsonrpc: '2.0'
  id: string | number | null
  error: { code: number; message: string; data?: ErrorData }
}
export type RpcResponse = RpcSuccess | RpcFailure
