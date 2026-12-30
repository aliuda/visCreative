import type { AgentView, OnboardingReadiness, OnboardingStep } from '@vis/protocol'
import { useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useId, useState } from 'react'
import { onboardingMessages } from './messages'
import type { Guide } from './useOnboarding'
import './onboarding.css'

export type GuideActions = {
  agents: readonly AgentView[] | undefined
  /** The Library is in view, so step 3 has something to point at */
  libraryVisible: boolean
  openLibrary(): void
  /** Places the umbrella as the Library's own button does */
  place(): void
  /** null opens the choice of a new service */
  openProvider(providerId: string | null): void
  createProject(): void
}

const STEPS: readonly OnboardingStep[] = [1, 2, 3, 4]

/** One step in words and buttons. The card, the coach mark and the banner in the dock differ only in where they stand. */
export function GuideContent({ guide, actions }: { guide: Guide; actions: GuideActions }) {
  const m = useMessages(onboardingMessages)
  const format = useFormat()
  const id = useId()
  const { step, advance, finish } = guide
  const text = { 1: [m.step1Title, m.step1Body], 2: [m.step2Title, m.step2Body], 3: [m.step3Title, m.step3Body], 4: [m.step4Title, m.step4Body] }[step]
  const ready = guide.readiness.provider === 'detected' && guide.readiness.agent !== 'missing'
  return <>
    <header className="onboarding-header">
      <span className="onboarding-dots" aria-hidden="true">{STEPS.map(item => <i key={item} className={item === step ? 'is-current' : item < step ? 'is-done' : undefined} />)}</span>
      <span className="onboarding-counter">{m.stepCounter(format.number(step))}</span>
      <button type="button" className="onboarding-quiet" onClick={() => finish('dismissed')}>{m.skip}</button>
    </header>
    {/* A new step is read out where it changes; the focus stays with what the author is doing */}
    <div aria-live="polite">
      <h2 id={id} className="onboarding-title">{text[0]}</h2>
      <p className="onboarding-body">{text[1]}</p>
      {step === 3 && guide.placed ? <p className="onboarding-note is-done"><CheckIcon />{m.step3DoneBanner}</p> : null}
    </div>
    {step === 2 ? <Readiness readiness={guide.readiness} agents={actions.agents} recheck={guide.recheck} openProvider={actions.openProvider} /> : null}
    <footer className="onboarding-actions">
      {step === 1 ? <button type="button" className="is-primary" onClick={() => advance(2)}>{m.continue}</button> : null}
      {step === 2 ? <button type="button" className={ready ? 'is-primary' : undefined} onClick={() => advance(3, { skippedSetup: !ready })}>{ready ? m.continue : m.continueWithoutSetup}</button> : null}
      {step === 3 ? guide.placed
        ? <button type="button" className="is-primary" onClick={() => advance(4)}>{m.continue}</button>
        : <>
          {actions.libraryVisible ? null : <button type="button" onClick={actions.openLibrary}>{m.step3OpenLibrary}</button>}
          <button type="button" className="is-primary" onClick={actions.place}>{m.step3AutoDo}</button>
        </> : null}
      {step === 4 ? <>
        <button type="button" className="onboarding-quiet" onClick={() => finish('completed')}>{m.step4Secondary}</button>
        <button type="button" className="is-primary" onClick={actions.createProject}>{m.step4Primary}</button>
      </> : null}
    </footer>
  </>
}

function Readiness({ readiness, agents, recheck, openProvider }: {
  readiness: OnboardingReadiness; agents: readonly AgentView[] | undefined; recheck(): Promise<void>; openProvider(providerId: string | null): void
}) {
  const m = useMessages(onboardingMessages)
  const { locale } = useLocale()
  const id = useId()
  const [helpOpen, setHelpOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const { provider, agent, targetProviderId } = readiness
  const again = () => { setChecking(true); void recheck().finally(() => setChecking(false)) }
  const help = (agents ?? []).filter(item => item.install.hint[locale === 'zh-CN' ? 'zh' : 'en'] || item.install.command)
  return <>
    <ul className="onboarding-readiness">
      <li className={`is-${provider}`}>
        <StateIcon state={provider} />
        <span><strong>{m.step2ProviderLabel}</strong><small>{provider === 'detected' ? m.statusDetected : m.statusMissingKey}</small></span>
        {provider === 'missing' ? <button type="button" onClick={() => openProvider(targetProviderId)}>{targetProviderId ? m.configureProvider : m.addService}</button> : null}
      </li>
      <li className={`is-${agent}`}>
        <StateIcon state={agent} />
        <span><strong>{m.step2AgentLabel}</strong><small>{agent === 'detected' ? m.statusDetected : agent === 'unknown' ? m.statusUnknown : m.statusAgentMissing}</small></span>
        {agent === 'detected' ? null : <div>
          <button type="button" aria-expanded={helpOpen} aria-controls={`${id}-help`} onClick={() => setHelpOpen(open => !open)}>{m.agentInstallHelp}</button>
          <button type="button" aria-busy={checking} disabled={checking} onClick={again}>{m.recheck}</button>
        </div>}
      </li>
    </ul>
    {/* Also for unknown: an Agent without a check hides that no other was found, and may not be there itself.
        Only how to install them: signing in happens in each Agent's own program, never here */}
    <ul id={`${id}-help`} className="onboarding-help" hidden={!helpOpen || agent === 'detected'}>
      {help.map(item => <li key={item.kind}><strong>{item.label}</strong> <span>{item.install.hint[locale === 'zh-CN' ? 'zh' : 'en']}</span>{item.install.command ? <code>{item.install.command}</code> : null}</li>)}
    </ul>
    {provider === 'detected' && agent === 'detected' ? <p className="onboarding-note is-done"><CheckIcon />{m.bothDetectedNote}</p>
      : agent === 'unknown' ? <p className="onboarding-note">{m.unknownNote}</p> : null}
  </>
}

const CheckIcon = () => <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" /></svg>
function StateIcon({ state }: { state: OnboardingReadiness['agent'] }) {
  if (state === 'detected') return <CheckIcon />
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
    {state === 'unknown' ? <path d="M5.8 6a2.2 2.2 0 1 1 3.2 2c-.7.4-1 .8-1 1.5M8 12.2v.1" /> : <><path d="M8 5.6v2.8M8 11v.1" /><path strokeWidth="1.4" d="m8 1.8 6.6 11.8H1.4Z" strokeLinejoin="round" /></>}
  </svg>
}
