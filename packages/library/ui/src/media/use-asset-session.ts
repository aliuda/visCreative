import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import type { LibraryCoreHost } from '../host'
import { beginRead, revokeLabelEdits, type AssetEditSession, type AssetEditView } from './asset-session'
import { findLibraryAsset, labelsEditable, refreshesAsset, type LabelsHost } from './state'

const nothing = () => () => {}
export function useAssetEdit(session: AssetEditSession | null): AssetEditView | null {
  return useSyncExternalStore(session?.subscribe ?? nothing, () => session?.view() ?? null, () => session?.view() ?? null)
}

type RefreshHost = LabelsHost & Pick<LibraryCoreHost, 'onEvent'>

/**
 * Rereads one asset on request. One read runs at a time and requests during it cause exactly one more. A request stays
 * owed until a read that started after it has finished, so neither a failure nor a new host object can lose it.
 */
function createReader(session: AssetEditSession, host: () => RefreshHost) {
  let wanted = 0
  let started = 0
  let done = 0
  let reading = false
  let stopped = false
  const run = async (): Promise<void> => {
    if (stopped || reading || wanted <= done) return
    reading = true
    started = wanted
    const from = host()
    const { asset } = session.view()
    const read = beginRead()
    let finished = false
    try {
      const fresh = await findLibraryAsset(from, { assetId: asset.assetId, kind: asset.kind, archivedHint: asset.archived, cancelled: () => stopped })
      finished = true
      if (fresh && !stopped) session.observe(fresh, read)
    } catch { /* What is on screen stays; the request is still owed. */ }
    reading = false
    if (finished) done = started
    // A failure is tried again at once only on another host object, never in a loop against the same one
    if (wanted > started || (!finished && host() !== from)) return run()
  }
  return { want() { wanted++ }, run, stop() { stopped = true } }
}

/**
 * Keeps the open asset current when an event names it, whatever list or filter it is in. `reconcile` also reads once at
 * the start, for an event that came before the listener.
 */
export function useAssetRefresh(host: RefreshHost, session: AssetEditSession | null, reconcile: boolean) {
  const hostRef = useRef(host)
  hostRef.current = host
  const reader = useRef<ReturnType<typeof createReader> | null>(null)
  // The reader belongs to the asset and outlives host objects, which are remade whenever the role changes
  useEffect(() => {
    if (!session) return
    const own = reader.current = createReader(session, () => hostRef.current)
    if (reconcile) own.want()
    return () => own.stop()
  }, [session, reconcile])
  useEffect(() => {
    if (!session) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = host.onEvent(event => {
      if (!refreshesAsset(event, session.assetId)) return
      reader.current?.want()
      clearTimeout(timer)
      timer = setTimeout(() => void reader.current?.run(), 100)
    })
    // Whatever the previous host object still owed, a pending timer included
    void reader.current?.run()
    return () => { clearTimeout(timer); off() }
  }, [host, session, reconcile])
}

const scopeKeys = new WeakMap<object, string>()
let scopeCount = 0
/** A React key for a draft scope: editors are remounted for another person or project, never handed over */
export function scopeKey(scope: string | object): string {
  if (typeof scope === 'string') return `s:${scope}`
  let key = scopeKeys.get(scope)
  if (!key) scopeKeys.set(scope, key = `o:${++scopeCount}`)
  return key
}
/** When the scope is replaced in place, nothing started under the old one may still be sent */
export function useScopeHandover(scope: string | object) {
  const previous = useRef(scope)
  useLayoutEffect(() => {
    if (previous.current !== scope) revokeLabelEdits(previous.current)
    previous.current = scope
  }, [scope])
}

export type TagFacet = { name: string; count: number }
/** Project tags for the suggestions, read when the Tags field is first used and again after they may have changed. */
export function useTagFacets(host: RefreshHost): { facets: readonly TagFacet[]; load(): void } {
  const [facets, setFacets] = useState<readonly TagFacet[]>([])
  const hostRef = useRef(host)
  hostRef.current = host
  const fresh = useRef(false)
  const generation = useRef(0)
  const editable = labelsEditable(host)
  useEffect(() => {
    const drop = () => { fresh.current = false; generation.current++ }
    if (!editable) { drop(); setFacets([]) }
    const off = host.onEvent(event => { if (event.type === 'asset.updated' || event.type === 'library.changed') drop() })
    return () => { drop(); off() }
  }, [host, editable])
  const load = useCallback(() => {
    if (fresh.current || !labelsEditable(hostRef.current)) return
    fresh.current = true
    const current = ++generation.current
    // Suggestions are a convenience: a host without facets, or a failed read, just offers none
    void hostRef.current.call('asset.list', { limit: 1, usage: 'all', archived: false }).then(
      page => { if (current === generation.current) setFacets(page.facets?.tags ?? []) },
      () => { if (current === generation.current) fresh.current = false },
    )
  }, [])
  return { facets, load }
}

/**
 * Keeps the keyboard in the form when the focused control goes away: a used suggestion, a resolved conflict button or a
 * Save that turned off would otherwise leave focus on the page, where the next key is a preview shortcut. After Save it
 * rests on the form rather than in a text field, so one Escape still closes the preview.
 */
export function useKeptFocus(root: RefObject<HTMLElement | null>, field: RefObject<HTMLElement | null>) {
  const focused = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const element = root.current
    if (!element) return
    const enter = (event: FocusEvent) => { focused.current = event.target as HTMLElement }
    const leave = (event: FocusEvent) => {
      const target = event.target as HTMLElement
      // Judged afterwards: a control that is being removed or turned off can report leaving first
      queueMicrotask(() => { if (focused.current === target && target.isConnected && !target.matches(':disabled') && !element.contains(document.activeElement)) focused.current = null })
    }
    element.addEventListener('focusin', enter)
    element.addEventListener('focusout', leave)
    return () => { element.removeEventListener('focusin', enter); element.removeEventListener('focusout', leave) }
  }, [root])
  useLayoutEffect(() => {
    const lost = focused.current
    if (!lost || (lost.isConnected && !lost.matches(':disabled'))) return
    focused.current = null
    if (document.activeElement === document.body || document.activeElement === lost || !document.activeElement) (lost.matches('[type=submit]') ? root : field).current?.focus({ preventScroll: true })
  })
}
