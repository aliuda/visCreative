import type { AssetVersionView, LocalImageRef, ResolvedAssetPath, TranscriptItem } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { localizedToolLabel } from './activity'
import { sessionMessages } from './messages'
import { SessionIcon } from './SessionIcon'
import { viewedImagePaths, type ImageTranscriptGroup, type ToolCall } from './toolGroups'
import { useAutoExpand } from './useAutoExpand'

// local: an unregistered image this session's Agent viewed, or one inside its project root or working directory, shown read-only by handle
export type ViewedImageResolution = { status: 'pending' } | { status: 'ready'; asset: ResolvedAssetPath | null; local?: LocalImageRef | null } | { status: 'error'; error: unknown }
export type ViewedImageHost = {
  resolveViewedPaths?: ((paths: string[], sessionId?: string) => Promise<{ results: (ResolvedAssetPath | null)[]; local?: (LocalImageRef | null)[] | undefined }>) | undefined
  localImageUrl?: ((handle: string) => string) | undefined
  importLocalImage?: ((handle: string) => Promise<AssetVersionView>) | undefined
  onAssetVersionsChanged?: ((listener: (assetIds: readonly string[]) => void) => () => void) | undefined
  locateViewedAsset?: ((assetVersionId: string) => boolean) | undefined
}
const EMPTY_RESOLUTIONS: ReadonlyMap<string, ViewedImageResolution> = new Map()
type SessionImageCache = {
  entries: Map<string, ViewedImageResolution>
  retried: Set<string>
  // Local handles that failed once (load or import) and had their paths resolved again; handles live only in studiod memory
  reissued: Set<string>
  // Destinations the Markdown renderer asked for, as its parser produced them (see AgentMarkdown)
  markdown: Set<string>
  // Whether a path was a viewed image when it was last requested: a later view grants what was a miss before
  requestedViewed: Map<string, boolean>
  assetChanges: Map<string, number>
}

// asset.resolvePaths accepts paths up to this length; one longer path would fail the whole batch
const MAX_PATH = 4096

export type ViewedImagePaths = {
  resolutions: ReadonlyMap<string, ViewedImageResolution>
  /** A local handle failed (studiod restarted or the handle expired): resolve its paths once more for a new handle. */
  reissueLocal(handle: string): void
  /** Local destinations the Markdown renderer wants resolved. */
  requestMarkdown(sources: readonly string[]): void
}

