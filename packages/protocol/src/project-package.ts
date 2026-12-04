import { z } from 'zod'
import { AssetKind, Id, RequestId } from './common'
import { AssetLabelField } from './asset'
import { NodeGeneration, FrameView } from './canvas'
import { EntityKind, EntityMemberRole, EntityRef } from './entity'
import { PrevizDoc } from './previz'
import { SceneDoc } from './scene'
import { ScriptDoc, ShotLink } from './script'
import { ExportOf, TimelineDoc } from './timeline'
import { PROJECT_NAME_MAX, SpaceSummary } from './runtime'

// RFC 0054: portable project packages. A package is a directory holding manifest.json, project.db and
// hash-addressed blob files; it moves canvas content and assets, never local agent or job state.

export const PROJECT_PACKAGE_FORMAT_VERSION = 1
/** Directory suffix of an exported package; import accepts any directory with a valid manifest. */
export const PROJECT_PACKAGE_SUFFIX = '.visproject'

const MAX_TEXT_UNITS = 64 * 1024 ** 2
export const PROJECT_PACKAGE_LIMITS = Object.freeze({
  maxDatabaseBytes: 2 * 1024 ** 3,
  // SQLite measures UTF-8 bytes. Each portable UTF-16 code unit needs at most three, plus room for row metadata.
  maxRowBytes: 3 * MAX_TEXT_UNITS + 4 * 1024 ** 2,
  // Allows one descriptor for every hash in an 8 MiB manifest, with room for alternate kind/MIME combinations.
  maxBlobMetadataTuples: 100_000,
  maxNodes: 100_000,
  maxManifestBytes: 8 * 1024 ** 2,
  maxBlobs: 200_000,
  // project.db plus every blob; checked against the manifest and again while files are copied.
  maxTotalBytes: 64 * 1024 ** 3,
  // Deepest nesting a JSON column may have; product documents stay far below it.
  maxJsonDepth: 32,
  maxGenerationBytes: 64 * 1024,
  // Packages are introduced at this storage level; older packages cannot exist.
  minStorageMigration: 36,
})

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const Count = z.int().nonnegative()

export const ProjectPackageManifest = z.strictObject({
  formatVersion: z.int().positive(),
  productVersion: z.string().min(1).max(64),
  // idx of the latest storage migration applied to project.db
  storageMigration: z.int().nonnegative(),
  projectName: z.string().trim().min(1).max(PROJECT_NAME_MAX),
  exportedAt: z.int().nonnegative(),
  counts: z.strictObject({ nodes: Count, assets: Count, versions: Count }),
  blobs: z.array(z.strictObject({ sha256: Sha256, size: Count })).max(PROJECT_PACKAGE_LIMITS.maxBlobs),
  // project.db plus every blob, in bytes
  totalSize: Count,
  options: z.strictObject({ includeHistory: z.boolean() }),
})
export type ProjectPackageManifest = z.infer<typeof ProjectPackageManifest>

export const ExportWarningKind = z.enum(['path', 'email', 'secret_like'])
export type ExportWarningKind = z.infer<typeof ExportWarningKind>

/** A non-blocking pre-export notice. excerpt is already redacted; the full suspected value never leaves studiod. */
export const ExportWarning = z.object({
  kind: ExportWarningKind,
  // Where the text was found: a canvas node, a project setting or an asset label
  source: z.enum(['node', 'entity', 'asset']),
  id: Id,
  label: z.string(),
  // true when the match is only in an older version, which moves only with history
  history: z.boolean(),
  excerpt: z.string().max(80),
})
export type ExportWarning = z.infer<typeof ExportWarning>

export const ExportFont = z.object({ assetId: Id, family: z.string(), label: z.string(), usedByTimelines: z.boolean() })
export type ExportFont = z.infer<typeof ExportFont>

