import { z } from 'zod'

/**
 * RFC 0063: opt-in telemetry. This file is the event list. A row holds listed values only: there is no field that could
 * carry a path, prompt, name, URL or local ID, and unknown fields are refused. The server's RFC C020 parses the same
 * shapes; telemetry-fixtures.json is what both repositories test against. Schema changes only add.
 */
export const TELEMETRY_SCHEMA_VERSION = 1
/** The consent text the author answered. A wider purpose raises it, and an older yes then counts as undecided. */
export const TELEMETRY_NOTICE_VERSION = 1

export const TELEMETRY_LIMITS = {
  queueRows: 2000, queueBytes: 2 * 1024 * 1024, queueDays: 14,
  batchRows: 50, batchBytes: 64 * 1024, rowBytes: 1024, versionChars: 64,
  // Hosted Web keeps its queue in the browser. Every request there may be the last one, and browsers allow 64 KB for all of
  // those together, so none is larger than half of it.
  hostedQueueRows: 500, hostedQueueBytes: 512 * 1024, hostedBatchBytes: 32 * 1024,
  capAttempts: 20, capDays: 7, unknownHoldMs: 72 * 60 * 60_000,
} as const

/**
 * The release grammar of C020, stricter than semver: a free prerelease tag could carry a name, and the server refuses a
 * whole batch whose sender breaks it. preview-win is the Windows preview track. A build outside the grammar never collects.
 */
export const TelemetryVersion = z.string().max(TELEMETRY_LIMITS.versionChars).regex(/^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(-(preview|preview-win|alpha|beta|rc)\.[0-9]{1,4})?$/)

export const ClientSurface = z.enum(['desktop_mac', 'desktop_win', 'web_local', 'web_hosted'])
export type ClientSurface = z.infer<typeof ClientSurface>
/** The surfaces a launcher of a local daemon can be. */
export const LocalSurface = ClientSurface.exclude(['web_hosted'])
export type LocalSurface = z.infer<typeof LocalSurface>

/** What a launcher says about itself in its handshake. Saying nothing, or something unknown, means no telemetry. */
export const ClientDeclaration = z.object({ surface: LocalSurface, appVersion: TelemetryVersion, telemetry: z.enum(['allowed', 'opted_out']) })
export type ClientDeclaration = z.infer<typeof ClientDeclaration>

export const TelemetryOutcome = z.enum(['succeeded', 'failed', 'cancelled', 'interrupted', 'unknown', 'not_observed'])
export type TelemetryOutcome = z.infer<typeof TelemetryOutcome>
export const DurationBucket = z.enum(['lt_1s', '1_3s', '3_10s', '10_30s', '30_60s', '1_3m', '3_10m', '10_30m', 'gte_30m'])
export type DurationBucket = z.infer<typeof DurationBucket>
export const LengthBucket = z.enum(['lt_15s', '15_60s', '1_3m', '3_10m', 'gte_10m'])
export type LengthBucket = z.infer<typeof LengthBucket>
export const RetentionBucket = z.enum(['d0', 'd1_6', 'd7_13', 'd14_29', 'd30_59', 'd60_89', 'gte_d90'])
export type RetentionBucket = z.infer<typeof RetentionBucket>
export const SetupAnswer = z.enum(['yes', 'no', 'unknown'])
export type SetupAnswer = z.infer<typeof SetupAnswer>
export const StartupStage = z.enum(['web_host', 'ui_load', 'hello'])
export const TelemetryExportFormat = z.enum(['mp4', 'm4a', 'mov', 'otio', 'fcpxml', 'md', 'docx', 'pdf'])
export type TelemetryExportFormat = z.infer<typeof TelemetryExportFormat>
export const TelemetryProvider = z.enum(['volcengine-ark', 'kling', 'openai', 'dashscope', 'minimax', 'gemini', 'render', 'baku', 'custom'])
export type TelemetryProvider = z.infer<typeof TelemetryProvider>

