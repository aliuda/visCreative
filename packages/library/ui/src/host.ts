import type { LibraryRunKind, METHODS, SERIES_METHODS, SpaceEvent } from '@vis/protocol'

type LibraryMethods = typeof METHODS & typeof SERIES_METHODS
// slot.history: the Memory tab's version compare reads the revision a slot anchor pinned (RFC 0057 Phase 2)
type LibraryMethod = Extract<keyof LibraryMethods, `asset.${string}` | `library.${string}` | `entity.${string}` | `memory.${string}` | 'series.entityList' | 'slot.history'>
type Params<M extends LibraryMethod> = ReturnType<LibraryMethods[M]['params']['parse']>
type Result<M extends LibraryMethod> = ReturnType<LibraryMethods[M]['result']['parse']>

/**
 * Everything the panel needs from its host (apps/web today, apps/desktop later). library-ui never calls RPC
 * itself. Tab-specific needs live in MediaHost (media/host.ts, A2) and SettingsHost (settings/host.ts, B2).
 */
export type LibraryCoreHost = {
  call<M extends LibraryMethod>(method: M, params: Params<M>): Promise<Result<M>>
  /** Space events after the host's own dedupe by seq; returns an unsubscribe function */
  onEvent(listener: (event: SpaceEvent) => void): () => void
  onClose(): void
  sessions(): Promise<LibrarySession[]>
  /**
   * false: a host without project settings or library runs (a cloud project). The panel shows only its media tab, offers
   * no labeling run, and reads no settings. Absent means true.
   */
  settings?: boolean | undefined
  /** Stable project scope for preserving unsaved preview drafts across host object re-creation; falls back to the host reference. */
  draftScope?: string | object | undefined
  sendLibraryTask(task: LibraryTask): Promise<void>
  openSession(sessionId: string): void
}

/** agentKind and model let Memory settings show what an Organize memory run would use; model null is the agent default. */
export type LibrarySession = { sessionId: string; title: string; running: boolean; agentKind?: string | undefined; model?: string | null | undefined }
export type LibraryTask = { sessionId: string; runId: string; kind: LibraryRunKind; relabel: boolean }
