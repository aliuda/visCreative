import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  LocalPluginId, PLUGIN_SURFACES, PluginPreview, PluginProblem, PluginSurface,
  type MethodParams, type PluginCapability, type PluginCatalog, type PluginManifest, type PluginTheme, type PluginView,
} from '@vis/protocol'
import { ChevronRightIcon, resolveTheme, Switch, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { pickDirectory } from './desktop-bridge'
import { pluginMessages } from './messages'
import { activePluginTheme, type PluginSettingsState } from './plugin-catalog'
import { hiddenMetrics, type SpeedMetric } from './plugin-speed-store'
import { SpeedRows, useSlotFailures } from './plugin-views'
import { RpcError, type RpcClient } from './rpc'
import { BackIcon, NoticeIcon, RefreshIcon } from './settings-icons'
import { SettingsSelect } from './SettingsSelect'
import './plugins.css'

type Entry = PluginCatalog['plugins'][number]
type Copy = typeof pluginMessages['en']
type Change = MethodParams<'plugins.setActive'>['change']
type Review = PluginPreview & { revision: number }

function describeProblem(m: Copy, problem: PluginProblem) {
  return problem.path ? m.atField(problem.path, m[problem.code]) : m[problem.code]
}

function describeFailure(m: Copy, error: unknown) {
  if (error instanceof RpcError) {
    if (error.code === 'revision_conflict') return m.conflict
    const data = error.data as { reason?: string; params?: { path?: string } } | undefined
    if (data?.reason?.startsWith('plugins.')) {
      const problem = PluginProblem.safeParse({ code: data.reason.slice('plugins.'.length), path: data.params?.path })
      if (problem.success) return describeProblem(m, problem.data)
    }
  }
  return m.failed
}

function usePluginLabels() {
  const m = useMessages(pluginMessages)
  const { locale } = useLocale()
  const name = (text: PluginManifest['name']) => text[locale] ?? text.en
  const capabilities = (values: PluginCapability[]) => values.map(value => value === 'theme' ? m.theme : m.speed).join(' · ')
  const surfaces = { 'chat.statusChip': m.chat, 'canvas.hudChip': m.canvas, 'sidebar.panel': m.sidebar }
  return { m, name, capabilities, surfaces }
}

function ReviewImport({ review, busy, cancel, commit }: {
  review: Review; busy: boolean; cancel(): void; commit(): void
}) {
  const { m, name, capabilities } = usePluginLabels()
  const { manifest, installedVersion, installedDigest, added, removed } = review
  return <div className="settings-group"><div className="settings-card-body">
    <strong>{name(manifest.name)}</strong> <span className="provider-settings-hint">{installedVersion ? m.replaceVersion(installedVersion, manifest.version) : manifest.version}</span>
    <p><code>{manifest.id}</code></p>
    {manifest.description && <p>{name(manifest.description)}</p>}
    <p>{m.access(capabilities(manifest.capabilities))}</p>
    {manifest.contributes.themes?.map(theme => {
      const { issue } = palette(theme, m)
      return issue && <p className="plugin-hint" key={theme.id}>{name(theme.name)} · {issue}</p>
    })}
    {installedDigest && added.length > 0 && <p>{m.added(capabilities(added))}</p>}
    {removed.length > 0 && <p>{m.removed(capabilities(removed))}</p>}
    <details className="provider-settings-hint"><summary>{m.fileDetails}</summary>
      <p>{m.importedFile} <code>{review.digest}</code></p>
      {installedDigest && <p>{m.installedFile} <code>{installedDigest}</code></p>}
    </details>
    <p className="provider-settings-hint">{installedDigest ? m.replaceHint : m.installHint}</p>
    <div className="plugin-actions">
      <button type="button" disabled={busy} onClick={cancel}>{m.cancel}</button>
      <button type="button" disabled={busy} className="is-primary" onClick={commit}>{installedDigest ? m.replace : m.install}</button>
    </div>
  </div></div>
}

function Placement({ view, entry, catalog, busy, activate }: {
  view: PluginView; entry: Entry; catalog: PluginCatalog; busy: boolean; activate(change: Change): void
}) {
  const { m, name, surfaces } = usePluginLabels()
  const prefix = useId()
  return <div className="plugin-placement" role="group" aria-label={name(view.name)}>
    {PluginSurface.options.map(surface => {
      if (!view.surfaces[surface]) return null
      const placed = catalog.placement.surfaces[surface]
      const checked = placed.some(p => p.plugin === entry.manifest.id && p.view === view.id)
      const full = !checked && placed.length >= PLUGIN_SURFACES[surface].capacity
      const displaced = full && surface !== 'sidebar.panel' ? placed[0] : undefined
      const previous = displaced && catalog.plugins.find(p => p.manifest.id === displaced.plugin)?.manifest.contributes.views?.find(v => v.id === displaced.view)
      const hint = displaced ? m.replaces(previous ? name(previous.name) : displaced.plugin) : full ? m.sidebarFull : null
      return <div key={surface}>
        <label><input type="checkbox" disabled={busy || (full && !displaced)} checked={checked}
          aria-describedby={hint ? prefix + surface : undefined}
          onChange={event => activate({ kind: 'view', plugin: entry.manifest.id, view: view.id, digest: entry.digest, surface, active: event.currentTarget.checked })} />
          {surfaces[surface]}</label>
        {hint && <span className="plugin-hint" id={prefix + surface}>{hint}</span>}
      </div>
    })}
  </div>
}

export function Plugins({ state, rpc }: { state: PluginSettingsState; rpc: Pick<RpcClient, 'call'> }) {
  const labels = usePluginLabels()
  const { m, name } = labels
  const { catalog, refresh } = state
  const [selected, setSelected] = useState<string>()
  const [filter, setFilter] = useState<'all' | 'themes' | 'views'>('all')
  const [search, setSearch] = useState('')
  const [choosing, setChoosing] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const returnTo = useRef<string>(undefined)
  const [review, setReview] = useState<Review>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const prefix = useId()
  const opened = useRef(false)
  const mounted = useRef(false)
  const disabled = busy || !!review
  const request = () => ({ requestId: crypto.randomUUID(), expectedRevision: catalog!.revision })

  async function run(action: () => Promise<void>, write = true) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (error) {
      setError(describeFailure(m, error))
      setReview(undefined)
    } finally {
      if (write) await refresh()
      setBusy(false)
    }
  }
  function rescan() {
    if (!catalog) return void refresh()
    void run(() => rpc.call('plugins.rescan', request() satisfies MethodParams<'plugins.rescan'>))
  }
  // The initial read may still be pending when Settings opens. Do not repeat the scan on its own notification.
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (!catalog || opened.current) return
    opened.current = true
    rescan()
  }, [catalog])

  function preview() {
    void run(async () => {
      const picked = await pickDirectory(rpc)
      if (!mounted.current) return
      if (picked.unsupported) { setError(m.pickerUnavailable); return }
      if (picked.cancelled || !picked.path) return
      const result = await rpc.call('plugins.previewImport', { path: picked.path } satisfies MethodParams<'plugins.previewImport'>)
      setReview({ ...PluginPreview.parse(result), revision: catalog!.revision })
    }, false)
  }
  function commit(preview: Review) {
    void run(async () => {
      await rpc.call('plugins.commitImport', {
        requestId: crypto.randomUUID(), expectedRevision: preview.revision, handle: preview.handle, installedDigest: preview.installedDigest,
      } satisfies MethodParams<'plugins.commitImport'>)
      setReview(undefined)
      setFilter('all')
      setSearch('')
    })
  }
  function activate(change: Change) {
    setChoosing(false)
    void run(() => rpc.call('plugins.setActive', { ...request(), change } satisfies MethodParams<'plugins.setActive'>))
  }
  function configure(entry: Entry, key: string, value: boolean | string) {
    void run(() => rpc.call('plugins.setConfig', {
      ...request(), plugin: entry.manifest.id, digest: entry.digest, key, value,
    } satisfies MethodParams<'plugins.setConfig'>))
  }
  function remove(id: string, digest: string, title: string) {
    if (!window.confirm(m.removeConfirm(title))) return
    void run(async () => {
      await rpc.call('plugins.remove', { ...request(), id, digest } satisfies MethodParams<'plugins.remove'>)
      open()
    })
  }

  function open(key?: string, choose = false) {
    if (!key) returnTo.current = selected
    setSelected(key)
    setChoosing(choose)
    setError('')
  }
  useLayoutEffect(() => {
    if (selected) {
      heading.current?.focus()
      heading.current?.scrollIntoView({ block: 'nearest' })
    } else if (returnTo.current) {
      const button = document.getElementById(prefix + returnTo.current) ?? heading.current
      button?.focus()
      returnTo.current = undefined
    }
  }, [selected])

  const cards = catalog ? catalog.plugins.map(entry => pluginInfo(entry, catalog, labels)) : []
  const issues = catalog?.problems.flatMap((problem, index) => {
    if (problem.id && cards.some(card => card.id === problem.id && card.review)) return []
    return [{ ...problem, key: 'problem/' + (problem.id ?? '') + '/' + index }]
  }) ?? []
  const current = cards.find(card => card.id === selected)
  const problem = issues.find(item => item.key === selected)
  const query = search.trim().toLocaleLowerCase()
  const matches = (value: string) => value.toLocaleLowerCase().includes(query)
  const visible = cards.filter(({ entry, id, title }) => {
    const { contributes, description } = entry.manifest
    return (filter === 'all' || !!contributes[filter]?.length) && (
      matches(title) || matches(id) || (description && matches(name(description))) ||
      [...(contributes.themes ?? []), ...(contributes.views ?? [])].some(item => matches(name(item.name)))
    )
  })
  const errors = issues.filter(row => filter === 'all' && matches(row.id ?? m.attention))
  const notice = error || state.failed ? <p role="alert" className="provider-settings-error">{error || m.failed}</p> : null

  function detail() {
    if (catalog && current) {
      const { entry, id, title, quick, enabled, review, blocked } = current
      const { manifest, source, digest } = entry
      return <>
        <header className="settings-pane-head plugin-hero">
          <div>
            <h2 ref={heading} tabIndex={-1} id={prefix}>{title}</h2>
            <Facts entry={entry} detail />
          </div>
          <div className="plugin-actions">
            {source === 'local' && <button type="button" disabled={busy} onClick={() => remove(id, digest, title)}>{m.remove}</button>}
            {!review && <button type="button" className={enabled ? '' : 'is-primary'} disabled={busy || blocked}
              onClick={() => quick ? activate(quick) : setChoosing(true)}>{enabled ? m.disable : m.enable}</button>}
          </div>
        </header>
        {manifest.description && <p className="plugin-description">{name(manifest.description)}</p>}
        {notice}
        <div className="plugin-columns">
          <div>
            {review && <div className="settings-group"><div className="settings-card-body">
              <p>{m.changed}</p>
              <p>{m.access(labels.capabilities(manifest.capabilities))}</p>
              <button type="button" className="is-primary" disabled={busy || blocked} onClick={() => activate({ kind: 'grant', plugin: id, digest })}>{m.useVersion}</button>
            </div></div>}
            {choosing && !enabled && !review && !blocked && <p className="plugin-hint" role="status">{m.choose}</p>}
            <Configuration card={current} catalog={catalog} disabled={busy || review} activate={activate} configure={configure} />
          </div>
          <aside>
            <h3 className="settings-group-title">{m.status}</h3>
            <div className="settings-group">
              <div className="settings-card-body plugin-row">
                <span>{enabled ? m.on : m.off}</span>
                {enabled && <span className="plugin-summary">{current.summary}</span>}
              </div>
              {current.issues.length > 0 && <div className="settings-card-body">{current.issues.map((issue, i) => <p key={i} className="plugin-hint">{issue}</p>)}</div>}
              {enabled && state.monitor && <Runtime entry={entry} catalog={catalog} monitor={state.monitor} />}
            </div>
            <h3 className="settings-group-title">{m.permissions}</h3>
            <div className="settings-group">
              <div className="settings-card-body">
                <dl className="plugin-facts">
                  <div><dt>{entry.granted ? m.granted : m.requested}</dt><dd>{labels.capabilities(manifest.capabilities)}</dd></div>
                  <div><dt>{m.source}</dt><dd>{source === 'bundled' ? m.included : <code>{m.pluginPath(id)}</code>}</dd></div>
                </dl>
                <p className="provider-settings-hint">{m.dataOnly}</p>
              </div>
            </div>
          </aside>
        </div>
      </>
    }
    const id = problem?.id
    const digest = problem?.digest
    return <>
      <header className="settings-pane-head">
        <h2 ref={heading} tabIndex={-1} id={prefix}>{id ?? m.attention}</h2>
        {id && digest && LocalPluginId.safeParse(id).success &&
          <button type="button" disabled={busy} onClick={() => remove(id, digest, id)}>{m.remove}</button>}
      </header>
      {notice}
      <h3 className="settings-group-title">{m.status}</h3>
      <div className="settings-group"><div className="settings-card-body">
        {problem ? problem.problems.map((issue, i) => <p key={i}>{describeProblem(m, issue)}</p>) : m.missing}
        <button type="button" disabled={busy} onClick={rescan}>{m.reload}</button>
      </div></div>
    </>
  }

  return <section aria-labelledby={prefix} className="plugin-settings"
    onKeyDown={event => { if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault() }}>
    {selected ? <>
      <button type="button" className="settings-back" aria-label={m.back} disabled={busy} onClick={() => open()}><BackIcon />{m.title}</button>
      {detail()}
    </> : <>
      <header className="settings-pane-head">
        <h2 ref={heading} tabIndex={-1} id={prefix}>{m.title}</h2>
        <div className="plugin-actions">
          <button type="button" disabled={disabled || !catalog} onClick={preview}>{m.importFolder}</button>
          <button type="button" disabled={disabled} onClick={rescan}><RefreshIcon />{m.reload}</button>
        </div>
      </header>
      {notice}
      {review && <ReviewImport review={review} busy={busy} cancel={() => setReview(undefined)} commit={() => commit(review)} />}
      {catalog ? <section aria-label={m.installed}>
        <div className="plugin-tools">
          <input type="search" aria-label={m.search} placeholder={m.search} value={search} onChange={event => setSearch(event.currentTarget.value)} />
          <div className="plugin-filters" role="group" aria-label={m.filter}>
            {(['all', 'themes', 'views'] as const).map(key => <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{m[key]}</button>)}
          </div>
        </div>
        {visible.length > 0 && <div className="settings-group plugin-list">{visible.map(card => {
          const { entry, id, title, summary, quick, enabled, themes, issues } = card
          return <article className="plugin-card" key={id}>
            <button type="button" className="plugin-open" id={prefix + id} aria-label={title} disabled={disabled} onClick={() => open(id)}>
              <strong>{title}</strong>
              <Facts entry={entry} />
              {issues.length > 0 && <span className="plugin-hint">{issues[0]}</span>}
            </button>
            {enabled && <span className="plugin-summary">{summary}</span>}
            {themes[0] && <Swatches colors={themes[0].colors} />}
            <Switch aria-label={m.toggle(title)} checked={enabled} disabled={disabled || card.blocked}
              onChange={() => quick ? activate(quick) : open(id, true)} />
            <ChevronRightIcon />
          </article>
        })}</div>}
        {errors.length > 0 && <>
          <h3 className="settings-group-title">{m.attention}</h3>
          <div className="settings-group plugin-list">{errors.map(item => <article className="plugin-card" key={item.key}>
            <NoticeIcon />
            <button type="button" className="plugin-open" id={prefix + item.key} disabled={disabled} aria-label={item.id ?? m.attention} onClick={() => open(item.key)}>
              <strong>{item.id ?? m.attention}</strong>
              <span className="plugin-hint">{item.problems[0] && describeProblem(m, item.problems[0])}</span>
            </button>
            <ChevronRightIcon />
          </article>)}</div>
        </>}
        {!visible.length && !errors.length && <p className="settings-empty">{query || filter !== 'all' ? m.noMatch : m.empty}</p>}
      </section> : state.failed ? null : <p role="status">{m.loading}</p>}
    </>}
  </section>
}

