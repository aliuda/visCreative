import type { MemoryAnchorView } from '@vis/protocol'
import { useMessages } from '@vis/ui-kit'
import { useEffect, useState } from 'react'
import type { MemoryLibraryHost } from './host'
import { LinkIcon } from './icons'
import { memoryMessages } from './messages'
import { anchorCompares, anchorLabel, anchorMedia, type AnchorMedia } from './model'
import { pinnedSlotVersion, slotMedia } from './preview'

/** What a chip click asks the tab to do; the tab owns the compare dialog and the settings tab switch. */
export type AnchorActions = { onShowSetting(name: string): void; onCompare(anchor: MemoryAnchorView): void }

/** The media a chip previews, read lazily for visual slots; null while unknown or when there is nothing to show. */
function useAnchorMedia(host: MemoryLibraryHost, anchor: MemoryAnchorView): AnchorMedia | null {
  const direct = anchorMedia(anchor)
  const [slot, setSlot] = useState<AnchorMedia | null>(null)
  useEffect(() => {
    if (direct !== 'slot' || anchor.pinnedRevision === null || !host.assetUrl) return
    let active = true
    void pinnedSlotVersion(host, anchor.targetId, anchor.pinnedRevision).then(version => { if (active) setSlot(slotMedia(version)) })
    return () => { active = false }
  }, [host, anchor.targetId, anchor.pinnedRevision, direct])
  return direct === 'slot' ? slot : direct
}

/** A small preview; a missing file falls back to the link glyph instead of a broken image. */
export function AnchorThumb({ host, media }: { host: MemoryLibraryHost; media: AnchorMedia | null }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [media?.assetVersionId])
  if (!media || failed || !host.assetUrl) return <LinkIcon />
  const src = media.kind === 'video' ? host.posterUrl?.(media.assetVersionId) : host.assetUrl(media.assetVersionId)
  if (!src) return <LinkIcon />
  // Decorative: the chip's own label names what it shows
  return <img className="memory-anchor-thumb" src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
}

export function AnchorChip({ host, anchor, actions }: { host: MemoryLibraryHost; anchor: MemoryAnchorView; actions: AnchorActions }) {
  const m = useMessages(memoryMessages)
  const label = anchorLabel(anchor, m.anchorUnnamed)
  const media = useAnchorMedia(host, anchor)
  const state = anchor.staleReason === 'gone' ? m.anchorGone : anchor.staleReason ? m.anchorChanged : ''
  // A deleted target keeps the preview the memory saved while its file still loads; otherwise the glyph stands in
  const content = <><AnchorThumb host={host} media={media} /><span>{label}</span>{state ? <em>{state}</em> : null}</>
  const live = anchor.staleReason !== 'gone'
  const className = `memory-anchor${media ? ' has-thumb' : ''}${anchor.staleReason ? ' is-stale' : ''}`
  if (live && anchor.targetKind === 'entity') return <button type="button" className={className} aria-label={m.showSetting(label)} onClick={() => actions.onShowSetting(anchor.frozen.name ?? label)}>{content}</button>
  // A compare still opens for a deleted version: it shows what the memory saved and says the current one is gone
  if (anchorCompares(anchor)) return <button type="button" className={className} aria-label={m.compareAnchor(label)} onClick={() => actions.onCompare(anchor)}>{content}</button>
  if (live && host.focusMemoryAnchor && anchor.targetKind !== 'asset_version') {
    return <button type="button" className={className} aria-label={m.focusAnchor(label)} onClick={() => host.focusMemoryAnchor!({ targetKind: anchor.targetKind, targetId: anchor.targetId })}>{content}</button>
  }
  return <span className={className}>{content}</span>
}
