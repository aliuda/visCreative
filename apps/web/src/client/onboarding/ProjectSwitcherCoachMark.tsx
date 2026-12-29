import { useMessages } from '@vis/ui-kit'
import { GuideContent, type GuideActions } from './GuideContent'
import type { GuideLayout } from './guide-layout'
import { onboardingMessages } from './messages'
import type { Guide } from './useOnboarding'

/**
 * Step 4 points at the project switcher from below, beside undo and redo. It steps aside while the switcher's menu, a context
 * menu or a dialog is open; onboarding.css does that, so nothing here has to follow them.
 */
export function ProjectSwitcherCoachMark({ guide, actions, layout }: { guide: Guide; actions: GuideActions; layout: GuideLayout }) {
  const m = useMessages(onboardingMessages)
  const { left, top, width } = layout.coach
  return <section className="onboarding-coach" aria-label={m.guide} data-canvas-obstacle="top" style={{ left, top, width }}>
    <GuideContent guide={guide} actions={actions} />
  </section>
}
