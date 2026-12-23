import type { ReferenceSkillId } from '@vis/protocol'

/** One shipped example. A module rather than a Markdown file, because studiod ships as a single bundle. */
export type ReferenceSkillSource = { referenceId: ReferenceSkillId; name: string; description: string; body: string }
