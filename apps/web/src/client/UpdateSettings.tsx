import type { ActivityCounts, UpdateAction, UpdateState } from '@vis/protocol'
import { Switch, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useId } from 'react'
import { updateMessages } from './messages'
import './updates.css'

type Act = (action: UpdateAction) => void

/** The one line about where the update stands. Zero counts are left out, and nothing offers to stop what is running. */
function useStatus(state: UpdateState): string {
  const m = useMessages(updateMessages)
  const format = useFormat()
  const { phase, offer } = state
  const checked = state.lastCheckedAt ? format.relativeTime(state.lastCheckedAt) : undefined
  switch (phase.kind) {
    case 'idle': return phase.result === 'never' || !checked ? m.neverChecked : phase.result === 'stale' ? m.stale(checked) : m.current(checked)
    case 'checking': return m.checking
    case 'available': return m.available(offer?.version ?? '', format.bytes(offer?.size ?? 0))
    case 'downloading': return m.downloading(format.number(Math.floor(phase.received / phase.total * 100)))
    case 'verifying': return m.verifying
    case 'installing': return m[`installing_${phase.stage}`]
    case 'error': return m[`error_${phase.code}`]
    case 'ready_to_install': {
      const block = phase.blockedBy
      if (!block) return m.ready(offer?.version ?? '')
      if (block.kind === 'transfers') return m.blocked_transfers(format.number(block.count))
      if (block.kind !== 'work') return m[`blocked_${block.kind}`]
      const names: [keyof ActivityCounts, (count: string) => string][] = [['activeTurns', m.countTurns], ['activeJobs', m.countJobs], ['activeMediaTasks', m.countMediaTasks], ['activeScriptBatches', m.countBatches], ['activeHandOvers', m.countHandOvers], ['activeTransfers', m.countTransfers], ['activeOperations', m.countOperations]]
      return m.blocked_work(names.filter(([name]) => block.counts[name] > 0).map(([name, text]) => text(format.number(block.counts[name]))).join(m.separator))
    }
  }
}

/** RFC 0065: Settings, General. One status line with one action; the app downloads and installs only from here. */
export function UpdateSettings({ state, act }: { state: UpdateState; act: Act }) {
  const m = useMessages(updateMessages)
  const { locale } = useLocale()
  const id = useId()
  const status = useStatus(state)
  const { phase, offer } = state
  const language = locale === 'zh-CN' ? 'zh' as const : 'en' as const
  const button = (label: string, type: Exclude<UpdateAction['type'], 'setAutoCheck'>, disabled = false) => <button type="button" disabled={disabled} onClick={() => act({ type })}>{label}</button>
  const install = offer?.mode === 'run_installer' ? m.openInstaller : m.openImage
  // This build does not install anything itself (RFC 0065, "Gates"), so the author goes to the release page
  const byHand = phase.kind === 'available' && offer?.mode === null
  const action = {
    idle: () => button(m.check, 'check'), checking: () => button(m.check, 'check', true), available: () => byHand ? button(m.check, 'check') : button(m.download, 'download'),
    downloading: () => button(m.cancel, 'cancel'), verifying: () => button(m.cancel, 'cancel'),
    ready_to_install: () => phase.kind === 'ready_to_install' && phase.blockedBy ? button(m.retry, 'retry') : button(install, 'install'),
    installing: () => button(m.cancel, 'cancel', phase.kind === 'installing' && phase.stage !== 'preparing'), error: () => button(m.retry, 'retry'),
  }[phase.kind]()
  const steps = phase.kind === 'ready_to_install' && !phase.blockedBy ? offer?.mode === 'run_installer' ? m.installerSteps : m.imageSteps : byHand ? m.byHandSteps : undefined
  const link = (label: string, type: 'release_page' | 'check') => <button type="button" className="update-link" onClick={() => act({ type })}>{label}</button>
  // An offer stays as it was found while automatic checks are off, so looking again is always possible
  const again = !byHand && (phase.kind === 'available' || (phase.kind === 'ready_to_install' && !phase.blockedBy))
  return <>
    <h3 className="settings-group-title" id={`${id}-title`}>{m.title}</h3>
    <div className="settings-group update-settings" role="group" aria-labelledby={`${id}-title`}>
      <div className="provider-settings-field"><span>{m.version}</span><span className="settings-value">{state.currentVersion}</span>
        {state.currentRetracted ? <p className="provider-settings-hint">{m.retracted(state.currentRetracted.reason[language])}</p> : null}
      </div>
      {state.serviceVersion ? <div className="provider-settings-field"><span>{m.service}</span><span className="settings-value">{state.serviceVersion}</span>
        {state.serviceVersion !== state.currentVersion ? <p className="provider-settings-hint">{m.serviceDiffers}</p> : null}
      </div> : null}
      <div className="provider-settings-field">
        <span>{m.updates}</span>
        <div className="update-status">
          <span role="status" className="settings-value">{status}</span>
          {action}
        </div>
        {phase.kind === 'downloading' ? <progress className="update-progress" aria-label={m.progress} max={phase.total} value={phase.received} /> : null}
        {steps ? <p className="provider-settings-hint">{steps}</p> : null}
        <p className="provider-settings-hint">{offer?.notes ? `${offer.notes[language]} ` : ''}{link(m.releasePage, 'release_page')}{again ? <> {link(m.check, 'check')}</> : null}</p>
      </div>
      <div className="provider-settings-field">
        <label htmlFor={`${id}-auto`}>{m.autoCheck}</label>
        <span className="update-auto"><Switch id={`${id}-auto`} aria-describedby={`${id}-auto-hint`} checked={state.autoCheck} onChange={event => act({ type: 'setAutoCheck', enabled: event.currentTarget.checked })} /></span>
        <p className="provider-settings-hint" id={`${id}-auto-hint`}>{m.autoCheckHint}</p>
      </div>
    </div>
  </>
}

/** A quiet word in the header while an update waits. It opens Settings and never downloads or installs by itself. */
export function UpdateNotice({ state, open, dismiss }: { state: UpdateState | undefined; open(): void; dismiss(): void }) {
  const m = useMessages(updateMessages)
  if (!state?.offer || state.dismissed || (state.phase.kind !== 'available' && state.phase.kind !== 'ready_to_install')) return null
  const label = state.phase.kind === 'available' ? m.headerAvailable : m.headerReady
  return <div className="app-update" role="status">
    <button type="button" className="app-toolbar-button app-update-open" title={m.headerTitle(state.offer.version)} onClick={open}>{label}</button>
    <button type="button" className="app-toolbar-button app-update-dismiss" aria-label={m.dismiss(state.offer.version)} title={m.dismiss(state.offer.version)} onClick={dismiss}><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg></button>
  </div>
}
