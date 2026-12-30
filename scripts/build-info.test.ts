import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { APP_VERSION, BUILD_CHANNEL, HOSTED_TELEMETRY_ENDPOINT, TELEMETRY_ENDPOINT, UPDATE_ENGINE, UPDATE_FEED, UPDATE_HANDOFF } from '../runtime/build-info'
import { TelemetryVersion } from '../packages/protocol/src/telemetry'
import { telemetryOptedOut } from '../runtime/telemetry-opt-out'
import { buildDefines, hostedBuildDefines, packagingEnv, resolveBuildInfo, resolveTelemetryEndpoint } from './build-info.mjs'

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const packaged = (version: string) => packagingEnv({}, version)
const productVersion = JSON.parse(readFileSync(file('../apps/desktop/package.json'), 'utf8')).version

it('builds from source as dev with the product version', () => {
  expect(resolveBuildInfo({})).toEqual({ version: productVersion, channel: 'dev' })
  // A stable version in the repository does not turn a source build into a release.
  expect(resolveBuildInfo({}, '1.2.3')).toEqual({ version: '1.2.3', channel: 'dev' })
})

it('takes the channel of a packaged version from its semver prerelease', () => {
  for (const [version, channel] of [
    ['0.1.0-preview.3', 'preview'], ['0.1.0-preview-win.1', 'preview'], ['1.0.0-rc.1+build.5', 'preview'],
    ['1.0.0', 'release'], ['1.0.0+build-5', 'release'],
  ] as const) expect(resolveBuildInfo(packaged(version))).toEqual({ version, channel })
})

it('refuses a malformed packaged version instead of falling back', () => {
  for (const version of ['', 'v1.0.0', '1.0', 'latest']) expect(() => resolveBuildInfo(packaged(version))).toThrow('semantic version')
})