/** Share one path cache and request batch across all image groups, including historical turns. */
export function useViewedImagePaths(sessionId: string | null, items: readonly TranscriptItem[], host: ViewedImageHost): ViewedImagePaths {
  const sessions = useRef(new Map<string, SessionImageCache>())
  const active = useRef<{ sessionId: string | null; cache: SessionImageCache | null }>({ sessionId: null, cache: null })
  if (active.current.sessionId !== sessionId) {
    let cache: SessionImageCache | null = null
    if (sessionId) {
      cache = sessions.current.get(sessionId) ?? { entries: new Map(), retried: new Set(), reissued: new Set(), markdown: new Set(), requestedViewed: new Map(), assetChanges: new Map() }
      cache.retried.clear()
      cache.reissued.clear()
      sessions.current.delete(sessionId)
      sessions.current.set(sessionId, cache)
      if (sessions.current.size > 4) sessions.current.delete(sessions.current.keys().next().value!)
    }
    active.current = { sessionId, cache }
  }
  const cache = active.current.cache
  const viewed = useMemo(() => new Set(items.flatMap(item => item.kind === 'tool_call' || item.kind === 'tool_result' ? viewedImagePaths({ call: item }) ?? [] : [])), [items])
  const resolver = useRef(host.resolveViewedPaths)
  resolver.current = host.resolveViewedPaths
  const epoch = useRef(0)
  const [revision, refresh] = useState(0)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const notify = () => { if (mounted.current) refresh(value => value + 1) }
  useEffect(() => {
    return host.onAssetVersionsChanged?.(assetIds => {
      const changed = new Set(assetIds)
      const changedAt = ++epoch.current
      let activeInvalidated = false
      for (const cache of sessions.current.values()) {
        for (const id of changed) cache.assetChanges.set(id, changedAt)
        for (const [path, entry] of cache.entries) {
          if (entry.status === 'ready' && entry.asset && changed.has(entry.asset.assetId)) {
            cache.entries.delete(path)
            if (active.current.cache === cache) activeInvalidated = true
          }
        }
      }
      if (activeInvalidated) notify()
    })
  }, [host.onAssetVersionsChanged])
  useEffect(() => {
    if (!cache || !sessionId) return
    const paths = [...viewed, ...[...cache.markdown].filter(path => !viewed.has(path))]
    const missing = paths.filter(path => {
      const entry = cache.entries.get(path)
      if (!entry) return true
      if (entry.status === 'error') return !cache.retried.has(path)
      // Named before the Agent viewed it: that miss, or its request still in flight, predates the grant the view adds
      return viewed.has(path) && cache.requestedViewed.get(path) === false && !(entry.status === 'ready' && (entry.asset || entry.local))
    })
    for (const path of missing) if (cache.entries.get(path)?.status === 'error') cache.retried.add(path)
    for (let start = 0; start < missing.length; start += 64) {
      const batch = missing.slice(start, start + 64)
      const pending: ViewedImageResolution = { status: 'pending' }
      for (const path of batch) {
        cache.entries.set(path, pending)
        cache.requestedViewed.set(path, viewed.has(path))
      }
      const requestedAt = epoch.current
      const request = resolver.current ? resolver.current(batch, sessionId) : Promise.resolve({ results: batch.map(() => null), local: undefined })
      void request.then(({ results, local }) => {
        if (!mounted.current || sessions.current.get(sessionId) !== cache) return
        batch.forEach((path, index) => {
          if (cache.entries.get(path) !== pending) return
          const asset = results[index] ?? null
          // A delayed reply must not restore metadata invalidated while the request was in flight.
          if (asset && (cache.assetChanges.get(asset.assetId) ?? 0) > requestedAt) cache.entries.delete(path)
          else cache.entries.set(path, { status: 'ready', asset, local: asset ? null : local?.[index] ?? null })
        })
        if (active.current.cache === cache) notify()
      }, error => {
        if (!mounted.current || sessions.current.get(sessionId) !== cache) return
        for (const path of batch) if (cache.entries.get(path) === pending) cache.entries.set(path, { status: 'error', error })
        if (active.current.cache === cache) notify()
      })
    }
  }, [cache, sessionId, viewed, revision])
  const reissueLocal = useRef((handle: string) => {
    const current = active.current.cache
    // Once per handle: studiod answers the same handle again only while it is still valid, so this cannot loop
    if (!current || current.reissued.has(handle)) return
    current.reissued.add(handle)
    let dropped = false
    for (const [path, entry] of current.entries) {
      if (entry.status !== 'ready' || entry.local?.handle !== handle) continue
      current.entries.delete(path)
      dropped = true
    }
    if (dropped) notify()
  }).current
  const requestMarkdown = useRef((sources: readonly string[]) => {
    const current = active.current.cache
    if (!current) return
    let added = false
    for (const source of sources) {
      if (source.length > MAX_PATH || !isLocalImageSource(source) || current.markdown.has(source)) continue
      current.markdown.add(source)
      added = true
    }
    if (added) notify()
  }).current
  return { resolutions: cache?.entries ?? EMPTY_RESOLUTIONS, reissueLocal, requestMarkdown }
}

const missingHandle = (error: unknown) => (error as { data?: { reason?: unknown } } | null)?.data?.reason === 'asset.local_image_not_found'

/**
 * Import state shared by every button for the same local image (its tile and its inline copies): one request at a time
 * per handle, all of them disabled meanwhile. An expired handle resolves its path again, so the next click uses a fresh one.
 */