/** Version, source and what it adds, in one quiet line. The plugin's own name stays the only strong text. */
function Facts({ entry, detail = false }: { entry: Entry; detail?: boolean }) {
  const m = useMessages(pluginMessages)
  const { id, version, contributes } = entry.manifest
  return <span className="plugin-meta">
    {detail && <code>{id}</code>}
    <span>{version}</span>
    <span>{entry.source === 'bundled' ? m.included : m.local}</span>
    {!!contributes.themes?.length && <span>{m.theme}</span>}
    {!!contributes.views?.length && <span>{m.view}</span>}
  </span>
}

/** What the plugin's displays show for the open session, why a figure is missing, and which display broke */
function Runtime({ entry, catalog, monitor }: { entry: Entry; catalog: PluginCatalog; monitor: NonNullable<PluginSettingsState['monitor']> }) {
  const { m, surfaces } = usePluginLabels()
  const { manifest } = entry
  const failures = useSlotFailures(monitor.runtime, manifest.id, catalog.revision)
  // Only views on show are measured; a theme has nothing to report
  const placed = (manifest.contributes.views ?? []).filter(view => PluginSurface.options.some(surface =>
    catalog.placement.surfaces[surface].some(target => target.plugin === manifest.id && target.view === view.id)))
  const metrics = [...new Set(placed.flatMap(view => Object.values(view.surfaces).flatMap((surface): SpeedMetric[] =>
    !surface ? [] : 'rows' in surface ? surface.rows : [surface.live, surface.idle])))]
  if (!metrics.length) return null
  return <div className="settings-card-body">
    {failures.map(surface => <p key={surface} role="status" className="plugin-hint">{m.slotFailed(surfaces[surface])}</p>)}
    <SpeedRows store={monitor.runtime.speed} sessionId={monitor.sessionId} metrics={metrics} hidden={hiddenMetrics(manifest, catalog.config)} />
  </div>
}

