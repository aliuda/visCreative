import { useFormat, useMessages } from '@vis/ui-kit'
import { GuideContent, type GuideActions } from './GuideContent'
import type { GuideLayout } from './guide-layout'
import { onboardingMessages } from './messages'
import type { Guide } from './useOnboarding'

/**
 * Steps 1 to 3 over the canvas. Where the canvas is too narrow for a card, the open dock shows the guide instead
 * (OnboardingDockBanner); with the dock closed, one button brings both back.
 */
export function OnboardingCard({ guide, actions, layout, dockOpen, openDock }: {
  guide: Guide; actions: GuideActions; layout: GuideLayout; dockOpen: boolean; openDock(): void
}) {
  const m = useMessages(onboardingMessages)
  const format = useFormat()
  if (layout.place === 'card') return <section className="onboarding-card" aria-label={m.guide} data-canvas-obstacle="bottom" style={{ width: layout.width, bottom: layout.bottom }}>
    <GuideContent guide={guide} actions={actions} />
  </section>
  return dockOpen ? null : <button type="button" className="onboarding-pill" data-canvas-obstacle="bottom" style={{ bottom: layout.pillBottom }} onClick={openDock}>{m.compactPill(format.number(guide.step))}</button>
}
