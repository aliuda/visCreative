import { z } from 'zod'
import { Id, RequestId, SpaceKind } from './common'
import { Episode, SeriesTarget, SpaceSeries } from './series'
import { HelloCapabilities, People, UserId } from './collaboration'
import { ClientDeclaration, TelemetryConsent } from './telemetry'

/** Protocol major version; increment only for incompatible changes. Handshake mismatches are incompatible (RFC 0004 "Version compatibility"). */
export const PROTOCOL_VERSION = 1

export const Credential = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ui'), token: z.string().min(1) }),
  z.object({ kind: z.literal('agent'), token: z.string().min(1) }),
])
export type Credential = z.infer<typeof Credential>

export const CapabilitySummary = z.object({
  method: z.string(),
  command: z.string(),
  summary: z.string(),
})
export type CapabilitySummary = z.infer<typeof CapabilitySummary>

/** How a build was made (RFC 0063): dev from source, preview for a prerelease version, release otherwise. */
export const BuildChannel = z.enum(['dev', 'preview', 'release'])
export type BuildChannel = z.infer<typeof BuildChannel>
export const OsPlatform = z.enum(['darwin', 'win32', 'linux'])
export type OsPlatform = z.infer<typeof OsPlatform>

const count = z.int().nonnegative()
/** Everything an update has to wait for (RFC 0065). activeOperations: requests and uploads that have not finished. */
export const ActivityCounts = z.object({
  activeTurns: count, activeJobs: count, activeMediaTasks: count, activeScriptBatches: count, activeHandOvers: count, activeTransfers: count, activeOperations: count,
})
export type ActivityCounts = z.infer<typeof ActivityCounts>

export const runtime = {
  hello: {
    params: z.object({
      protocolVersion: z.int().positive(), credential: Credential,
      // RFC 0063: how a UI launcher names itself. A value this daemon does not know reads as silence, which turns telemetry off.
      client: ClientDeclaration.optional().catch(undefined),
    }),
    result: z.object({
      protocolVersion: z.int().positive(), studiodVersion: z.string(), runtimeEpoch: Id,
      // RFC 0053: absent from older hosts, which means collaboration: false. people and userId come only from multi-user hosts.
      capabilities: HelloCapabilities.optional(),
      host: z.object({
        productCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
        mediaKey: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/).optional().catch(undefined),
      }).optional(),
      people: People.optional(),
      userId: UserId.optional(),
      // RFC 0063: facts about the daemon's build and system, absent from older daemons and cloud hosts. A value this client
      // does not know reads as absent, because descriptive metadata must never fail a handshake.
      buildChannel: BuildChannel.optional().catch(undefined),
      osPlatform: OsPlatform.optional().catch(undefined),
      // 15 for macOS 15, 11 for Windows 11; absent when unknown
      osVersionMajor: z.int().positive().optional().catch(undefined),
      // Present only where the daemon can collect telemetry with consent; older daemons and builds without an endpoint leave it out
      telemetry: z.literal(true).optional().catch(undefined),
      // RFC 0065: this daemon refuses `runtime.shutdown { reason: 'upgrade' }` while anything runs. Only UI callers see it, and
      // a daemon without it must never be asked, because it would stop at once.
      upgrade: z.object({ guard: z.literal(1), pid: z.int().positive() }).optional().catch(undefined),
    }),
  },
  activity: {
    params: z.object({}),
    // Older daemons report the first two only
    result: ActivityCounts.partial().required({ activeTurns: true, activeJobs: true }),
  },
  shutdown: {
    // 'upgrade' fails with busy (runtime.upgrade_busy with the counts, runtime.upgrade_other_client) unless nothing runs (RFC 0065)
    params: z.object({ reason: z.enum(['user_quit', 'upgrade']) }),
    result: z.object({ accepted: z.literal(true) }),
  },
} as const
export type HelloResult = z.infer<typeof runtime.hello.result>