export function useLocalImageImport(importLocalImage: ViewedImageHost['importLocalImage'], reissueLocal: (handle: string) => void) {
  const [imported, setImported] = useState<ReadonlyMap<string, ResolvedAssetPath>>(new Map())
  const [importing, setImporting] = useState<ReadonlySet<string>>(new Set())
  const inFlight = useRef(new Map<string, Promise<void>>())
  const onImportLocal = useMemo(() => importLocalImage ? (handle: string) => {
    const running = inFlight.current.get(handle)
    if (running) return running
    setImporting(current => new Set(current).add(handle))
    const request = importLocalImage(handle).then(view => {
      setImported(current => new Map(current).set(handle, { assetId: view.assetId, assetVersionId: view.assetVersionId, kind: 'image', ...(view.displayName ? { displayName: view.displayName } : {}) }))
    }, error => {
      if (missingHandle(error)) reissueLocal(handle)
      throw error
    }).finally(() => {
      inFlight.current.delete(handle)
      setImporting(current => { const next = new Set(current); next.delete(handle); return next })
    })
    inFlight.current.set(handle, request)
    return request
  } : undefined, [importLocalImage, reissueLocal])
  return { imported, importing, onImportLocal }
}

const payload = (item: TranscriptItem | undefined) => (item?.payload ?? {}) as { name?: string; input?: unknown; text?: unknown; isError?: boolean }
const callState = (pair: ToolCall) => payload(pair.result).isError ? 'error' : pair.call && !pair.result ? 'pending' : 'success'
const basename = (path: string) => path.split(/[/\\]/).at(-1) || path

export type ViewedImagesProps = {
  resolutions: ReadonlyMap<string, ViewedImageResolution>
  assetUrl(assetVersionId: string): string
  onOpenAsset(assetVersionId: string): void
  /** Opens a read-only local image larger, in the same preview an asset opens in */
  onOpenLocal?: ((handle: string, name: string) => void) | undefined
  /** Local image handles the author imported in this panel, with the registered version to show instead */
  imported?: ReadonlyMap<string, ResolvedAssetPath> | undefined
  localImageUrl?: ((handle: string) => string) | undefined
  onImportLocal?: ((handle: string) => Promise<void>) | undefined
  /** Handles with an import in flight; every button for them is disabled */
  importing?: ReadonlySet<string> | undefined
  onLocalImageError?: ((handle: string) => void) | undefined
  /** Local destinations a Markdown image wants resolved */
  onMarkdownImages?: ((sources: readonly string[]) => void) | undefined
}

/** Agent Markdown shows an image only for a destination these resolutions answered; everything else stays text or a link. */
export const MarkdownImageContext = createContext<ViewedImagesProps | null>(null)
export const useMarkdownImages = () => useContext(MarkdownImageContext)

/** Destinations that can name a local file: absolute paths and file URLs. Web and relative URLs are never resolved. */
export const isLocalImageSource = (src: string) => /^(?:file:|[A-Za-z]:[\\/]|\/(?![\\/]))/i.test(src)

/**
 * The paths a Markdown image src may name, taken from the parser's own src so parentheses, reference definitions and
 * escapes read exactly as rendered. The parser percent-encodes destinations, while an Agent may have written either a
 * literal path (`my file.png`, `100%.png`) or an encoded one (`my%20file.png`), so both the src and its decoding are
 * candidates; whichever studiod grants is shown. Empty for anything that is not a local path or file URL.
 */
export function localImageCandidates(src: string): string[] {
  let decoded = src
  try { decoded = decodeURI(src) } catch { /* keep the src as given */ }
  return [...new Set([decoded, src])].filter(isLocalImageSource)
}

export type ShownImage = { kind: 'asset'; assetVersionId: string; name?: string | undefined } | { kind: 'local'; handle: string; name: string }

/** What to display for a resolved path: a registered or just-imported version first, else a read-only local image. */
export function shownImage(resolution: ViewedImageResolution | undefined, host: Pick<ViewedImagesProps, 'imported' | 'localImageUrl'>): ShownImage | null {
  if (resolution?.status !== 'ready') return null
  if (resolution.asset) return { kind: 'asset', assetVersionId: resolution.asset.assetVersionId, name: resolution.asset.displayName }
  const local = resolution.local
  if (!local || !host.localImageUrl) return null
  const imported = host.imported?.get(local.handle)
  return imported ? { kind: 'asset', assetVersionId: imported.assetVersionId, name: imported.displayName ?? local.displayName } : { kind: 'local', handle: local.handle, name: local.displayName }
}

