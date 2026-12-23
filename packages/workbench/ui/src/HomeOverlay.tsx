import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { AgentKind, JobView, NodeView, WorkItemView, WorkSlotsView } from '@vis/protocol'
import { CloseIcon, COVERS_APP_ATTRIBUTE, IconButton, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { ProjectDialog, useModal, type DirectoryPicker, type ProjectOption } from './WorkspaceDialog'
import { groupProjects, type ProjectSeriesInput, type SeriesProjectHost } from './series-model'
import { homeMessages } from './messages'
import { relativeTime } from './work/model'
import './home-overlay.css'

/** space.list returns createdAt for every local project; the client's narrower project type leaves it out */
export type HomeProject = ProjectOption & { createdAt?: number | undefined }
export type HomeCover = { assetVersionId: string; kind: 'image' | 'video' }
export type HomeVisits = Readonly<Record<string, { at: number; cover?: HomeCover }>>
export type HomeFilter = 'all' | 'project' | 'work' | 'series'
export type HomeItem = {
  key: string
  kind: 'project' | 'work' | 'series'
  /** The project or work this opens; for a series, its most recently active episode */
  spaceId: string
  name: string
  series?: { name: string; episode: number }
  /** Series only */
  episodes?: number
  /** Sorts by recency; unlike `at` it may be an estimate, so it is never shown */
  rank: number
  at: number | null
  /** What `at` means, so an opening is never presented as an edit */
  atKind: 'opened' | 'updated' | 'created'
  running: number
  review: number
  current: boolean
  covers: { spaceId: string; cover: HomeCover }[]
}

const RECENT = 6
const VISITS_KEY = 'vis.home.visits'
const VISITS_MAX = 200
const TERMINAL: ReadonlySet<JobView['status']> = new Set(['succeeded', 'failed', 'unknown', 'cancelled'])

// -- Recent openings --
// space.list is ordered by the last opening but carries no time for it, and a canvas can only be read while its project
// is connected. So this browser remembers a time and a cover as projects are opened; nothing here is project data.

export function readVisits(): HomeVisits {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(VISITS_KEY) ?? '{}')
    if (!saved || typeof saved !== 'object') return {}
    return Object.fromEntries(Object.entries(saved).flatMap(([spaceId, value]) => {
      if (typeof value?.at !== 'number') return []
      const cover = value.cover
      const valid = typeof cover?.assetVersionId === 'string' && (cover.kind === 'image' || cover.kind === 'video')
      return [[spaceId, { at: value.at, ...(valid ? { cover: { assetVersionId: cover.assetVersionId, kind: cover.kind } } : {}) }]]
    }))
  } catch { return {} }
}

function writeVisit(spaceId: string, visit: HomeVisits[string]) {
  const newest = Object.entries({ ...readVisits(), [spaceId]: visit }).sort(([, a], [, b]) => b.at - a.at).slice(0, VISITS_MAX)
  try { localStorage.setItem(VISITS_KEY, JSON.stringify(Object.fromEntries(newest))) } catch { /* Preference storage unavailable */ }
}

/** The topmost image or video; App passes nodes in stacking order. */
export function canvasCover(nodes: readonly NodeView[]): HomeCover | undefined {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!
    if (node.kind !== 'image' && node.kind !== 'video') continue
    const content = (node.slots.find(slot => slot.slotKey === 'main') ?? node.slots[0])?.content
    if (content?.type === 'asset') return { assetVersionId: content.assetVersionId, kind: node.kind }
  }
  return undefined
}

// -- Items --

