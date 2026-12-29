import { expect, it, vi } from 'vitest'
import { adoptSecondInstance, launcherDeclaration, secondInstanceData } from './launcher'

const release = { platform: 'darwin', appVersion: '0.2.0', buildChannel: 'release', endpoint: 'https://telemetry.example/v1/app-events', env: {} } as const
const allowed = { surface: 'desktop_mac', appVersion: '0.2.0', telemetry: 'allowed' } as const

it('speaks for the daemon only from a build that can send itself (RFC 0063)', () => {
  expect(launcherDeclaration(release)).toEqual(allowed)
  expect(launcherDeclaration({ ...release, platform: 'win32', buildChannel: 'preview' })).toEqual({ ...allowed, surface: 'desktop_win' })
  expect(launcherDeclaration({ ...release, platform: 'win32', buildChannel: 'preview', appVersion: '0.1.0-preview-win.1' })?.appVersion).toBe('0.1.0-preview-win.1')
  for (const change of [{ buildChannel: 'dev' }, { endpoint: '' }, { platform: 'linux' as const }, { appVersion: '0.1.0-nightly.1' }]) expect(launcherDeclaration({ ...release, ...change })).toBeUndefined()
})

it('always says an opt-out, whatever the build', () => {
  for (const env of [{ DO_NOT_TRACK: '1' }, { VIS_TELEMETRY_DISABLED: '1' }]) {
    for (const change of [{}, { buildChannel: 'dev' }, { endpoint: '' }]) expect(launcherDeclaration({ ...release, ...change, env })?.telemetry).toBe('opted_out')
  }
})

it('takes over the opt-out of a second start, and anything that is not a plain yes', async () => {
  for (const data of [secondInstanceData(launcherDeclaration({ ...release, env: { DO_NOT_TRACK: '1' } })), secondInstanceData(launcherDeclaration({ ...release, buildChannel: 'dev' })), undefined, null, {}, 'allowed', { telemetry: true }]) {
    const client = { ...allowed, telemetry: 'allowed' as 'allowed' | 'opted_out' }
    // The same object the page's connections are opened with
    const connection = { client }
    const declare = vi.fn(async () => { expect(connection.client.telemetry).toBe('opted_out') })
    adoptSecondInstance(client, data, declare)
    adoptSecondInstance(client, data, declare)
    expect([declare.mock.calls.length, connection.client.telemetry]).toEqual([1, 'opted_out'])
  }
})

it('changes nothing after an ordinary second start, and survives a daemon that is not there', async () => {
  const client = { ...allowed, telemetry: 'allowed' as 'allowed' | 'opted_out' }
  const declare = vi.fn(async () => { throw new Error('not running') })
  adoptSecondInstance(client, secondInstanceData(launcherDeclaration(release)), declare)
  expect([declare.mock.calls.length, client.telemetry]).toEqual([0, 'allowed'])
  adoptSecondInstance(client, { telemetry: 'opted_out' }, declare)
  await Promise.resolve()
  expect(client.telemetry).toBe('opted_out')
  adoptSecondInstance(undefined, { telemetry: 'opted_out' }, declare)
  expect(declare).toHaveBeenCalledTimes(1)
})