const HelloMetadata = runtime.hello.result.pick({ buildChannel: true, osPlatform: true, osVersionMajor: true, telemetry: true, upgrade: true })
/**
 * Applies the schema to the descriptive fields only (RFC 0063) and drops what it does not know. The rest is returned as it
 * came: a client that reads the reply of an incompatible daemon must still learn its version (RFC 0004).
 */
export function normalizeHelloMetadata(hello: HelloResult): HelloResult {
  const { buildChannel: _channel, osPlatform: _platform, osVersionMajor: _version, telemetry: _telemetry, upgrade: _upgrade, ...rest } = hello
  const known = Object.entries(HelloMetadata.parse(hello)).filter(([, value]) => value !== undefined)
  return { ...rest, ...Object.fromEntries(known) }
}

export const capabilities = {
  list: {
    params: z.object({}),
    result: z.object({ capabilities: z.array(CapabilitySummary) }),
  },
  describe: {
    params: z.object({ method: z.string() }),
    result: z.object({
      method: z.string(),
      command: z.string(),
      summary: z.string(),
      description: z.string(),
      params: z.unknown(),   // JSON Schema
      result: z.unknown(),   // JSON Schema
    }),
  },
} as const

// Agent guides (RFC 0026): specialist instructions an agent reads on demand instead of carrying them every turn.
export const GuideTopic = z.enum(['script', 'timeline', 'code-render', 'media', 'generation', 'canvas', 'library', 'previz', 'writing', 'scene', 'memory', 'baku-3d'])
export type GuideTopic = z.infer<typeof GuideTopic>
export const GuideSummary = z.object({ topic: GuideTopic, title: z.string(), when: z.string() })
export type GuideSummary = z.infer<typeof GuideSummary>

export const guide = {
  get: {
    params: z.object({ topic: GuideTopic.optional() }),
    result: z.object({
      topics: z.array(GuideSummary),
      guide: z.object({ topic: GuideTopic, title: z.string(), body: z.string() }).optional(),
    }),
  },
} as const

// series (0027 step c): absent for standalone projects
/** Longest project name in UTF-16 code units; an imported copy's " (n)" suffix stays within it so its package re-imports (RFC 0054). */
export const PROJECT_NAME_MAX = 200

/**
 * One path segment derived from an untrusted project name, safe on every platform: no separators, no drive or stream
 * colons, no control characters, no dot-only or reserved Windows device names. Used for package and project folders, and by
 * the New project dialog, which shows the folder before it exists.
 */
export function safeDirectoryName(name: string): string {
  // Half of a surrogate pair is no character: file systems refuse it or store something else
  const usable = name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]|\p{Surrogate}/gu, '-').replace(/^[.\s]+/, '')
  // By whole characters, so the cut never leaves half of one. File systems allow 255 bytes for a name on macOS and Linux, and
  // one Chinese character takes three; the rest is room for a " (2)" and the endings of packages and backups.
  const cut = (maxUnits: number, maxBytes: number) => {
    let safe = ''
    let bytes = 0
    for (const char of usable) {
      const code = char.codePointAt(0)!
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
      if (safe.length + char.length > maxUnits || bytes > maxBytes) break
      safe += char
    }
    return safe.replace(/[.\s]+$/, '')
  }
  // Checked after the cut, which can end in a dot or be a reserved name only now. The mark takes its place within the limits.
  // Windows also reserves the superscript digits, the console names, and any of these before spaces and an extension
  const safe = cut(120, 200)
  const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\xB9\xB2\xB3]|LPT[1-9\xB9\xB2\xB3])(?:\s*\.|$)/i.test(safe)
  return reserved ? `_${cut(119, 199)}` : safe || 'project'
}

export const SpaceSummary = z.object({ spaceId: Id, name: z.string(), rootPath: z.string(), createdAt: z.int(), kind: SpaceKind, series: SpaceSeries.optional(), skippedSkills: z.array(z.string()).optional() })
export type SpaceSummary = z.infer<typeof SpaceSummary>