export function buildHomeItems({ projects, projectId, workItems, slots, jobs, currentJobs, visits, now }: {
  projects: readonly HomeProject[]
  projectId: string | null
  workItems: readonly WorkItemView[]
  slots: WorkSlotsView | null
  jobs: readonly JobView[]
  currentJobs?: number | undefined
  visits: HomeVisits
  now: number
}): HomeItem[] {
  // Without a remembered time, keep the list's own order: a project was opened no earlier than those listed after it
  const estimates = projects.map(project => project.createdAt ?? 0)
  for (let i = estimates.length - 2; i >= 0; i--) estimates[i] = Math.max(estimates[i]!, estimates[i + 1]!)
  const spaces = projects.map((project, index): HomeItem => {
    const items = workItems.filter(item => item.spaceId === project.spaceId && item.archivedAt === null)
    const own = jobs.filter(job => job.spaceId === project.spaceId)
    const current = project.spaceId === projectId
    const visit = visits[project.spaceId]
    const opened = current ? now : visit?.at ?? 0
    const updated = Math.max(0, ...items.flatMap(item => [item.createdAt, item.statusChangedAt, ...item.sessions.map(session => session.lastActivityAt ?? 0)]), ...own.map(job => job.createdAt ?? 0))
    const at = Math.max(opened, updated) || (project.createdAt ?? null)
    const cover = visit?.cover ?? latestOutput(own)
    return {
      key: project.spaceId, kind: project.kind === 'work' ? 'work' : 'project', spaceId: project.spaceId, name: project.name,
      ...(project.series ? { series: { name: project.series.name, episode: project.series.episode } } : {}),
      rank: Math.max(opened || estimates[index]!, updated), at, atKind: opened && opened >= updated ? 'opened' : updated ? 'updated' : 'created',
      running: (slots?.bySpace.find(space => space.spaceId === project.spaceId)?.used ?? 0) + ((current ? currentJobs : undefined) ?? own.filter(job => !TERMINAL.has(job.status)).length),
      // A child reviewed by its parent Agent is not waiting for the author
      review: items.filter(item => item.status === 'in_review' && item.reviewBy === 'user').length,
      current, covers: cover ? [{ spaceId: project.spaceId, cover }] : [],
    }
  })
  const bySpace = new Map(spaces.map(item => [item.spaceId, item]))
  const series = groupProjects(projects.filter(project => project.kind !== 'work')).series.map((group): HomeItem => {
    const episodes = group.projects.map(project => bySpace.get(project.spaceId)!)
    const latest = [...episodes].sort(byRecency)[0]!
    return {
      key: `series:${group.seriesId}`, kind: 'series', spaceId: latest.spaceId, name: group.name,
      series: latest.series!, episodes: episodes.length, rank: latest.rank, at: latest.at, atKind: latest.atKind,
      running: episodes.reduce((sum, item) => sum + item.running, 0), review: episodes.reduce((sum, item) => sum + item.review, 0),
      current: false, covers: episodes.flatMap(item => item.covers).slice(0, 3),
    }
  })
  return [...spaces, ...series].sort(byRecency)
}

const byRecency = (a: HomeItem, b: HomeItem) => b.rank - a.rank

function latestOutput(jobs: readonly JobView[]): HomeCover | undefined {
  for (const job of [...jobs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))) for (const output of job.outputs) {
    const kind = output.mime.startsWith('image/') ? 'image' : output.mime.startsWith('video/') ? 'video' : null
    if (kind) return { assetVersionId: output.assetVersionId, kind }
  }
  return undefined
}

// -- Search --

const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim()

/** Lower is better, null is no match: name start, word start, word initials, inside the name, then the series name. */
export function homeMatch(query: string, item: Pick<HomeItem, 'name' | 'series'>): number | null {
  const q = fold(query)
  if (!q) return 0
  const name = fold(item.name)
  if (name.startsWith(q)) return 0
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  if (words.some(word => word.startsWith(q))) return 1
  if (q.length > 1 && words.map(word => [...word][0]).join('').startsWith(q)) return 2
  if (name.includes(q)) return 3
  const all = `${name} ${fold(item.series?.name ?? '')}`
  return q.split(/\s+/).every(token => all.includes(token)) ? 4 : null
}

