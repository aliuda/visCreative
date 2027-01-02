import type { SpaceKind } from './common'
import type { MethodName } from './methods'

/**
 * RFC 0059: which kinds of space a method is admitted in. Gateway dispatch, capabilities.list and capabilities.describe
 * all ask admits(), so an Agent in a work never sees or reaches a method that work spaces do not admit.
 *
 * Fails closed: a method in none of the sets below is project-only, so a method added later is refused in works, and
 * hidden from their Agents, until a reviewed diff admits it here. The contract tests pin these sets.
 */
export type MethodScope = { kind: 'global' } | { kind: 'space'; spaceKinds: readonly SpaceKind[] }

/**
 * No host check. App-level state, or a handler that takes its target space as data and checks that space's kind
 * itself (space.exportPackage, space.setSeries, cloud transfers, writing.createWork).
 */
export const GLOBAL_METHODS: ReadonlySet<MethodName> = new Set<MethodName>([
  'runtime.activity', 'runtime.shutdown', 'preferences.get', 'preferences.set', 'telemetry.record', 'telemetry.status',
  'plugins.list', 'plugins.rescan', 'plugins.previewImport', 'plugins.commitImport', 'plugins.setActive', 'plugins.setConfig', 'plugins.remove',
  'onboarding.get', 'onboarding.readiness', 'onboarding.openSample', 'onboarding.advance', 'onboarding.finish', 'onboarding.removeSample',
  'providers.list', 'providers.update', 'providers.setKey', 'providers.clearKey', 'providers.test',
  'hosting.get', 'hosting.update', 'hosting.setSecret', 'hosting.clearSecret', 'hosting.test',
  'proxy.get', 'proxy.update', 'proxy.setSecret', 'proxy.clearSecret',
  'model.list', 'font.list', 'agents.list', 'guide.get', 'capabilities.list', 'capabilities.describe',
  'fs.pickDirectory', 'fs.validateDirectory', 'fs.listSkills', 'fs.reveal',
  'skill.copyUpdate', 'skill.copyReset', 'skill.copyPublish', 'skill.setAutoAdd', 'skill.setGlobal', 'skill.libraryDelete', 'skill.export', 'skill.importDrafts',
  'skill.draftState', 'skill.proposeDraft', 'skill.libraryList', 'skill.libraryGet', 'skill.librarySave', 'skill.discardDraft',
  'skill.installReference', 'skill.use', 'skill.list', 'skill.stage', 'skill.import', 'skill.discard', 'skill.remove',
  'habit.list', 'habit.create', 'habit.update', 'habit.delete', 'habit.discardDraft', 'habit.draftState', 'habit.proposeDraft',
  'teamInbox.list', 'teamInbox.markRead', 'teamInbox.setDone', 'teamInbox.markAllRead', 'teamInbox.setProjectMuted',
  // Global usage across every project; the header reads it whichever space is open
  'generation.usage',
  'work.inbox', 'work.slots', 'work.setSlotLimit',
  'space.deletePlan', 'space.delete', 'space.listDeleted', 'space.diskUsage', 'space.restore', 'space.purge', 'space.list', 'space.create',
  'space.exportPreview', 'space.exportPackage', 'space.importPackage', 'space.setSeries',
  // Series members are projects only; the space-relative series reads (textList, textRead, entityList) stay project-only
  'series.list', 'series.create', 'series.rename', 'series.delete', 'series.mediaGet',
  'cloud.uploadStart', 'cloud.uploadStatus', 'cloud.transferPreview', 'cloud.transferStart', 'cloud.downloadStart', 'cloud.transferStatus',
  'cloud.transferResume', 'cloud.transferCancel', 'cloud.downloadImport', 'cloud.transferTrashSource', 'cloud.status', 'cloud.signInStart',
  'cloud.signInPoll', 'cloud.signInCancel', 'cloud.signOut', 'cloud.listProjects', 'cloud.canvasTicket',
  'writing.importPreview', 'writing.createWork', 'writing.seriesPreview',
  // Both sides are named in the params and checked by the service; neither is the caller's host
  'writing.attach', 'writing.detach', 'writing.adaptTargets',
  // Restore creates a new work from a file; it has no host
  'writing.backupRestore',
])

