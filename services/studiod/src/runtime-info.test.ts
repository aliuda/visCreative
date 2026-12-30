import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '@vis/protocol'
import { createMemorySecretStore } from './secret-store'
import { openStudiodLink } from '../../../apps/web/src/host/studiod-link'
import { runtimeInfo, type RuntimeInfo } from './runtime-info'
import { startStudiod } from './studiod'

it('leaves out what is not known', () => {
  expect(runtimeInfo({ buildChannel: 'preview', platform: 'darwin', osVersionMajor: 15 })).toEqual({ buildChannel: 'preview', osPlatform: 'darwin', osVersionMajor: 15 })
  const unknown = runtimeInfo({ buildChannel: 'dev', platform: 'freebsd', osVersionMajor: undefined })
  expect(Object.keys(unknown)).toEqual(['buildChannel'])
})

async function hello(info?: RuntimeInfo) {
  const dataDir = mkdtempSync(join(tmpdir(), 'vis-runtime-info-'))
  const studiod = await startStudiod({ dataDir, studiodVersion: '1.2.3-preview.1', runtimes: {}, providers: [], defaults: {}, secretStore: createMemorySecretStore(), ...(info ? { runtimeInfo: info } : {}) })
  try {
    const link = await openStudiodLink({ socketPath: studiod.socketPath, tokenPath: studiod.tokenPath })
    link.close()
    return link.server
  } finally {
    await studiod.stop('user_quit')
    rmSync(dataDir, { recursive: true, force: true })
  }
}

it('adds build and system facts to the handshake and changes nothing else', async () => {
  const legacy = await hello()
  // upgrade is no build fact: every daemon that guards its shutdown says so (RFC 0065)
  expect(Object.keys(legacy).sort()).toEqual(['capabilities', 'protocolVersion', 'runtimeEpoch', 'studiodVersion', 'upgrade'])
  const info: RuntimeInfo = { buildChannel: 'preview', osPlatform: 'win32', osVersionMajor: 11 }
  const current = await hello(info)
  expect(current).toEqual({ ...legacy, ...info, runtimeEpoch: expect.any(String) })
  expect(current).toMatchObject({ protocolVersion: PROTOCOL_VERSION, studiodVersion: '1.2.3-preview.1' })
})
