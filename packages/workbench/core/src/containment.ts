import hostPath, { type PlatformPath } from 'node:path'

/**
 * The names that lead from root down to path: [] for root itself, undefined when path lies outside it. The platform's own path
 * rules decide, never the text: a prefix check with one separator misses the other on Windows, and misses everything below a
 * root such as / or C:\. Windows ignores case here as its file systems do; POSIX keeps case, and a backslash there is an
 * ordinary character of a name. Links are the caller's to resolve first.
 */
export function segmentsWithin(root: string, path: string, rules: PlatformPath = hostPath): string[] | undefined {
  const rel = rules.relative(root, path)
  // Another drive or share has no relative path, so the answer stays absolute
  if (rel === '..' || rel.startsWith(`..${rules.sep}`) || rules.isAbsolute(rel)) return undefined
  return rel ? rel.split(rules.sep) : []
}

/** Whether path is root or lies below it. */
export const isWithin = (root: string, path: string, rules?: PlatformPath) => segmentsWithin(root, path, rules) !== undefined

/** Whether one of the two is, or lies below, the other. */
export const pathsOverlap = (left: string, right: string, rules?: PlatformPath) => isWithin(left, right, rules) || isWithin(right, left, rules)