/** Stored error codes that may leave, matched exactly. */
export const TELEMETRY_ERROR_CODES = [
  // Generation jobs
  'provider_rejected', 'provider_missing', 'provider_config_invalid', 'submit_unconfirmed', 'external_task_missing', 'external_state_changed', 'download_failed', 'retries_exhausted',
  // Local media and timeline exports
  'media.process_failed', 'media.timeout', 'media.source_not_found', 'media.tool_missing', 'media.encoder_missing', 'media.prores_encoder_missing',
  'media.ffmpeg_version_unsupported', 'media.export_unavailable', 'media.font_missing', 'media.duration_missing', 'media.kind_mismatch',
  'timeline.font_missing', 'timeline.source_missing', 'timeline.source_kind', 'timeline.video_missing', 'timeline.probe_failed', 'timeline.empty_output', 'timeline.invalid_doc', 'timeline.too_many_sources',
  'interchange.cross_volume', 'interchange.finalize_failed', 'interchange.grid_mismatch', 'interchange.name_invalid', 'interchange.path_too_long', 'interchange.target_invalid', 'interchange.task_invalid',
  // Protocol, database and file system codes
  'unavailable',
  'SQLITE_BUSY', 'SQLITE_CANTOPEN', 'SQLITE_CORRUPT', 'SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_IOERR_FSYNC', 'SQLITE_IOERR_READ', 'SQLITE_IOERR_WRITE', 'SQLITE_LOCKED', 'SQLITE_NOTADB', 'SQLITE_READONLY',
  'EACCES', 'EBUSY', 'EIO', 'EMFILE', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS',
] as const
export const TELEMETRY_ERROR_REASONS = [
  'generation.invalid_params', 'generation.moderation_rejected', 'generation.output_type_invalid', 'generation.svg_reference_unsupported',
  'generation.provider_auth_failed', 'generation.provider_balance', 'generation.provider_endpoint_missing', 'generation.provider_http_error',
  'generation.provider_input_too_large', 'generation.provider_input_unsupported', 'generation.provider_key_unreadable', 'generation.provider_request_rejected',
  'generation.provider_request_too_large', 'generation.provider_verification_required',
  'generation.kling_input_invalid', 'generation.kling_input_size', 'generation.kling_model_access_denied', 'generation.kling_model_unsupported', 'generation.kling_prompt_invalid',
  'generation.baku_failed', 'generation.baku_scene_invalid', 'generation.baku_timeout', 'generation.baku_unavailable', 'generation.render_alpha_encoder_missing',
  'generation.transport_connection_lost', 'generation.transport_connection_refused', 'generation.transport_dns', 'generation.transport_proxy', 'generation.transport_request_timeout',
  'generation.transport_connect_timeout', 'generation.transport_tls', 'generation.transport_unknown', 'generation.transport_unreachable',
  'space.database_missing', 'space.partial_purge', 'writing.pdf_browser_missing', 'writing.pdf_failed', 'writing.export_unavailable',
] as const
const ErrorCode = z.enum([...TELEMETRY_ERROR_CODES, 'other'])
const ErrorReason = z.enum([...TELEMETRY_ERROR_REASONS, 'other'])
export type TelemetryError = { error_code?: z.infer<typeof ErrorCode>; error_reason?: z.infer<typeof ErrorReason> }

const base = {
  // Random (v4) on purpose: a time-ordered ID would carry the time of day
  event_id: z.uuidv4(), schema_version: z.literal(TELEMETRY_SCHEMA_VERSION),
  // UTC day of creation; nothing finer is recorded
  occurred_day: z.iso.date(),
  app_version: TelemetryVersion, studiod_version: TelemetryVersion, build_channel: z.enum(['preview', 'release']),
  execution_host: z.literal('local_studiod'),
  os_platform: z.enum(['darwin', 'win32', 'linux']).optional(), os_version_major: z.int().min(1).max(999).optional(),
}
const surface = { client_surface: LocalSurface }
// Work an Agent or the daemon started has no surface, and the field is left out rather than guessed
const anySurface = { client_surface: LocalSurface.optional() }
const flags = { first_exposed: z.boolean(), first_affected: z.boolean(), exposure_age: z.int().min(0).max(7), in_cap: z.boolean() }
const failure = { error_code: ErrorCode.optional(), error_reason: ErrorReason.optional() }

const retention = {
  acquired_version: TelemetryVersion, acquired_week: z.string().regex(/^\d{4}-W\d{2}$/), cohort_kind: z.enum(['fresh', 'preexisting', 'reset']),
  age: RetentionBucket, first_in_week: z.boolean(), first_in_month: z.boolean(), first_in_bucket: z.boolean(),
}

export const TelemetryRow = z.discriminatedUnion('event_name', [
  z.strictObject({ ...base, ...surface, ...flags, event_name: z.literal('startup_finished'), outcome: TelemetryOutcome, stage: StartupStage, attach: z.enum(['started', 'reused']), duration: DurationBucket }),
  z.strictObject({ ...base, ...surface, event_name: z.literal('setup_snapshot'), vendor_provider: SetupAnswer, ffmpeg: SetupAnswer, agents: SetupAnswer }),
  z.strictObject({
    ...base, ...anySurface, ...flags, ...failure, event_name: z.literal('generation_finished'),
    kind: z.enum(['image', 'video', 'audio']), provider_class: z.enum(['vendor', 'custom', 'local']), provider: TelemetryProvider,
    outcome: TelemetryOutcome, is_regenerate: z.boolean(), duration: DurationBucket.optional(),
    // The per-provider pair has its own first exposure, so it also needs its own age: a cohort day is occurred_day minus age
    provider_first_exposed: z.boolean(), provider_first_affected: z.boolean(), provider_exposure_age: z.int().min(0).max(7),
  }),
  z.strictObject({ ...base, ...anySurface, ...flags, ...failure, event_name: z.literal('project_operation_finished'), op: z.enum(['open', 'migrate', 'restore', 'save']), outcome: TelemetryOutcome }),
  z.strictObject({ ...base, ...anySurface, ...flags, ...failure, event_name: z.literal('export_finished'), format: TelemetryExportFormat, outcome: TelemetryOutcome, duration: DurationBucket.optional(), length: LengthBucket.optional() }),
  z.strictObject({
    ...base, ...surface, ...retention, event_name: z.literal('day_active'),
  }),
])
export type TelemetryRow = z.infer<typeof TelemetryRow>
export type TelemetryEventName = TelemetryRow['event_name']

