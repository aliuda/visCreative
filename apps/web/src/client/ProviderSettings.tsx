import { CloseIcon, IconButton, describeError, isComposingKey, type Locale, messagesFor, useFormat, useLocale, useMessages, useSaver } from '@vis/ui-kit'
import { defaultParams, retirementStatus, schemaFields as parameterFields, type ProviderCatalog } from '@vis/canvas-ui'
import { type UpdateState, isBuiltinProviderType as isBuiltin, isSceneInputModel, type ExpectedProvider, type ModelNotice, type ProviderConfig, ProviderConfigSchema, type WorkSlotsView } from '@vis/protocol'
import { type FormEvent, type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Plugins } from './Plugins'
import type { PluginSettingsState } from './plugin-catalog'
import { MySkills } from './MySkills'
import { WorkingHabits } from './WorkingHabits'
import { MediaHostingSettings } from './MediaHostingSettings'
import { carriesCredentials, ProxyEditor } from './ProxySettings'
import { TelemetrySettings, type TelemetryChoice } from './Telemetry'
import { UpdateSettings } from './UpdateSettings'
import { RecentlyDeleted } from './RecentlyDeleted'
import { settingsMessages } from './messages'
import { ProviderHub, type ServiceStatus } from './ProviderHub'
import { BackIcon, NoticeIcon } from './settings-icons'
import { focusables, isFocusable, wrapTab } from './settings-focus'
import { SettingsNav, type SettingsSection } from './SettingsNav'
import { SettingsSelect } from './SettingsSelect'
import { callForService } from './expected-service'
import { localizedProvider } from './providerLabels'
import type { ProviderCatalogClient } from './provider-catalog'
import './provider-settings.css'

type Provider = ProviderConfig['providers'][number]
type Kind = 'image' | 'video' | 'audio'
/** Where focus goes once React has shown the page it belongs to */
type FocusTarget = { kind: 'field'; path: string } | { kind: 'service'; id: string } | { kind: 'heading' | 'addService' | 'limits' }
type Props = {
  catalog: ProviderCatalog
  localePreference: Locale | null
  onLocaleChange(locale: Locale | null): Promise<void>
  /** RFC 0063; absent in builds that can never send, which then show no such section */
  telemetry?: TelemetryChoice | undefined
  plugins?: PluginSettingsState | undefined
  /** RFC 0065; absent in a browser and in builds that install no updates */
  updates?: UpdateState | undefined
  slots?: WorkSlotsView
  projects?: { spaceId: string; name: string }[]
  spaceId?: string
  onSkillsUsed?(): void
  draftId?: string | undefined
  /** RFC 0057 Phase 3: the Working habit draft a transcript card asked to review */
  habitDraftId?: string | undefined
  initialSection?: 'general' | 'guardrails' | 'mySkills' | 'workingHabits' | 'hosting' | 'network'
  /** Opens this service's own page instead of the list */
  initialProviderId?: string | undefined
  /** Opens straight into the choice of a new service */
  openAddService?: boolean | undefined
  rpc: { call<T = any>(method: string, params?: any): Promise<T>; onSkillsChanged?(listener: () => void): () => void; onHabitsChanged?(listener: () => void): () => void; onProvidersChanged?(listener: () => void): () => void }
  /** The connection's catalog client, which knows whether this daemon sends known-model notices */
  providerCatalog: Pick<ProviderCatalogClient, 'list' | 'update'>
  onClose(): void
  onUpdated(catalog: ProviderCatalog): void
  onProjectsChanged?(): Promise<void>
  onProjectNotice?(text: string): void
}

function configuration(catalog: ProviderCatalog): ProviderConfig {
  return {
    providers: catalog.providers.filter(provider => !isBuiltin(provider.type)).map(provider => ({
      id: provider.id,
      type: provider.type,
      label: provider.label,
      baseUrl: provider.baseUrl ?? '',
      ...(provider.region !== undefined ? { region: provider.region } : {}),
      ...(provider.settings !== undefined ? { settings: provider.settings } : {}),
      ...(provider.endpoints !== undefined ? { endpoints: provider.endpoints } : {}),
      imageModels: provider.models.filter(model => model.kind === 'image').map(({ id, label }) => ({ id, label })),
      videoModels: provider.models.filter(model => model.kind === 'video').map(({ id, label }) => ({ id, label })),
      audioModels: provider.models.filter(model => model.kind === 'audio').map(({ id, label }) => ({ id, label })),
    })),
    defaults: { ...catalog.defaults },
    limits: { ...catalog.limits },
  }
}

/** What a service is as far as its credentials go. The same ID with another answer here is a different destination for them. */
function identityOf(catalog: ProviderCatalog, id: string): string | null {
  const provider = catalog.providers.find(provider => provider.id === id && !isBuiltin(provider.type))
  return provider ? JSON.stringify([provider.type, provider.baseUrl ?? '', provider.region ?? null, provider.endpoints ?? null, provider.available !== false, catalog.providerTypes.some(type => type.type === provider.type)]) : null
}
const identities = (catalog: ProviderCatalog) => JSON.stringify(catalog.providers.map(provider => [provider.id, identityOf(catalog, provider.id)]))
const usable = (catalog: ProviderCatalog, id: string) => catalog.providers.some(provider => provider.id === id && provider.available !== false && catalog.providerTypes.some(type => type.type === provider.type))

/** Tells whether a typed key is still the same one without keeping a second copy of it. Spaces around it are never sent. */
function markOf(key: string): string {
  const text = key.trim()
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = (hash * 33) ^ text.charCodeAt(i)
  return `${text.length}:${hash}`
}

/** Where requests with a service's key go. */
const destinationOf = (service: Pick<Provider, 'region' | 'endpoints'> & { baseUrl?: string | undefined }) => JSON.stringify([service.baseUrl ?? '', service.region ?? null, service.endpoints ?? null])

/** The endpoint without its login, or nothing when what is left may still hold one. */
function safeEndpoint(baseUrl: string): string | undefined {
  try {
    const { origin, pathname } = new URL(baseUrl)
    const endpoint = `${origin}${pathname === '/' ? '' : pathname}`
    return origin === 'null' || carriesCredentials(endpoint) ? undefined : endpoint
  } catch { return undefined }
}

