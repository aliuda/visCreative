// Test-only: a stand-in open-handle facility built from plain Node, so containment logic runs on every platform.
import { lstatSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { windowsComponents, type HandlePathProvider } from './upload-containment'

const coded = (code: string) => Object.assign(new Error(code), { code })
const components = process.platform === 'win32' ? windowsComponents : (path: string) => path.split('/').slice(1)

/**
 * Opens beneath the root by joining its startup path (following intermediate links, as a plain pathname open does) and
 * reports the resolved path as the handle path. `override` lets a test say what the kernel would report instead, for
 * swaps no test can time.
 */
export function fakeProvider(override?: (path: string, fd: number) => string, extra: Partial<HandlePathProvider> = {}): HandlePathProvider {
  const paths = new Map<number, string>()
  const track = (fd: number, path: string) => { paths.set(fd, realpathSync.native(path)); return fd }
  return {
    name: 'fake',
    fsRootParts: process.platform === 'win32' ? 1 : 0,
    async openRoot(path) { return track(openSync(path, 'r'), path) },
    async openBeneath(root, parts) {
      const path = join(root.real, ...parts)
      if (lstatSync(path).isSymbolicLink()) throw coded('ELOOP')
      return track(openSync(path, 'r'), path)
    },
    async handlePath(fd) {
      const path = paths.get(fd)
      if (!path) throw coded('EBADF')
      return override ? override(path, fd) : path
    },
    components,
    ...extra,
  }
}