export const space = {
  deletePlan: {
    params: z.object({ spaceId: Id }),
    result: z.object({ runningTurns: z.int().nonnegative(), unfinishedJobs: z.int().nonnegative(), workInProgress: z.int().nonnegative(), unresolvedMessages: z.int().nonnegative(), rootPath: z.string() }),
  },
  delete: {
    params: z.object({ requestId: RequestId, spaceId: Id }),
    result: z.object({ spaceId: Id, cancelledJobs: z.array(z.object({ jobId: Id, providerCancelled: z.boolean() })) }),
  },
  listDeleted: {
    params: z.object({}),
    result: z.object({ spaces: z.array(z.object({ spaceId: Id, name: z.string(), rootPath: z.string(), deletedAt: z.int(), rootPathExists: z.boolean(), canDeleteProjectDir: z.boolean(), canDeleteProjectDirReason: z.string().nullable(), purgeError: z.string().nullable() })) }),
  },
  diskUsage: {
    params: z.object({ spaceId: Id }),
    result: z.object({ dataBytes: z.number().nonnegative(), projectDirBytes: z.number().nonnegative().nullable() }),
  },
  restore: {
    params: z.object({ requestId: RequestId, spaceId: Id }),
    result: SpaceSummary,
  },
  purge: {
    params: z.object({ requestId: RequestId, spaceId: Id, deleteProjectDir: z.boolean().optional() }),
    result: z.object({ spaceId: Id, projectDirDeleted: z.boolean(), movedProjectDir: z.string().optional() }),
  },
  create: {
    // series / episode (0027 step c): create the project as an episode; episode defaults to the next free number
    // RFC 0059: kind 'work' creates a long-form work; a work never joins a series
    params: z.object({ requestId: RequestId, name: z.string().trim().min(1).max(PROJECT_NAME_MAX), rootPath: z.string().min(1).optional(), kind: SpaceKind.default('project'), series: SeriesTarget.optional(), episode: Episode.optional() }),
    result: SpaceSummary,
  },
  list: {
    params: z.object({}),
    result: z.object({ spaces: z.array(SpaceSummary), projectsDir: z.string() }),
  },
} as const
/** space.create as callers send it: kind may be omitted and means a project. */
export type SpaceCreateInput = z.input<typeof space.create.params>

export const SkillOrigin = z.object({ skillId: Id, version: z.string().regex(/^[a-f0-9]{64}$/), contentHash: z.string().regex(/^[a-f0-9]{64}$/) })
export const SkillCopyState = SkillOrigin.extend({ currentHash: z.string().regex(/^[a-f0-9]{64}$/), edited: z.boolean(), newer: z.boolean(), missing: z.boolean() })
export type SkillCopyState = z.infer<typeof SkillCopyState>
export const SkillView = z.object({
  name: z.string(), description: z.string(), path: z.string(), copy: SkillCopyState.optional(),
  /** SHA-256 of the project's SKILL.md as listed, so an action on this row can refuse a folder that changed since. */
  hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Present only on a Global skill from the author's library; project skills carry nothing (0033 step c) */
  scope: z.literal('global').optional(),
})
export type SkillView = z.infer<typeof SkillView>
/** A Global skill as one project sees it (0033 step c). The reason is absent while the skill is active. */
export const GlobalSkillView = z.object({
  skillId: Id, version: z.string().regex(/^[a-f0-9]{64}$/), name: z.string(), description: z.string(),
  state: z.enum(['active', 'overridden', 'unavailable']),
  /**
   * overridden: project (a readable skill of this name), projectProblem (a damaged one), projectFile (one only some Agents
   * would find), global (an older Global skill of this name). unavailable: projectUnreadable (the skills folder cannot be
   * checked), skillUnreadable (the saved version), storage (the app cannot prepare the file Agents read).
   */
  reason: z.enum(['project', 'projectProblem', 'projectFile', 'global', 'projectUnreadable', 'skillUnreadable', 'storage']).optional(),
})
export type GlobalSkillView = z.infer<typeof GlobalSkillView>