it.each(['VIS_BUILD_VERSION', 'Vis_Build_Version', 'vis_build_version'])('keeps a source build on dev when the shell exports %s', name => {
  // A real process, because only there does Windows match names without case.
  const script = `import { resolveBuildInfo } from ${JSON.stringify(pathToFileURL(file('build-info.mjs')).href)}; console.log(JSON.stringify(resolveBuildInfo()))`
  const env = { ...packagingEnv(process.env, undefined), [name]: '9.9.9', VIS_BUILD_CHANNEL: 'release' }
  expect(JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' }))).toEqual({ version: productVersion, channel: 'dev' })
})

it('drops every spelling of an inherited build variable when packaging', () => {
  const shell = { PATH: '/bin', VIS_BUILD_VERSION: '9.9.9', Vis_Build_Version: '8.8.8', vis_build_channel: 'release', Vis_Package_Build: '1' }
  expect(packagingEnv(shell, undefined)).toEqual({ PATH: '/bin' })
  expect(resolveBuildInfo(packagingEnv(shell, undefined))).toEqual({ version: productVersion, channel: 'dev' })
  expect(packagingEnv(shell, '0.1.0-preview.3')).toEqual({ PATH: '/bin', VIS_PACKAGE_BUILD: '1', VIS_BUILD_VERSION: '0.1.0-preview.3' })
  expect(shell.VIS_BUILD_VERSION).toBe('9.9.9')
})

it('compiles the exact channel of a packaged version', () => {
  expect(buildDefines(packaged('0.1.0-preview.3'))).toEqual({ __VIS_APP_VERSION__: '"0.1.0-preview.3"', __VIS_BUILD_CHANNEL__: '"preview"', __VIS_TELEMETRY_ENDPOINT__: '""' })
  expect(buildDefines(packaged('0.1.0'))).toEqual({ __VIS_APP_VERSION__: '"0.1.0"', __VIS_BUILD_CHANNEL__: '"release"', __VIS_TELEMETRY_ENDPOINT__: '""' })
  expect(() => resolveBuildInfo({ VIS_PACKAGE_BUILD: '1' })).toThrow('semantic version')
})

it('compiles the values into a bundle and falls back without them', async () => {
  expect({ APP_VERSION, BUILD_CHANNEL, TELEMETRY_ENDPOINT, HOSTED_TELEMETRY_ENDPOINT, UPDATE_ENGINE, UPDATE_FEED, UPDATE_HANDOFF }).toEqual({ APP_VERSION: '0.0.0', BUILD_CHANNEL: 'dev', TELEMETRY_ENDPOINT: '', HOSTED_TELEMETRY_ENDPOINT: '', UPDATE_ENGINE: 'off', UPDATE_FEED: 'https://everythingviscreative.com/update-manifest.json', UPDATE_HANDOFF: { 'darwin-arm64': false, 'win32-x64': false } })
  const { build } = createRequire(file('../services/studiod/package.json'))('esbuild')
  const result = await build({ entryPoints: [file('../runtime/build-info.ts')], bundle: true, write: false, format: 'esm', define: buildDefines(packagingEnv({ VIS_TELEMETRY_ENDPOINT: 'https://telemetry.example/v1/app-events' }, '2.0.0-preview.1')) })
  const bundled = await import(`data:text/javascript,${encodeURIComponent(result.outputFiles[0].text)}`)
  expect({ ...bundled }).toEqual({ APP_VERSION: '2.0.0-preview.1', BUILD_CHANNEL: 'preview', TELEMETRY_ENDPOINT: 'https://telemetry.example/v1/app-events', HOSTED_TELEMETRY_ENDPOINT: '', UPDATE_ENGINE: 'bridge', UPDATE_FEED: 'https://everythingviscreative.com/update-manifest.json', UPDATE_HANDOFF: { 'darwin-arm64': false, 'win32-x64': false } })
})

it('gives only a packaged version a telemetry endpoint, and only a plain https one (RFC 0063)', () => {
  const endpoint = 'https://telemetry.example/v1/app-events'
  // A source build, CI, a test run and a package without a version, all with the variable exported
  for (const env of [{ VIS_TELEMETRY_ENDPOINT: endpoint }, { CI: 'true', VIS_TELEMETRY_ENDPOINT: endpoint, VIS_BUILD_VERSION: '1.0.0' }, packagingEnv({ VIS_TELEMETRY_ENDPOINT: endpoint }, undefined)]) {
    expect(resolveTelemetryEndpoint(env)).toBe('')
    expect(buildDefines(env).__VIS_TELEMETRY_ENDPOINT__).toBe('""')
  }
  // A fork that packages its own version has no address to give
  expect(resolveTelemetryEndpoint(packaged('1.0.0'))).toBe('')
  expect(packagingEnv({ vis_telemetry_endpoint: endpoint }, '1.0.0')).toEqual({ VIS_PACKAGE_BUILD: '1', VIS_BUILD_VERSION: '1.0.0' })
  expect(resolveTelemetryEndpoint(packagingEnv({ VIS_TELEMETRY_ENDPOINT: endpoint }, '1.0.0'))).toBe(endpoint)
  for (const bad of ['http://telemetry.example/', 'https://me@telemetry.example/', 'https://telemetry.example/?key=1', 'telemetry.example']) {
    expect(() => resolveTelemetryEndpoint(packagingEnv({ VIS_TELEMETRY_ENDPOINT: bad }, '1.0.0'))).toThrow('https URL')
  }
})

it('reads the endpoint nowhere but in the packaging scripts', () => {
  const sources = execFileSync('git', ['grep', '-l', '--untracked', 'VIS_TELEMETRY_ENDPOINT', '--', ':/*.ts', ':/*.tsx', ':/*.mjs', ':/*.yml'], { cwd: file('..'), encoding: 'utf8' }).trim().split('\n')
  expect(sources.filter(path => !path.endsWith('.test.ts')).sort()).toEqual(['runtime/build-info.ts', 'scripts/build-info.mjs'])
  // The runtime file names only the compiled-in constant
  expect(readFileSync(file('../runtime/build-info.ts'), 'utf8')).not.toContain('process.env')
})

it('reads any answer but an explicit no as an opt-out', () => {
  for (const name of ['VIS_TELEMETRY_DISABLED', 'DO_NOT_TRACK']) {
    for (const value of ['1', 'true', 'yes', ' 1 ']) expect(telemetryOptedOut({ [name]: value })).toBe(true)
    for (const value of ['', '0', 'false', undefined]) expect(telemetryOptedOut({ [name]: value })).toBe(false)
  }
})

it('refuses to package an endpoint with a version telemetry would never accept', () => {
  const VIS_TELEMETRY_ENDPOINT = 'https://telemetry.example/v1/app-events'
  for (const version of ['1.0.0', '0.1.0-preview.3', '0.1.0-preview-win.1', '1.0.0-rc.1', '1.0.0-nightly.1', '1.0.0-preview.1.2', '1.0.0+build.5', '10000.0.0']) {
    const package_ = () => resolveTelemetryEndpoint(packagingEnv({ VIS_TELEMETRY_ENDPOINT }, version))
    if (TelemetryVersion.safeParse(version).success) expect(package_()).toBe(VIS_TELEMETRY_ENDPOINT)
    else expect(package_).toThrow('needs a version such as')
    // Without an endpoint any semantic version still packages
    expect(resolveTelemetryEndpoint(packaged(version))).toBe('')
  }
})

it('turns usage data on in the hosted canvas only for a versioned release that asks for it (RFC 0063 Phase 1b)', () => {
  const release = { VIS_PACKAGE_BUILD: '1', VIS_BUILD_VERSION: '0.3.0-preview.3', VIS_HOSTED_TELEMETRY: '1' }
  const off = { __VIS_APP_VERSION__: JSON.stringify(productVersion), __VIS_BUILD_CHANNEL__: '"dev"', __VIS_HOSTED_TELEMETRY_ENDPOINT__: '""' }
  expect(hostedBuildDefines(release)).toEqual({ __VIS_APP_VERSION__: '"0.3.0-preview.3"', __VIS_BUILD_CHANNEL__: '"preview"', __VIS_HOSTED_TELEMETRY_ENDPOINT__: '"/v1/app-events"' })
  // From source, whatever a shell exports
  for (const env of [{}, { ...release, VIS_PACKAGE_BUILD: '' }, { VIS_HOSTED_TELEMETRY: '1' }, { VIS_TELEMETRY_ENDPOINT: 'https://telemetry.example/' }]) expect(hostedBuildDefines(env)).toEqual(off)
  for (const VIS_HOSTED_TELEMETRY of ['', '0', 'true']) expect(hostedBuildDefines({ ...release, VIS_HOSTED_TELEMETRY }).__VIS_HOSTED_TELEMETRY_ENDPOINT__).toBe('""')
  // The server would refuse everything such a build sends
  for (const VIS_BUILD_VERSION of ['1.0.0-nightly.1', '1.0.0+build.5']) {
    expect(() => hostedBuildDefines({ ...release, VIS_BUILD_VERSION })).toThrow('needs a version such as')
    expect(hostedBuildDefines({ ...release, VIS_BUILD_VERSION, VIS_HOSTED_TELEMETRY: '' }).__VIS_HOSTED_TELEMETRY_ENDPOINT__).toBe('""')
  }
  // The desktop app never has the hosted page's address, and the other way round
  expect(packagingEnv({ VIS_HOSTED_TELEMETRY: '1' }, '1.0.0')).toEqual({ VIS_PACKAGE_BUILD: '1', VIS_BUILD_VERSION: '1.0.0' })
  expect(buildDefines(release)).not.toHaveProperty('__VIS_HOSTED_TELEMETRY_ENDPOINT__')
})