export const ExportPreview = z.object({
  projectName: z.string(),
  moves: z.object({
    nodes: Count, frames: Count, slots: Count, currentVersions: Count, olderVersions: Count,
    assets: Count, assetVersions: Count, entities: Count, fonts: Count,
  }),
  stays: z.object({
    sessions: Count, workItems: Count, workMessages: Count, generationJobs: Count, mediaTasks: Count,
    scriptBatches: Count, proposals: Count, libraryRuns: Count, events: Count, undoEntries: Count,
  }),
  // Bytes of every blob that moves; project.db adds a small amount on top
  blobBytes: Count,
  fonts: z.array(ExportFont),
  warnings: z.array(ExportWarning),
  // More matches existed than are listed
  warningsTruncated: z.boolean(),
  series: z.boolean(),
})
export type ExportPreview = z.infer<typeof ExportPreview>

export const projectPackage = {
  exportPreview: {
    params: z.object({ spaceId: Id }),
    result: ExportPreview,
  },
  exportPackage: {
    // targetDir: absolute path of an existing directory; the package is written as a new folder inside it
    params: z.object({ spaceId: Id, targetDir: z.string().min(1), includeHistory: z.boolean().default(true) }),
    result: z.object({ path: z.string(), manifest: ProjectPackageManifest }),
  },
  importPackage: {
    // path: absolute path of the package directory; name overrides the packaged project name
    params: z.object({ requestId: RequestId, path: z.string().min(1), name: z.string().trim().min(1).max(PROJECT_NAME_MAX).optional() }),
    result: SpaceSummary,
  },
} as const

/** Stable reasons an import is refused with; the project list is left unchanged. */
export const PROJECT_PACKAGE_REASONS = ['space.package_invalid', 'space.package_too_new', 'space.package_too_large'] as const

// -- Rows of project.db ------------------------------------------------
// Import validates every row of a package against these before rebuilding it; RFC 0054 "Untrusted import".

/** Portable content; every other space.db table stays local and must be empty in a package. */
export const PACKAGE_CONTENT_TABLES = ['operations', 'blobs', 'assets', 'asset_versions', 'asset_tags', 'nodes', 'node_inputs', 'slots', 'slot_revisions', 'entities', 'entity_assets'] as const
export type PackageContentTable = (typeof PACKAGE_CONTENT_TABLES)[number]

const int = z.number().int().refine(Number.isSafeInteger)
const nat = int.min(0)
const real = z.number().finite()
const text = (max = 1024) => z.string().max(max)
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable()
const bool = z.union([z.literal(0), z.literal(1)])
/** Columns that only make sense locally: whatever a package holds there, the rebuilt project stores null. */
const localNull = z.unknown().transform(() => null)
const mustBeNull = z.null()
const Mime = z.string().max(255).regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i)

