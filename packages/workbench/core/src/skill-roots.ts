import { dirname } from 'node:path'
import type { SkillView } from '@vis/protocol'
import type { DispatchInput } from './runtime-port'

type Project = Pick<NonNullable<DispatchInput['projectContext']>, 'skillsPath' | 'skills'>

/**
 * What the author chose for this turn: skills to read, and names the project no longer offers. Without project context the
 * names are all there is, so they are passed on as they are.
 */
export function selectedSkills(input: Pick<DispatchInput, 'skills' | 'projectContext'>): { skills: (SkillView | { name: string })[]; missing: string[] } {
  const names = input.skills ?? []
  const project = input.projectContext
  if (!project) return { skills: names.map(name => ({ name })), missing: [] }
  const found = names.map(name => ({ name, skill: project.skills.find(skill => skill.name === name) }))
  return { skills: found.flatMap(({ skill }) => skill ? [skill] : []), missing: found.flatMap(({ name, skill }) => skill ? [] : [name]) }
}

/** The exact SKILL.md files of this turn's Global skills (RFC 0033 step c). */
export const globalSkillFiles = (project: Pick<Project, 'skills'> | undefined): string[] =>
  (project?.skills ?? []).filter(skill => skill.scope === 'global').map(skill => skill.path)

/** Folders for an Agent's own skill discovery: the project's, then one per Global skill, each holding that skill alone. */
export const skillRoots = (project: Project): string[] => [project.skillsPath, ...globalSkillFiles(project).map(path => dirname(dirname(path)))]
