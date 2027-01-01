import type { AgentModelOption, SessionSummary } from '@vis/protocol'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { describeError, useLocale, useMessages } from '@vis/ui-kit'
import { AgentIcon } from './AgentIcon'
import { AgentUsageHint } from './agents'
import { sessionMessages } from './messages'

type ModelEntry = {
  id: string | null
  label: string
  isDefault?: boolean
  unavailable?: boolean
}

export function AgentConfigPicker({ session, pending, onOptions, onSave }: {
  session: SessionSummary
  pending: boolean
  onOptions(sessionId: string): Promise<AgentModelOption[]>
  onSave(sessionId: string, config: SessionSummary['agentConfig']): Promise<void>
}) {
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const modelList = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [models, setModels] = useState<AgentModelOption[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ reset: Array<'effort' | 'speed'> } | { error: unknown } | null>(null)
  const { model, effort, serviceTier } = session.agentConfig
  const selected = models?.find(option => model === null ? option.isDefault : option.id === model)
  const tierLabel = (tierId: string) => tierId === 'default' ? m.standardSpeed : selected?.serviceTiers.find(option => option.id === tierId)?.label ?? tierId
  const base = model === null && effort === null ? m.default : `${selected?.label ?? model ?? m.default} · ${selected?.efforts.find(option => option.id === effort)?.label ?? effort ?? m.default}`
  const label = serviceTier ? `${base} · ${tierLabel(serviceTier)}` : base
  // Speed tiers vary by model; show only when the selected model has tiers or a speed is already set; dsh never sees this
  const showSpeed = Boolean(selected?.serviceTiers.length) || serviceTier !== null
  const currentModelName = selected?.label ?? model ?? m.default

  const modelEntries = useMemo<ModelEntry[]>(() => {
    const entries: ModelEntry[] = [{ id: null, label: m.default }]
    if (model && !models?.some(option => option.id === model)) {
      entries.push({ id: model, label: model, unavailable: true })
    }
    for (const option of models ?? []) {
      entries.push({ id: option.id, label: option.label, isDefault: option.isDefault })
    }
    return entries
  }, [m.default, model, models])

  const filteredModels = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return modelEntries
    return modelEntries.filter(entry =>
      entry.label.toLowerCase().includes(needle)
      || (entry.id?.toLowerCase().includes(needle) ?? false)
      || (entry.id === null && 'default'.includes(needle)),
    )
  }, [modelEntries, query])

  useEffect(() => {
    if (!open) return
    const selectedIdx = filteredModels.findIndex(entry => entry.id === model)
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0)
  }, [open, query, model, filteredModels])

  useEffect(() => {
    if (!open) return
    modelList.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open, filteredModels.length])

  async function load() {
    if (models !== null || loading) return
    setLoading(true)
    setLoadError(false)
    try { setModels(await onOptions(session.sessionId)) }
    catch { setLoadError(true) }
    finally { setLoading(false) }
  }

  async function save(nextModel: string | null, nextEffort: string | null, nextTier: string | null, reset: Array<'effort' | 'speed'> = []) {
    setSaving(true)
    setNotice(null)
    try {
      await onSave(session.sessionId, { model: nextModel, effort: nextEffort, serviceTier: nextTier })
      if (reset.length) setNotice({ reset })
    } catch (error) { setNotice({ error }) }
    finally { setSaving(false) }
  }

  function selectModel(next: string | null) {
    if (saving) return
    const target = models?.find(option => next === null ? option.isDefault : option.id === next)
    const resetEffort = effort !== null && !target?.efforts.some(option => option.id === effort)
    // All models accept standard speed default; other tiers require checking whether the new model supports them after a switch
    const resetSpeed = serviceTier !== null && serviceTier !== 'default' && !target?.serviceTiers.some(option => option.id === serviceTier)
    void save(next, resetEffort ? null : effort, resetSpeed ? null : serviceTier, [...(resetEffort ? ['effort' as const] : []), ...(resetSpeed ? ['speed' as const] : [])])
  }

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!filteredModels.length) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActiveIndex(current => (current + step + filteredModels.length) % filteredModels.length)
      return
    }
    if (event.key === 'Enter') {
      const entry = filteredModels[activeIndex]
      if (!entry || entry.unavailable || saving) return
      event.preventDefault()
      selectModel(entry.id)
    }
  }

  function positionPopover() {
    const rect = button.current?.getBoundingClientRect()
    if (!rect || !popover.current) return
    const cardRect = button.current?.closest('.vis-composer-card')?.getBoundingClientRect()
    const width = Math.min(496, window.innerWidth - 24)
    const anchorRight = cardRect ? cardRect.right : rect.right
    const left = Math.max(12, Math.min(anchorRight - width, window.innerWidth - width - 12))
    popover.current.style.left = `${left}px`
    popover.current.style.top = `${Math.max(12, rect.top - 8)}px`
  }

  useEffect(() => {
    if (!open) return
    positionPopover()
    const composer = button.current?.closest('.vis-composer')
    const observer = composer ? new ResizeObserver(positionPopover) : null
    if (composer && observer) observer.observe(composer)
    window.addEventListener('resize', positionPopover)
    return () => { observer?.disconnect(); window.removeEventListener('resize', positionPopover) }
  }, [open, label, pending, notice])

  return <>
    <button ref={button} type="button" className="vis-ref-add vis-agent-config-trigger" title={label} aria-label={m.modelAndEffortLabel(label)} aria-expanded={open} aria-controls={id} popoverTarget={id} onClick={positionPopover}><span className="vis-agent-config-label">{label}</span><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></button>
    {pending ? <span className="vis-composer-hint" role="status">{m.nextTurn}</span> : null}
    <div ref={popover} id={id} popover="auto" role="dialog" className="vis-popover vis-agent-config" aria-label={m.modelAndEffort} onToggle={event => {
      if (event.target !== event.currentTarget) return
      const isOpen = event.newState === 'open'
      setOpen(isOpen)
      if (isOpen) {
        positionPopover()
        setQuery('')
        void load()
        search.current?.focus()
      }
    }}>
      <div className="vis-agent-config-panes">
        <div className="vis-agent-config-models">
          <div className="vis-agent-config-search">
            <SearchIcon />
            <input ref={search} type="search" aria-label={m.searchModels} placeholder={m.searchModels} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={onSearchKeyDown} />
          </div>
          <div ref={modelList} role="listbox" aria-label={m.model} className="vis-agent-config-list">
            {filteredModels.map((entry, idx) => {
              const isSelected = model === entry.id
              return <button key={entry.id ?? '__default__'} type="button" role="option" aria-selected={isSelected} disabled={saving || entry.unavailable}
                className={`vis-agent-config-option${isSelected ? ' is-selected' : ''}${idx === activeIndex ? ' is-active' : ''}`}
                onPointerMove={() => setActiveIndex(idx)}
                onClick={() => selectModel(entry.id)}>
                <span className="vis-agent-config-mark" aria-hidden="true"><AgentIcon kind={session.agentKind} /></span>
                <span className="vis-agent-config-name"><span>{entry.label}{entry.isDefault ? <small>{m.agentDefaultSuffix}</small> : null}</span></span>
                {isSelected ? <CheckIcon /> : null}
              </button>
            })}
            {!filteredModels.length ? <p className="vis-agent-config-empty">{m.noMatchingModels}</p> : null}
          </div>
        </div>
        <div className="vis-agent-config-params">
          <section className="vis-agent-config-section">
            <header className="vis-agent-config-section-head">
              <span>{m.effort}</span>
              <small title={currentModelName}>{currentModelName}</small>
            </header>
            <div role="listbox" aria-label={m.effort} className="vis-agent-config-list">
              <button type="button" role="option" aria-selected={effort === null} disabled={saving} className={`vis-agent-config-option${effort === null ? ' is-selected' : ''}`} onClick={() => { void save(model, null, serviceTier) }}>
                <span className="vis-agent-config-name"><span>{m.default}</span></span>
                {effort === null ? <CheckIcon /> : null}
              </button>
              {effort && !selected?.efforts.some(option => option.id === effort) ? <button type="button" role="option" aria-selected={true} disabled className="vis-agent-config-option is-selected">
                <span className="vis-agent-config-name"><span>{effort}</span></span>
                <CheckIcon />
              </button> : null}
              {selected?.efforts.map(option => <button key={option.id} type="button" role="option" aria-selected={effort === option.id} disabled={saving} className={`vis-agent-config-option${effort === option.id ? ' is-selected' : ''}`} onClick={() => { void save(model, option.id, serviceTier) }}>
                <span className="vis-agent-config-name"><span>{option.label}</span></span>
                {effort === option.id ? <CheckIcon /> : null}
              </button>)}
            </div>
          </section>
          {showSpeed ? <section className="vis-agent-config-section is-speed">
            <header className="vis-agent-config-section-head">
              <span>{m.speed}</span>
            </header>
            <div role="listbox" aria-label={m.speed} className="vis-agent-config-list">
              <button type="button" role="option" aria-selected={serviceTier === null} disabled={saving} className={`vis-agent-config-option${serviceTier === null ? ' is-selected' : ''}`} onClick={() => { void save(model, effort, null) }}>
                <span className="vis-agent-config-name"><span>{m.default}</span></span>
                {serviceTier === null ? <CheckIcon /> : null}
              </button>
              <button type="button" role="option" aria-selected={serviceTier === 'default'} disabled={saving} className={`vis-agent-config-option${serviceTier === 'default' ? ' is-selected' : ''}`} onClick={() => { void save(model, effort, 'default') }}>
                <span className="vis-agent-config-name"><span>{m.standardSpeed}</span></span>
                {serviceTier === 'default' ? <CheckIcon /> : null}
              </button>
              {serviceTier && serviceTier !== 'default' && !selected?.serviceTiers.some(option => option.id === serviceTier) ? <button type="button" role="option" aria-selected={true} disabled className="vis-agent-config-option is-selected">
                <span className="vis-agent-config-name"><span>{serviceTier}</span></span>
                <CheckIcon />
              </button> : null}
              {selected?.serviceTiers.map(option => <button key={option.id} type="button" role="option" aria-selected={serviceTier === option.id} disabled={saving} title={option.description} className={`vis-agent-config-option${serviceTier === option.id ? ' is-selected' : ''}`} onClick={() => { void save(model, effort, option.id) }}>
                <span className="vis-agent-config-name">
                  <span>{option.label}</span>
                  {option.description ? <small className="vis-agent-config-desc">{option.description}</small> : null}
                </span>
                {serviceTier === option.id ? <CheckIcon /> : null}
              </button>)}
            </div>
          </section> : null}
        </div>
      </div>
      <div className="vis-agent-config-footer">
        {loading ? <p role="status">{m.loadingModels}</p> : null}
        {loadError ? <p role="status">{m.modelsUnavailable} <button type="button" onClick={() => { void load() }}>{m.retry}</button></p> : null}
        <AgentUsageHint agentKind={session.agentKind} open={loadError} />
        {saving ? <p role="status">{m.saving}</p> : null}
        {notice && 'reset' in notice ? notice.reset.map(kind => <p key={kind} role="status">{kind === 'effort' ? m.effortReset : m.speedReset}</p>) : null}
        {notice && 'error' in notice ? <p role="status">{m.settingsFailed(describeError(notice.error, locale))}</p> : null}
      </div>
    </div>
  </>
}

function SearchIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
}

function CheckIcon() {
  return <svg className="vis-agent-config-check" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3.5 8.5 3 3 6-6.5" /></svg>
}
