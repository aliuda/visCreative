import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { parseProxyUrl, type ExpectedProvider, type MethodResult, type ProxyMode, type ProxyScope, type ProxyStatus } from '@vis/protocol'
import { ChevronDownIcon, describeError, useLocale, useMessages } from '@vis/ui-kit'
import { callForService } from './expected-service'
import { proxyMessages, settingsMessages } from './messages'
import { NoticeIcon } from './settings-icons'
import { SettingsSelect } from './SettingsSelect'

type Rpc = { call<T = any>(method: string, params?: any): Promise<T>; onProvidersChanged?(listener: () => void): () => void }
type Props = {
  rpc: Rpc
  scope: ProxyScope
  active: boolean
  /** Shows the Windows notice that Agents could read saved credentials; callers whose page already shows it leave this out. */
  agentIsolation?: 'sandbox' | 'none' | undefined
  /** Reports unsaved input, so the surrounding settings can block a connection test that would not use it yet. */
  onDirtyChange?(dirty: boolean): void
  /** While credentials are typed: how to forget them. The surroundings ask the author before they hide or remove this editor. */
  onSecret?(forget: (() => void) | null): void
  /** One of several cards: folded unless this service has a route of its own, unsaved edits or an error. */
  collapsible?: boolean
  /** The service this page shows; the daemon refuses the change once the ID means another one. */
  expected?: ExpectedProvider | undefined
  /** That service changed elsewhere: what is typed stays, and nothing can be saved or cleared until the author loads the change. */
  locked?: boolean
}

/** Whether an address carries, or is on its way to carry, a user name or password: `user:pass@host`, or a port that is no number. */
export function carriesCredentials(url: string) {
  const text = url.trim()
  if (text.includes('@')) return true
  // The colons of an IPv6 host are no login; a complete address without @ has none
  if (/^https?:\/\//i.test(text) && URL.canParse(text)) return false
  return /:.*\D/.test(text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0]!)
}

function scopeStatus(status: ProxyStatus, scope: ProxyScope) {
  if (scope.kind === 'global') return status.global
  if (scope.kind === 'hosting') return status.hosting
  return status.providers[scope.providerId] ?? { mode: 'inherit' as const, hasSecret: false }
}

/**
 * RFC 0056: one proxy rule. The global rule is an address or nothing (inherit the launcher environment); a service chooses
 * between the default route, a forced direct connection and its own proxy. Credentials go to the system store and never return.
 */
