import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { LibraryAsset, MediaKind } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { LibraryHost } from '../types'
import { beginRead } from './asset-session'
import { listParams, mergePage, refreshesMedia, type AssetPage, type MediaFilters } from './state'
import { mediaMessages } from './messages'
import { VirtualMedia } from './VirtualMedia'

/** Which ends of a one-line scroller hold more, as `data-more`, for the fade in library.css */
function useScrollEdges(row: RefObject<HTMLElement | null>, content: string) {
  useLayoutEffect(() => {
    const element = row.current
    if (!element) return
    const update = () => {
      const left = element.scrollLeft > 1, right = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
      element.dataset.more = [left ? 'start' : '', right ? 'end' : ''].filter(Boolean).join(' ')
    }
    update()
    element.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => { element.removeEventListener('scroll', update); observer.disconnect() }
  }, [row, content])
}

export function MediaSection({ kind, host, filters, selected, entities, onSelect, onOpen, onFacets, onItems }: {
  kind: MediaKind; host: LibraryHost; filters: MediaFilters; selected: ReadonlySet<string>; entities: ReadonlyMap<string, string>
  onSelect(asset: LibraryAsset): void; onOpen(asset: LibraryAsset): void; onFacets(kind: MediaKind, facets: AssetPage['facets']): void
  /** read orders these records against direct reads of the open asset (see beginRead) */
  onItems(items: LibraryAsset[], read: number): void
}) {
  const m = useMessages(mediaMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [category, setCategory] = useState<string | null>()
  const [collapsed, setCollapsed] = useState(false)
  const [page, setPage] = useState<AssetPage>({ items: [] })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const generation = useRef(0)
  const pages = useRef(1)
  const pending = useRef(false)
  const params = listParams(filters, kind, category)
  const paramsKey = JSON.stringify(params)
  const load = useCallback(async (append = false, cursor?: string) => {
    const epoch = ++generation.current
    const read = beginRead()
    pending.current = true
    setLoading(true)
    setError(null)
    try {
      let result = await host.call('asset.list', { ...JSON.parse(paramsKey), ...(cursor ? { cursor } : {}) })
      if (!append) {
        const targetPages = pages.current
        for (let index = 1; index < targetPages && result.nextCursor; index++) {
          result = mergePage(result, await host.call('asset.list', { ...JSON.parse(paramsKey), cursor: result.nextCursor }))
        }
      }
      if (epoch !== generation.current) return
      if (append) { pages.current++; setPage(previous => mergePage(previous, result)) }
      else { setPage(result); onFacets(kind, result.facets) }
      onItems(result.items, read)
    } catch (error) { if (epoch === generation.current) setError(error) }
    finally { if (epoch === generation.current) { pending.current = false; setLoading(false) } }
  }, [host, kind, paramsKey, onFacets, onItems])
  useEffect(() => {
    pages.current = 1
    setPage({ items: [] })
    void load()
    return () => { generation.current++ }
  }, [load])
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = host.onEvent(event => {
      if (!refreshesMedia(event)) return
      clearTimeout(timer)
      timer = setTimeout(() => void load(), 160)
    })
    return () => { clearTimeout(timer); off() }
  }, [host, load])
  const categories = [...(page.facets?.categories ?? [])].sort((a, b) => a.name === null ? 1 : b.name === null ? -1 : a.name.localeCompare(b.name))
  const count = filters.tag ? page.facets?.tags.find(tag => tag.name === filters.tag)?.count ?? 0 : categories.reduce((total, facet) => total + facet.count, 0)
  // All / Uncategorized alone filters nothing, so tabs appear once a named category exists.
  const tabs = !collapsed && (category !== undefined || categories.some(facet => facet.name !== null))
  const filtered = !!(filters.query || filters.tag || category !== undefined || filters.unused || filters.unlabeled || filters.archived || filters.entityId)
  // The first page brings facets, so a refresh of a kind known to be empty does not flash the skeleton again
  const empty = !error && !page.items.length && (!loading || !!page.facets)
  // An empty kind has nothing to fold, but the fold must stay wherever it hides the way back: a chosen category and its All
  const foldable = !empty || collapsed || category !== undefined
  const row = useRef<HTMLDivElement>(null)
  useScrollEdges(row, tabs ? categories.map(facet => `${facet.name}:${facet.count}`).join() : '')
  return <section className={`library-kind-section${empty && !tabs ? ' is-empty' : ''}`} aria-label={m[kind]}>
    <header className="library-kind-header">
      <h3 className="library-kind-heading">{m[kind]}<span className="library-kind-count">{format.number(count)}</span></h3>
      {/* An unfiltered kind with nothing in it says so with its count */}
      {empty && filtered ? <span className="library-section-empty" role="status">{m.noMatches}</span> : null}
      {foldable ? <button className={`library-kind-chevron${collapsed ? ' is-collapsed' : ''}`} aria-label={collapsed ? m.expand(m[kind]) : m.collapse(m[kind])} aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></button> : null}
    </header>
    {tabs ? <div ref={row} className="library-categories" role="group" aria-label={`${m[kind]} · ${m.category}`}
      // Reached with the keyboard, a category moves clear of the fades (scroll-padding). A click must not move what is under the pointer.
      onFocus={event => { if (event.target.matches(':focus-visible')) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }}>
      <button aria-pressed={category === undefined} onClick={() => setCategory(undefined)}>{m.all}</button>
      {categories.map(facet => <button key={facet.name ?? '__uncategorized'} aria-pressed={category === facet.name} onClick={() => setCategory(facet.name)}><span className="library-category-name">{facet.name ?? m.uncategorized}</span><span>{format.number(facet.count)}</span></button>)}
    </div> : null}
    {!collapsed ? <>
      {error ? <p role="alert">{describeError(error, locale)} <button onClick={() => void load()}>{m.retry}</button></p> : null}
      {page.items.length ? <VirtualMedia assets={page.items} host={host} selected={selected} entities={entities} onSelect={onSelect} onOpen={onOpen} /> : loading && !empty ? <div className={`library-media-skeleton${kind === 'audio' ? ' is-audio' : ''}`} aria-label={m.loading} role="status"><span /><span /><span /></div> : null}
      {page.nextCursor ? <button className="library-load-more" disabled={loading} onClick={() => { if (!pending.current) void load(true, page.nextCursor) }}>{loading ? m.loading : m.loadMore}</button> : null}
    </> : null}
  </section>
}