export const fs = {
  pickDirectory: {
    params: z.object({ defaultPath: z.string().optional() }),
    result: z.object({ path: z.string().optional(), cancelled: z.boolean(), unsupported: z.boolean() })
      .describe('Windows accepts one picker at a time. Concurrent requests fail with busy (fs.picker_busy). A picker that fails to open or times out returns unsupported.'),
  },
  validateDirectory: {
    params: z.object({ path: z.string() }),
    result: z.object({ valid: z.boolean(), error: z.string().optional() }),
  },
  listSkills: {
    params: z.object({ spaceId: Id.optional() }),
    result: z.object({ skills: z.array(SkillView) }),
  },
  reveal: {
    params: z.object({
      spaceId: Id.optional(), sessionId: Id.optional(), workItemId: Id.optional(), skills: z.literal(true).optional().describe('打开项目 skills 目录（0017）'),
      // RFC 0058 1.4: the folder of a succeeded editable export, resolved from the task on the server, never a client path
      mediaTaskId: Id.optional(),
    })
      .refine(p => p.mediaTaskId ? !p.sessionId && !p.workItemId : p.workItemId ? !p.sessionId : [p.spaceId, p.sessionId].filter(Boolean).length === 1, 'Exactly one target must be specified')
      .refine(p => !p.skills || (!p.sessionId && !p.workItemId && !p.mediaTaskId), 'skills can only be specified with a project'),
    result: z.object({ ok: z.literal(true), path: z.string(), revealed: z.boolean() }),
  },
} as const

