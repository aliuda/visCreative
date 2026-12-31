import type { ReactNode } from 'react'
import type { PassageShot } from './sources'
import type { MethodParams, SeriesView, MethodResult, NodeView, WritingImportPreview, TextProposal, TextEditRef } from '@vis/protocol'

export type WritingHost = {
  node: NodeView
  scripts?: readonly string[] | undefined
  sourceQuote?: string | undefined
  shots?: readonly PassageShot[] | undefined
  openShot?(shot: PassageShot): Promise<void>
  series?: { seriesId: string; name: string; episode: number } | undefined
  seriesList?(): Promise<SeriesView[]>
  split?(params: Omit<MethodParams<'writing.split'>, 'nodeId'>): Promise<MethodResult<'writing.split'>>
  proposals?: readonly TextProposal[]
  session?: { title: string; working: boolean }
  /** Asks the linked Agent session; without it the editor offers no Agent actions, as on a host without sessions */
  sendSelection?(action: 'rewrite' | 'continue' | 'expand' | 'ask' | 'shots' | 'extract', chapter: string, selection: string, instruction: string): Promise<void>
  /**
   * The host's own Agent sessions panel beside the page. With it the page is not modal, since the author moves between
   * both; without it (a cloud project, or an embedded page that already sits beside the panel) nothing here opens one.
   */
  agentPanel?: { open: boolean; toggle(): void; show(): void } | undefined
  /** A control of the host for a panel of its own beside the page. The page covers the app's header, where that control usually is. */
  sideControl?: ReactNode
  rejectEdits?(edits: TextEditRef[]): Promise<void>
  commit(body: string, expectedRevision: number, review?: { requestId: string; edits: TextEditRef[] }): Promise<'ok' | 'conflict'>
  history(beforeRevision?: number): Promise<MethodResult<'slot.history'>>
  /** Reads a document to import; without it the editor offers no import, as on a host that takes no local files */
  upload?(file: File): Promise<WritingImportPreview>
  lastWriter?(): string | undefined
  onClose(): void
  /** RFC 0059: the work page embeds the editor as a region, with no close button and no heading outline beside it */
  embedded?: boolean
  /** Receives the draft flush while mounted, so switching chapters can save first and hold on a conflict */
  bindFlush?(flush: (() => Promise<boolean>) | null): void
  /** RFC 0059: a pinned source copy reads only; the reason and an optional way to the editable original show above the text */
  readOnly?: { reason: string; action?: { label: string; run(): void } } | undefined
  /** Turn into a work: offered with the saved body and its revision, after a flush */
  turnIntoWork?(body: string, revision: number): void
}