function safeError(error: unknown, fallback: string, locale: Locale, hidden: string, secret = '') {
  let message = describeError(error instanceof Error || (error && typeof error === 'object' && 'message' in error) ? error : new Error(fallback), locale)
  if (secret) {
    message = message.replaceAll(secret, hidden)
    try { message = message.replaceAll(encodeURIComponent(secret), hidden) } catch { /* Invalid Unicode has no corresponding URL encoding */ }
  }
  return message.replace(/\bBearer\s+[^\s"'<>]+/gi, `Bearer ${hidden}`)
}

export function ProviderSettings({ catalog, localePreference, onLocaleChange, telemetry, plugins, updates, slots, projects = [], spaceId, onSkillsUsed, initialSection, initialProviderId, openAddService = false, draftId, habitDraftId, rpc, providerCatalog, onClose, onUpdated, onProjectsChanged, onProjectNotice }: Props) {
  const m = useMessages(settingsMessages)
  const [skillsDirty, setSkillsDirty] = useState(false)
  const [habitsDirty, setHabitsDirty] = useState(false)
  const [hostingDirty, setHostingDirty] = useState(false)
  // By service: a proxy edit waits on its own page while the author looks at another service
  const [proxyDirty, setProxyDirty] = useState<Record<string, boolean>>({})
  const [networkDirty, setNetworkDirty] = useState(false)
  const { locale, setLocale } = useLocale()
  const format = useFormat()
  const kindLabel = { image: m.settingsImage, video: m.settingsVideo, audio: m.settingsAudio }
  const [languagePreference, setLanguagePreference] = useState(localePreference)
  const [languageBusy, setLanguageBusy] = useState(false)
  const [languageError, setLanguageError] = useState<unknown>(null)
  useEffect(() => { setLanguagePreference(localePreference) }, [localePreference])
  async function changeLanguage(next: Locale | null) {
    if (languageBusy) return
    const previous = languagePreference
    setLanguagePreference(next)
    setLocale(next)
    setLanguageBusy(true)
    setLanguageError(null)
    try { await onLocaleChange(next) }
    catch (error) {
      setLanguagePreference(previous)
      setLocale(previous)
      setLanguageError(error)
    } finally { setLanguageBusy(false) }
  }
  const dialog = useRef<HTMLDialogElement>(null)
  const keyInput = useRef<HTMLInputElement>(null)
  const prefix = useId()
  const addButton = useRef<HTMLButtonElement>(null)
  const chooser = useRef<HTMLDivElement>(null)
  const [choosingType, setChoosingType] = useState(openAddService)
  const text = (value: Record<'zh' | 'en', string>) => value[locale === 'zh-CN' ? 'zh' : 'en']
  const noticeBadge = (notice: ModelNotice) => <span className={`provider-settings-model-notice is-${notice.kind}`}>{notice.kind === 'deprecated' ? m.settingsModelDeprecated : m.settingsModelRegion}</span>
  useEffect(() => { if (choosingType) chooser.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [choosingType])
  const heading = useRef<HTMLHeadingElement>(null)
  // Set together with the page it needs; the effect runs after that page is on screen and nothing around it is inert any more
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(initialSection === 'guardrails' ? { kind: 'limits' } : null)
  // Credentials typed but not saved, by field: how to forget each. Whatever takes such a field away asks once and forgets first.
  const secrets = useRef(new Map<string, () => void>())
  const noteSecret = useCallback((source: string, forget: (() => void) | null) => { if (forget) secrets.current.set(source, forget); else secrets.current.delete(source) }, [])
  function forgetSecrets(which: (source: string) => boolean) {
    for (const [source, forget] of [...secrets.current]) if (which(source)) { forget(); secrets.current.delete(source) }
  }
  function mayForgetSecrets(which: (source: string) => boolean = () => true) {
    if (![...secrets.current.keys()].some(which)) return true
    if (!window.confirm(m.settingsSecretDiscard)) return false
    forgetSecrets(which)
    return true
  }
  // What the page shows. It stands still while anything here is unsaved and a service changed elsewhere; the change waits in latest.
  const [knownCatalog, setKnownCatalog] = useState(catalog)
  // What the daemon said last, for answers that arrive after the page moved on
  const live = useRef(catalog)
  const [base, setBase] = useState(() => configuration(catalog))
  const [draft, setDraft] = useState(() => configuration(catalog))
  const [latest, setLatest] = useState<ProviderCatalog | null>(null)
  // null is the list of services
  const [selectedId, setSelectedId] = useState<string | null>(initialProviderId ?? null)
  const [selectedSection, setSection] = useState<SettingsSection>(initialSection === 'guardrails' ? 'defaults' : initialSection ?? 'providers')
  const section = selectedSection === 'plugins' && !plugins ? 'general' : selectedSection
  // Services whose page was opened, with the type they had then: a proxy draft stays with that service and no other
  const [visited, setVisited] = useState<Record<string, string>>(() => {
    const type = catalog.providers.find(provider => provider.id === initialProviderId)?.type
    return initialProviderId && type ? { [initialProviderId]: type } : {}
  })
  const [knownSlots, setKnownSlots] = useState(slots)
  const [slotLimits, setSlotLimits] = useState<Record<string, number | null>>({})
  const [keyEntered, setKeyEntered] = useState(false)
  // The address on screen when the key was typed
  const [keyFor, setKeyFor] = useState<string | null>(null)
  const keyMark = useRef('')
  // Counts up when the author gives up a proxy draft for a service that changed: its editor starts over
  const [proxyResets, setProxyResets] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState<'config' | 'key' | 'slots' | 'test' | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState<{ key: 'settingsSaveFailed' | 'settingsSlotSaveFailed' | 'settingsKeyClearFailed' | 'settingsKeySaveFailed' | 'settingsTestFailed'; details: Record<Locale, string> } | 'slotInvalid' | null>(null)
  const [status, setStatus] = useState<'settingsServiceGone' | 'settingsSaved' | 'settingsSlotSaved' | 'settingsKeyCleared' | 'settingsKeySaved' | 'settingsLoaded' | 'settingsTestPassed' | null>(null)
  function reportError(key: 'settingsSaveFailed' | 'settingsSlotSaveFailed' | 'settingsKeyClearFailed' | 'settingsKeySaveFailed' | 'settingsTestFailed', error: unknown, secret = '') {
    const detail = (locale: Locale) => {
      const texts = messagesFor(settingsMessages, locale)
      return safeError(error, key === 'settingsKeyClearFailed' || key === 'settingsKeySaveFailed' ? texts.settingsKeyRetry : texts.settingsConnectionRetry, locale, texts.settingsHidden, secret)
    }
    setError({ key, details: { 'zh-CN': detail('zh-CN'), en: detail('en') } })
  }
  const dirty = JSON.stringify(draft) !== JSON.stringify(base)
  const slotsDirty = Object.keys(slotLimits).length > 0
  const anyProxyDirty = Object.values(proxyDirty).some(Boolean)
  const anyDirty = dirty || keyEntered || slotsDirty || skillsDirty || habitsDirty || hostingDirty || anyProxyDirty || networkDirty
  useSaver(() => !anyDirty && !busy && !languageBusy)
  const validation = ProviderConfigSchema.safeParse(draft)
  const errors: Record<string, string> = {}
  if (attempted && !validation.success) {
    for (const issue of validation.error.issues) {
      const path = issue.path.join('.')
      errors[path] ??= path.includes('.endpoints.') ? m.settingsEndpointPolicy : path.startsWith('limits.') ? m.settingsNonnegative : issue.code === 'too_small' ? m.settingsRequired : locale === 'zh-CN' ? issue.message : path.endsWith('.baseUrl') ? m.settingsUrlPolicy : path.startsWith('defaults.') ? m.settingsDefaultPolicy : issue.code === 'custom' && path.includes('Models.') ? m.settingsDuplicateModel : m.settingsInvalidField
    }
  }

  useEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    return () => {
      if (keyInput.current) keyInput.current.value = ''
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  // After the effect that opens the dialog, which focuses its first control
  useEffect(() => {
    const root = dialog.current
    if (!focusTarget || !root) return
    const find = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].find(element => element.matches('[tabindex="-1"]') ? element.checkVisibility?.() ?? true : isFocusable(element))
    const target = focusTarget.kind === 'field' ? find(`[data-path="${CSS.escape(focusTarget.path)}"]`) ?? find('[data-settings-invalid]')
      : focusTarget.kind === 'service' ? find(`[data-service="${CSS.escape(focusTarget.id)}"]`) ?? addButton.current
        : focusTarget.kind === 'addService' ? addButton.current
          : focusTarget.kind === 'limits' ? find('[data-settings-limits]') : heading.current
    if (!target) return
    target.scrollIntoView({ block: focusTarget.kind === 'limits' ? 'start' : 'nearest' })
    target.focus({ preventScroll: true })
  }, [focusTarget])

  function receive(catalog: ProviderCatalog) {
    live.current = catalog
    const next = configuration(catalog)
    const same = JSON.stringify(next) === JSON.stringify(base)
    // Showing the change could take a field away with a credential in it, or put another service behind it
    if ((dirty || keyEntered || anyProxyDirty) && (!same || identities(catalog) !== identities(knownCatalog))) { setLatest(catalog); return }
    setKnownCatalog(catalog)
    setLatest(null)
    if (same) return
    setBase(next)
    setDraft(next)
    keepExisting(catalog)
  }
  const received = useRef(receive)
  received.current = receive
  useEffect(() => { received.current(catalog) }, [catalog])

  /** After another configuration took over: forget pages of services that are gone or are another service under the same ID. */
  function keepExisting(result: ProviderCatalog) {
    const alive = (id: string) => result.providers.some(provider => provider.id === id && (!visited[id] || visited[id] === provider.type))
    setVisited(current => Object.fromEntries(Object.entries(current).filter(([id]) => alive(id))))
    if (selectedId === null || alive(selectedId)) return
    setSelectedId(null)
    if (section !== 'providers') return
    setStatus('settingsServiceGone')
    setFocusTarget({ kind: 'heading' })
  }

  useEffect(() => { setKnownSlots(slots) }, [slots])

  const builtins = knownCatalog.providers.filter(provider => isBuiltin(provider.type)).map(provider => localizedProvider(provider, locale))
  const providerIndex = draft.providers.findIndex(provider => provider.id === selectedId)
  const provider = draft.providers[providerIndex]
  const builtin = builtins.find(provider => provider.id === selectedId)
  // Another type under this ID is another service: its key and proxy are not this page's to change
  const savedProvider = knownCatalog.providers.find(saved => saved.id === selectedId && !isBuiltin(saved.type) && (!provider || saved.type === provider.type))
  const descriptor = knownCatalog.providerTypes.find(type => type.type === provider?.type)
  const readOnly = Boolean(provider && (!descriptor || savedProvider?.available === false))
  // The author's draft is for the service on screen; its credentials must not go to what the daemon now has under this ID
  const conflict = (id: string) => latest !== null && identityOf(latest, id) !== identityOf(knownCatalog, id)
  const locked = selectedId !== null && conflict(selectedId)
  const expected = (id: string): ExpectedProvider | undefined => {
    const saved = knownCatalog.providers.find(item => item.id === id)
    return saved && { type: saved.type, baseUrl: saved.baseUrl ?? '' }
  }
  // A key goes to the saved address, so it is saved only while the page shows that one, and only if it was typed for it
  const destination = provider ? destinationOf(provider) : null
  const moved = Boolean(provider && savedProvider && destination !== destinationOf(savedProvider))
  const otherKey = keyEntered && keyFor !== destination
  const region = provider?.region ?? descriptor?.regions.find(region => region.baseUrl === provider?.baseUrl)?.id ?? 'custom'
  function serviceStatus(entry: { id: string; type: string }): ServiceStatus {
    if (isBuiltin(entry.type)) return 'configured'
    const type = knownCatalog.providerTypes.find(type => type.type === entry.type)
    const saved = knownCatalog.providers.find(item => item.id === entry.id)
    return !type || saved?.available === false ? 'unavailable' : type.needsKey && !saved?.hasKey ? 'keyMissing' : 'configured'
  }
  // A pasted login makes the address invalid, so it cannot be saved, and it must not wait in a draft nobody sees either
  const savedUrl = base.providers.find(item => item.id === provider?.id)?.baseUrl
  const urlSecret = provider && provider.baseUrl !== savedUrl && carriesCredentials(provider.baseUrl) ? provider.id : null
  useLayoutEffect(() => {
    noteSecret('baseUrl', urlSecret === null ? null : () => setDraft(current => ({ ...current, providers: current.providers.map(item => item.id === urlSecret ? { ...item, baseUrl: safeEndpoint(item.baseUrl) ?? savedUrl ?? '' } : item) })))
  }, [urlSecret, savedUrl])
  const fieldPath = `providers.${providerIndex}`
  const fieldError = (path: string) => errors[path]
    ? <span className="provider-settings-error" id={`${prefix}-${path}`}>{errors[path]}</span>
    : null
  const errorProps = (path: string) => ({ 'data-path': path, 'aria-invalid': Boolean(errors[path]), 'aria-describedby': errors[path] ? `${prefix}-${path}` : undefined })

  function clearInput() {
    if (keyInput.current) keyInput.current.value = ''
    keyMark.current = ''
    setKeyEntered(false)
    noteSecret('key', null)
  }

  const closed = useRef(false)
  function close() {
    if (languageBusy) return
    // One question covers typed credentials too: closing gives up everything that is not saved
    if (anyDirty && !window.confirm(m.settingsDiscard)) return
    forgetSecrets(() => true)
    closed.current = true
    onClose()
  }

  /** Escape gives up the top layer only: the type chooser when it is open, else Settings. */
  function dismiss() { if (choosingType) closeChooser(); else close() }

  /** Every change of page. False when the author stays to save what they typed; then nothing has moved. */
  function navigate(next: SettingsSection, id: string | null = null, focus: FocusTarget | null = null): boolean {
    if ((next !== section || id !== selectedId) && !mayForgetSecrets()) return false
    setSection(next)
    setSelectedId(id)
    const type = id && [...draft.providers, ...knownCatalog.providers].find(provider => provider.id === id)?.type
    if (type) setVisited(current => ({ ...current, [id]: type }))
    setError(null)
    setStatus(null)
    if (focus) setFocusTarget(focus)
    return true
  }
  const openHub = () => navigate('providers', null, selectedId ? { kind: 'service', id: selectedId } : null)

  function edit(next: Provider) {
    setDraft(current => {
      const defaults = { ...current.defaults }
      for (const kind of ['image', 'video', 'audio'] as const) {
        const selected = defaults[kind]
        if (selected?.provider === next.id && !next[`${kind}Models`].some(model => model.id === selected.model)) delete defaults[kind]
      }
      return { ...current, providers: current.providers.map(provider => provider.id === next.id ? next : provider), defaults }
    })
    setStatus(null)
  }

  function closeChooser() {
    setChoosingType(false)
    setFocusTarget({ kind: 'addService' })
  }

  function add(type: ProviderCatalog['providerTypes'][number]) {
    const first = type.regions[0]
    const next: Provider = { id: `${type.type}-${crypto.randomUUID()}`, type: type.type, label: text(type.label), baseUrl: first?.baseUrl ?? '', ...(first ? { region: first.id } : {}), ...(type.settingsSchema ? { settings: defaultParams(type.settingsSchema) } : {}), imageModels: [], videoModels: [], audioModels: [] }
    setDraft(current => ({ ...current, providers: [...current.providers, next] }))
    setChoosingType(false)
    setVisited(current => ({ ...current, [next.id]: next.type }))
    navigate('providers', next.id, { kind: 'heading' })
  }

  function remove() {
    if (!provider || !window.confirm(m.settingsRemoveProvider(provider.label)) || !mayForgetSecrets()) return
    setDraft(current => {
      const defaults = { ...current.defaults }
      for (const kind of ['image', 'video', 'audio'] as const) if (defaults[kind]?.provider === provider.id) delete defaults[kind]
      return { ...current, providers: current.providers.filter(item => item.id !== provider.id), defaults }
    })
    navigate('providers', null, { kind: 'heading' })
  }

  /** A removal takes effect only on Save, so until then the service, its defaults and its proxy draft can come back. */
  function restore(id: string) {
    const saved = base.providers.find(item => item.id === id)
    if (!saved) return
    setDraft(current => {
      const defaults = { ...current.defaults }
      for (const kind of ['image', 'video', 'audio'] as const) if (!defaults[kind] && base.defaults[kind]?.provider === id) defaults[kind] = base.defaults[kind]
      const order = (item: Provider) => { const index = base.providers.findIndex(entry => entry.id === item.id); return index < 0 ? base.providers.length : index }
      return { ...current, providers: [...current.providers, saved].sort((a, b) => order(a) - order(b)), defaults }
    })
    setFocusTarget({ kind: 'service', id })
  }

  function accept(result: ProviderCatalog, held: boolean) {
    const next = configuration(result)
    live.current = result
    setBase(next)
    setDraft(next)
    setAttempted(false)
    // A save can come back with a service this app can no longer use. What is typed for it stays until the author lets it go.
    const typed = held && draft.providers.some(item => (proxyDirty[item.id] || (keyEntered && item.id === selectedId)) && usable(knownCatalog, item.id) && !usable(result, item.id))
    setLatest(typed ? result : null)
    if (!typed) { setKnownCatalog(result); keepExisting(result) }
    onUpdated(result)
  }

  async function save() {
    setAttempted(true)
    setError(null)
    setStatus(null)
    if (busy) return
    if (!validation.success) {
      const path = validation.error.issues[0]!.path
      const field: FocusTarget = { kind: 'field', path: path.join('.') }
      const invalid = path[0] === 'providers' && typeof path[1] === 'number' ? draft.providers[path[1]] : undefined
      if (invalid) navigate('providers', invalid.id, field)
      else if (path[0] === 'limits' || path[0] === 'defaults') navigate('defaults', null, field)
      else setFocusTarget(field)
      return
    }
    if (latest && !window.confirm(m.settingsOverwrite)) return
    setBusy('config')
    try {
      accept(await providerCatalog.update(validation.data), true)
      setStatus('settingsSaved')
    } catch (error) {
      reportError('settingsSaveFailed', error)
    } finally {
      setBusy(null)
    }
  }

  function savedSlotLimit(spaceId: string) {
    return knownSlots?.bySpace.find(space => space.spaceId === spaceId)?.limit ?? null
  }

  async function saveSlotLimit(spaceId: string) {
    if (busy || !Object.hasOwn(slotLimits, spaceId)) return
    const limit = slotLimits[spaceId]!
    if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 32)) {
      setError('slotInvalid')
      return
    }
    setBusy('slots')
    setError(null)
    setStatus(null)
    try {
      setKnownSlots(await rpc.call<WorkSlotsView>('work.setSlotLimit', { spaceId, limit }))
      setSlotLimits(current => {
        const next = { ...current }
        delete next[spaceId]
        return next
      })
      setStatus('settingsSlotSaved')
    } catch (error) {
      reportError('settingsSlotSaveFailed', error)
    } finally {
      setBusy(null)
    }
  }

  function slotLimitField(label: string, spaceId: string) {
    const limit = Object.hasOwn(slotLimits, spaceId) ? slotLimits[spaceId]! : savedSlotLimit(spaceId)
    const invalid = limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 32)
    return <div className="provider-settings-key-entry" key={spaceId}>
      <div className="provider-settings-field">
        <label htmlFor={`${prefix}-slot-${spaceId}`}>{label}</label>
        <input id={`${prefix}-slot-${spaceId}`} type="number" min={1} max={32} step={1} placeholder={m.unlimited} disabled={Boolean(busy)} value={limit === null || Number.isNaN(limit) ? '' : limit} aria-invalid={invalid} onKeyDown={event => {
          if (event.key === 'Enter' && !isComposingKey(event.nativeEvent)) { event.preventDefault(); void saveSlotLimit(spaceId) }
        }} onChange={event => {
          const value = event.currentTarget.value === '' && !event.currentTarget.validity.badInput ? null : event.currentTarget.valueAsNumber
          setSlotLimits(current => {
            const next = { ...current }
            if (value === savedSlotLimit(spaceId)) delete next[spaceId]
            else next[spaceId] = value
            return next
          })
          setStatus(null)
        }} />
      </div>
      <button type="button" aria-label={m.settingsSaveLabel(label)} disabled={Boolean(busy) || !Object.hasOwn(slotLimits, spaceId)} onClick={() => void saveSlotLimit(spaceId)}>{m.save}</button>
    </div>
  }

  async function changeKey(clear = false) {
    if (!savedProvider || busy || locked || moved || (!clear && otherKey)) return
    if (clear && !window.confirm(m.settingsClearKeyConfirm)) return
    // Clearing the stored key says nothing about one being typed
    const apiKey = clear ? '' : keyInput.current?.value.trim() ?? ''
    if (!clear) clearInput()
    if (!clear && !apiKey) return
    setError(null)
    setStatus(null)
    setBusy('key')
    const asked = identityOf(live.current, savedProvider.id)
    try {
      const result = await callForService<{ providerId: string; hasKey: boolean }>(rpc, clear ? 'providers.clearKey' : 'providers.setKey', clear
        ? { providerId: savedProvider.id }
        : { providerId: savedProvider.id, apiKey }, expected(savedProvider.id))
      // The ID means another service by now, and this answer says nothing about that one
      if (identityOf(live.current, savedProvider.id) !== asked) return
      const keyed = (catalog: ProviderCatalog) => ({ ...catalog, providers: catalog.providers.map(provider => provider.id === result.providerId ? { ...provider, hasKey: result.hasKey } : provider) })
      setKnownCatalog(keyed)
      live.current = keyed(live.current)
      onUpdated(live.current)
      setStatus(clear ? 'settingsKeyCleared' : 'settingsKeySaved')
    } catch (error) {
      reportError(clear ? 'settingsKeyClearFailed' : 'settingsKeySaveFailed', error, apiKey)
    } finally {
      setBusy(null)
    }
  }

  async function testConnection() {
    if (!savedProvider?.canTestConnection || !savedProvider.hasKey || dirty || keyEntered || proxyDirty[savedProvider.id] || networkDirty || busy || locked) return
    const asked = identityOf(live.current, savedProvider.id)
    const current = () => identityOf(live.current, savedProvider.id) === asked
    setBusy('test')
    setError(null)
    setStatus(null)
    try {
      await rpc.call('providers.test', { providerId: savedProvider.id })
      if (current()) setStatus('settingsTestPassed')
    } catch (error) {
      if (current()) reportError('settingsTestFailed', error)
    } finally { setBusy(null) }
  }

  function trapFocus(event: KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation()
    if (event.nativeEvent.isComposing) return
    // Handled here and prevented, so Chromium neither closes the dialog by itself nor asks a second time through cancel
    if (event.key === 'Escape') { event.preventDefault(); if (!event.repeat) dismiss() }
    if (event.key === 'Tab') wrapTab(event, choosingType && chooser.current ? chooser.current : event.currentTarget)
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // Only this form, and only from a page whose footer offers it: editors inside Settings save on their own
    if (event.target !== event.currentTarget || choosingType || !footer) return
    void save()
  }

  function switchDraftModel(providerId: string, kind: Kind, fromModelId: string, toModelId: string, forceDefault = false) {
    setDraft(current => {
      const targetProvider = current.providers.find(item => item.id === providerId)
      if (!targetProvider) return current
      const type = knownCatalog.providerTypes.find(item => item.type === targetProvider.type)
      const replacement = type?.knownModels.find(item => item.kind === kind && item.id === toModelId)
      const key = `${kind}Models` as const
      const existing = targetProvider[key]
      const nextModels = existing.some(item => item.id === toModelId)
        ? existing
        : [...existing, { id: toModelId, label: replacement?.label ?? toModelId }]
      const defaults = { ...current.defaults }
      if (forceDefault || (defaults[kind]?.provider === providerId && defaults[kind]?.model === fromModelId)) {
        defaults[kind] = { provider: providerId, model: toModelId }
      }
      return {
        ...current,
        providers: current.providers.map(item => item.id === providerId ? { ...item, [key]: nextModels } : item),
        defaults,
      }
    })
    setStatus(null)
  }

  function defaults(kind: Kind) {
    const groups = [
      ...builtins.map(provider => ({ id: provider.id, label: provider.label, models: provider.models.filter(model => model.kind === kind && !isSceneInputModel(provider.id, model.id)), keyMissing: false })),
      ...draft.providers.filter(provider => serviceStatus(provider) !== 'unavailable').map(provider => ({ id: provider.id, label: provider.label, models: provider[`${kind}Models`], keyMissing: serviceStatus(provider) === 'keyMissing' })),
    ].filter(group => group.models.length)
    const selected = draft.defaults[kind]
    const selectedProvider = selected ? draft.providers.find(item => item.id === selected.provider) : undefined
    const selectedType = selectedProvider ? knownCatalog.providerTypes.find(type => type.type === selectedProvider.type) : undefined
    const selectedNotice = selected ? selectedType?.knownModels.find(model => model.kind === kind && model.id === selected.model)?.notice : undefined
    const defaultRetirement = selected && selectedProvider && selectedNotice?.kind === 'deprecated'
      ? {
          notice: selectedNotice,
          status: retirementStatus(selectedNotice),
          replacements: (selectedNotice.replacements ?? [])
            .filter(id => id !== selected.model)
            .map(id => {
              const saved = selectedProvider[`${kind}Models`].find(item => item.id === id)
              const listed = selectedType?.knownModels.find(item => item.kind === kind && item.id === id)
              return saved || listed ? { id, label: saved?.label || listed?.label || id } : null
            })
            .filter((item): item is { id: string; label: string } => item !== null),
        }
      : null
    return (
      <div className="provider-settings-field" key={kind}>
        <label htmlFor={`${prefix}-default-${kind}`}>{m.settingsDefaultModel(kindLabel[kind])}</label>
        <SettingsSelect id={`${prefix}-default-${kind}`} disabled={Boolean(busy)} value={selected ? JSON.stringify([selected.provider, selected.model]) : ''} {...errorProps(`defaults.${kind}`)} onChange={event => {
          const value = event.currentTarget.value
          const choice = groups.flatMap(group => group.models.map(model => ({ provider: group.id, model: model.id }))).find(choice => JSON.stringify([choice.provider, choice.model]) === value)
          setDraft(current => {
            const defaults = { ...current.defaults }
            if (choice) defaults[kind] = choice
            else delete defaults[kind]
            return { ...current, defaults }
          })
          setStatus(null)
        }}>
          <option value="">{kind === 'audio' ? m.settingsBuiltinDefaultMock : m.settingsBuiltinDefault}</option>
          {groups.map(group => <optgroup key={group.id} label={group.label}>{group.models.map((model, index) => <option key={index} value={JSON.stringify([group.id, model.id])}>{model.label || model.id || m.settingsUnnamedModel}{group.keyMissing ? m.settingsMissingKeySuffix : ''}</option>)}</optgroup>)}
        </SettingsSelect>
        {defaultRetirement ? <div className="provider-settings-default-retirement" role="status">
          <span>{defaultRetirement.notice.retiresOn
            ? (defaultRetirement.status === 'retired' ? m.settingsDefaultModelRetired(defaultRetirement.notice.retiresOn) : m.settingsDefaultModelRetiring(defaultRetirement.notice.retiresOn))
            : text(defaultRetirement.notice.text)}</span>
          {defaultRetirement.replacements.length ? <div className="provider-settings-replacement-actions">
            {defaultRetirement.replacements.map(replacement => <button key={replacement.id} type="button" disabled={Boolean(busy)} onClick={() => switchDraftModel(selected!.provider, kind, selected!.model, replacement.id, true)}>{m.settingsUseReplacementDefault(replacement.label)}</button>)}
          </div> : null}
        </div> : null}
        {fieldError(`defaults.${kind}`)}
      </div>
    )
  }

  const footer = section === 'defaults' || (section === 'providers' && (selectedId !== null || dirty))
  const kinds = (provider: Provider) => (['image', 'video', 'audio'] as const).filter(kind => provider[`${kind}Models`].length).map(kind => kindLabel[kind]).join(' · ')
  const typeLabel = (type: string) => { const found = knownCatalog.providerTypes.find(item => item.type === type); return found ? text(found.label) : type }
  const changed = (provider: Provider) => JSON.stringify(provider) !== JSON.stringify(base.providers.find(item => item.id === provider.id)) || Boolean(proxyDirty[provider.id])
  const removed = base.providers.filter(saved => !draft.providers.some(item => item.id === saved.id))
  // Every opened service keeps its proxy editor, hidden and without credentials, so an unsaved address survives a look elsewhere
  const proxyEditors = Object.entries(visited).filter(([id, type]) => !isBuiltin(type) && usable(knownCatalog, id) && knownCatalog.providers.some(saved => saved.id === id && saved.type === type))
  const detailHead = (title: ReactNode, action?: ReactNode) => <>
    <button type="button" className="settings-back" disabled={Boolean(busy)} onClick={openHub}><BackIcon />{m.settingsBackToServices}</button>
    <header className="settings-pane-head"><h2 ref={heading} tabIndex={-1} id={`${prefix}-service-title`}>{title}</h2>{action}</header>
  </>
  const isolation = <p className="provider-settings-isolation-notice"><NoticeIcon />{m.settingsNoAgentIsolation}</p>
  return (
    <dialog ref={dialog} data-saves-itself="" className="vis-dialog provider-settings" aria-label={m.settingsTitle} onCancel={event => { event.preventDefault(); if (event.target === event.currentTarget) dismiss() }}
      // Chromium closes a modal by itself when Escape repeats without other input, even after a refused cancel (docs/lessons/ui.md)
      onClose={event => { const element = event.currentTarget; if (event.target === element && !closed.current && element.isConnected && !element.open) { element.showModal(); (choosingType && chooser.current ? focusables(chooser.current)[0] : heading.current)?.focus() } }}
      onKeyDown={trapFocus} onClick={event => { if (event.target === event.currentTarget && !anyDirty && !languageBusy) close() }}>
      <form noValidate onSubmit={submit}>
        <header className="vis-dialog-header provider-settings-header" inert={choosingType}>
          <h1 id={`${prefix}-title`}>{m.settingsTitle}</h1>
          <IconButton type="button" label={m.settingsClose} disabled={languageBusy} onClick={close}><CloseIcon /></IconButton>
        </header>
        {latest ? <div className="provider-settings-update" role="status" inert={choosingType}>
          <span>{m.settingsUpdatedElsewhere}</span>
          <button type="button" disabled={Boolean(busy)} onClick={() => {
            if ((dirty || keyEntered || anyProxyDirty) && !window.confirm(m.settingsLoadConfirm)) return
            // Only now, after a yes: they were typed for the services as they were
            forgetSecrets(source => source === 'key' || source === 'baseUrl' || source.startsWith('proxy:'))
            setError(null)
            setStatus('settingsLoaded')
            setProxyResets(current => ({ ...current, ...Object.fromEntries(Object.keys(visited).filter(conflict).map(id => [id, (current[id] ?? 0) + 1])) }))
            accept(latest, false)
          }}>{m.settingsLoadLatest}</button>
        </div> : null}
        <div className="provider-settings-body">
          <SettingsNav section={section} plugins={Boolean(plugins)} telemetry={Boolean(telemetry)} disabled={Boolean(busy)} inert={choosingType} onSelect={next => { if (next === 'providers') openHub(); else navigate(next) }} />
          <div className="provider-settings-main" inert={choosingType}>
          <div className="provider-settings-content">
            <div hidden={section !== 'network'}>
              {/* The service and hosting pages already show the notice above their own key fields. */}
              <ProxyEditor rpc={rpc} scope={{ kind: 'global' }} active={section === 'network'} agentIsolation={knownCatalog.agentIsolation} onDirtyChange={setNetworkDirty} onSecret={forget => noteSecret('network', forget)} />
            </div>
            <div hidden={section !== 'hosting'}>
              <MediaHostingSettings active={section === 'hosting'} rpc={rpc} agentIsolation={knownCatalog.agentIsolation} globalProxyDirty={networkDirty} onDirtyChange={setHostingDirty} onSecret={noteSecret} onChanged={async () => {
                const next = await providerCatalog.list()
                received.current(next)
                onUpdated(next)
              }} />
            </div>
            <MySkills draftId={draftId} rpc={rpc} active={section === 'mySkills'} {...(spaceId ? { spaceId } : {})} onDirtyChange={setSkillsDirty} {...(onSkillsUsed ? { onUsed: onSkillsUsed } : {})} />
            <WorkingHabits rpc={rpc} active={section === 'workingHabits'} draftId={habitDraftId} onDirtyChange={setHabitsDirty} />
            {section === 'general' ? <section aria-labelledby={`${prefix}-general-title`}>
              <header className="settings-pane-head"><h2 id={`${prefix}-general-title`}>{m.settingsGeneral}</h2></header>
              <div className="settings-group">
                <div className="provider-settings-field">
                  <label htmlFor={`${prefix}-language`}>{m.settingsLanguage}</label>
                  <SettingsSelect id={`${prefix}-language`} disabled={languageBusy} value={languagePreference ?? 'system'} onChange={event => { void changeLanguage(event.currentTarget.value === 'system' ? null : event.currentTarget.value as Locale) }}>
                    <option value="system">{m.settingsFollowSystem}</option>
                    <option value="zh-CN">{m.settingsChinese}</option>
                    <option value="en">{m.settingsEnglish}</option>
                  </SettingsSelect>
                </div>
                <div className="provider-settings-field"><span>{m.settingsAppearance}</span><span className="provider-settings-hint">{m.settingsAppearancePlaceholder}</span></div>
              </div>
              {languageBusy ? <p role="status">{m.settingsLanguageSaving}</p> : null}
              {updates ? <UpdateSettings state={updates} act={action => void window.visDesktop?.updates?.act(action)} /> : null}
              {languageError ? <p className="provider-settings-error" role="alert">{m.settingsLanguageError(describeError(languageError, locale))}</p> : null}
            </section> : null}
            {section === 'plugins' && plugins ? <Plugins state={plugins} rpc={rpc} /> : null}
            {section === 'telemetry' && telemetry ? <TelemetrySettings rpc={rpc} telemetry={telemetry} /> : null}
            {section === 'recentlyDeleted' ? <RecentlyDeleted rpc={rpc} refreshKey={projects} onChanged={onProjectsChanged ?? (() => Promise.resolve())} notify={onProjectNotice ?? (() => {})} /> : null}
            {section === 'providers' && selectedId === null ? <section aria-label={m.settingsProviders}>
              <ProviderHub headingRef={heading} addButton={addButton} disabled={Boolean(busy)} choosing={choosingType} onAdd={() => setChoosingType(true)} onRestore={restore} removed={removed}
                onOpen={id => navigate('providers', id, { kind: 'heading' })}
                services={draft.providers.map(provider => ({ id: provider.id, label: provider.label, type: typeLabel(provider.type), kinds: kinds(provider), status: serviceStatus(provider), unsaved: changed(provider) }))}
                builtins={builtins.map(provider => ({ id: provider.id, label: provider.label, type: '', kinds: (['image', 'video', 'audio'] as const).filter(kind => provider.models.some(model => model.kind === kind)).map(kind => kindLabel[kind]).join(' · ') }))} />
            </section> : null}
            <section hidden={section !== 'providers' || selectedId === null} aria-labelledby={selectedId === null ? undefined : `${prefix}-service-title`}>
            <fieldset className="provider-settings-fields" disabled={Boolean(busy)}>
              {provider ? <>
                {detailHead(provider.label || m.settingsUnnamedProvider, <button type="button" className="provider-settings-danger" onClick={remove}>{m.settingsRemoveService}</button>)}
                {locked ? <p role="status">{m.settingsServiceChanged}</p> : null}
                {readOnly ? <p role="status">{m.settingsUnavailableReadOnly(describeError({ message: m.settingsUnavailable, data: { reason: savedProvider?.unavailableReason ?? 'provider.type_unavailable', params: { type: provider.type } } }, locale))}</p> : null}
                <fieldset className="provider-settings-fields" disabled={readOnly}>
                <h3 className="settings-group-title">{m.settingsBaseCard}</h3>
                <div className="settings-group">
                <div className="provider-settings-field"><span>{m.settingsServiceType}</span><span className="settings-value">{descriptor ? text(descriptor.label) : provider.type}</span></div>
                                  <div className="provider-settings-field">
                    <label htmlFor={`${prefix}-name`}>{m.settingsName}</label>
                    <input id={`${prefix}-name`} required value={provider.label} {...errorProps(`${fieldPath}.label`)} onChange={event => edit({ ...provider, label: event.currentTarget.value })} />
                    {fieldError(`${fieldPath}.label`)}
                  </div>
                  {descriptor ? <div className="provider-settings-field">
                    <label htmlFor={`${prefix}-region`}>{m.settingsRegion}</label>
                    <SettingsSelect id={`${prefix}-region`} value={region} onChange={event => {
                      const selected = descriptor.regions.find(region => region.id === event.currentTarget.value)
                      if (!mayForgetSecrets(source => source === 'baseUrl')) return
                      const { region: _region, endpoints: _endpoints, ...entry } = provider
                      edit({ ...entry, ...(selected ? { region: selected.id } : descriptor.endpoints?.length ? { endpoints: {} } : {}), baseUrl: selected?.baseUrl ?? '' })
                    }}>
                      {descriptor.regions.map(region => <option key={region.id} value={region.id}>{text(region.label)}</option>)}
                      {descriptor.allowCustomBaseUrl ? <option value="custom">{m.settingsCustomUrl}</option> : null}
                    </SettingsSelect>
                  </div> : null}
                  {region === 'custom' || !descriptor ? <div className="provider-settings-field">
                    <label htmlFor={`${prefix}-url`}>{m.settingsBaseUrl}</label>
                    <input id={`${prefix}-url`} type="url" required value={provider.baseUrl} spellCheck={false} {...errorProps(`${fieldPath}.baseUrl`)} onChange={event => edit({ ...provider, baseUrl: event.currentTarget.value })} />
                    {fieldError(`${fieldPath}.baseUrl`)}
                  </div> : null}
                {region === 'custom' && descriptor?.endpoints?.length ? <div className="provider-settings-endpoints">
                  <h3>{m.settingsEndpoints}</h3>
                  <p className="provider-settings-hint">{m.settingsEndpointsHint}</p>
                  {descriptor.endpoints.map(endpoint => <div className="provider-settings-field" key={endpoint.id}>
                    <label htmlFor={`${prefix}-endpoint-${endpoint.id}`}>{text(endpoint.label)}</label>
                    <input id={`${prefix}-endpoint-${endpoint.id}`} value={provider.endpoints ? provider.endpoints[endpoint.id] ?? '' : endpoint.path} placeholder={m.settingsEndpointExample(endpoint.path)} spellCheck={false} {...errorProps(`${fieldPath}.endpoints.${endpoint.id}`)} onChange={event => {
                      // A custom URL saved before paths existed relies on the declared ones; keep them when its first path changes.
                      const current = provider.endpoints ?? Object.fromEntries(descriptor.endpoints!.map(({ id, path }) => [id, path]))
                      const { [endpoint.id]: _previous, ...others } = current
                      const value = event.currentTarget.value.trim()
                      edit({ ...provider, endpoints: value ? { ...others, [endpoint.id]: value } : others })
                    }} />
                    {fieldError(`${fieldPath}.endpoints.${endpoint.id}`)}
                  </div>)}
                </div> : null}
                {descriptor?.settingsSchema ? parameterFields(descriptor.settingsSchema).map(([key, field]) => {
                  const value = provider.settings?.[key] ?? field.default
                  const update = (value: unknown) => edit({ ...provider, settings: { ...provider.settings, [key]: value } })
                  const copy = descriptor.settingsFields?.[key]
                  const description = copy?.description ? text(copy.description) : field.description
                  return <div className="provider-settings-field" key={key}>
                    <label htmlFor={`${prefix}-setting-${key}`}>{copy ? text(copy.label) : field.title ?? field.description ?? key}</label>
                    {field.enum ? <SettingsSelect id={`${prefix}-setting-${key}`} value={String(value ?? '')} onChange={event => update(field.enum!.find(value => String(value) === event.currentTarget.value))}>
                      {value === undefined ? <option value="" /> : null}
                      {field.enum.map(value => <option key={String(value)} value={String(value)}>{String(value)}</option>)}
                    </SettingsSelect> : field.type === 'boolean' ? <input id={`${prefix}-setting-${key}`} type="checkbox" checked={Boolean(value)} onChange={event => update(event.currentTarget.checked)} />
                      : <input id={`${prefix}-setting-${key}`} type={field.type === 'string' ? 'text' : 'number'} min={field.minimum} max={field.maximum} step={field.type === 'integer' ? 1 : 'any'} value={String(value ?? '')} onChange={event => update(field.type === 'string' ? event.currentTarget.value : event.currentTarget.valueAsNumber)} />}
                    {description && (copy || field.title) ? <p className="provider-settings-hint">{description}</p> : null}
                  </div>
                }) : null}
                {(descriptor?.kinds ?? ['image', 'video', 'audio'] as const).filter(kind => !readOnly || provider[`${kind}Models`].length > 0).map(kind => <fieldset className="provider-settings-models" key={kind}>
                  <legend>{m.settingsModels(kindLabel[kind])}</legend>
                  {!readOnly ? <div className="provider-settings-model-chips">{descriptor?.knownModels.filter(model => model.kind === kind && !provider[`${kind}Models`].some(added => added.id === model.id)).map(model => {
                    // The aria-label replaces the visible badge in the accessible name, so the notice is the description instead; a directly referenced hidden node still counts.
                    const noticeId = model.notice ? `${prefix}-${kind}-${model.id}-notice` : undefined
                    return <button key={model.id} type="button" aria-label={m.settingsAddKnownModel(model.label)} aria-describedby={noticeId} title={model.notice ? text(model.notice.text) : undefined} onClick={() => edit({ ...provider, [`${kind}Models`]: [...provider[`${kind}Models`], { id: model.id, label: model.label }] })}>{m.settingsKnownModelChip(model.label)}{model.notice ? <> {noticeBadge(model.notice)}<span id={noticeId} hidden>{text(model.notice.text)}</span></> : null}</button>
                  })}</div> : null}
                  {provider[`${kind}Models`].map((model, index) => {
                    // A notice is shown for what is saved; it never edits or removes the model, and the author decides when to switch.
                    const notice = descriptor?.knownModels.find(known => known.kind === kind && known.id === model.id)?.notice
                    return <div className="provider-settings-model" key={index}>
                    <div className="provider-settings-field">
                      <label htmlFor={`${prefix}-${kind}-${index}-label`}>{m.settingsModelLabel}</label>
                      <input id={`${prefix}-${kind}-${index}-label`} required value={model.label} {...errorProps(`${fieldPath}.${kind}Models.${index}.label`)} onChange={event => edit({ ...provider, [`${kind}Models`]: provider[`${kind}Models`].map((item, i) => i === index ? { ...item, label: event.currentTarget.value } : item) })} />
                      {fieldError(`${fieldPath}.${kind}Models.${index}.label`)}
                    </div>
                    <div className="provider-settings-field">
                      <label htmlFor={`${prefix}-${kind}-${index}-id`}>{m.settingsModelId}</label>
                      <input id={`${prefix}-${kind}-${index}-id`} className="provider-settings-model-id" placeholder={m.settingsCustomModel} required value={model.id} spellCheck={false} {...errorProps(`${fieldPath}.${kind}Models.${index}.id`)} onChange={event => edit({ ...provider, [`${kind}Models`]: provider[`${kind}Models`].map((item, i) => i === index ? { ...item, id: event.currentTarget.value } : item) })} />
                      {fieldError(`${fieldPath}.${kind}Models.${index}.id`)}
                    </div>
                    {!readOnly ? <button type="button" aria-label={m.settingsRemoveModel(kindLabel[kind], model.label || format.number(index + 1))} onClick={() => edit({ ...provider, [`${kind}Models`]: provider[`${kind}Models`].filter((_, i) => i !== index) })}>{m.delete}</button> : null}
                    {notice ? <p className="provider-settings-hint provider-settings-model-notice-text">{noticeBadge(notice)} {text(notice.text)}</p> : null}
                    {!readOnly && notice?.kind === 'deprecated' && notice.replacements?.length ? (() => {
                      const isCurrentDefault = draft.defaults[kind]?.provider === provider.id && draft.defaults[kind]?.model === model.id
                      const actions = notice.replacements
                        .filter(id => id !== model.id)
                        .map(id => {
                          const existing = provider[`${kind}Models`].find(item => item.id === id)
                          const listed = descriptor?.knownModels.find(item => item.kind === kind && item.id === id)
                          if (!existing && !listed) return null
                          const label = existing?.label || listed?.label || id
                          if (!existing) return { id, buttonLabel: isCurrentDefault ? m.settingsSwitchToReplacement(label) : m.settingsAddReplacementModel(label) }
                          if (isCurrentDefault) return { id, buttonLabel: m.settingsSetDefaultReplacement(label) }
                          return null
                        })
                        .filter((item): item is { id: string; buttonLabel: string } => item !== null)
                      return actions.length ? <div className="provider-settings-model-replacements">
                        {actions.map(action => <button key={action.id} type="button" onClick={() => switchDraftModel(provider.id, kind, model.id, action.id)}>{action.buttonLabel}</button>)}
                      </div> : null
                    })() : null}
                  </div>
                  })}
                  {!readOnly ? <button type="button" onClick={() => edit({ ...provider, [`${kind}Models`]: [...provider[`${kind}Models`], { id: '', label: '' }] })}>{m.settingsCustomModel}</button> : null}
                </fieldset>)}
                </div>
                {descriptor?.help.model ? <p className="provider-settings-hint">{text(descriptor.help.model)}</p> : null}
                {descriptor?.needsKey ? <>
                <h3 className="settings-group-title">{m.settingsKeyCard}</h3>
                <section className="provider-settings-key settings-group" aria-labelledby={`${prefix}-key-title`}><div className="settings-card-body">
                  {knownCatalog.agentIsolation === 'none' ? isolation : null}
                  <div className="provider-settings-section-head">
                    <h4 id={`${prefix}-key-title`}>{m.settingsServiceKey}</h4>
                    <span className={`provider-settings-key-status${savedProvider?.hasKey ? ' is-configured' : ''}`}>{savedProvider?.hasKey ? m.settingsConfigured : m.settingsNotConfigured}</span>
                  </div>
                  <p className="provider-settings-hint">{savedProvider ? m.settingsKeyStorage : m.settingsSaveBeforeKey} {text(descriptor.help.key)} <a href={descriptor.help.consoleUrl} target="_blank" rel="noreferrer noopener">{m.settingsConsole}</a></p>
                  <div className="provider-settings-key-entry">
                    <div className="provider-settings-field">
                      <label htmlFor={`${prefix}-key`}>{m.settingsApiKey}</label>
                      <input ref={keyInput} id={`${prefix}-key`} key={selectedId} type="password" autoComplete="off" spellCheck={false} disabled={!savedProvider} readOnly={locked} onInput={event => { const typed = Boolean(event.currentTarget.value); setKeyEntered(typed); const mark = markOf(event.currentTarget.value); if (mark !== keyMark.current) setKeyFor(destination); keyMark.current = mark; noteSecret('key', typed ? clearInput : null) }} onKeyDown={event => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void changeKey() }
                      }} />
                    </div>
                    <button type="button" disabled={!savedProvider || !keyEntered || locked || moved || otherKey} onClick={() => void changeKey()}>{m.settingsSaveKey}</button>
                    {savedProvider?.hasKey ? <button type="button" disabled={locked || moved} onClick={() => void changeKey(true)}>{m.settingsClearKey}</button> : null}
                  </div>
                  {!locked && (moved || otherKey) ? <p role="status" className="provider-settings-hint">{moved ? m.settingsKeyAddressUnsaved : m.settingsKeyOtherAddress}</p> : null}
                  {savedProvider?.canTestConnection ? <div className="settings-test"><button type="button" aria-busy={busy === 'test'} disabled={!savedProvider.hasKey || dirty || keyEntered || proxyDirty[savedProvider.id] || networkDirty || Boolean(busy) || locked} onClick={() => void testConnection()}>{m.settingsTestConnection}</button>
                    {dirty || keyEntered || proxyDirty[savedProvider.id] || networkDirty ? <p className="provider-settings-hint">{keyEntered ? m.settingsSaveKeyBeforeTest : dirty || proxyDirty[savedProvider.id] ? m.settingsSaveBeforeTest : m.settingsSaveNetworkBeforeTest}</p> : null}</div> : null}
                </div></section></> : descriptor ? <p className="provider-settings-hint">{text(descriptor.help.key)} <a href={descriptor.help.consoleUrl} target="_blank" rel="noreferrer noopener">{m.settingsConsole}</a></p> : null}
                </fieldset>
              </> : builtin ? <div>
                {detailHead(builtin.label)}
                <p className="provider-settings-hint">{m.settingsBuiltinHint}</p>
                {builtin.id === 'render' ? <p className="provider-settings-hint">{m.settingsRenderLibraries}</p> : null}
                <div className="settings-group">{(['image', 'video', 'audio'] as const).map(kind => <div key={kind} className="provider-settings-builtin-models"><h3>{m.settingsModels(kindLabel[kind])}</h3>{builtin.models.filter(model => model.kind === kind).length
                  ? <ul>{builtin.models.filter(model => model.kind === kind).map(model => <li key={model.id}>{model.label}{model.label !== model.id ? <> <code>{model.id}</code></> : null}</li>)}</ul>
                  : <p className="provider-settings-hint">{m.settingsUnsupported(kindLabel[kind])}</p>}</div>)}</div>
              </div> : null}
            </fieldset>
            {proxyEditors.map(([id, type]) => {
              const shown = section === 'providers' && id === selectedId && Boolean(provider) && !readOnly
              const needsKey = knownCatalog.providerTypes.find(item => item.type === type)?.needsKey
              return <div key={`${id}:${type}:${proxyResets[id] ?? 0}`} hidden={!shown} className="settings-group settings-proxy-card"><ProxyEditor rpc={rpc} scope={{ kind: 'provider', providerId: id }} active={shown} collapsible expected={expected(id)} locked={conflict(id)}
                // The key card above shows the notice; without one the proxy password is the first credential on the page
                {...(needsKey ? {} : { agentIsolation: knownCatalog.agentIsolation })}
                onDirtyChange={dirty => setProxyDirty(current => Boolean(current[id]) === dirty ? current : { ...current, [id]: dirty })} onSecret={forget => noteSecret(`proxy:${id}`, forget)} /></div>
            })}
            </section>
            <section hidden={section !== 'defaults'} aria-labelledby={`${prefix}-defaults-page`}>
              <header className="settings-pane-head"><h2 id={`${prefix}-defaults-page`}>{m.settingsDefaultsLimits}</h2></header>
              <h3 className="settings-group-title" id={`${prefix}-defaults-title`}>{m.settingsDefaultModels}</h3>
              {knownCatalog.unavailableDefaults?.length ? <p role="status">{m.settingsDefaultUnavailable}</p> : null}
              <div className="settings-group provider-settings-defaults" role="group" aria-labelledby={`${prefix}-defaults-title`}>{defaults('image')}{defaults('video')}{defaults('audio')}</div>
              <h3 className="settings-group-title" id={`${prefix}-limits-title`} data-settings-limits tabIndex={-1}>{m.settingsGenerationLimits}</h3>
              <p className="provider-settings-hint">{m.settingsAgentLimitsHint}</p>
              <p className="provider-settings-hint">{m.settingsConcurrentHint}</p>
              <div className="settings-group" role="group" aria-labelledby={`${prefix}-limits-title`}>
              {([
                ['maxConcurrent', m.settingsMaxConcurrent], ['dailyImage', m.settingsDailyImage], ['dailyVideo', m.settingsDailyVideo], ['dailyAudio', m.settingsDailyAudio],
              ] as const).map(([key, label]) => <div className="provider-settings-field" key={key}>
                <label htmlFor={`${prefix}-${key}`}>{label}</label>
                <input id={`${prefix}-${key}`} type="number" min={0} step={1} required disabled={Boolean(busy)} value={Number.isNaN(draft.limits[key]) ? '' : draft.limits[key]} {...errorProps(`limits.${key}`)} onChange={event => {
                  const value = event.currentTarget.valueAsNumber
                  setDraft(current => ({ ...current, limits: { ...current.limits, [key]: value } }))
                  setStatus(null)
                }} />
                {fieldError(`limits.${key}`)}
              </div>)}
              </div>
              {knownSlots && projects.length ? <>
                <h3 className="settings-group-title">{m.settingsSlotLimits}</h3>
                <p className="provider-settings-hint">{m.settingsSlotHint}</p>
                <div className="settings-group settings-slots">{projects.map(project => slotLimitField(m.settingsProjectLimit(project.name), project.spaceId))}</div>
              </> : null}
              {knownCatalog.agentIsolation === 'none' ? isolation : null}
            </section>
          </div>
          <div className="provider-settings-messages">
            {error ? <p className="provider-settings-error" role="alert">{error === 'slotInvalid' ? m.settingsSlotInvalid : m[error.key](error.details[locale])}</p> : null}
            {attempted && !validation.success ? <p className="provider-settings-error" role="alert" tabIndex={-1} data-settings-invalid>{m.settingsValidationError(draft.providers.some((_, index) => index !== providerIndex && Object.keys(errors).some(path => path.startsWith(`providers.${index}.`))))}</p> : null}
            <span role="status">{busy === 'test' ? m.settingsTesting : busy ? m.settingsSaving : (status ? m[status] : dirty || slotsDirty ? m.settingsUnsaved : '')}</span>
          </div>
          {/* Pages whose changes apply by themselves or have their own Save offer no footer */}
          {footer ? <footer className="vis-dialog-footer provider-settings-footer">
            <button type="button" disabled={languageBusy} onClick={close}>{m.cancel}</button>
            <button type="submit" className="is-primary" disabled={Boolean(busy) || !dirty} aria-busy={busy === 'config' || undefined}>{m.settingsSaveConfig}</button>
          </footer> : null}
          </div>
          {/* Beside the inert page, so the page underneath cannot scroll or take focus */}
          {choosingType ? <div ref={chooser} className="provider-settings-chooser" role="dialog" aria-modal="true" aria-label={m.settingsChooseType} onKeyDown={event => {
            if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
              event.preventDefault()
              const cards = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-provider-card]')]
              const index = cards.indexOf(document.activeElement as HTMLButtonElement)
              cards[(index + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : cards.length - 1)) % cards.length]?.focus()
            }
          }}>
            <h2>{m.settingsChooseType}</h2>
            {knownCatalog.providerTypes.map(type => <button data-provider-card type="button" key={type.type} onClick={() => add(type)}>
              <strong>{text(type.label)}</strong><span>{type.kinds.map(kind => kindLabel[kind]).join(' · ')}</span>
              {type.availability ? <small>{text(type.availability)}</small> : null}
              {!type.verified ? <small className="provider-settings-unverified">{m.settingsUnverified}</small> : null}
            </button>)}
            <div className="provider-settings-chooser-actions"><button type="button" onClick={closeChooser}>{m.settingsChooserBack}</button></div>
          </div> : null}
        </div>
      </form>
    </dialog>
  )
}
