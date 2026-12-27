import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MediaKind } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { LibraryCoreHost } from '../host'
import { AssetMetadataForm } from './AssetMetadataForm'
import { assetEditSession, beginRead, revokeLabelEdits, type AssetEditSession } from './asset-session'
import type { MediaHost } from './host'
import { mediaMessages } from './messages'
import { findLibraryAsset, findLibraryAssetByVersion, labelsEditable } from './state'
import { scopeKey, useAssetEdit, useAssetRefresh, useScopeHandover, useTagFacets } from './use-asset-session'

export type PreviewAssetMetadataHost = Pick<LibraryCoreHost, 'call' | 'onEvent' | 'draftScope'> & Pick<MediaHost, 'labels' | 'labelsEditable'>
export type PreviewAssetMetadataProps = {
  host: PreviewAssetMetadataHost
  assetVersionId: string
  kind: MediaKind
}

/**
 * The Asset Library's label form inside the canvas preview's Details. It finds the asset behind the version on show;
 * versions of one asset share the form, and a different asset takes over without stealing keystrokes meant for the last.
 */
export function PreviewAssetMetadata(props: PreviewAssetMetadataProps) {
  const scope = props.host.draftScope ?? props.host
  useScopeHandover(scope)
  return <PreviewEditor key={scopeKey(scope)} scope={scope} {...props} />
}

/** One person's editor: every host object it ever sees has the same scope */
function PreviewEditor({ host, scope, assetVersionId, kind }: PreviewAssetMetadataProps & { scope: string | object }) {
  const m = useMessages(mediaMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [session, setSession] = useState<AssetEditSession | null>(null)
  const [resolved, setResolved] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [locked, setLocked] = useState(false)
  const [retry, setRetry] = useState(0)
  const section = useRef<HTMLElement>(null)
  const hostRef = useRef(host)
  hostRef.current = host
  const sessionRef = useRef(session)
  sessionRef.current = session
  const loading = useRef(true)
  const stale = useRef(false)
  const view = useAssetEdit(session)
  const editable = labelsEditable(host)
  const { facets, load } = useTagFacets(host)
  useAssetRefresh(host, session, false)

  useEffect(() => {
    // Before the asset is known any label event may be about it, so one more read follows the lookup
    return host.onEvent(event => { if (loading.current && (event.type === 'asset.updated' || event.type === 'library.changed')) stale.current = true })
  }, [host])
  useEffect(() => {
    let cancelled = false
    const isCancelled = () => cancelled
    loading.current = true
    stale.current = false
    let read = beginRead()
    findLibraryAssetByVersion(hostRef.current, assetVersionId, kind, { cancelled: isCancelled }).then(async found => {
      if (cancelled) return
      const next = found ? assetEditSession(scope, 'preview', found) : null
      if (found) next!.observe(found, read)
      loading.current = false
      if (next !== sessionRef.current) {
        const active = document.activeElement
        setLocked(Boolean(sessionRef.current && next && active && active !== section.current && section.current?.contains(active)))
        setSession(next)
      }
      setLoadError(null)
      setResolved(assetVersionId)
      if (!stale.current || !found) return
      read = beginRead()
      const fresh = await findLibraryAsset(hostRef.current, { assetId: found.assetId, kind: found.kind, archivedHint: found.archived, cancelled: isCancelled }).catch(() => undefined)
      if (fresh && !cancelled) next!.observe(fresh, read)
    }).catch(error => {
      if (cancelled) return
      loading.current = false
      setResolved(null)
      setLoadError(error)
    })
    return () => { cancelled = true }
  }, [assetVersionId, kind, retry])
  // Everything of this scope, also an asset shown before and a save whose editor is closed
  useEffect(() => { if (!editable) revokeLabelEdits(scope) }, [editable, scope])
  // The form gives way to an error or back: keep the keyboard in Details either way
  const hadFocus = useRef(false)
  useLayoutEffect(() => {
    if (hadFocus.current && (document.activeElement === document.body || !document.activeElement)) section.current?.focus({ preventScroll: true })
  }, [loadError, session])

  const missing = resolved === assetVersionId && !session
  return <section ref={section} tabIndex={-1} className="library-preview-tags" aria-label={m.metadata} data-unsaved-draft={editable && view?.dirty ? 'true' : undefined}
    onFocus={() => { hadFocus.current = true }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) hadFocus.current = false }}>
    {loadError
      ? <p role="alert">{describeError(loadError, locale)} <button type="button" onClick={() => { section.current?.focus({ preventScroll: true }); setLoadError(null); setRetry(value => value + 1) }}>{m.retry}</button></p>
      : missing
        ? <p className="library-muted">{m.assetUnavailable}</p>
        : <AssetMetadataForm session={session} view={view} host={() => hostRef.current} editable={editable} blocked={resolved !== assetVersionId} locked={locked} onUnlock={() => setLocked(false)} facets={facets} loadFacets={load}>
            {view && view.asset.usage.count > 1 ? <small className="library-shared-use">{m.sharedUse(format.number(view.asset.usage.count))}</small> : null}
          </AssetMetadataForm>}
  </section>
}