export function searchHome(items: readonly HomeItem[], query: string, filter: HomeFilter): HomeItem[] {
  return items.filter(item => filter === 'all' || item.kind === filter)
    .flatMap(item => { const score = homeMatch(query, item); return score === null ? [] : [{ item, score }] })
    .sort((a, b) => a.score - b.score).map(({ item }) => item)
}

type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>
/** The option in the next row down (1) or up (-1) that sits closest to the current one; stays put at either end. */
export function neighborRow(boxes: readonly Box[], index: number, step: 1 | -1): number {
  const from = boxes[index]
  if (!from) return index
  const ahead = boxes.map((box, i) => ({ box, i })).filter(({ box }) => step > 0 ? box.top >= from.top + from.height - 1 : box.top + box.height <= from.top + 1)
  if (!ahead.length) return index
  const row = step > 0 ? Math.min(...ahead.map(({ box }) => box.top)) : Math.max(...ahead.map(({ box }) => box.top))
  const center = (box: Box) => box.left + box.width / 2
  return ahead.filter(({ box }) => Math.abs(box.top - row) < 1)
    .reduce((best, next) => Math.abs(center(next.box) - center(from)) < Math.abs(center(best.box) - center(from)) ? next : best).i
}

// -- Entry --

type ShortcutEvent = Pick<globalThis.KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key' | 'code'>
export function isHomeShortcut(event: ShortcutEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return false
  // The physical key counts only when the layout types no Latin letter, so Dvorak's reload shortcut stays its own
  return /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === 'o' : event.code === 'KeyO'
}

/** Another modal surface is open. Full-screen editors and some dialogs are aria-modal sections rather than <dialog>s. */
function modalOpen(): boolean {
  return [...document.querySelectorAll<HTMLElement>(`dialog[open], [aria-modal="true"], [${COVERS_APP_ATTRIBUTE}]`)].some(element => !element.classList.contains('vis-home')
    && (element instanceof HTMLDialogElement ? element.matches(':modal') : element.getClientRects().length > 0))
}

/** Home's open state, its shortcut, and the record of recent openings. spaceId is undefined until the project is ready. */
export function useHomeOverlay(spaceId: string | undefined, nodes: readonly NodeView[]) {
  const [open, setOpen] = useState(false)
  const cover = useMemo(() => canvasCover(nodes), [nodes])
  useEffect(() => {
    if (spaceId) writeVisit(spaceId, { at: Date.now(), ...(cover ? { cover } : {}) })
  }, [spaceId, cover?.assetVersionId, cover?.kind])
  // Leaving counts too: hours in one project must not rank it by the moment it was opened
  useEffect(() => spaceId ? () => writeVisit(spaceId, { ...readVisits()[spaceId], at: Date.now() }) : undefined, [spaceId])
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || !isHomeShortcut(event)) return
      // Always claimed: browsers open their bookmarks or history with it
      event.preventDefault()
      if (!event.repeat && !modalOpen()) setOpen(value => !value)
    }
    // Capture: the writing page keeps its key events from bubbling to the window
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
  const show = useCallback(() => setOpen(true), [])
  const hide = useCallback(() => setOpen(false), [])
  return { open, show, hide }
}

export const homeShortcutLabel = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘⇧O' : 'Ctrl+Shift+O'

// -- View --

export type HomeOverlayProps = {
  projects: readonly HomeProject[]
  /** null while a cloud project is open */
  projectId: string | null
  projectsDir: string
  slots: WorkSlotsView | null
  /** Today's paid generation jobs in every project; the backend lists free ones only for the open project */
  jobs?: readonly JobView[] | undefined
  /** Every unfinished job in the open project, as its header counts them */
  currentJobs?: number | undefined
  /** Work items of every project; read again when the running slots change */
  loadWorkItems(): Promise<readonly WorkItemView[]>
  coverUrl(spaceId: string, cover: HomeCover): string
  seriesHost?: SeriesProjectHost | undefined
  onOpen(spaceId: string): void
  onCreateProject(name: string, rootPath: string | undefined, agentKind: AgentKind | null, series?: ProjectSeriesInput): Promise<void>
  onPickDirectory: DirectoryPicker
  onCreateWork?: (() => void) | undefined
  onImportProject?: (() => void) | undefined
  onClose(): void
}