/** A read-only local image; a button that opens it larger when the host can, kept apart from the import button beside it */
export function LocalImage({ src, name, handle, host, onFailed }: { src: string; name: string; handle: string; host: Pick<ViewedImagesProps, 'onOpenLocal' | 'onLocalImageError'>; onFailed(): void }) {
  const image = <img src={src} alt={name} aria-label={name} loading="lazy" onError={() => { onFailed(); host.onLocalImageError?.(handle) }} />
  const open = host.onOpenLocal
  return open ? <button type="button" className="vis-local-open" aria-label={name} onClick={() => open(handle, name)}>{image}</button> : image
}

/** busy: an import of this handle started from another button (the tile or another inline copy) is still running */
export function ImportLocalButton({ handle, name, onImport, busy = false }: { handle: string; name: string; onImport(handle: string): Promise<void>; busy?: boolean | undefined }) {
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const [state, setState] = useState<{ status: 'idle' | 'pending' } | { status: 'error'; error: unknown }>({ status: 'idle' })
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  const run = async () => {
    setState({ status: 'pending' })
    try { await onImport(handle) } catch (error) { if (mounted.current) setState({ status: 'error', error }); return }
    if (mounted.current) setState({ status: 'idle' })
  }
  const pending = busy || state.status === 'pending'
  const failed = !pending && state.status === 'error'
  return <button type="button" className={`vis-local-import${failed ? ' is-error' : ''}`} aria-label={m.importToLibraryNamed(name)} disabled={pending}
    title={failed ? describeError(state.error, locale) : m.localImageHint} onClick={() => void run()}>
    {pending ? m.importingToLibrary : failed ? m.importToLibraryFailed : m.importToLibrary}
  </button>
}

export function ViewedImages({ group, expanded, onToggle, ...host }: ViewedImagesProps & { group: ImageTranscriptGroup; expanded: boolean; onToggle(): void }) {
  const m = useMessages(sessionMessages)
  const format = useFormat()
  const disclosure = useAutoExpand(expanded, onToggle)
  const [all, setAll] = useState(false)
  const states = new Map<string, ReturnType<typeof callState>>()
  for (const pair of group.calls) for (const path of viewedImagePaths(pair) ?? []) {
    const state = callState(pair)
    const previous = states.get(path)
    if (!previous || state === 'success' || previous === 'error' && state === 'pending') states.set(path, state)
  }
  const count = [...states.values()].filter(state => state === 'success').length
  const limited = !all && group.paths.length > 12
  return <details ref={disclosure.ref} className="vis-item is-tool vis-tool-group vis-viewed-images" aria-label={m.viewedImages(format.number(count))} data-history-items={JSON.stringify(group.calls.flatMap(pair => [pair.call?.itemId, pair.result?.itemId].filter(Boolean)))} onToggle={disclosure.onToggle}>
    <summary className="vis-tool-group-summary" onClick={disclosure.onSummaryClick}>
      <SessionIcon kind="image" /><span>{m.viewedImages(format.number(count))}</span><span className="vis-tool-chevron"><SessionIcon kind="chevron" /></span>
    </summary>
    <div className="vis-viewed-grid">
      {(limited ? group.paths.slice(0, 11) : group.paths).map(path => <ViewedImageTile key={path} path={path} state={states.get(path)!} {...host} />)}
      {limited ? <button type="button" className="vis-viewed-tile vis-viewed-more" aria-label={m.moreViewedImages(format.number(group.paths.length - 11))} onClick={() => { setAll(true); onToggle() }}>{m.viewedImagesOverflow(format.number(group.paths.length - 11))}</button> : null}
    </div>
    <details className="vis-viewed-details" onToggle={onToggle}>
      <summary>{m.viewedImagesDetails}</summary>
      <div className="vis-tool-calls">{group.calls.map(pair => <ImageCallDetails key={pair.call?.itemId ?? pair.result?.itemId} pair={pair} onToggle={onToggle} />)}</div>
    </details>
  </details>
}

