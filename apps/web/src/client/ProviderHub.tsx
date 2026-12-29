import { ChevronRightIcon, useMessages } from '@vis/ui-kit'
import type { Ref } from 'react'
import { settingsMessages } from './messages'
import { BlockedIcon, KeyIcon, ReadyIcon } from './settings-icons'

export type ServiceStatus = 'configured' | 'keyMissing' | 'unavailable'
export type ServiceRow = { id: string; label: string; type: string; kinds: string; status?: ServiceStatus; unsaved?: boolean }
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The author's services and the built-in ones. Each opens its own page; nothing is edited here. */
export function ProviderHub({ services, builtins, removed, disabled, headingRef, addButton, choosing, onOpen, onAdd, onRestore }: {
  services: ServiceRow[]
  builtins: ServiceRow[]
  /** Taken out of the draft, but still configured until it is saved */
  removed: { id: string; label: string }[]
  disabled: boolean
  headingRef: Ref<HTMLHeadingElement>
  addButton: Ref<HTMLButtonElement>
  choosing: boolean
  onOpen(id: string): void
  onAdd(): void
  onRestore(id: string): void
}) {
  const m = useMessages(settingsMessages)
  const status = { configured: { label: m.settingsConfigured, Icon: ReadyIcon }, keyMissing: { label: m.settingsKeyMissing, Icon: KeyIcon }, unavailable: { label: m.settingsServiceUnavailable, Icon: BlockedIcon } }
  const row = (service: ServiceRow) => {
    const state = service.status && status[service.status]
    // The type says something only when the author gave the service another name
    const detail = service.type && !same(service.type, service.label) ? service.type : service.kinds
    return <li key={service.id}><button type="button" className="settings-service" data-service={service.id} disabled={disabled} onClick={() => onOpen(service.id)}>
      <span className="settings-service-name"><strong>{service.label || m.settingsUnnamedProvider}</strong>{detail ? <small>{detail}</small> : null}</span>
      {service.unsaved ? <span className="settings-badge">{m.settingsUnsavedBadge}</span> : null}
      {state ? <span className={`settings-service-status is-${service.status}`}><state.Icon />{state.label}</span> : null}
      <ChevronRightIcon />
    </button></li>
  }
  return <>
    <header className="settings-pane-head"><h2 ref={headingRef} tabIndex={-1}>{m.settingsProviders}</h2>
      <button ref={addButton} type="button" disabled={disabled} aria-expanded={choosing} onClick={onAdd}>{m.settingsAddService}</button>
    </header>
    <h3 className="settings-group-title">{m.settingsYourServices}</h3>
    {services.length || removed.length ? <ul className="settings-group settings-services" aria-label={m.settingsYourServices}>
      {services.map(row)}
      {removed.map(service => <li key={service.id} className="settings-service is-removed"><span className="settings-service-name"><strong>{service.label}</strong><small>{m.settingsRemovalPending}</small></span>
        <button type="button" disabled={disabled} aria-label={m.settingsUndoRemoveName(service.label)} onClick={() => onRestore(service.id)}>{m.settingsUndoRemove}</button></li>)}
    </ul> : <p className="settings-group settings-empty">{m.settingsServicesEmpty}</p>}
    <h3 className="settings-group-title">{m.settingsBuiltinServices}</h3>
    <ul className="settings-group settings-services" aria-label={m.settingsBuiltinServices}>{builtins.map(row)}</ul>
  </>
}
