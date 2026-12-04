import type { EffectiveCapabilities } from './collaboration'

/** What the surrounding host can do beyond the canvas socket (W4 spec §6.6). */
export type CloudHostFlags = { assetUpload: boolean; packageTransfer: boolean }
export const WEBSITE_HOST: CloudHostFlags = Object.freeze({ assetUpload: true, packageTransfer: false })
export const DESKTOP_HOST: CloudHostFlags = Object.freeze({ assetUpload: true, packageTransfer: true })

/**
 * The UI side of the capability matrix. The host enforces every row on its own; this only decides what the author is
 * offered. comment covers reply, resolve and review answers; edit covers layout, labels, undo/redo and review requests;
 * packageTransfer covers package download. Agents, generation, local files and MOV tasks are never offered.
 */
export type CloudCapabilities = {
  view: boolean
  mediaDownload: boolean
  comment: boolean
  edit: boolean
  assetUpload: boolean
  timelineExport: boolean
  packageTransfer: boolean
}

const MANAGERS = new Set<EffectiveCapabilities['role']>(['owner', 'admin', 'editor'])

/**
 * effective is absent on a host from before the capability handshake: it keeps today's behavior, where the host alone
 * refuses edits and nothing new (uploads, previews, downloads, export, transfer) is offered.
 */
export function deriveCloudCapabilities(effective: EffectiveCapabilities | undefined, host: CloudHostFlags): CloudCapabilities {
  if (!effective) return { view: true, mediaDownload: false, comment: true, edit: true, assetUpload: false, timelineExport: false, packageTransfer: false }
  const manager = MANAGERS.has(effective.role)
  // A read-only device scope (write: false) turns off every row that writes, transfers included: they need CanvasWrite.
  const edit = manager && effective.write
  return {
    view: true,
    mediaDownload: true,
    comment: effective.role !== 'viewer',
    edit,
    assetUpload: edit && effective.assetUpload && host.assetUpload,
    timelineExport: edit && effective.exportReady,
    packageTransfer: edit && host.packageTransfer,
  }
}