const FILTERS: readonly HomeFilter[] = ['all', 'project', 'work', 'series']

export function HomeOverlay(p: HomeOverlayProps) {
  const m = useMessages(homeMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const id = useId()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<HomeFilter>('all')
  const [chosen, setChosen] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [work, setWork] = useState<{ items: readonly WorkItemView[]; failed: boolean }>({ items: [], failed: false })
  const [visits] = useState(readVisits)
  const [now] = useState(Date.now)
  const search = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const modal = useModal(p.onClose)

  useEffect(() => {
    let current = true
    p.loadWorkItems().then(items => { if (current) setWork({ items, failed: false }) }, () => { if (current) setWork(previous => ({ ...previous, failed: true })) })
    return () => { current = false }
  }, [p.slots])
  // Creating a project from here switches to it; whatever switched, Home has done its job
  const openedOn = useRef(p.projectId)
  useEffect(() => { if (p.projectId !== openedOn.current) p.onClose() }, [p.projectId])

  const items = useMemo(() => buildHomeItems({ projects: p.projects, projectId: p.projectId, workItems: work.items, slots: p.slots, jobs: p.jobs ?? [], currentJobs: p.currentJobs, visits, now }),
    [p.projects, p.projectId, work.items, p.slots, p.jobs, p.currentJobs, visits, now])
  const searching = query.trim() !== ''
  const shown = useMemo(() => searchHome(items, query, filter), [items, query, filter])
  const recent = items.filter(item => item.kind !== 'series').slice(0, RECENT)
  const filterNames: Record<HomeFilter, string> = { all: m.all, project: m.projects, work: m.works, series: m.series }
  const sections: { id: string; title: string; note?: string; list?: true; items: HomeItem[] }[] = searching || filter !== 'all'
    ? [{ id: 'results', title: searching ? m.results : filterNames[filter], note: format.number(shown.length), items: shown }]
    : [{ id: 'recent', title: m.continueWorking, note: m.mostRecent(format.number(recent.length)), items: recent },
      // The index would only repeat the shelf when everything already fits there
      ...(items.length > recent.length ? [{ id: 'index', title: m.everything, note: format.number(items.length), list: true as const, items }] : [])]
  const options = sections.flatMap(section => section.items.map(item => ({ id: `${id}-${section.id}-${item.key}`, item })))
  // Without a query, start on the project before this one: opening Home and pressing Enter goes back to it
  const fallback = searching ? 0 : Math.max(0, options.findIndex(option => !option.item.current))
  const found = options.findIndex(option => option.id === chosen)
  const active = found < 0 ? fallback : found
  const activeId = options[active]?.id

  useEffect(() => { if (chosen) document.getElementById(chosen)?.scrollIntoView({ block: 'nearest' }) }, [chosen])
  const choose = (index: number) => { const next = options[index]; if (next) setChosen(next.id) }
  const changeQuery = (value: string) => { setQuery(value); setChosen(null); results.current?.scrollTo({ top: 0 }) }
  const changeFilter = (value: HomeFilter) => { setFilter(value); setChosen(null); results.current?.scrollTo({ top: 0 }) }
  const dismiss = () => {
    if (!query) return p.onClose()
    changeQuery('')
    search.current?.focus()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    // The canvas and board behind Home must not act on its keys
    event.stopPropagation()
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); dismiss(); return }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const boxes = [...results.current!.querySelectorAll('[role=option]')].map(element => element.getBoundingClientRect())
      choose(neighborRow(boxes, active, event.key === 'ArrowDown' ? 1 : -1))
      search.current?.focus()
      return
    }
    const input = search.current
    if (event.target !== input || !input) return
    if (event.key === 'Enter') { event.preventDefault(); const option = options[active]; if (option) p.onOpen(option.item.spaceId); return }
    // Sideways moves between cards only where the caret has nowhere to go or the author is already among the cards
    const atEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length
    if (event.key === 'ArrowRight' && atEnd) { event.preventDefault(); choose(active + 1) }
    if (event.key === 'ArrowLeft' && atEnd && (!query || active > 0)) { event.preventDefault(); choose(active - 1) }
  }
  const moveFilter = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + FILTERS.length) % FILTERS.length
    changeFilter(FILTERS[next]!)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus()
  }
  const leaveFor = (action: () => void) => () => { p.onClose(); action() }

  const time = (item: HomeItem) => item.at === null ? null
    : <time dateTime={new Date(item.at).toISOString()} title={{ opened: m.opened, updated: m.updated, created: m.created }[item.atKind](format.dateTime(item.at))}>{relativeTime(item.at, now, locale)}</time>
  const place = (item: HomeItem) => item.kind === 'series' ? m.episodes(format.number(item.episodes ?? 0))
    : item.series ? `${m.episode(format.number(item.series.episode))} · ${item.series.name}` : null
  const status = (item: HomeItem) => <>
    {item.running ? <span className="vis-home-count is-running">{m.running(format.number(item.running))}</span> : null}
    {item.review ? <span className="vis-home-count is-review">{m.review(format.number(item.review))}</span> : null}
  </>
  const kinds = { project: m.project, work: m.work, series: m.seriesOne }
  const option = (item: HomeItem, optionId: string, list: boolean) => <div key={optionId} id={optionId} role="option" aria-selected={optionId === activeId}
    className={list ? 'vis-home-row' : 'vis-home-card'} data-kind={item.kind} data-current={item.current || undefined}
    title={item.kind === 'series' ? m.opensEpisode(format.number(item.series!.episode)) : undefined} onClick={() => p.onOpen(item.spaceId)}>
    {list ? <>
      <KindIcon kind={item.kind} />
      <span className="vis-home-row-name"><strong>{item.name}</strong>{place(item) ? <small>{place(item)}</small> : null}</span>
      <span>{kinds[item.kind]}</span>
      <span>{item.current ? <span className="vis-home-current">{m.openNow}</span> : time(item)}</span>
      <span className="vis-home-counts">{status(item)}</span>
    </> : <>
      <div className="vis-home-cover">
        <Cover item={item} url={p.coverUrl} episode={value => m.episode(format.number(value))} />
        <span className="vis-home-kind"><KindIcon kind={item.kind} />{kinds[item.kind]}</span>
        {item.current ? <span className="vis-home-current">{m.openNow}</span> : null}
      </div>
      <div className="vis-home-caption">
        <strong title={item.name}>{item.name}</strong>
        <div className="vis-home-meta"><span className="vis-home-when">{time(item)}{place(item) ? <span> · {place(item)}</span> : null}</span><span className="vis-home-counts">{status(item)}</span></div>
      </div>
    </>}
  </div>

  return <>
    <dialog ref={modal.ref} onClick={modal.onClick} onCancel={event => { event.preventDefault(); dismiss() }}
      // Chrome may close a dialog on Escape without asking first; keep our state in step with it
      onClose={event => { if (!event.currentTarget.open) p.onClose() }}
      role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} className="vis-home" onKeyDown={onKeyDown}>
      <header className="vis-home-header">
        <HomeIcon /><h2 id={`${id}-title`}>{m.home}</h2><kbd>{homeShortcutLabel()}</kbd>
        <span className="vis-home-startup">{m.startup}</span>
        <IconButton label={m.close} onClick={p.onClose}><CloseIcon /></IconButton>
      </header>
      <div className="vis-home-bar">
        <label className="vis-home-search"><SearchIcon />
          <input ref={search} data-initial-focus type="text" role="combobox" aria-label={m.search} aria-expanded="true" aria-autocomplete="list" aria-controls={`${id}-results`} {...(activeId ? { 'aria-activedescendant': activeId } : {})}
            placeholder={m.search} autoComplete="off" spellCheck={false} value={query} onChange={event => changeQuery(event.target.value)} />
        </label>
        <div role="tablist" aria-label={m.filter} className="vis-home-filters">{FILTERS.map((value, index) => <button key={value} type="button" role="tab" aria-selected={filter === value} aria-controls={`${id}-results`} tabIndex={filter === value ? 0 : -1}
          onKeyDown={event => moveFilter(event, index)}
          // A pointer click returns to the search field, so typing and arrows keep working; the keyboard stays on the tab
          onClick={event => { changeFilter(value); if (event.detail) search.current?.focus() }}>{filterNames[value]}</button>)}</div>
        <div className="vis-home-actions">
          {p.onImportProject ? <button type="button" className="is-quiet" onClick={leaveFor(p.onImportProject)}>{m.importProject}</button> : null}
          {p.onCreateWork ? <button type="button" onClick={leaveFor(p.onCreateWork)}>{m.newWork}</button> : null}
          <button type="button" className="is-primary" onClick={() => setCreating(true)}>{m.newProject}</button>
        </div>
      </div>
      <div ref={results} className="vis-home-results">
        {work.failed ? <p role="status" className="vis-home-note">{m.activityFailed}</p> : null}
        <div id={`${id}-results`} role="listbox" aria-label={m.home}>
          {sections.map(section => section.items.length ? <div key={section.id} role="group" aria-labelledby={`${id}-${section.id}`} className="vis-home-section">
            <h3 id={`${id}-${section.id}`}>{section.title}<small>{section.note}</small></h3>
            <div role="presentation" className={section.list ? 'vis-home-list' : 'vis-home-grid'}>{section.items.map(item => option(item, `${id}-${section.id}-${item.key}`, !!section.list))}</div>
          </div> : null)}
        </div>
        {options.length ? null : <div role="status" className="vis-home-empty">{searching ? <><strong>{m.noMatch(query.trim())}</strong><span>{m.noMatchHint}</span></> : <strong>{{ all: m.noProjects, project: m.noProjects, work: m.noWorks, series: m.noSeries }[filter]}</strong>}</div>}
      </div>
    </dialog>
    {creating ? <ProjectDialog projectsDir={p.projectsDir} seriesHost={p.seriesHost} onClose={() => setCreating(false)} onCreate={p.onCreateProject} onPickDirectory={p.onPickDirectory} /> : null}
  </>
}

