/** The one identity of a skill name: precedence, selection and clashes all compare this key (RFC 0033). */
export const skillKey = (name: string) => name.normalize('NFC').toLowerCase()

/** The skill a name means in a list: its exact spelling first, then the first entry with the same key. */
export function findSkill<T extends { name: string }>(skills: readonly T[], name: string): T | undefined {
  return skills.find(skill => skill.name === name) ?? skills.find(skill => skillKey(skill.name) === skillKey(name))
}

/** The folder of a project skill, which tells two rows of one name apart. */
export const skillFolder = (skill: { path: string }) => skill.path.split(/[\\/]/).at(-2) ?? ''

/** Whether a project already holds this name as a skill, a skill folder or an unreadable directory, so no copy fits there. */
export function projectHoldsSkillName(project: { skills: readonly { name: string; path: string }[]; problems: readonly { dir: string }[] }, name: string): boolean {
  const key = skillKey(name)
  return project.skills.some(skill => skillKey(skill.name) === key || skillKey(skillFolder(skill)) === key)
    || project.problems.some(problem => skillKey(problem.dir) === key)
}
