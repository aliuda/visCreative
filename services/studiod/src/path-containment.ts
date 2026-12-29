import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'

export const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && path !== '..' && !isAbsolute(path))
}
// Resolve existing parents even for missing paths to prevent bypassing protection through parent directory links.
export async function canonical(path: string): Promise<string> {
  try { return await realpath(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = dirname(path)
    return parent === path ? path : join(await canonical(parent), relative(parent, path))
  }
}
/** The same inside a SQLite transaction, which cannot wait. */
export function canonicalSync(path: string): string {
  try { return realpathSync(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = dirname(path)
    return parent === path ? path : join(canonicalSync(parent), relative(parent, path))
  }
}