/** Where the first connection of a hosted page stood when it went live or ended. */
export const ConnectStage = z.enum(['ticket', 'socket', 'snapshot'])
export type ConnectStage = z.infer<typeof ConnectStage>

// A hosted page has no daemon and reports no system, so those fields are refused rather than left empty
const hosted = {
  event_id: base.event_id, schema_version: base.schema_version, occurred_day: base.occurred_day, app_version: base.app_version, build_channel: base.build_channel,
  client_surface: z.literal('web_hosted'), execution_host: z.literal('hosted_canvas'),
}
/** RFC 0063 Phase 1b: the four events of the hosted canvas. telemetry-hosted-fixtures.json holds the server's own cases. */
export const HostedTelemetryRow = z.discriminatedUnion('event_name', [
  z.strictObject({ ...hosted, ...flags, event_name: z.literal('startup_finished'), outcome: TelemetryOutcome, duration: DurationBucket }),
  z.strictObject({ ...hosted, ...flags, ...failure, event_name: z.literal('connect_finished'), outcome: TelemetryOutcome, stage: ConnectStage, duration: DurationBucket }),
  z.strictObject({ ...hosted, ...flags, ...failure, event_name: z.literal('export_finished'), format: TelemetryExportFormat, outcome: TelemetryOutcome, duration: DurationBucket.optional(), length: LengthBucket.optional() }),
  z.strictObject({ ...hosted, ...retention, event_name: z.literal('day_active') }),
])
export type HostedTelemetryRow = z.infer<typeof HostedTelemetryRow>
export const HostedTelemetrySender = z.strictObject({ app_version: TelemetryVersion, build_channel: z.enum(['preview', 'release']), client_surface: z.literal('web_hosted') })
export type HostedTelemetrySender = z.infer<typeof HostedTelemetrySender>

/** POST /v1/app-events. sender is the app sending now; a queued row can be from an older one. web_local never sends. */
export const TelemetrySender = z.strictObject({ app_version: TelemetryVersion, build_channel: z.enum(['preview', 'release']), client_surface: LocalSurface.exclude(['web_local']) })
export type TelemetrySender = z.infer<typeof TelemetrySender>
export const TelemetryResponse = z.object({
  results: z.array(z.object({ index: z.int().nonnegative(), status: z.enum(['stored', 'duplicate', 'rejected']) })).max(TELEMETRY_LIMITS.batchRows),
})

/** The author's answer, kept in app.db. null is undecided, which is off. */
export const TelemetryConsent = z.object({ choice: z.boolean().nullable(), generation: z.int().nonnegative(), noticeVersion: z.int().nonnegative() })
export type TelemetryConsent = z.infer<typeof TelemetryConsent>

/**
 * on: collecting. off: not agreed. opted_out / undeclared: a launcher of this daemon said no, or did not say, so nothing
 * is collected until the daemon exits, whatever the author chose. failed: telemetry.db could not be used. version_disabled: the server answered 410.
 */
export const TelemetryState = z.enum(['on', 'off', 'opted_out', 'undeclared', 'failed', 'version_disabled'])
export type TelemetryState = z.infer<typeof TelemetryState>

export const telemetry = {
  record: {
    params: z.discriminatedUnion('event', [
      z.strictObject({ event: z.literal('startup_finished'), outcome: z.enum(['succeeded', 'failed']), stage: StartupStage, attach: z.enum(['started', 'reused']), durationMs: z.int().nonnegative().max(24 * 60 * 60_000) }),
      // Sent for something the author did, never for a page that is only open
      z.strictObject({ event: z.literal('day_active') }),
    ]),
    result: z.object({ accepted: z.literal(true) }),
  },
  status: {
    params: z.object({}),
    // available is false in a build without an endpoint: it never collects, so there is nothing to ask or show
    result: z.object({ available: z.boolean(), state: TelemetryState, queued: z.int().nonnegative(), rows: z.array(TelemetryRow).max(TELEMETRY_LIMITS.batchRows) }),
  },
} as const
