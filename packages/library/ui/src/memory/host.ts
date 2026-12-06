import type { MemoryAnchorTarget, MemoryRunScope } from '@vis/protocol'
import type { LibraryCoreHost } from '../host'
import type { MediaHost } from '../media/host'

/** What the Memory tab needs beyond RPC; every member is optional so a host can offer less. */
export type MemoryHost = {
  /** Focus a live node, or the node holding a slot or quote; false when the target is not on the canvas. */
  focusMemoryAnchor?(anchor: { targetKind: MemoryAnchorTarget; targetId: string }): boolean
  /** Hand MEMORY.md to the author to save where they choose. Never writes into the project or work directories. */
  saveMemoryFile?(fileName: string, markdown: string): void
  /** The session a proposal came from, for its badge and agent hue. */
  memorySession?(sessionId: string): { title: string; agentKind: string } | undefined
  /** Display name of an agent kind, such as Codex. */
  agentLabel?(agentKind: string): string
  /**
   * A stable id for the project (its space id). The host object is rebuilt whenever unrelated panel options change;
   * with a scope the loaded memory, a dismissed notice and a handled focus survive that instead of starting over.
   */
  memoryScope?: string
  /**
   * Send the task message of an Organize memory run (Phase 2): session.sendMessage with request id
   * `memory-message-<runId>`, memoryOrganizeTaskText(run) and source 'task'. Absent: the tab offers no run.
   */
  sendMemoryTask?(run: { runId: string; sessionId: string; scope: MemoryRunScope }): Promise<void>
  /** Work items an Organize memory run may be scoped to. */
  memoryWorkItems?(): readonly { workItemId: string; title: string }[]
  /** Phase 3: the project's series changed (another episode published); series counts and the unused list reread. */
  onSeriesChanged?(listener: () => void): () => void
  /** Phase 3: the author's Working habits changed; they share the always-loaded budget, so the meter rereads. */
  onHabitsChanged?(listener: () => void): () => void
  /**
   * Phase 3: hand a SKILL.md composed from selected entries to the author's skill library as a draft (skill.importDrafts)
   * and open it for review. Absent: the tab offers no skill draft.
   */
  createSkillDraft?(file: { filename: string; content: string }): Promise<void>
}

/** Previews of pinned media come from the media host's URLs when the host has them. */
export type MemoryLibraryHost = Pick<LibraryCoreHost, 'call' | 'onEvent'> & Partial<Pick<LibraryCoreHost, 'sessions' | 'openSession'>>
  & Partial<Pick<MediaHost, 'assetUrl' | 'posterUrl'>> & MemoryHost
