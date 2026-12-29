import { useMessages } from '@vis/ui-kit'
import { onboardingMessages } from './messages'
import './onboarding.css'

/** What a session looks like, in the place where sessions are. Nothing here is or starts one: the sample has no Agents. */
export function SampleSession({ onCreateProject }: { onCreateProject(): void }) {
  const m = useMessages(onboardingMessages)
  return <section className="sample-session" aria-label={m.demoTitle}>
    <header><h2>{m.demoTitle}</h2><span className="sample-badge">{m.demoReadOnly}</span></header>
    <div className="sample-session-messages">
      <div className="is-author"><small>{m.demoYou}</small><p>{m.demoAsk}</p></div>
      <div><small>{m.demoAgent}</small><p className="sample-session-step">{m.demoStep}</p><p>{m.demoAnswer}</p></div>
    </div>
    <footer><p>{m.sampleLocalOnlyBanner}</p><button type="button" onClick={onCreateProject}>{m.demoCta}</button></footer>
  </section>
}
