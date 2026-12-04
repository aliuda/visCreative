import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { parseProxyUrl, type MethodResult, type ProxyMode, type ProxyScope, type ProxyStatus } from '@vis/protocol'
import { describeError, useLocale, useMessages } from '@vis/ui-kit'
import { proxyMessages, settingsMessages } from './messages'

type Rpc = { call<T = any>(method: string, params?: any): Promise<T>; onProvidersChanged?(listener: () => void): () => void }
type Props = {
  rpc: Rpc
  scope: ProxyScope
  active: boolean
  /** Shows the Windows notice that Agents could read saved credentials; callers whose page already shows it leave this out. */
  agentIsolation?: 'sandbox' | 'none' | undefined
  /** Reports unsaved input, so the surrounding settings can block a connection test that would not use it yet. */
  onDirtyChange?(dirty: boolean): void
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
export function ProxyEditor({ rpc, scope, active, agentIsolation, onDirtyChange }: Props) {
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
  const scopeKey = JSON.stringify(scope)
  // Set after mount: server rendering has no document to host the credential form.
  const [formHost, setFormHost] = useState<HTMLElement | null>(null)
  useEffect(() => { setFormHost(document.body) }, [])

  const effectiveMode: ProxyMode = global ? (url.trim() ? 'custom' : 'inherit') : mode
  const dirty = saved !== null && (effectiveMode !== saved.mode || (effectiveMode === 'custom' && url.trim() !== (saved.origin ?? '')) || Boolean(username) || passwordEntered)
  const invalid = effectiveMode === 'custom' && url.trim() !== '' && !parseProxyUrl(url)
  const missing = effectiveMode === 'custom' && !url.trim()
  const needsUsername = passwordEntered && !username.trim()
  // The button, Enter and the credential form all save through this one check.
  const canSave = saved !== null && dirty && !busy && !invalid && !missing && !needsUsername

  const current = useRef({ dirty, busy })
  current.current = { dirty, busy }
  function apply(status: ProxyStatus) {
    const next = scopeStatus(status, scope)
    setSaved(next)
    setMode(next.mode)
    setUrl(next.origin ?? '')
  }
  useEffect(() => {
    let connected = true
    let sequence = 0
    async function refresh() {
      const request = ++sequence
      try {
        const status = await rpc.call<MethodResult<'proxy.get'>>('proxy.get')
        if (!connected || request !== sequence) return
        // Another window may change the rule; an edit in progress here is kept and saved over it deliberately.
        if (current.current.dirty || current.current.busy) setSaved(scopeStatus(status, scope))
        else apply(status)
      } catch (failure) { if (connected && request === sequence) setError(describeError(failure as Error, locale)) }
    }
    if (active) void refresh()
    const unsubscribe = active ? rpc.onProvidersChanged?.(() => { void refresh() }) : undefined
    return () => { connected = false; unsubscribe?.() }
    // scope is compared by value: callers pass a fresh object on every render.
  }, [active, rpc, scopeKey, locale])
  useEffect(() => {
    if (active) return
    if (passwordInput.current) passwordInput.current.value = ''
    setPasswordEntered(false)
    setUsername('')
  }, [active])
  useEffect(() => { onDirtyChange?.(dirty || busy) }, [dirty, busy, onDirtyChange])
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  async function run(operation: () => Promise<string>) {
    if (busy) return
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
      const status = await rpc.call<MethodResult<'proxy.update'>>('proxy.update', { scope, mode: effectiveMode, ...address })
      if (passwordInput.current) passwordInput.current.value = ''
      setPasswordEntered(false)
      setUsername('')
      apply(status)
      return m.saved
    })
  }
  function clearSecret() {
    void run(async () => {
      apply(await rpc.call<MethodResult<'proxy.clearSecret'>>('proxy.clearSecret', { scope }))
      return m.secretCleared
    })
  }

  // The editor sits inside other settings forms: Enter saves this rule instead of submitting the surrounding form.
  const onEnter = (event: { key: string; preventDefault(): void }) => { if (event.key === 'Enter') { event.preventDefault(); save() } }
  const modes: { value: ProxyMode; label: string }[] = [
    { value: 'inherit', label: m.modeInherit },
    { value: 'direct', label: m.modeDirect },
    { value: 'custom', label: m.modeCustom },
  ]
  // The editor sits inside other settings forms; its own form owner keeps the proxy credentials a separate single action.
  const formId = `${id}-form`
  return <section className="provider-settings-proxy" aria-labelledby={`${id}-title`}>
    {formHost ? createPortal(<form id={formId} hidden aria-hidden="true" onSubmit={event => { event.preventDefault(); save() }} />, formHost) : null}
    <div className="provider-settings-section-head">
      {global ? <h2 id={`${id}-title`}>{m.globalTitle}</h2> : <h3 id={`${id}-title`}>{m.serviceTitle}</h3>}
      {saved?.hasSecret ? <span className="provider-settings-key-status is-configured">{m.secretSaved}</span> : null}
    </div>
    <p className="provider-settings-hint">{global ? m.globalHint : m.serviceHint}</p>
    {agentIsolation === 'none' ? <p className="provider-settings-isolation-notice">{settings.settingsNoAgentIsolation}</p> : null}
    <fieldset className="provider-settings-fields" disabled={!saved || busy}>
      {!global ? <div className="provider-settings-field">
        <label htmlFor={`${id}-mode`}>{m.modeLabel}</label>
        <select id={`${id}-mode`} value={mode} onChange={event => { setMode(event.currentTarget.value as ProxyMode); setNotice(null) }}>
          {modes.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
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
          {saved?.hasSecret ? <button type="button" onClick={clearSecret}>{m.clearSecret}</button> : null}
        </div>
        <p className="provider-settings-hint">{m.secretHint}</p>
      </> : null}
      <button type="button" disabled={!canSave} onClick={save}>{m.save}</button>
      {needsUsername ? <p className="provider-settings-hint">{m.usernameRequired}</p> : null}
    </fieldset>
    {error ? <p role="alert" className="provider-settings-error">{error}</p> : null}
    <p role="status">{busy ? m.saving : notice ?? ''}</p>
  </section>
}
