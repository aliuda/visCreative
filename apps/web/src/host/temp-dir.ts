import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Mirrors makeTempDir in @vis/assets: the web host does not depend on core packages.
/**
 * mkdtemp under os.tmpdir(), surviving a TMPDIR inherited from a launcher that has since deleted it.
 * On POSIX the system /tmp is preferred over recreating the stale directory, which may belong to a dead sandbox.
 */
export async function makeTempDir(prefix: string): Promise<string> {
  try {
    return await mkdtemp(join(tmpdir(), prefix))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // When TMPDIR is already /tmp, a second attempt there would fail the same way.
  if (process.platform !== 'win32' && resolve(tmpdir()) !== '/tmp') {
    try {
      return await mkdtemp(join('/tmp', prefix))
    } catch {
      // Fall through to recreating tmpdir().
    }
  }
  await mkdir(tmpdir(), { recursive: true })
  return mkdtemp(join(tmpdir(), prefix))
}
