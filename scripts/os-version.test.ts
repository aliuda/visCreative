import { expect, it } from 'vitest'
import { osVersionMajor, systemVersion } from '../runtime/os-version'

it.each([
  ['darwin', '15.6.1', 15], ['darwin', '26.0', 26], ['darwin', '14', 14], ['darwin', '10.15.7', 10],
  ['win32', '10.0.19045', 10], ['win32', '10.0.21999', 10], ['win32', '10.0.22000', 11], ['win32', '10.0.26100.4349', 11],
] as const)('normalizes %s %s to %i', (platform, version, major) => {
  expect(osVersionMajor(platform, version)).toBe(major)
})

it.each([
  // 10.16 is what macOS 11 and later tell programs built against an older SDK
  ['darwin', '10.16'], ['darwin', ''], ['darwin', undefined], ['darwin', 'unknown'],
  // 10.0 without a build number could be Windows 10 or 11; 6.x is no longer supported
  ['win32', '10.0'], ['win32', '6.3.9600'], ['win32', undefined],
  // Linux offers a kernel version, not a system version
  ['linux', '6.8.0-155-generic'], ['freebsd', '14.1'],
] as const)('reports %s %s as unknown', (platform, version) => {
  expect(osVersionMajor(platform, version)).toBeUndefined()
})

it('never reads the Darwin kernel release as a macOS version', () => {
  const darwinKernel = () => '25.0.0'
  expect(systemVersion('darwin', {}, darwinKernel)).toBeUndefined()
  expect(systemVersion('darwin', { VIS_OS_VERSION: '26.1' }, darwinKernel)).toBe('26.1')
  expect(systemVersion('linux', {}, () => '6.8.0')).toBeUndefined()
})

it('falls back to the kernel release on Windows, which has the real build number', () => {
  expect(osVersionMajor('win32', systemVersion('win32', {}, () => '10.0.22631'))).toBe(11)
  expect(systemVersion('win32', { VIS_OS_VERSION: ' ' }, () => '10.0.19045')).toBe('10.0.19045')
})