/** Unrecognized directories under project skills, or skipped directories in import sources (0017). */
export const SkillProblem = z.object({
  dir: z.string().describe('相对路径'),
  /** English fallback; the UI shows the localized `reason` when present */
  error: z.string(),
  reason: z.string().optional(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
})
export type SkillProblem = z.infer<typeof SkillProblem>

/** A staged skill awaiting confirmation (0017). */
// Shared by folder staging and ZIP parsing; manuscript imports keep their own smaller limits.
export const SKILL_SOURCE_LIMITS = Object.freeze({
  maxArchiveBytes: 256 * 1024 ** 2,
  maxBytes: 512 * 1024 ** 2,
  maxFiles: 10000,
})

export const SkillCandidate = z.object({
  name: z.string(),
  description: z.string(),
  dir: z.string().describe('导入后在项目 skills 下的目录名'),
  fileCount: z.int().nonnegative(),
  bytes: z.int().nonnegative(),
  executables: z.array(z.string()).describe('脚本或带可执行位的文件相对路径，只用于提示'),
  exists: z.boolean().describe('项目里已有同名 skill 或同名目录'),
})
export type SkillCandidate = z.infer<typeof SkillCandidate>

/** Author-owned library content (0033). A name is also the project directory name. */
export const SkillContent = z.object({
  name: z.string().trim().min(1).max(64).refine(name => !name.startsWith('.') && !name.endsWith('.') && !/[\\/:<>"|?*\x00-\x1f\x7f-\x9f]/.test(name) && !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(name), 'Invalid skill directory name'),
  description: z.string().trim().min(1).max(4000),
  body: z.string().min(1).max(1024 * 1024),
})
export const LibrarySkill = z.object({
  skillId: Id, revision: z.int().positive(), version: z.string().regex(/^[a-f0-9]{64}$/), contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string(), description: z.string(), createdAt: z.int(), updatedAt: z.int(),
  /** Copies a pinned version into each new project. Kept for skills marked before Global existed; Global supersedes it. */
  addToNewProjects: z.boolean().default(false),
  /** Offered live in every project without a skill of the same name. Absent from daemons that do not know Global skills. */
  global: z.boolean().optional(),
})
export type LibrarySkill = z.infer<typeof LibrarySkill>
/** RFC 0058 2.5: example skills shipped with the app. Optional, and outranked by the author's own skills. */
export const ReferenceSkillId = z.enum(['beat-cut', 'tighten-to-duration', 'vertical-reframe', 'trim-silence', 'ground', 'reframe', 'sharpen'])
export type ReferenceSkillId = z.infer<typeof ReferenceSkillId>
export const ReferenceSkill = SkillContent.extend({
  referenceId: ReferenceSkillId,
  // The author's own library skill of the same name, which takes precedence
  shadowedBy: Id.optional(),
})
export type ReferenceSkill = z.infer<typeof ReferenceSkill>
export const SkillDraft = SkillContent.extend({ draftId: Id, revision: z.int().positive(), createdAt: z.int(), spaceId: Id, sessionId: Id })
export type SkillDraft = z.infer<typeof SkillDraft>
// Adapters retain this structured receipt when the human-readable tool result is truncated.
export const SkillDraftReceipt = SkillDraft.omit({ body: true })
export type SkillDraftReceipt = z.infer<typeof SkillDraftReceipt>

/**
 * The caller shows which skills are Global and what a change to one reaches. Windows from before Global skills cannot say
 * this, so the daemon refuses their edits, publishing and deletion of a Global skill and asks for a reload (0033 step c).
 */
const globalAware = z.literal(true).optional()
/** The pin a listed copy showed. The same text at the same path can belong to another library skill by the time a change arrives. */
const CopyPin = SkillOrigin.pick({ skillId: true, version: true })
const CopyMutation = z.object({ requestId: RequestId, spaceId: Id, path: z.string().min(1), expectedHash: z.string().regex(/^[a-f0-9]{64}$/) })

/** Project imports (0017) and the author library (0033); only draft proposals are Agent-callable. */
export const skill = {
  copyUpdate: { params: CopyMutation, result: SkillView },
  copyReset: { params: CopyMutation, result: SkillView },
  copyPublish: { params: CopyMutation.extend({ expectedRevision: z.int().positive(), origin: CopyPin.optional(), globalAware }), result: LibrarySkill },
  setAutoAdd: { params: z.object({ skillId: Id, expectedRevision: z.int().positive(), enabled: z.boolean() }), result: LibrarySkill },
  setGlobal: { params: z.object({ skillId: Id, expectedRevision: z.int().positive(), enabled: z.boolean() }), result: LibrarySkill },
  libraryDelete: { params: z.object({ skillId: Id, expectedRevision: z.int().positive(), globalAware }), result: z.object({ ok: z.literal(true) }) },
  export: { params: z.object({ skillId: Id }), result: z.object({ filename: z.literal('SKILL.md'), content: z.string() }) },
  // source 'memory' (RFC 0057 Phase 3): the file was composed from project memory entries, which may include confirmed
  // imported text that never passed the memory write checks; it is scanned for keys and tokens before anything is stored
  // and refused with memory.secret_like, never echoing the match
  importDrafts: {
    params: z.object({ requestId: RequestId, files: z.array(z.object({ filename: z.string().regex(/\.md$/i), content: z.string().min(1).max(1024 * 1024 + 8192) })).min(1).max(100), source: z.enum(['file', 'memory']).optional() }),
    result: z.object({ drafts: z.array(SkillDraft) }),
  },
  draftState: { params: z.object({ draftId: Id }), result: z.object({ status: z.enum(['draft', 'saved', 'discarded']), draft: SkillDraft.optional() }) },
  proposeDraft: {
    params: SkillContent.extend({ requestId: RequestId }),
    result: z.object({ draft: SkillDraft, location: z.literal('Settings > My skills') }),
  },
  libraryList: {
    params: z.object({}),
    // references is absent from older daemons
    result: z.object({ skills: z.array(LibrarySkill), drafts: z.array(SkillDraft), references: z.array(ReferenceSkill).max(16).optional() }),
  },
  libraryGet: {
    params: z.object({ skillId: Id }),
    result: LibrarySkill.extend({ body: z.string() }),
  },
  librarySave: {
    params: SkillContent.extend({ requestId: RequestId, draftId: Id.optional(), skillId: Id.optional(), expectedRevision: z.int().positive(), globalAware })
      .refine(p => Number(Boolean(p.draftId)) + Number(Boolean(p.skillId)) === 1, 'Specify exactly one draft or skill'),
    result: LibrarySkill,
  },
  discardDraft: {
    params: z.object({ draftId: Id, expectedRevision: z.int().positive() }),
    result: z.object({ ok: z.literal(true) }),
  },
  // Copies a reference into the author's library as an ordinary, editable skill; never replaces one of the same name
  installReference: { params: z.object({ requestId: RequestId, referenceId: ReferenceSkillId }), result: LibrarySkill },
  use: {
    params: z.object({ requestId: RequestId, spaceId: Id, skillId: Id, version: z.string().regex(/^[a-f0-9]{64}$/) }),
    result: z.object({ skill: SkillView, origin: z.object({ skillId: Id, version: z.string(), contentHash: z.string() }) }),
  },
  list: {
    params: z.object({ spaceId: Id.optional() }),
    // skills holds only the project's own; globals is absent from older daemons
    result: z.object({ skillsPath: z.string(), skills: z.array(SkillView), problems: z.array(SkillProblem), globals: z.array(GlobalSkillView).optional() }),
  },
  stage: {
    params: z.object({
      spaceId: Id.optional(),
      path: z.string().min(1).optional().describe('本机文件夹或 .zip / .skill 压缩包的绝对路径'),
      fromSpaceId: Id.optional().describe('从另一个项目复制'),
      names: z.array(z.string().min(1)).min(1).optional().describe('配合 fromSpaceId，要复制的 skill 名称'),
    }).refine(p => p.path ? !p.fromSpaceId && !p.names : Boolean(p.fromSpaceId && p.names), 'Specify path, or both fromSpaceId and names'),
    result: z.object({ stagingId: Id, source: z.string(), candidates: z.array(SkillCandidate), skipped: z.array(SkillProblem) }),
  },
  import: {
    params: z.object({ spaceId: Id.optional(), stagingId: Id, names: z.array(z.string().min(1)).min(1), replace: z.boolean().optional().describe('同名时替换，旧的移到已移除目录') }),
    result: z.object({ imported: z.array(SkillView), replaced: z.array(z.string()) }),
  },
  discard: {
    params: z.object({ stagingId: Id }),
    result: z.object({ ok: z.literal(true) }),
  },
  remove: {
    // dir, expectedHash and origin name the row the author chose; origin is null for a skill without a pin. Two rows can share a
    // name, so a name alone works only when it is unique.
    params: z.object({ spaceId: Id.optional(), name: z.string().min(1), dir: z.string().min(1).max(255).optional(), expectedHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), origin: CopyPin.nullable().optional() })
      .refine(p => new Set([p.dir, p.expectedHash, p.origin].map(value => value === undefined)).size === 1, 'Specify dir, expectedHash and origin together'),
    result: z.object({ ok: z.literal(true), removedPath: z.string().describe('旧目录移到的位置，可从这里找回') }),
  },
} as const

/** UI language (0018); null follows the browser. */
export const Locale = z.enum(['zh-CN', 'en'])
export type Locale = z.infer<typeof Locale>

/** UI preferences persisted across projects and browsers (0018), stored in app.db settings. */
export const preferences = {
  get: {
    params: z.object({}),
    // telemetry (RFC 0063) is absent when this daemon can never collect, so there is nothing to ask
    result: z.object({ locale: Locale.nullable(), telemetry: TelemetryConsent.optional(), plugins: z.strictObject({ available: z.literal(true) }).optional() }),
  },
  set: {
    // Without telemetry the stored consent stays as it is. generation belongs to the daemon and cannot be sent.
    params: z.object({ locale: Locale.nullable(), telemetry: z.strictObject({ choice: z.boolean(), noticeVersion: z.int().positive() }).optional() }),
    result: z.object({ locale: Locale.nullable(), telemetry: TelemetryConsent.optional() }),
  },
} as const