/** Nesting depth of JSON text, counted without parsing so hostile input never reaches a recursive walk. */
export function jsonDepth(value: string): number {
  let depth = 0
  let max = 0
  let inString = false
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (inString) {
      if (char === '\\') i++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{' || char === '[') { depth++; if (depth > max) max = depth }
    else if (char === '}' || char === ']') depth--
  }
  return max
}

/** A JSON column: parse the text, validate it, and store the validated document. */
function json(schema: z.ZodType, maxBytes = 64 * 1024 ** 2) {
  return z.string().max(maxBytes).transform((value, ctx) => {
    // UTF-8 needs at most three bytes per UTF-16 unit, so only long text needs encoding to measure.
    if (value.length * 3 > maxBytes && new TextEncoder().encode(value).length > maxBytes) { ctx.addIssue({ code: 'custom', message: 'JSON too large' }); return z.NEVER }
    if (jsonDepth(value) > PROJECT_PACKAGE_LIMITS.maxJsonDepth) { ctx.addIssue({ code: 'custom', message: 'JSON nested too deeply' }); return z.NEVER }
    let parsed: unknown
    try { parsed = JSON.parse(value) } catch { ctx.addIssue({ code: 'custom', message: 'invalid JSON' }); return z.NEVER }
    const result = schema.safeParse(parsed)
    if (!result.success) { ctx.addIssue({ code: 'custom', message: 'invalid document' }); return z.NEVER }
    return JSON.stringify(result.data)
  })
}
const nullableJson = (schema: z.ZodType, maxBytes?: number) => z.union([z.null(), json(schema, maxBytes)])

export const PACKAGE_NODE_KIND = z.enum(['image', 'video', 'audio', 'text', 'script', 'timeline', 'previz', 'scene', 'frame'])
export const PACKAGE_CONTENT_TYPE = z.enum(['image', 'video', 'audio', 'text', 'script', 'timeline', 'previz', 'scene'])

/** Every column of every portable table; a column missing here is refused, so new migrations must classify theirs. */
export const PACKAGE_COLUMNS: Record<PackageContentTable, Record<string, z.ZodType>> = {
  operations: { id: Id, actor_kind: z.enum(['user', 'agent', 'system']), actor_session_id: localNull, actor_user_id: localNull, description: localNull, created_at: nat },
  blobs: { hash: Sha256, byte_size: nat, created_at: nat },
  assets: {
    id: Id, kind: AssetKind, origin: z.enum(['import', 'generation', 'derived']), display_name: nullable(text(200)), category: nullable(text(200)),
    archived_at: nullable(nat), revision: int.min(1), labeled_by: nullable(z.enum(['agent', 'user'])), user_fields: json(z.array(AssetLabelField)), created_at: nat,
  },
  asset_versions: {
    id: Id, asset_id: Id, version: int.min(1), blob_hash: Sha256, mime: Mime, width: nullable(nat), height: nullable(nat), duration_ms: nullable(nat),
    fps: nullable(real), has_alpha: nullable(bool), font_family: nullable(text(200)), source_job_id: localNull, created_at: nat,
  },
  asset_tags: { asset_id: Id, tag: text(200).min(1), normalized: text(200).min(1) },
  nodes: {
    id: Id, kind: PACKAGE_NODE_KIND, x: real, y: real, w: real.positive(), h: real.positive(), z: real, layout_revision: int.min(1),
    generation: nullableJson(NodeGeneration, PROJECT_PACKAGE_LIMITS.maxGenerationBytes), shot: nullableJson(ShotLink), export_of: nullableJson(ExportOf), frame: nullableJson(FrameView),
    frame_id: nullable(Id), category: nullable(text(200)), title: nullable(text(200)), purpose: z.enum(['artifact', 'working']),
    format: z.enum(['plain', 'markdown', 'code']), created_at: nat, deleted_at: mustBeNull,
  },
  node_inputs: { node_id: Id, ordinal: nat, input_node_id: Id },
  slots: { id: Id, node_id: Id, slot_key: text(64).min(1), content_type: PACKAGE_CONTENT_TYPE, current_revision: nat, accepted_binding_id: localNull, deleted_at: mustBeNull },
  slot_revisions: {
    slot_id: Id, revision: int.min(1), asset_version_id: nullable(Id), text_body: nullable(text(MAX_TEXT_UNITS)),
    script_doc: nullableJson(ScriptDoc.transform(doc => ({ ...doc, sessionId: null }))), timeline_doc: nullableJson(TimelineDoc),
    previz_doc: nullableJson(PrevizDoc), scene_doc: nullableJson(SceneDoc), operation_id: Id, actor_user_id: localNull, created_at: nat,
  },
  entities: {
    id: Id, kind: EntityKind, name: text(200).min(1), description: text(64 * 1024), refs: json(z.array(EntityRef)), pending_source_node_id: nullable(Id),
    revision: int.min(1), created_at: nat, updated_at: nat, deleted_at: mustBeNull,
    series_entity_id: localNull, series_revision: localNull, series_base_revision: localNull, series_member_asset_ids: z.unknown().transform(() => '[]'),
  },
  entity_assets: { entity_id: Id, asset_id: Id, role: EntityMemberRole, added_by_proposal_id: localNull },
}

