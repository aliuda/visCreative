// What this bundle was built as (RFC 0063). The build scripts replace these identifiers (scripts/build-info.mjs); code that
// runs unbundled, such as unit tests, has none of them and reports an unversioned dev build.
declare const __VIS_APP_VERSION__: string
declare const __VIS_BUILD_CHANNEL__: 'dev' | 'preview' | 'release'
declare const __VIS_TELEMETRY_ENDPOINT__: string
declare const __VIS_HOSTED_TELEMETRY_ENDPOINT__: string

export const APP_VERSION: string = typeof __VIS_APP_VERSION__ === 'undefined' ? '0.0.0' : __VIS_APP_VERSION__
export const BUILD_CHANNEL: 'dev' | 'preview' | 'release' = typeof __VIS_BUILD_CHANNEL__ === 'undefined' ? 'dev' : __VIS_BUILD_CHANNEL__
/** RFC 0063: where opt-in telemetry goes. Only a packaging run that was given an address has one; everywhere else it is empty. */
export const TELEMETRY_ENDPOINT: string = typeof __VIS_TELEMETRY_ENDPOINT__ === 'undefined' ? '' : __VIS_TELEMETRY_ENDPOINT__
/** RFC 0063 Phase 1b: the same for the hosted canvas, which only ever talks to its own origin. */
export const HOSTED_TELEMETRY_ENDPOINT: string = typeof __VIS_HOSTED_TELEMETRY_ENDPOINT__ === 'undefined' ? '' : __VIS_HOSTED_TELEMETRY_ENDPOINT__
