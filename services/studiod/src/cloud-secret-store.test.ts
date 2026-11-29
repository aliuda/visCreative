import { expect, it, vi } from 'vitest'
import { createKeychainSecretStore, createWindowsCredentialStore, type SecurityCommandRunner } from './secret-store'
import type { WindowsCommandRunner } from './windows-process'

it('stores cloud device credentials in a separate Keychain resource through stdin only', async () => {
  const run = vi.fn<SecurityCommandRunner>().mockResolvedValue({ stdout: '', exitCode: 0 })
  const store = createKeychainSecretStore({ platform: 'darwin', run, service: 'vis-creative.cloud.test' })
  await store.set('host-hash', 'test-device-credential')
  expect(run).toHaveBeenCalledExactlyOnceWith(['-i'], expect.stringContaining('vis-creative.cloud.test'))
  expect(run.mock.calls[0]![0].join(' ')).not.toContain('test-device-credential')
  expect(run.mock.calls[0]![1]).toContain('test-device-credential')
})
it('uses a distinct Windows credential resource and keeps secrets out of process arguments', async () => {
  const run = vi.fn<WindowsCommandRunner>().mockResolvedValue({ stdout: '', exitCode: 0 })
  const store = createWindowsCredentialStore({ platform: 'win32', run, resource: 'vis-creative.cloud.test' })
  await store.set('host-hash', 'test-device-credential')
  const [args, input] = run.mock.calls[0]!
  expect(args.join(' ')).not.toContain('test-device-credential')
  expect(input).toContain(Buffer.from('vis-creative.cloud.test').toString('base64'))
  expect(input).toContain(Buffer.from('test-device-credential').toString('base64'))
  expect(input).not.toContain('test-device-credential')
})
