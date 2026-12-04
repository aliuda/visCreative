import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export function fitsPosixStudiodSockets(primary: string) {
  return Buffer.byteLength(primary + '.uploads') <= 103
}

/** Local endpoint shared by entry points; not part of the RPC contract and adds no backend package dependencies. */
export function studiodEndpoint(dataDir: string): string {
  const missing: string[] = []
  let parent = resolve(dataDir)
  for (;;) {
    try {
      parent = realpathSync.native(parent)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const next = dirname(parent)
      if (next === parent) throw error
      missing.unshift(basename(parent))
      parent = next
    }
  }
  const path = join(parent, ...missing)
  const primary = join(path, 'run', 'studiod.sock')
  if (process.platform !== 'win32' && fitsPosixStudiodSockets(primary)) return primary
  const canonical = process.platform === 'win32' ? path.toLowerCase() : path
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  if (process.platform !== 'win32') {
    // sockaddr_un on macOS permits 103 pathname bytes plus NUL. Both sockets need a private parent.
    const uid = process.getuid!()
    const root = '/tmp/vis-studiod-' + uid
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const stat = lstatSync(root)
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) throw new Error('Unsafe local socket directory')
    return join(root, hash + '.sock')
  }
  return `\\\\.\\pipe\\vis-studiod-${hash}`
}