/** Real media when there is any that loads, otherwise a cover set in type; never a broken image. */
function Cover({ item, url, episode }: { item: HomeItem; url: HomeOverlayProps['coverUrl']; episode(value: number): string }) {
  const [failed, setFailed] = useState<readonly string[]>([])
  const covers = item.covers.filter(({ cover }) => !failed.includes(cover.assetVersionId))
  if (covers.length) return <div className="vis-home-media">{covers.map(({ spaceId, cover }) => <img key={`${spaceId}/${cover.assetVersionId}`} src={url(spaceId, cover)} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(list => [...list, cover.assetVersionId])} />)}</div>
  return <div className="vis-home-type" aria-hidden="true"><span>{item.name}</span>{item.kind !== 'series' && item.series ? <small>{episode(item.series.episode)}</small> : null}</div>
}

export const HomeIcon = () => <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 7 8 2.5 13.5 7v6.5h-4V10h-3v3.5h-4Z" /></svg>
const SearchIcon = () => <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
const KIND_PATHS: Record<HomeItem['kind'], string> = {
  project: 'M2.5 3h11v10h-11ZM2.5 11l3.5-3.5 3 3 1.5-1.5 3 3',
  work: 'M3.5 2h6l3 3v9h-9ZM5.5 7.5h5M5.5 10.5h5',
  series: 'M2.5 5.5h8v8h-8ZM5 5.5v-3h8.5V11h-3',
}
const KindIcon = ({ kind }: { kind: HomeItem['kind'] }) => <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d={KIND_PATHS[kind]} /></svg>
