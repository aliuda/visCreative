import { CloseIcon, describeError, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { MediaTab } from './media/MediaTab'
import { scopeKey, useScopeHandover } from './media/use-asset-session'
import { libraryMediaFiles } from './media/state'
import { libraryShellMessages } from './messages'
import { SettingsTab } from './settings/SettingsTab'
import type { LibraryHost, LibraryTab } from './types'
import { LibraryRunControls } from './LibraryRunControls'
import { useSeriesSettings } from './settings/series-data'
import { seriesUpdateCount } from './settings/series-model'
import { seriesMessages } from './settings/series-messages'
import { useFormat } from '@vis/ui-kit'
import { useMemory } from './memory/data'
import { downloadText } from './memory/download'
import { memoryMessages } from './memory/messages'
import { MemoryTab, type MemoryFocusRequest, type MemoryPanelDialog } from './memory/MemoryTab'
import { memoryReviewCount, seriesMemoryUpdateCount } from './memory/model'
import { GearIcon } from './memory/icons'

// The right-hand library panel (RFC 0027). The host owns open state and the selected tab so both persist per project.
export function LibraryPanel({ host, tab, onTabChange, docked = false, settingsHeader, renderGroupIntoSetting, memoryFocus }: {
  host: LibraryHost; tab: LibraryTab; onTabChange(tab: LibraryTab): void; settingsHeader?: ReactNode
  /** Fills a pane of the host's dock, which brings the width and the control that closes it */
  docked?: boolean
  renderGroupIntoSetting?(assetIds: string[], close: () => void): ReactNode
  /** RFC 0057: a transcript link asks the Memory tab to bring one proposal into view */
  memoryFocus?: MemoryFocusRequest | undefined
}) {
  const m = useMessages(libraryShellMessages)
  const mm = useMessages(memoryMessages)
  const { locale } = useLocale()
  // A host without project settings (a cloud project) keeps its media-only panel until cloud memory UI is specified
  const settings = host.settings !== false
  const tabs: readonly LibraryTab[] = settings ? ['media', 'settings', 'memory'] : ['media']
  const shown: LibraryTab = settings ? tab : 'media'
  const canImport = !!host.importFiles
  // Selection, open asset and bulk edit belong to one person in one project
  const scope = host.draftScope ?? 'library'
  useScopeHandover(scope)
  const searchLabel = shown === 'media' ? m.search : shown === 'settings' ? m.searchSettings : mm.search
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [creatingMemory, setCreatingMemory] = useState(false)
  const [memoryDialog, setMemoryDialog] = useState<MemoryPanelDialog>(null)
  const upload = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 220)
    return () => clearTimeout(timer)
  }, [search])
  const importFiles = async (files: File[]) => {
    const media = libraryMediaFiles(files)
    try {
      if (!host.importFiles) return
      setError(media.length < files.length ? m.mediaOnly : '')
      if (media.length) await host.importFiles(media)
    }
    catch (error) { setError(describeError(error, locale)) }
  }
  const exportMemory = async () => {
    try {
      setError('')
      const { fileName, markdown } = await host.call('memory.export', {})
      if (host.saveMemoryFile) host.saveMemoryFile(fileName, markdown)
      else downloadText(fileName, markdown)
    } catch (error) { setError(describeError(error, locale)) }
  }
  // Memory is searched by different words than media and settings, so a filter does not follow the author in or out of it
  const switchTab = (next: LibraryTab) => {
    if ((shown === 'memory') !== (next === 'memory')) { setSearch(''); setQuery('') }
    onTabChange(next)
  }
  // An entity anchor chip opens the settings tab filtered to that setting
  const showSetting = (name: string) => { setSearch(name); onTabChange('settings') }
  return (
    <aside className={`library-panel${docked ? ' is-docked' : ''}`} aria-label={m.library} onDragOver={event => {
      if (canImport && event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy' }
    }} onDrop={event => {
      if (!canImport || !event.dataTransfer.files.length) return
      event.preventDefault()
      event.stopPropagation()
      void importFiles([...event.dataTransfer.files])
    }}>
      <header className="library-panel-header">
        <div role="tablist" aria-label={m.library}>
          {tabs.map(value => (
            <button key={value} id={`library-tab-${value}`} aria-controls="library-tab-content" type="button" role="tab" tabIndex={shown === value ? 0 : -1} aria-selected={shown === value} onClick={() => switchTab(value)} onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const index = tabs.indexOf(shown)
              const next = event.key === 'Home' ? tabs[0]! : event.key === 'End' ? tabs.at(-1)! : tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!
              switchTab(next)
              document.getElementById(`library-tab-${next}`)?.focus()
            }}>{value === 'settings' ? <SettingsTabLabel host={host} /> : value === 'memory' ? <MemoryTabLabel host={host} /> : m[value]}</button>
          ))}
        </div>
        {docked ? null : <button type="button" className="library-panel-close" aria-label={m.close} onClick={host.onClose}><CloseIcon /></button>}
      </header>
      <div className="library-panel-tools">
        <div className="library-search-row"><input type="search" aria-label={searchLabel} placeholder={searchLabel} value={search} onChange={event => setSearch(event.target.value)} />
          {shown === 'media' && canImport ? <button onClick={() => upload.current?.click()}>{m.import}</button> : null}
          {shown === 'memory' ? <button type="button" onClick={() => setCreatingMemory(true)}>{mm.create}</button> : null}
        </div>
        {/* Memory's own action bar: Organize memory and Save as skill draft beside the export, and the settings for both */}
        {shown === 'memory' ? <div className="memory-actions" role="group" aria-label={mm.actionsLabel}>
          {host.sendMemoryTask ? <button type="button" title={mm.organizeHint} onClick={() => setMemoryDialog('organize')}>{mm.organize}</button> : null}
          {host.createSkillDraft ? <button type="button" title={mm.skillDraftHint} onClick={() => setMemoryDialog('skillDraft')}>{mm.skillDraft}</button> : null}
          <button type="button" title={mm.exportHint} onClick={() => void exportMemory()}>{mm.export}</button>
          <button type="button" className="memory-settings-button" title={mm.memorySettings} onClick={() => setMemoryDialog('settings')}><GearIcon /><span>{mm.memorySettings}</span></button>
        </div> : null}
        {/* Labeling acts on media; the settings tab brings its own merge-run controls; memory runs start from the bar above. */}
        {shown === 'media' ? settings ? <LibraryRunControls host={host} kind="label" /> : null : shown === 'settings' ? settingsHeader : null}
        {error ? <p role="alert">{error}</p> : null}
      </div>
      {canImport ? <input ref={upload} hidden type="file" aria-label={m.import} multiple accept="image/*,video/*,audio/*" onChange={event => { void importFiles([...(event.currentTarget.files ?? [])]); event.currentTarget.value = '' }} /> : null}
      <div className="library-panel-body" id="library-tab-content" role="tabpanel" aria-labelledby={`library-tab-${shown}`}>
        {shown === 'media' ? <MediaTab key={scopeKey(scope)} host={host} query={query} {...(renderGroupIntoSetting ? { renderGroupIntoSetting } : {})} />
          : shown === 'settings' ? <SettingsTab host={host} {...{ query }} />
          : <MemoryTab host={host} query={query} creating={creatingMemory} onCreatingChange={setCreatingMemory} focus={memoryFocus} onShowSetting={showSetting}
            dialog={memoryDialog} onDialogChange={setMemoryDialog} />}
      </div>
    </aside>
  )
}

/** The settings tab's name with its count of newer series settings; only a host with settings reads them. */
function SettingsTabLabel({ host }: { host: LibraryHost }) {
  const m = useMessages(libraryShellMessages)
  const seriesCopy = useMessages(seriesMessages)
  const format = useFormat()
  const newer = seriesUpdateCount(useSeriesSettings(host).entities)
  return <>{newer ? seriesCopy.tabCount(format.number(newer)) : m.settings}</>
}

/** The memory tab's name with its count of items to review, and of pinned series copies with a newer series revision. */
function MemoryTabLabel({ host }: { host: LibraryHost }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const memory = useMemory(host)
  const count = memoryReviewCount(memory.state)
  const newer = seriesMemoryUpdateCount(memory.entries)
  return <>{count && newer ? m.tabCountBoth(format.number(count), format.number(newer))
    : count ? m.tabCount(format.number(count)) : newer ? m.tabCountSeries(format.number(newer)) : m.tab}</>
}