export function ProxyEditor({ rpc, scope, active, agentIsolation, onDirtyChange, onSecret, collapsible = false, expected, locked = false }: Props) {
  const m = useMessages(proxyMessages)
  const settings = useMessages(settingsMessages)
  const { locale } = useLocale()
  const id = useId()
  const global = scope.kind === 'global'
  const passwordInput = useRef<HTMLInputElement>(null)
  const [saved, setSaved] = useState<{ mode: ProxyMode; origin?: string | undefined; hasSecret: boolean } | null>(null)
  const [mode, setMode] = useState<ProxyMode>('inherit')
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [passwordEntered, setPasswordEntered] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [unfolded, setUnfolded] = useState<boolean | null>(null)
  const scopeKey = JSON.stringify(scope)
  // Set after mount: server rendering has no document to host the credential form.
  const [formHost, setFormHost] = useState<HTMLElement | null>(null)
  useEffect(() => { setFormHost(document.body) }, [])

  const effectiveMode: ProxyMode = global ? (url.trim() ? 'custom' : 'inherit') : mode
  const dirty = saved !== null && (effectiveMode !== saved.mode || (effectiveMode === 'custom' && url.trim() !== (saved.origin ?? '')) || Boolean(username) || passwordEntered)
  const invalid = effectiveMode === 'custom' && url.trim() !== '' && !parseProxyUrl(url)
  const missing = effectiveMode === 'custom' && !url.trim()
  const needsUsername = passwordEntered && !username.trim()
  const open = !collapsible || error !== null || (unfolded ?? (saved !== null && (saved.mode !== 'inherit' || dirty)))
  // The button, Enter and the credential form all save through this one check: only what the author can see is sent.
  const canSave = active && open && !locked && saved !== null && dirty && !busy && !invalid && !missing && !needsUsername
  const secretTyped = Boolean(username) || passwordEntered || carriesCredentials(url)

  function forget() {
    if (passwordInput.current) passwordInput.current.value = ''
    setPasswordEntered(false)
    setUsername('')
    // Only a complete address has a part that is safe to keep
    setUrl(current => carriesCredentials(current) ? parseProxyUrl(current)?.origin ?? saved?.origin ?? '' : current)
  }
  /** Anything that takes the credential fields away asks first; an address without credentials is simply kept. */
  function mayHide() {
    if (!secretTyped) return true
    if (!window.confirm(settings.settingsSecretDiscard)) return false
    forget()
    return true
  }

  const current = useRef({ dirty, busy, locked })
  current.current = { dirty, busy, locked }
  // A read that started before a save must not put the older rule back
  const sequence = useRef(0)
  function apply(status: ProxyStatus) {
    const next = scopeStatus(status, scope)
    setSaved(next)
    setMode(next.mode)
    setUrl(next.origin ?? '')
  }
  useEffect(() => {
    let connected = true
    async function refresh() {
      const request = ++sequence.current
      try {
        const status = await rpc.call<MethodResult<'proxy.get'>>('proxy.get')
        if (!connected || request !== sequence.current) return
        // Another window may change the rule; an edit in progress here is kept and saved over it deliberately.
        if (current.current.dirty || current.current.busy) setSaved(scopeStatus(status, scope))
        else apply(status)
      } catch (failure) { if (connected && request === sequence.current) setError(describeError(failure as Error, locale)) }
    }
    if (active) void refresh()
    const unsubscribe = active ? rpc.onProvidersChanged?.(() => { void refresh() }) : undefined
    return () => { connected = false; unsubscribe?.() }
    // scope is compared by value: callers pass a fresh object on every render.
  }, [active, rpc, scopeKey, locale])
  // A hidden page never holds a credential, also when whoever hid it did not ask
  useLayoutEffect(() => { if (!active) forget() }, [active])
  // Callers may pass new functions on every render; what they were told changes only with this editor's own state
  const report = useRef({ onDirtyChange, onSecret, forget })
  report.current = { onDirtyChange, onSecret, forget }
  useEffect(() => { report.current.onDirtyChange?.(dirty || busy) }, [dirty, busy])
  useLayoutEffect(() => { report.current.onSecret?.(secretTyped ? () => report.current.forget() : null) }, [secretTyped])
  useLayoutEffect(() => () => { report.current.onDirtyChange?.(false); report.current.onSecret?.(null) }, [])

  async function run(operation: () => Promise<string | null>) {
    if (busy) return
    sequence.current++
    setBusy(true)
    setError(null)
    setNotice(null)
    try { setNotice(await operation()) }
    catch (failure) { setError(describeError(failure as Error, locale)) }
    finally { setBusy(false) }
  }
  function save() {
    if (!canSave) return
    const password = passwordInput.current?.value ?? ''
    const user = username.trim()
    // One call carries the address and its credentials, so a save from another window cannot pair them with a different host.
    const address = effectiveMode !== 'custom' ? {} : user ? { url: parseProxyUrl(url)!.origin, credentials: { username: user, password } } : { url: url.trim() }
    void run(async () => {
      const status = await callForService<MethodResult<'proxy.update'>>(rpc, 'proxy.update', { scope, mode: effectiveMode, ...address }, expected)
      // The service was replaced meanwhile: this answer is about the old one, and the draft waits for the author
      if (current.current.locked) return null
      if (passwordInput.current) passwordInput.current.value = ''
      setPasswordEntered(false)
      setUsername('')
      apply(status)
      return m.saved
    })
  }
  function clearSecret() {
    if (locked) return
    void run(async () => {
      const status = await callForService<MethodResult<'proxy.clearSecret'>>(rpc, 'proxy.clearSecret', { scope }, expected)
      if (current.current.locked) return null
      // Only the stored credentials went; an address or mode still being edited stays as typed
      setSaved(scopeStatus(status, scope))
      return m.secretCleared
    })
  }

  // The editor sits inside other settings forms: Enter saves this rule instead of submitting the surrounding form.
  const onEnter = (event: KeyboardEvent) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); save() } }
  const modes: { value: ProxyMode; label: string }[] = [
    { value: 'inherit', label: m.modeInherit },
    { value: 'direct', label: m.modeDirect },
    { value: 'custom', label: m.modeCustom },
  ]
  // The editor sits inside other settings forms; its own form owner keeps the proxy credentials a separate single action.
  const formId = `${id}-form`
  const secretBadge = saved?.hasSecret ? <span className="provider-settings-key-status is-configured">{m.secretSaved}</span> : null
  return <section className="provider-settings-proxy" aria-labelledby={`${id}-title`}>
    {/* React passes a portal's events to the component around it, so without stopping here this form would also submit Settings.
        A hidden editor keeps its form, since browsers complain about password fields without one, but saves nothing */}
    {formHost ? createPortal(<form id={formId} hidden aria-hidden="true" onSubmit={event => { event.preventDefault(); event.stopPropagation(); save() }} />, formHost) : null}
    {collapsible ? <h3 className="settings-disclosure"><button type="button" id={`${id}-title`} aria-expanded={open} aria-controls={`${id}-body`} onClick={() => { if (!open || mayHide()) setUnfolded(!open) }}>
      <span>{m.serviceTitle}</span>
      <span className="settings-disclosure-value">{saved ? modes.find(option => option.value === mode)!.label : ''}{dirty ? <span className="settings-badge">{settings.settingsUnsavedBadge}</span> : null}</span>
      <ChevronDownIcon />
    </button></h3> : <div className="provider-settings-section-head">
      {global ? <h2 id={`${id}-title`}>{m.globalTitle}</h2> : <h3 id={`${id}-title`}>{m.serviceTitle}</h3>}
      {secretBadge}
    </div>}
    <div id={`${id}-body`} hidden={!open} className="settings-card-body">
    <p className="provider-settings-hint">{global ? m.globalHint : m.serviceHint}</p>
    {collapsible ? secretBadge : null}
    {agentIsolation === 'none' ? <p className="provider-settings-isolation-notice"><NoticeIcon />{settings.settingsNoAgentIsolation}</p> : null}
    <fieldset className="provider-settings-fields" disabled={!saved || busy}>
      {!global ? <div className="provider-settings-field">
        <label htmlFor={`${id}-mode`}>{m.modeLabel}</label>
        <SettingsSelect id={`${id}-mode`} value={mode} onChange={event => {
          const next = event.currentTarget.value as ProxyMode
          if (next !== 'custom' && !mayHide()) return
          setMode(next)
          setNotice(null)
        }}>
          {modes.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </SettingsSelect>
      </div> : null}
      {global || mode === 'custom' ? <>
        <div className="provider-settings-field">
          <label htmlFor={`${id}-url`}>{m.urlLabel}</label>
          <input id={`${id}-url`} value={url} placeholder="http://proxy.example.com:8080" spellCheck={false} autoComplete="off" inputMode="url" form={formId} onKeyDown={onEnter}
            aria-invalid={invalid || undefined} aria-describedby={`${global ? `${id}-url-empty ` : ''}${id}-url-hint${invalid ? ` ${id}-url-invalid` : ''}`}
            onChange={event => { setUrl(event.currentTarget.value); setNotice(null) }} />
          {global ? <p id={`${id}-url-empty`} className="provider-settings-hint">{m.globalEmptyHint}</p> : null}
          <p id={`${id}-url-hint`} className="provider-settings-hint">{m.urlHint}</p>
          {invalid ? <p id={`${id}-url-invalid`} className="provider-settings-error" role="alert">{m.urlInvalid}</p> : null}
        </div>
        <div className="provider-settings-key-entry">
          <div className="provider-settings-field">
            <label htmlFor={`${id}-user`}>{m.username}</label>
            <input id={`${id}-user`} form={formId} value={username} autoComplete="off" spellCheck={false} disabled={!url.trim()} onKeyDown={onEnter} onChange={event => setUsername(event.currentTarget.value)} />
          </div>
          <div className="provider-settings-field">
            <label htmlFor={`${id}-password`}>{m.password}</label>
            <input ref={passwordInput} id={`${id}-password`} form={formId} type="password" autoComplete="off" spellCheck={false} disabled={!url.trim()} onKeyDown={onEnter} onInput={event => setPasswordEntered(Boolean(event.currentTarget.value))} />
          </div>
          {saved?.hasSecret ? <button type="button" disabled={locked} onClick={clearSecret}>{m.clearSecret}</button> : null}
        </div>
        <p className="provider-settings-hint">{m.secretHint}</p>
      </> : null}
      <button type="button" disabled={!canSave} onClick={save}>{m.save}</button>
      {needsUsername ? <p className="provider-settings-hint">{m.usernameRequired}</p> : null}
    </fieldset>
    {error ? <p role="alert" className="provider-settings-error">{error}</p> : null}
    <p role="status">{busy ? m.saving : notice ?? ''}</p>
    </div>
  </section>
}
