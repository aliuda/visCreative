import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import type { AgentKind } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { ProjectDialog, type ProjectOption, type DirectoryPicker } from './WorkspaceDialog'
import { SessionIcon } from './SessionIcon'
import { sessionMessages } from './messages'
import './session.css'
import { groupProjects, type ProjectSeriesInput, type SeriesProjectHost } from './series-model'
import { SeriesProjectDialog } from './SeriesProjectDialog'
import { seriesProjectMessages } from './series-messages'
import { type CloudConnection, useCloudConnection } from './cloud-connection'
import { CloudAccountPanel, CloudProjectList } from './CloudWorkspace'
import { cloudMessages } from './cloud-messages'
import { HomeIcon, homeShortcutLabel } from './HomeOverlay'

export type ProjectSwitcherProps = {
  projects: ProjectOption[]
  projectsDir: string
  projectId: string | null
  projectAttention?: ReadonlySet<string>
  seriesHost?: SeriesProjectHost
  cloud?: CloudConnection
  /** RFC 0055: the open cloud project, if any; it replaces the local project as the current one */
  activeCloudProject?: { id: string; name: string } | null
  /** Opens the Home overlay; without it the menu shows no entry */
  onOpenHome?(): void
  onSelectProject(spaceId: string): Promise<void>
  onCreateProject(name: string, rootPath: string | undefined, agentKind: AgentKind | null, series?: ProjectSeriesInput): Promise<void>
  onDeleteProject?(spaceId: string): void
  /** RFC 0054: open the export dialog for a project, or the import dialog. */
  onExportProject?(spaceId: string): void
  onImportProject?(): void
  /** RFC 0059: opens the New work dialog; without it the menu shows no Works tab */
  onCreateWork?(): void
  /** RFC 0059 1C: restore a backup file as a new work, from the Works shelf */
  onRestoreWork?(): void
  /** RFC 0059 D3: opens the dialog that gathers a series into a new work; without it series headings show no such action */
  onGatherSeries?(seriesId: string): void
  onPickDirectory: DirectoryPicker
  onRevealProject(): void
  /** RFC 0064: the starter sample is open. It is in no project list, so its name comes from sampleTitle. */
  isSample?: boolean
  sampleTitle?: string
  /** The menu's entries for the sample; without onRemove there is none to remove */
  sampleActions?: { badge: string; open: string; remove: string; onOpen(): void; onRemove?: (() => void) | undefined }
}

function moveMenuFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
}

