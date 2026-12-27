import { useEffect, useMemo, useRef, useState } from 'react'
import type { AssetVersionView, LibraryAsset } from '@vis/protocol'
import { describeError, isComposingKey, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { LibraryHost } from '../types'
import { AssetMetadataForm } from './AssetMetadataForm'
import { assetEditSession, revokeLabelEdits } from './asset-session'
import { mediaMessages } from './messages'
import { labelsOf } from './metadata'
import { labelsEditable } from './state'
import { useAssetEdit, useAssetRefresh, useTagFacets } from './use-asset-session'

/** The asset as a list returned it, with the order of that read (see beginRead) */
export type ListedAsset = { asset: LibraryAsset; read: number }

export function MediaDetail({ host, initial, entities, onClose }: { host: LibraryHost; initial: ListedAsset; entities: ReadonlyMap<string, string>; onClose(): void }) {
  const m = useMessages(mediaMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const scope = host.draftScope ?? host
  const { assetId } = initial.asset
  // Keyed by the asset, not by the object: the session is what follows newer records, and it keeps the draft when the drawer closes
  const session = useMemo(() => assetEditSession(scope, 'detail', initial.asset), [scope, assetId])
  const view = useAssetEdit(session)!
  const { asset, busy, dirty } = view
  const labels = labelsOf(asset)
  const [versions, setVersions] = useState<AssetVersionView[]>([asset.latest])
  const [error, setError] = useState<unknown>(null)
  const [archiveConfirm, setArchiveConfirm] = useState(false)
  const archiveDialog = useRef<HTMLDialogElement>(null)
  const drawer = useRef<HTMLDivElement>(null)
  const hostRef = useRef(host)
  hostRef.current = host
  const currentHost = () => hostRef.current
  const { facets, load } = useTagFacets(host)
  useEffect(() => { session.observe(initial.asset, initial.read) }, [session, initial])
  // Lists drop an asset that leaves their filter, so the open one also follows its own events
  useAssetRefresh(host, session, true)
  useEffect(() => {
    if (!archiveConfirm) return
    const previous = document.activeElement as HTMLElement | null
    const element = archiveDialog.current
    element?.showModal()
    return () => { element?.close(); previous?.focus() }
  }, [archiveConfirm])
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const tools = drawer.current?.closest('.library-panel')?.querySelector<HTMLElement>('.library-panel-tools')
    const wasInert = tools?.inert ?? false
    if (tools) tools.inert = true
    drawer.current?.focus()
    return () => { if (tools) tools.inert = wasInert; previous?.focus() }
  }, [])
  useEffect(() => {
    let active = true
    void host.versions(asset).then(versions => { if (active) setVersions(versions) }, error => { if (active) setError(error) })
    return () => { active = false }
  }, [host, asset.latest.assetVersionId])
  const editable = labelsEditable(host)
  useEffect(() => { if (!editable) revokeLabelEdits(scope) }, [editable, scope])
  // Labels can be withdrawn while the detail is open (a cloud role downgraded to viewer): an open archive
  // confirmation goes away with them, before it is shown again.
  if (!editable && archiveConfirm) setArchiveConfirm(false)
  const archive = (archived: boolean) => { void session.archive(currentHost, archived).then(saved => { if (saved && drawer.current) onClose() }) }
  return <div ref={drawer} tabIndex={-1} className="library-detail" role="region" aria-label={m.detail} onKeyDown={event => { if (event.key === 'Escape' && !isComposingKey(event.nativeEvent) && !busy && !archiveConfirm) { event.stopPropagation(); onClose() } }}>
    {/* A back arrow on the left, so it never reads as a second copy of the panel's own close button on the right. */}
    <header><button type="button" className="library-detail-back" aria-label={m.back} title={m.back} onClick={onClose}>←</button><h3>{m.detail}</h3></header>
    {asset.kind === 'image' ? <img className="library-detail-preview" src={host.assetUrl(asset.latest.assetVersionId)} alt={asset.displayName ?? ''} /> : asset.kind === 'video' ? <video className="library-detail-preview" controls poster={host.posterUrl(asset.latest.assetVersionId)} src={host.assetUrl(asset.latest.assetVersionId)} /> : <audio controls src={host.assetUrl(asset.latest.assetVersionId)} onPlay={event => {
      const current = event.currentTarget
      current.closest('.library-panel')?.querySelectorAll('audio').forEach(player => { if (player !== current) player.pause() })
    }} />}
    <AssetMetadataForm session={session} view={view} host={currentHost} editable={editable} facets={facets} loadFacets={load} />
    {asset.labeledBy === 'agent' && editable ? <button key={JSON.stringify(labels)} disabled={busy || dirty} onClick={() => { drawer.current?.focus(); void session.confirm(currentHost, labels) }}>{m.confirm}</button> : null}
    {view.recheck && editable ? <p role="alert">{m.recheck}</p> : null}
    <div className="library-media-chips">{asset.entityIds.map(id => entities.get(id)).filter(Boolean).map(entity => <span className="library-entity-chip" key={entity}>{entity}</span>)}</div>
    <h4>{m.versions(format.number(asset.versionCount))}</h4>
    <ul className="library-version-list">{versions.map(version => <li key={version.assetVersionId}><a href={host.assetUrl(version.assetVersionId)} target="_blank" rel="noreferrer">{m.version(format.number(version.version))}</a>{version.assetVersionId === asset.latest.assetVersionId ? <span>{m.latest}</span> : null}</li>)}</ul>
    <h4>{m.usage(format.number(asset.usage.count))}</h4>
    {asset.usage.nodeIds.length ? <ul className="library-usage-list">{asset.usage.nodeIds.map(id => <li key={id}><button onClick={() => host.focusNode(id)}>{host.nodeTitle(id) ?? m.node}</button></li>)}</ul> : <p className="library-muted">{m.noUsage}</p>}
    {asset.usage.count > asset.usage.nodeIds.length ? <small>{m.usageMore}</small> : null}
    {editable ? <button className="library-archive" disabled={busy} onClick={() => {
      if (!asset.archived) setArchiveConfirm(true)
      else archive(false)
    }}>{asset.archived ? m.restore : m.archive}</button> : null}
    {archiveConfirm ? <dialog ref={archiveDialog} className="vis-dialog library-dialog" aria-label={m.archiveTitle} onCancel={event => { if (busy) event.preventDefault(); else setArchiveConfirm(false) }}>
      <h2>{m.archiveTitle}</h2><p>{m.archiveNote}</p>
      {view.error ? <p role="alert">{describeError(view.error, locale)}</p> : null}
      <footer><button disabled={busy} onClick={() => setArchiveConfirm(false)}>{m.cancel}</button><button disabled={busy} onClick={() => archive(true)}>{m.archive}</button></footer>
    </dialog> : null}
    {error ? <p role="alert">{describeError(error, locale)}</p> : null}
  </div>
}
