import { useLayoutEffect, useMemo, useRef } from 'react'
import type { CanvasActions } from '@vis/canvas-ui'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { canvasActions, importToLocalHost, type ImportFile, type Notice } from './actions'
import { cloudCanvasMessages } from './cloud-canvas-messages'
import type { SpaceConnection } from './space'
import { createScriptSession, sendScriptRequest, type ScriptRequestRecord } from './script-actions'

type Bindings = {
  agents?: readonly import('@vis/protocol').AgentView[] | undefined
  locale: Locale
  openSession(id: string): void
  openPreviz?(id: string, panelId?: string): void
  openScene?(id: string): void
  previzDraft?(nodeId: string, text: string): void
  openWriting?(id: string, quote?: string): void
  importWriting?(at: { x: number; y: number }): void
  /** Shows the asset library; absent where the host has none beside the canvas */
  openLibrary?(): void
  openTimeline(id: string): void
  focus(id: string): void
  reference(ids: string[]): void
  selection(ids: string[]): void
  record(request: ScriptRequestRecord): void
  /** Clears host notices about one subject, such as a slot conflict the author resolved */
  dismissNotice?(key: string): void
  /** Where dropped and uploaded files go; the local web host's import route by default */
  importFile?: ImportFile | undefined
}

/**
 * Where files go when the workspace binds no transport: the local web host's import route, but never for a cloud
 * connection (it has mediaUrl), whose bytes may only travel through its own UploadClient.
 */
export function defaultImport(conn: SpaceConnection, locale: () => Locale): ImportFile {
  if (conn.mediaUrl) return async () => { throw new Error(messagesFor(cloudCanvasMessages, locale()).uploadsStopped) }
  return (file, spaceId) => importToLocalHost(conn, file, spaceId)
}

export function useCanvasCallbacks(conn: SpaceConnection, notify: (notice: Omit<Notice, 'id'>) => void, spaceId: string | undefined, bindings: Bindings): CanvasActions {
  const current = useRef(bindings)
  // Canvas invokes these from user events and passive effects, never from a child layout effect.
  useLayoutEffect(() => { current.current = bindings }, [bindings])
  // Waveform caches belong to the loader that fetched them (peaks.ts), so it stays one function per connection and
  // project instead of changing whenever the agents list or a binding does.
  const library = !!bindings.openLibrary
  const onPreview = useMemo(() => canvasActions(conn, notify).onPreview, [conn, spaceId])
  return useMemo(() => {
    const { generationOperations: _operations, ...callbacks } = canvasActions(conn, notify, () => current.current.locale, key => current.current.dismissNotice?.(key),
      (file, spaceId) => (current.current.importFile ?? defaultImport(conn, () => current.current.locale))(file, spaceId))
    return {
      ...callbacks,
      onPreview,
      agents: bindings.agents,
      onAssembleScriptTimeline: async nodeId => {
        const created = await callbacks.onAssembleScriptTimeline!(nodeId)
        current.current.focus(created)
        return created
      },
      onOpenPreviz: (id, panelId) => current.current.openPreviz?.(id, panelId),
      onOpenScene: id => current.current.openScene?.(id),
      onPrevizDraft: (id, text) => current.current.previzDraft?.(id, text),
      onOpenWriting: (id, quote) => current.current.openWriting?.(id, quote),
      onImportWriting: at => current.current.importWriting?.(at),
      onOpenTimeline: id => current.current.openTimeline(id),
      onCreateScriptSession: agentKind => createScriptSession(conn, agentKind),
      onOpenSession: id => current.current.openSession(id),
      onScriptAgent: request => sendScriptRequest(conn, request, current.current.locale, record => current.current.record(record)),
      onSelectionChange: ids => current.current.selection(ids),
      onReference: ids => current.current.reference(ids),
      ...(library ? { onOpenLibrary: () => current.current.openLibrary?.() } : {}),
    }
  }, [conn, notify, spaceId, bindings.agents, onPreview, library])
}
