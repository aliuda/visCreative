import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientDeclaration } from '@vis/protocol'
import { expect, it } from 'vitest'
import { studiodEndpoint } from '../../../../runtime/studiod-endpoint'
import { LinkError, openStudiodLink, studiodAbsent } from './studiod-link'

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

it('gives up on a daemon that accepts and stays silent when told to, and tells that from an absent one (RFC 0065)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-link-'))
  mkdirSync(join(dir, 'run'))
  const paths = { socketPath: studiodEndpoint(dir), tokenPath: join(dir, 'run', 'token') }
  const failure = (signal?: AbortSignal) => openStudiodLink({ ...paths, signal }).then(() => undefined, (error: unknown) => error)
  const sockets = new Set<Socket>()
  const silent = createServer(socket => { sockets.add(socket); socket.on('error', () => {}).on('close', () => sockets.delete(socket)).resume() })
  try {
    expect(studiodAbsent(await failure())).toBe(true)
    writeFileSync(paths.tokenPath, 'secret')
    // The token of a daemon that has gone is not a daemon
    expect(studiodAbsent(await failure())).toBe(true)
    await new Promise<void>(resolve => { silent.listen(paths.socketPath, resolve) })
    // studiod listens before it writes its token, and a lost token does not end it: only the endpoint shows an absence
    rmSync(paths.tokenPath)
    const untold = await failure()
    expect([untold instanceof LinkError && untold.data?.reason, studiodAbsent(untold)]).toEqual(['host.studiod_unavailable', false])
    mkdirSync(paths.tokenPath)
    expect(studiodAbsent(await failure())).toBe(false)
    rmSync(paths.tokenPath, { recursive: true })
    writeFileSync(paths.tokenPath, 'secret')
    await expect.poll(() => sockets.size).toBe(0)
    const reason = new Error('late')
    const late = new AbortController()
    const waiting = failure(late.signal)
    await expect.poll(() => sockets.size).toBe(1)
    late.abort(reason)
    expect(await waiting).toBe(reason)
    await expect.poll(() => sockets.size).toBe(0)
    expect(await failure(late.signal)).toBe(reason)
    // Closed without a greeting: something is there
    const closed = failure()
    await expect.poll(() => sockets.size).toBe(1)
    for (const socket of sockets) socket.destroy()
    const error = await closed
    expect([error instanceof LinkError, studiodAbsent(error)]).toEqual([true, false])
  } finally {
    await new Promise(resolve => { silent.close(resolve) })
    rmSync(dir, { recursive: true, force: true })
  }
})
