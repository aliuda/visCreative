// What this bundle was built as (RFC 0063). The build scripts replace these identifiers (scripts/build-info.mjs); code that
// runs unbundled, such as unit tests, has none of them and reports an unversioned dev build.
declare const __VIS_APP_VERSION__: string
declare const __VIS_BUILD_CHANNEL__: 'dev' | 'preview' | 'release'
declare const __VIS_TELEMETRY_ENDPOINT__: string
declare const __VIS_HOSTED_TELEMETRY_ENDPOINT__: string

export const APP_VERSION: string = typeof __VIS_APP_VERSION__ === 'undefined' ? '0.0.0' : __VIS_APP_VERSION__
export const BUILD_CHANNEL: 'dev' | 'preview' | 'release' = typeof __VIS_BUILD_CHANNEL__ === 'undefined' ? 'dev' : __VIS_BUILD_CHANNEL__
/**
 * RFC 0065: which updater this build has. It follows from the compiled-in channel, so no variable or setting can choose one, or
 * an address. Release builds get one when they have a feed of their own.
 */
export const UPDATE_ENGINE: 'bridge' | 'off' = BUILD_CHANNEL === 'preview' ? 'bridge' : 'off'
/**
 * RFC 0065, "Gates": where this build may quit and hand an install over. A platform stays off until its checks have passed on a
 * real packaged build: G4 and G5 on macOS, G3 and G4 on Windows. Until then the app says that there is a new version and links
 * to its release page. Turning one on is a change to this line, reviewed with that evidence.
 */
export const UPDATE_HANDOFF: Readonly<Record<'darwin-arm64' | 'win32-x64', boolean>> = { 'darwin-arm64': false, 'win32-x64': false }
export const UPDATE_FEED = 'https://everythingviscreative.com/update-manifest.json'
/** RFC 0063: where opt-in telemetry goes. Only a packaging run that was given an address has one; everywhere else it is empty. */
export const TELEMETRY_ENDPOINT: string = typeof __VIS_TELEMETRY_ENDPOINT__ === 'undefined' ? '' : __VIS_TELEMETRY_ENDPOINT__
/** RFC 0063 Phase 1b: the same for the hosted canvas, which only ever talks to its own origin. */
export const HOSTED_TELEMETRY_ENDPOINT: string = typeof __VIS_HOSTED_TELEMETRY_ENDPOINT__ === 'undefined' ? '' : __VIS_HOSTED_TELEMETRY_ENDPOINT__
