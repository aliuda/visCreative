import type { GlobalSkillView } from '@vis/protocol'
import { useMessages } from '@vis/ui-kit'
import { skillCopyMessages } from './messages'

/** What one Global skill means for the open project, in the same words in Settings and in the project's skill list. */
export function GlobalSkillState({ skill }: { skill: GlobalSkillView }) {
  const m = useMessages(skillCopyMessages)
  return <span className={`vis-skill-global-state is-${skill.state}`}>{skill.reason ? m.globalReason(skill.reason) : m.globalActive}</span>
}
