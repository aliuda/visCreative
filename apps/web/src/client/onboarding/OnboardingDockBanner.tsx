import { useMessages } from '@vis/ui-kit'
import { GuideContent, type GuideActions } from './GuideContent'
import { onboardingMessages } from './messages'
import type { Guide } from './useOnboarding'

/** The guide inside the floating dock, under its header, where the canvas beside it has no room for a card. */
export function OnboardingDockBanner({ guide, actions }: { guide: Guide; actions: GuideActions }) {
  const m = useMessages(onboardingMessages)
  return <section className="onboarding-banner" aria-label={m.guide}><GuideContent guide={guide} actions={actions} /></section>
}
