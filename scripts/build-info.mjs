// Version and channel compiled into the daemon, the web UI and the desktop shell (RFC 0063).
// Every build is a dev build of the version in apps/desktop/package.json, the one product version in the repository, unless
// apps/desktop/package.mjs packages an explicit version. Only packagingEnv sets these two, for the builds that run starts:
//   VIS_PACKAGE_BUILD  '1' marks a packaging run. Without it VIS_BUILD_VERSION is ignored, so one exported in a shell or CI
//                      job cannot turn a source build into a preview or release.
//   VIS_BUILD_VERSION  The version being packaged; required with the flag
//   VIS_TELEMETRY_ENDPOINT  Optional https address for opt-in telemetry (RFC 0063). Read only here, while packaging an explicit
//                      version: source builds, CI, tests and forks compile in an empty string, and no running app reads it.
//   VIS_HOSTED_TELEMETRY  '1' turns usage data on in the hosted canvas (vite.browser-host.config.ts). The website's release sets it
//                      together with the two variables above; the address is fixed, because the page may only reach its own origin.
import { readFileSync } from 'node:fs'
import { desktopVersion } from '../apps/desktop/packaging-helpers.mjs'

const productVersion = () => JSON.parse(readFileSync(new URL('../apps/desktop/package.json', import.meta.url), 'utf8')).version

/** The channel follows from the version, so the two can never disagree: a semver prerelease is a preview. */
export function resolveBuildInfo(env = process.env, sourceVersion = productVersion()) {
  if (env.VIS_PACKAGE_BUILD !== '1') return { version: desktopVersion(sourceVersion), channel: 'dev' }
  const version = desktopVersion(env.VIS_BUILD_VERSION)
  return { version, channel: version.split('+', 1)[0].includes('-') ? 'preview' : 'release' }
}

/** The versions telemetry accepts (RFC 0063), the same pattern as TelemetryVersion in packages/protocol/src/telemetry.ts. */
const TELEMETRY_VERSION = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(-(preview|preview-win|alpha|beta|rc)\.[0-9]{1,4})?$/

// Such a build would never collect, and nobody would notice that the release reports nothing
function assertTelemetryVersion(env) {
  if (!TELEMETRY_VERSION.test(env.VIS_BUILD_VERSION ?? '')) throw new Error('A build with telemetry needs a version such as 1.2.3, 1.2.3-preview.4 or 1.2.3-preview-win.4')
}

/** The address is compiled in as it is, so it must be a plain https URL without a login, query or fragment. */
export function resolveTelemetryEndpoint(env = process.env) {
  const value = env.VIS_PACKAGE_BUILD === '1' ? env.VIS_TELEMETRY_ENDPOINT ?? '' : ''
  if (!value) return ''
  let url
  try { url = new URL(value) } catch { throw new Error('VIS_TELEMETRY_ENDPOINT must be an https URL') }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('VIS_TELEMETRY_ENDPOINT must be an https URL without credentials, a query or a fragment')
  assertTelemetryVersion(env)
  return url.href
}

const BUILD_VARIABLES = ['VIS_PACKAGE_BUILD', 'VIS_BUILD_VERSION', 'VIS_BUILD_CHANNEL', 'VIS_TELEMETRY_ENDPOINT', 'VIS_HOSTED_TELEMETRY']

/**
 * Environment for the builds inside a packaging run. Values left over in the caller's shell never count, in any spelling:
 * Windows names are case-insensitive, and a child given two spellings of one name sees only one of them.
 */
export function packagingEnv(env, version) {
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !BUILD_VARIABLES.includes(name.toUpperCase())))
  if (version === undefined) return rest
  // The one value a packaging run takes from its caller, and only in its exact spelling
  const endpoint = env.VIS_TELEMETRY_ENDPOINT
  return { ...rest, VIS_PACKAGE_BUILD: '1', VIS_BUILD_VERSION: version, ...(endpoint ? { VIS_TELEMETRY_ENDPOINT: endpoint } : {}) }
}

/** `define` entries for esbuild and Vite; runtime/build-info.ts reads them. */
export function buildDefines(env = process.env) {
  const { version, channel } = resolveBuildInfo(env)
  return { __VIS_APP_VERSION__: JSON.stringify(version), __VIS_BUILD_CHANNEL__: JSON.stringify(channel), __VIS_TELEMETRY_ENDPOINT__: JSON.stringify(resolveTelemetryEndpoint(env)) }
}

/**
 * `define` entries for the hosted canvas. A build that sets nothing is a dev build without telemetry, and still the same for
 * the same source; the website's release passes its version, and says separately that usage data is on.
 */
export function hostedBuildDefines(env = process.env) {
  const { version, channel } = resolveBuildInfo(env)
  const telemetry = env.VIS_PACKAGE_BUILD === '1' && env.VIS_HOSTED_TELEMETRY === '1'
  if (telemetry) assertTelemetryVersion(env)
  return { __VIS_APP_VERSION__: JSON.stringify(version), __VIS_BUILD_CHANNEL__: JSON.stringify(channel), __VIS_HOSTED_TELEMETRY_ENDPOINT__: JSON.stringify(telemetry ? '/v1/app-events' : '') }
}
