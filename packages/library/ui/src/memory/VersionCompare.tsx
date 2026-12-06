import type { MemoryAnchorView, SlotVersionView } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { useEffect, useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import type { MemoryLibraryHost } from './host'
import { memoryMessages } from './messages'
import { anchorLabel, type AnchorMedia } from './model'
import { currentSlotVersion, pinnedSlotVersion, slotMedia } from './preview'

/**
 * One side of the compare. gone: the target no longer exists, so only the label the memory saved remains. failed: the
 * lookup itself failed, which says nothing about which version is current.
 */
type Side = { state: 'loading' } | { state: 'gone' } | { state: 'failed' } | { state: 'shown'; version: number; media?: AnchorMedia | undefined; text?: string | undefined; id: string }

// Only a missing target means gone; any other refusal is a lookup that can be tried again
const missing = (error: unknown) => (error as { code?: unknown } | null)?.code === 'not_found'

const TEXT_PREVIEW = 2000

function slotSide(version: SlotVersionView | null): Side {
  if (!version) return { state: 'gone' }
  const media = slotMedia(version) ?? undefined
  const text = version.content.type === 'text' ? version.content.body.slice(0, TEXT_PREVIEW) : undefined
  return { state: 'shown', version: version.revision, media, text, id: String(version.revision) }
}

/**
 * The version an anchor pinned beside the current one, so the author can see whether a decision still holds. Media
 * and text are shown as stored; nothing here edits the canvas or the memory.
 */
export function VersionCompare({ host, anchor, onClose }: { host: MemoryLibraryHost; anchor: MemoryAnchorView; onClose(): void }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const label = anchorLabel(anchor, m.anchorUnnamed)
  const [pinned, setPinned] = useState<Side>({ state: 'loading' })
  const [current, setCurrent] = useState<Side>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    const set = (pinnedSide: Side, currentSide: Side) => { if (active) { setPinned(pinnedSide); setCurrent(currentSide) } }
    setCurrent({ state: 'loading' })
    void (async () => {
      if (anchor.targetKind === 'asset_version') {
        const media = (kind: string, id: string): AnchorMedia | undefined => kind === 'image' || kind === 'video' ? { kind, assetVersionId: id } : undefined
        let version
        try { version = await host.call('asset.get', { assetVersionId: anchor.targetId }) } catch (error) {
          return set(missing(error) ? { state: 'gone' } : { state: 'failed' }, missing(error) ? { state: 'gone' } : { state: 'failed' })
        }
        const pinnedSide: Side = { state: 'shown', version: version.version, media: media(version.kind, version.assetVersionId), id: version.assetVersionId }
        // The pinned side stays visible when only the current version cannot be read; nothing is claimed about it then
        const all = await host.call('asset.versions', { assetId: version.assetId }).then(result => result.versions, () => null)
        if (!all) return set(pinnedSide, { state: 'failed' })
        const latest = all.reduce((best, item) => item.version > best.version ? item : best, version)
        set(pinnedSide, { state: 'shown', version: latest.version, media: media(latest.kind, latest.assetVersionId), id: latest.assetVersionId })
      } else if (anchor.targetKind === 'slot' && anchor.pinnedRevision !== null) {
        const [then, now] = await Promise.all([
          pinnedSlotVersion(host, anchor.targetId, anchor.pinnedRevision),
          currentSlotVersion(host, anchor.targetId).then(version => slotSide(version), error => (missing(error) ? { state: 'gone' } : { state: 'failed' }) as Side),
        ])
        set(slotSide(then), anchor.staleReason === 'gone' ? { state: 'gone' } : now)
      } else set({ state: 'gone' }, { state: 'gone' })
    })()
    return () => { active = false }
  }, [host, anchor.targetKind, anchor.targetId, anchor.pinnedRevision, anchor.staleReason, attempt])
  // Equal only after both lookups succeeded: a failed read of the current version proves nothing
  const same = pinned.state === 'shown' && current.state === 'shown' && pinned.id === current.id
  const canFind = anchor.targetKind === 'slot' && anchor.staleReason !== 'gone' && !!host.focusMemoryAnchor
  return <SettingsDialog title={m.compareTitle(label)} onClose={onClose} footer={<>
    {canFind ? <button type="button" onClick={() => { host.focusMemoryAnchor!({ targetKind: anchor.targetKind, targetId: anchor.targetId }); onClose() }}>{m.compareFind}</button> : null}
    <button type="button" className="is-primary" onClick={onClose}>{m.close}</button>
  </>}>
    <div className="memory-compare">
      {anchor.role === 'rejected' ? <p className="memory-hint">{m.compareRejected}</p> : null}
      <div className="memory-compare-pair">
        <CompareSide host={host} title={m.comparePinned} side={pinned} alt={label} versionLabel={version => m.revision(format.number(version))} />
        <CompareSide host={host} title={m.compareCurrent} side={current} alt={label} versionLabel={version => m.revision(format.number(version))} onRetry={() => setAttempt(n => n + 1)} />
      </div>
      <p role="status" className="memory-hint">{same ? m.compareSame : pinned.state === 'shown' && current.state === 'gone' ? m.compareGone : ''}</p>
    </div>
  </SettingsDialog>
}

function CompareSide({ host, title, side, alt, versionLabel, onRetry }: { host: MemoryLibraryHost; title: string; side: Side; alt: string; versionLabel(version: number): string; onRetry?(): void }) {
  const m = useMessages(memoryMessages)
  const [failed, setFailed] = useState(false)
  const media = side.state === 'shown' ? side.media : undefined
  useEffect(() => setFailed(false), [media?.assetVersionId])
  return <figure className="memory-compare-side" aria-label={title}>
    <figcaption><strong>{title}</strong>{side.state === 'shown' ? <span>{versionLabel(side.version)}</span> : null}</figcaption>
    <div className="memory-compare-frame">
      {side.state === 'loading' ? <p role="status">{m.loading}</p>
        : side.state === 'gone' ? <p>{m.compareMissing}</p>
        : side.state === 'failed' ? <div role="alert"><p>{m.compareLookupFailed}</p>{onRetry ? <button type="button" onClick={onRetry}>{m.retry}</button> : null}</div>
        : media && host.assetUrl && !failed ? media.kind === 'image'
          ? <img src={host.assetUrl(media.assetVersionId)} alt={alt} onError={() => setFailed(true)} />
          : <video controls preload="metadata" poster={host.posterUrl?.(media.assetVersionId)} src={host.assetUrl(media.assetVersionId)} aria-label={alt} onError={() => setFailed(true)} />
        : side.text !== undefined ? <p className="memory-compare-text">{side.text}</p>
        : <p>{m.compareNoPreview}</p>}
    </div>
  </figure>
}
