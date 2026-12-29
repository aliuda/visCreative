import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientDeclaration } from '@vis/protocol'
import { expect, it } from 'vitest'
import { studiodEndpoint } from '../../../../runtime/studiod-endpoint'
import { openStudiodLink } from './studiod-link'

const base = { protocolVersion: 1, studiodVersion: '0.0.0', runtimeEpoch: 'epoch', capabilities: { collaboration: false } }

/** Handshakes with a daemon that answers exactly `result`. */
async function handshake(result: object, client?: ClientDeclaration, received: unknown[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'vis-link-'))
  mkdirSync(join(dir, 'run'))
  const tokenPath = join(dir, 'run', 'token')
  writeFileSync(tokenPath, 'secret')
  const socketPath = studiodEndpoint(dir)
  const daemon = createServer(socket => {
    socket.on('error', () => {})
    socket.once('data', data => { received.push(JSON.parse(String(data)).params); socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(String(data)).id, result })}\n`) })
  })
  await new Promise<void>(resolve => { daemon.listen(socketPath, resolve) })
  try {
    const link = await openStudiodLink({ socketPath, tokenPath, client })
    link.close()
    return link.server
  } finally {
    await new Promise(resolve => { daemon.close(resolve) })
    rmSync(dir, { recursive: true, force: true })
  }
}

it('drops runtime metadata it does not know and keeps the rest of the handshake (RFC 0063)', async () => {
  // toStrictEqual: absent, not present as undefined
  expect(await handshake({ ...base, buildChannel: 'nightly', osPlatform: 'haiku', osVersionMajor: '15' })).toStrictEqual(base)
  expect(await handshake({ ...base, buildChannel: 'preview', osPlatform: 'haiku', osVersionMajor: 0 })).toStrictEqual({ ...base, buildChannel: 'preview' })
})

it('passes known metadata, an older daemon and an incompatible one through', async () => {
  const known = { ...base, buildChannel: 'release', osPlatform: 'win32', osVersionMajor: 11 }
  expect(await handshake(known)).toStrictEqual(known)
  expect(await handshake(base)).toStrictEqual(base)
  // The desktop app has to read the version of a daemon it cannot use.
  expect(await handshake({ protocolVersion: 2, studiodVersion: '9.0.0' })).toStrictEqual({ protocolVersion: 2, studiodVersion: '9.0.0' })
})

it('declares its app only when it was given one, and tells whether the daemon can collect telemetry (RFC 0063)', async () => {
  const client = { surface: 'desktop_mac', appVersion: '1.0.0', telemetry: 'opted_out' } as const
  const received: { client?: unknown }[] = []
  expect((await handshake({ ...base, telemetry: true }, client, received)).telemetry).toBe(true)
  // An older daemon ignores the declaration and advertises nothing, so nothing is reported to it
  expect((await handshake(base, client, received)).telemetry).toBeUndefined()
  await handshake(base, undefined, received)
  expect(received.map(params => params.client)).toEqual([client, client, undefined])
})