// Palette rendering belongs to the host. Never pass manifest strings through to CSS.
function palette(theme: PluginTheme, m: Copy) {
  const { variables, problems } = resolveTheme(theme.colors)
  const first = problems[0]
  const colors = variables ? ['surface-canvas', 'surface-card', 'surface-modal', 'accent', 'text']
    .map(key => variables['--vis-' + key]!) : []
  return {
    colors, passed: 16 - problems.length,
    issue: first && m.contrast(first.foreground, first.background),
  }
}

function Swatches({ colors }: { colors: string[] }) {
  if (!colors.length) return null
  return <span className="plugin-swatches" aria-hidden="true">
    {colors.map((color, i) => <span key={i} style={{ backgroundColor: color }} />)}
  </span>
}

type PluginInfo = ReturnType<typeof pluginInfo>

function pluginInfo(entry: Entry, catalog: PluginCatalog, { m, name, surfaces }: ReturnType<typeof usePluginLabels>) {
  const { manifest, digest } = entry
  const { id, contributes } = manifest
  const active = activePluginTheme(catalog)
  const themes = (contributes.themes ?? []).map(theme => ({
    theme, ...palette(theme, m), change: { kind: 'theme', target: { plugin: id, theme: theme.id, digest } } as const,
  }))
  const views = contributes.views ?? []
  const review = !entry.granted && !!catalog.grants[id]
  const issues = themes.flatMap(item => item.issue ? [item.issue] : [])
  if (review) issues.unshift(m.changed)
  const placed = PluginSurface.options.filter(surface => catalog.placement.surfaces[surface].some(p => p.plugin === id))
  const selected = themes.find(item => item.theme === active && !item.issue)
  const summary = [selected ? name(selected.theme.name) : '', ...placed.map(surface => surfaces[surface])].filter(Boolean)
  const enabled = summary.length > 0
  const blocked = !views.length && themes.every(item => item.issue)
  // Count all declared choices before applying capacity checks. A full sidebar must never imply choosing chat.
  const targets = views.flatMap(view => PluginSurface.options.filter(surface => view.surfaces[surface]).map(surface => ({ view, surface })))
  let quick: Change | undefined
  if (enabled) quick = { kind: 'disable', plugin: id, digest }
  else if (!review && !blocked && targets.length + themes.length === 1) {
    if (themes[0] && !active) quick = themes[0].change
    if (targets[0]) {
      const { view, surface } = targets[0]
      if (catalog.placement.surfaces[surface].length < PLUGIN_SURFACES[surface].capacity) {
        quick = { kind: 'view', plugin: id, digest, view: view.id, surface, active: true }
      }
    }
  }
  return { id, entry, title: name(manifest.name), themes, views, issues, enabled, blocked, quick, review, summary: summary.join(' · ') || m.off }
}

