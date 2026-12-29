import { expect, it, vi } from 'vitest'
import { callForService } from './expected-service'
import { carriesCredentials } from './ProxySettings'

const expected = { type: 'ark', baseUrl: 'https://ark.example.test' }
const failure = (reason: string) => Object.assign(new Error(reason), { code: 'invalid_params', data: { reason } })

it('asks a daemon that does not know the expected service again without it, and only then', async () => {
  const call = vi.fn().mockRejectedValueOnce(failure('runtime.invalid_params')).mockResolvedValueOnce('saved')
  expect(await callForService({ call }, 'providers.setKey', { providerId: 'a' }, expected)).toBe('saved')
  expect(call.mock.calls).toEqual([['providers.setKey', { providerId: 'a', expected }], ['providers.setKey', { providerId: 'a' }]])
  // A changed service must never be written without the check
  const refused = vi.fn().mockRejectedValue(failure('provider.changed'))
  await expect(callForService({ call: refused }, 'providers.setKey', { providerId: 'a' }, expected)).rejects.toThrow('provider.changed')
  expect(refused).toHaveBeenCalledTimes(1)
})

it.each([
  ['http://[::1]:1234', false], ['http://[2001:db8::1]:8080/', false], ['https://proxy.example.test:8443', false], ['http://proxy.example.test', false],
  ['http://someone:hunter2@[::1]:1234', true], ['http://someone@proxy.example.test', true], ['http://someone:123/4@proxy.example.test', true],
  // Not complete yet, so it may still become a login
  ['http://someone:hun', true], ['someone:hun', true], ['http://[::1', true],
])('%s carries credentials: %s', (address, carries) => { expect(carriesCredentials(address)).toBe(carries) })
