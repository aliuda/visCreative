import type { AssetVersionView, LibraryAsset } from '@vis/protocol'

export const LIBRARY_ASSET_MIME = 'application/x-vis-library-asset'

export type MediaHost = {
  assetUrl(assetVersionId: string): string
  posterUrl(assetVersionId: string): string
  /** A small cached still of an image. Absent: this host has none, and the grid draws originals. */
  thumbnailUrl?(assetVersionId: string): string
  /** Absent: this host takes no new files, so the panel offers no import and ignores dropped files */
  importFiles?(files: File[]): Promise<void>
  /** false: names, categories, tags and archiving are shown read-only, as for a role that may not edit. Absent means true. */
  labels?: boolean | undefined
  focusNode(nodeId: string): void
  nodeTitle(nodeId: string): string | undefined
  versions(asset: LibraryAsset): Promise<AssetVersionView[]>
  entityId?: string | undefined
  showMedia(entityId?: string): void
}