export function ProjectSwitcher(p: ProjectSwitcherProps) {
  const m = useMessages(sessionMessages)
  const seriesCopy = useMessages(seriesProjectMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [menuOpen, setMenuOpen] = useState(false)
  const [projectMenu, setProjectMenu] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'project' | null>(null)
  const [projectError, setProjectError] = useState<unknown>(null)
  const [seriesDialog, setSeriesDialog] = useState<{ project: ProjectOption; action: 'join' | 'leave' | 'episode' | 'delete' } | null>(null)
  const menu = useRef<HTMLDivElement>(null)
  const isWork = (item: ProjectOption) => item.kind === 'work'
  const [shelf, setShelf] = useState<'projects' | 'works'>('projects')
  const createButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!menuOpen) return
    setProjectMenu(null)
    // The menu opens on the shelf that holds the current space
    setShelf(p.projects.find(item => item.spaceId === p.projectId)?.kind === 'work' ? 'works' : 'projects')
    // Start on the current project, never on a series heading's delete action.
    const items = menu.current
    const start = items?.querySelector<HTMLButtonElement>('button[aria-current=true]') ?? items?.querySelector<HTMLButtonElement>('.vis-project-menu-choice > button') ?? items?.querySelector<HTMLButtonElement>('button')
    start?.focus()
    const dismiss = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !createButton.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [menuOpen])
  const project = p.activeCloudProject ? undefined : p.projects.find(project => project.spaceId === p.projectId)
  // A cloud project wears a tinted chip, so "where am I" is answered at a glance; its tooltip says what stays local.
  const currentName = p.activeCloudProject
    ? <><span className="vis-cloud-chip"><CloudGlyph />{m.cloudChip}</span> {p.activeCloudProject.name}</>
    : p.isSample ? <>{p.sampleTitle} <span className="vis-sample-chip">{p.sampleActions?.badge}</span></> : project?.name
  // Works never join a series or travel as packages, so the Projects shelf and its series groups hold projects only
  const groups = groupProjects(p.projects.filter(item => !isWork(item)))
  const works = p.projects.filter(isWork)
  const seriesAction = (project: ProjectOption, action: 'join' | 'leave' | 'episode' | 'delete') => {
    setMenuOpen(false); setSeriesDialog({ project, action })
  }
  const projectRow = (item: ProjectOption) => <div key={item.spaceId} className="vis-project-menu-row" role="none">
    <div className="vis-project-menu-choice" role="none"><button role="menuitem" title={item.rootPath} aria-current={!p.activeCloudProject && item.spaceId === p.projectId ? 'true' : undefined} onClick={() => { setMenuOpen(false); setProjectError(null); void p.onSelectProject(item.spaceId).catch(error => setProjectError(error)) }}>
      <strong>{item.series ? <small className="vis-project-episode">{seriesCopy.episodeLabel(format.number(item.series.episode))}</small> : null}{item.name} {p.projectAttention?.has(item.spaceId) ? <span className="vis-work-project-dot" aria-label={m.awaitingReply}>●</span> : null}</strong>
    </button>
      {p.onDeleteProject || p.onExportProject || p.seriesHost ? <button type="button" role="menuitem" className="vis-project-more" aria-label={m.projectMore(item.name)} aria-haspopup="menu" aria-expanded={projectMenu === item.spaceId} onClick={event => {
        const row = event.currentTarget.closest('.vis-project-menu-row')
        setProjectMenu(projectMenu === item.spaceId ? null : item.spaceId)
        if (projectMenu !== item.spaceId) requestAnimationFrame(() => row?.querySelector<HTMLButtonElement>('.vis-project-actions button')?.focus())
      }}>⋯</button> : null}
    </div>
    {projectMenu === item.spaceId ? <div role="menu" aria-label={m.projectActions(item.name)} className="vis-project-actions"><hr />
      {p.seriesHost && !isWork(item) ? item.series ? <>
        <button type="button" role="menuitem" onClick={() => seriesAction(item, 'episode')}>{seriesCopy.changeEpisode}</button>
        <button type="button" role="menuitem" onClick={() => seriesAction(item, 'leave')}>{seriesCopy.leave}</button>
      </> : <button type="button" role="menuitem" onClick={() => seriesAction(item, 'join')}>{seriesCopy.join}</button> : null}
      {p.onExportProject && !isWork(item) ? <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.onExportProject?.(item.spaceId) }}>{m.exportProject}</button> : null}
      {p.onDeleteProject ? <button type="button" role="menuitem" className="vis-project-delete" onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.onDeleteProject?.(item.spaceId) }}>{isWork(item) ? m.deleteWork : m.deleteProject}</button> : null}
    </div> : null}
  </div>
  return <>
    <div className="vis-project-switcher-wrap">
      <button ref={createButton} className="vis-project-switcher" aria-label={m.switchProject} aria-haspopup="menu" aria-expanded={menuOpen} title={p.activeCloudProject ? m.cloudLocalOnly : project?.rootPath} onClick={() => setMenuOpen(value => !value)}>{currentName ?? m.chooseProject} {p.projects.some(item => item.spaceId !== p.projectId && p.projectAttention?.has(item.spaceId)) ? <span className="vis-work-project-dot" aria-label={m.otherProjectAttention}>●</span> : null} <span className="vis-project-chevron" aria-hidden="true"><SessionIcon kind="chevron" /></span></button>
      {menuOpen ? <div ref={menu} role="menu" aria-label={m.project} className="vis-popover vis-session-menu vis-project-menu" onBlur={event => {
        if (event.relatedTarget) {
          if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false)
        } else {
          // Disabling or replacing an account action can blur it without a focus destination.
          requestAnimationFrame(() => {
            const current = menu.current
            if (current && !current.contains(document.activeElement)) current.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
          })
        }
      }} onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); setMenuOpen(false); createButton.current?.focus(); return }
        moveMenuFocus(event)
      }}>
        {p.onOpenHome ? <button type="button" role="menuitem" className="vis-project-home" aria-label={m.allProjects} onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.onOpenHome?.() }}><HomeIcon />{m.allProjects}<kbd aria-hidden="true">{homeShortcutLabel()}</kbd></button> : null}
        {p.onCreateWork ? <div role="tablist" aria-label={m.shelf} className="vis-project-shelf">{(['projects', 'works'] as const).map(value => <button key={value} type="button" role="tab" aria-selected={shelf === value} onClick={() => setShelf(value)}>{value === 'projects' ? m.projectsTab : m.worksTab}</button>)}</div> : null}
        {p.onCreateWork && shelf === 'works' ? <>
          {works.length ? works.map(projectRow) : <p className="vis-project-empty">{m.noWorks}</p>}
          <button role="menuitem" className="vis-project-create" onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.onCreateWork?.() }}>{m.createWork}</button>
          {p.onRestoreWork ? <button role="menuitem" onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.onRestoreWork?.() }}>{m.restoreWork}</button> : null}
        </> : <>
        {p.cloud ? <CloudLocalHeading connection={p.cloud} /> : null}
        {groups.series.map(group => <div key={group.seriesId} role="group" aria-label={group.name} className="vis-project-series-group">
          <div className="vis-project-series-heading"><strong>{group.name}</strong><small>{seriesCopy.episodeCount(format.number(group.projects.length))}</small>
            {p.onGatherSeries || p.seriesHost ? <span className="vis-project-series-actions" role="none">
              {p.onGatherSeries ? <button type="button" role="menuitem" aria-label={`${seriesCopy.gather} ${group.name}`} onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.onGatherSeries?.(group.seriesId) }}>{seriesCopy.gather}</button> : null}
              {p.seriesHost ? <button type="button" role="menuitem" className="is-danger" aria-label={`${seriesCopy.delete} ${group.name}`} onClick={() => seriesAction(group.projects[0]!, 'delete')}>{seriesCopy.delete}</button> : null}
            </span> : null}
          </div>{group.projects.map(projectRow)}
        </div>)}
        {groups.standalone.map(projectRow)}
        {project && !isWork(project) ? <button role="menuitem" onClick={() => { setMenuOpen(false); p.onRevealProject() }}>{m.openAssets}</button> : null}
        <button role="menuitem" className="vis-project-create" onClick={() => { setMenuOpen(false); setDialog('project') }}>{m.createProject}</button>
        {p.onImportProject ? <button role="menuitem" onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.onImportProject?.() }}>{m.importProject}</button> : null}
        {p.sampleActions ? <>
          <button type="button" role="menuitem" className="vis-project-sample" onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.sampleActions?.onOpen() }}>{p.sampleActions.open}</button>
          {p.sampleActions.onRemove ? <button type="button" role="menuitem" className="vis-project-delete" onClick={() => { setMenuOpen(false); createButton.current?.focus(); p.sampleActions?.onRemove?.() }}>{p.sampleActions.remove}</button> : null}
        </> : null}
        {p.cloud ? <><CloudProjectList connection={p.cloud} activeId={p.activeCloudProject?.id} onSelect={() => { setMenuOpen(false); createButton.current?.focus() }} /><CloudAccountPanel connection={p.cloud} /></> : null}
        </>}
      </div> : null}
    </div>
    {projectError ? <div role="alert" className="vis-dialog-error">{describeError(projectError, locale)}</div> : null}
    {dialog === 'project' ? <ProjectDialog projectsDir={p.projectsDir} seriesHost={p.seriesHost} onClose={() => setDialog(null)} onCreate={p.onCreateProject} onPickDirectory={p.onPickDirectory} /> : null}
    {seriesDialog && p.seriesHost ? <SeriesProjectDialog project={seriesDialog.project} action={seriesDialog.action} host={p.seriesHost} onClose={() => setSeriesDialog(null)} /> : null}
  </>
}

function CloudLocalHeading({ connection }: { connection: CloudConnection }) {
  const m = useMessages(cloudMessages)
  const state = useCloudConnection(connection)
  return state.status.configured && state.status.signedIn ? <h3 className="vis-project-menu-heading">{m.local}</h3> : null
}

const CloudGlyph = () => <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true"><path d="M7 18.5h10.5a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.6 9.1 4.75 4.75 0 0 0 7 18.5Z" /></svg>