function ViewedImageTile({ path, state, ...host }: ViewedImagesProps & { path: string; state: ReturnType<typeof callState> }) {
  const { resolutions, assetUrl, onOpenAsset } = host
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const resolution = resolutions.get(path)
  const shown = shownImage(resolution, host)
  const asset = shown?.kind === 'asset' ? shown : null
  const local = shown?.kind === 'local' ? shown : null
  const src = asset ? assetUrl(asset.assetVersionId) : local ? host.localImageUrl!(local.handle) : ''
  const [failedSrc, setFailedSrc] = useState<string>()
  const failed = state === 'error' || resolution?.status === 'error' || !!src && failedSrc === src
  const pending = !failed && (state === 'pending' || !resolution || resolution.status === 'pending')
  const name = shown?.name || basename(path)
  // studiod answers the same way for a file outside the project and one deleted since; only a tile that showed it knows which
  const [wasLocal, setWasLocal] = useState(false)
  if (local && !wasLocal) setWasLocal(true)
  if (!pending && !failed && local) return <span className="vis-viewed-tile vis-viewed-thumb vis-viewed-local" title={`${name}\n${m.localImageHint}`}>
    <LocalImage src={src} name={name} handle={local.handle} host={host} onFailed={() => setFailedSrc(src)} />
    {host.onImportLocal ? <ImportLocalButton handle={local.handle} name={name} onImport={host.onImportLocal} busy={host.importing?.has(local.handle)} /> : null}
  </span>
  if (!pending && !failed && asset) return <button type="button" className="vis-viewed-tile vis-viewed-thumb" aria-label={name} title={name} onClick={() => onOpenAsset(asset.assetVersionId)}>
    <img src={src} alt={name} aria-label={name} loading="lazy" onError={() => setFailedSrc(src)} />
  </button>
  const label = failed ? m.viewedImageFailed : pending ? m.viewingImages : wasLocal ? m.localImageGone : m.notProjectAsset
  if (pending) return <span className="vis-viewed-tile vis-viewed-placeholder is-pending" role="img" aria-label={label} aria-busy="true" title={path} />
  return <span className={`vis-viewed-tile vis-viewed-placeholder is-${failed ? 'error' : 'unresolved'}`} role="img" aria-label={label} title={resolution?.status === 'error' ? `${path}\n${describeError(resolution.error, locale)}` : path}>
    <SessionIcon kind="image" /><span className="vis-viewed-filename">{basename(path)}</span>
    <span className="vis-viewed-placeholder-label">{label}</span>
  </span>
}

function ImageCallDetails({ pair, onToggle }: { pair: ToolCall; onToggle(): void }) {
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const raw = payload(pair.call).name ?? payload(pair.result).name
  const name = raw ? localizedToolLabel(raw, locale) ?? raw : m.toolResult
  const state = callState(pair)
  const input = payload(pair.call).input
  const preview = JSON.stringify(input) ?? ''
  const result = payload(pair.result).text
  return <details className={`vis-tool-call is-${state}`} onToggle={onToggle}>
    <summary><svg className={`vis-tool-status is-${state}`} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      {state === 'error' ? <path d="m4 4 8 8M12 4l-8 8" /> : state === 'pending' ? <circle cx="8" cy="8" r="5.5" strokeDasharray="24 11" /> : <path d="m3 8 3 3 7-7" />}
    </svg><span className="vis-tool-name">{name}</span>{preview ? <span className="vis-tool-preview">{preview.slice(0, 60)}{preview.length > 60 ? '…' : ''}</span> : null}<span className="vis-tool-chevron"><SessionIcon kind="chevron" /></span></summary>
    {pair.call ? <pre>{JSON.stringify(input, null, 2)}</pre> : null}
    {pair.result ? <pre className="vis-tool-result">{typeof result === 'string' ? result : JSON.stringify(result, null, 2)}</pre> : null}
  </details>
}