function Configuration({ card, catalog, disabled, activate, configure }: {
  card: PluginInfo; catalog: PluginCatalog; disabled: boolean
  activate(change: Change): void
  configure(entry: Entry, key: string, value: boolean | string): void
}) {
  const { m, name } = usePluginLabels()
  const { entry, id, themes, views } = card
  const { settings } = entry.manifest
  const active = activePluginTheme(catalog)
  const group = useId()
  const format = useFormat()
  return <>
    {themes.length > 0 && <>
      <h3 className="settings-group-title">{m.palette}</h3>
      <div className="settings-group" role="radiogroup" aria-label={m.theme}>
        {themes.map(({ theme, change, colors, issue, passed }) => <div key={theme.id} className="settings-card-body">
          <div className="plugin-row">
            <label><input type="radio" name={group} checked={!issue && active === theme} disabled={disabled || !!issue}
              onChange={() => activate(change)} />{name(theme.name)}</label>
            <Swatches colors={colors} />
          </div>
          <p className="provider-settings-hint">{m.checks(format.number(passed), format.number(16))}</p>
          {issue ? <p className="plugin-hint">{issue}</p> : active && active !== theme ? <p className="plugin-hint">{m.replaces(name(active.name))}</p> : null}
        </div>)}
        {catalog.placement.theme?.plugin === id && <div className="settings-card-body">
          <button type="button" disabled={disabled} onClick={() => activate({ kind: 'theme', target: null })}>{m.reset}</button>
        </div>}
      </div>
    </>}
    {views.length > 0 && <>
      <h3 className="settings-group-title">{m.placements}</h3>
      <div className="settings-group">{views.map(view => <div key={view.id} className="settings-card-body plugin-row">
        <span>{name(view.name)}</span>
        <Placement view={view} entry={entry} catalog={catalog} busy={disabled} activate={activate} />
      </div>)}</div>
    </>}
    {settings && settings.length > 0 && <>
      <h3 className="settings-group-title">{m.configuration}</h3>
      <div className="settings-group">{settings.map(setting => {
        const config = catalog.config[id]
        const value = config && Object.hasOwn(config, setting.key) ? config[setting.key] : setting.default
        const field = group + setting.key
        return <div className="settings-card-body" key={setting.key}>
          <div className="plugin-row">
            <label htmlFor={field}>{name(setting.label)}</label>
            {setting.type === 'boolean'
              ? <Switch id={field} disabled={disabled} checked={value === true} onChange={event => configure(entry, setting.key, event.currentTarget.checked)} />
              : <SettingsSelect id={field} disabled={disabled} value={String(value)} onChange={event => configure(entry, setting.key, event.currentTarget.value)}>
                {setting.options.map(option => <option key={option.value} value={option.value}>{name(option.label)}</option>)}
              </SettingsSelect>}
          </div>
          {setting.description && <p className="provider-settings-hint">{name(setting.description)}</p>}
        </div>
      })}</div>
    </>}
  </>
}