/** Admitted in projects and works. In a work, canvas.apply is further limited to text by the role guard (G1). */
export const WORK_ADMITTED: ReadonlySet<MethodName> = new Set<MethodName>([
  'events.subscribe', 'presence.update', 'canvas.get', 'canvas.apply', 'canvas.agentOperations', 'slot.history', 'history.search',
  'text.propose', 'text.proposal.list', 'text.proposal.resolve', 'text.requestDelete',
  'session.create', 'session.list', 'session.agentOptions', 'session.agentCommands', 'session.setAgentConfig', 'session.setApprovalMode', 'session.rename',
  'session.resetTitle', 'session.setTitle', 'session.sendMessage', 'session.compact', 'session.stop', 'session.sendNow', 'session.respondApproval',
  'session.resumeQueue', 'session.clearQueue', 'session.retryMessage', 'session.getTranscript',
  'handOver.plan', 'handOver.start', 'handOver.end', 'handOver.report',
  // The session panel's own root work items: create, rename, run, release and remove them; no board, dispatch or review
  'work.list', 'work.get', 'work.create', 'work.update', 'work.activate', 'work.recall', 'work.markRead', 'work.agentOptions',
  'work.setAgentConfig', 'work.deletePlan', 'work.delete',
  'memory.list', 'memory.get', 'memory.query', 'memory.propose', 'memory.proposalList', 'memory.proposalResolve', 'memory.create',
  'memory.update', 'memory.setStatus', 'memory.setLocked', 'memory.supersede', 'memory.restoreRevision', 'memory.forget', 'memory.confirm',
  'memory.export', 'memory.usage', 'memory.usageReset', 'memory.setSession', 'memory.runStart', 'memory.runList', 'memory.runAccept',
  'memory.runRevert', 'memory.link', 'memory.unlink', 'memory.setAutoOrganize',
  // entity.unmerge splits a merged setting inside this space and touches no series link
  'entity.list', 'entity.get', 'entity.create', 'entity.update', 'entity.delete', 'entity.propose', 'entity.proposalList',
  'entity.proposalResolve', 'entity.unmerge',
  'writing.outline', 'writing.chapterRead',
])

/** Chapter structure belongs to works only. */
export const WORK_ONLY: ReadonlySet<MethodName> = new Set<MethodName>([
  'writing.chapterCreate', 'writing.chapterPromote', 'writing.chapterUpdate', 'writing.chapterMove', 'writing.chapterPublish', 'writing.chapterDelete',
  'writing.adaptations', 'writing.dailyProgress',
  'writing.export', 'writing.printView', 'writing.exportDownload', 'writing.backupExport', 'writing.backupList',
])

/**
 * RFC 0064: all that may run against the local starter sample, reads and the author's own edits. Fails closed: a method
 * added later is refused there until a reviewed diff admits it. Nothing here may start an Agent, a model or a job.
 */
export const SAMPLE_ADMITTED: ReadonlySet<MethodName> = new Set<MethodName>([
  'events.subscribe', 'canvas.get', 'canvas.apply', 'canvas.undo', 'canvas.redo', 'canvas.frame.release', 'slot.history',
  'asset.list', 'asset.get', 'asset.versions', 'media.preview', 'font.list', 'model.list',
])
/** The ordinary project lifecycle, which the sample leaves to onboarding.removeSample */
export const SAMPLE_LIFECYCLE: ReadonlySet<MethodName> = new Set<MethodName>([
  'space.deletePlan', 'space.delete', 'space.restore', 'space.purge', 'space.diskUsage',
])

const PROJECT_AND_WORK = ['project', 'work'] as const
const PROJECT_ONLY = ['project'] as const
const WORK = ['work'] as const
const PROJECT_TIMELINE = new Set<MethodName>(['timeline.exportInterchange', 'timeline.propose', 'timeline.proposal.list', 'timeline.proposal.get', 'timeline.proposal.resolve', 'timeline.agentEdits', 'timeline.hideAgentEdit', 'timeline.revertAgentEdit', 'timeline.reviewImages'])

export function methodScope(method: MethodName): MethodScope {
  if (GLOBAL_METHODS.has(method)) return { kind: 'global' }
  if (WORK_ADMITTED.has(method)) return { kind: 'space', spaceKinds: PROJECT_AND_WORK }
  if (WORK_ONLY.has(method)) return { kind: 'space', spaceKinds: WORK }
  if (PROJECT_TIMELINE.has(method)) return { kind: 'space', spaceKinds: PROJECT_ONLY }
  return { kind: 'space', spaceKinds: PROJECT_ONLY }
}

/** Whether a method may run with a host of this kind; global methods have no host and are always admitted. */
export function admits(method: MethodName, hostKind: SpaceKind): boolean {
  const scope = methodScope(method)
  return scope.kind === 'global' || scope.spaceKinds.includes(hostKind)
}
