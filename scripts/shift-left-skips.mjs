// The skips a local gate accepts: tests written for another operating system, and opt-in measurements. Each one is named, so
// a test that skips because Chrome, ffmpeg, a font or a native build is missing is never mistaken for one of them.
const HOSTS = { darwin: ['darwin'], win32: ['win32'], linux: ['linux'], posix: ['darwin', 'linux'], native: ['darwin', 'win32'], optIn: [] }
const CORE = 'packages/workbench/core/src'
const STUDIOD = 'services/studiod/src'

/**
 * Where tests run, their file, and the titles of the tests or of a group around them, as the source writes them. Without
 * titles the whole file runs only there. `native` needs an approval sandbox, which Linux does not have.
 */
export const HOST_TESTS = [
  // Their fake whisper is a script with a shebang
  ['posix', 'apps/web/e2e/timeline-shots.e2e.ts'],
  ['posix', 'apps/web/e2e/timeline-transcript.e2e.ts'],
  ['native', 'apps/web/e2e/agent-registry.e2e.ts', 'answers a native approval from the fixture adapter'],
  ['native', 'apps/web/e2e/session-panel.e2e.ts', 'RFC 0015: automatically approves native commands inside the workspace'],
  ['native', 'apps/web/e2e/web.e2e.ts', 'approvals: cards display separately, collapsed notices expand, and allow/deny resume the turn'],
  ['darwin', 'apps/web/src/client/composer-mention-render.test.ts', 'lets Cmd+Down move the caret to the end while the @ list is open'],
  ['posix', 'apps/cli/src/cloud-credentials.test.ts', 'uses 0600 files in a 0700 directory and refuses a file others can read'],
  ['win32', 'packages/assets/src/media.test.ts', 'Windows shim process trees'],
  ['optIn', 'packages/assets/src/preview.performance.test.ts'],
  ['posix', 'packages/assets/src/relink-files.test.ts', 'prefers stream tag over tmcd track over container tag'],
  ['posix', 'packages/assets/src/temp-dir.test.ts', 'falls back to /tmp instead of recreating a deleted TMPDIR', 'does not retry /tmp when TMPDIR is already /tmp'],
  ['optIn', 'packages/assets/src/timeline-render.test.ts', 'measures a 30-clip 1080p30 encode without a timing assertion',
    'measures 100 distinct images on two overlay tracks over one minute at 1080p30', 'measures a full-minute 1080p30 main picture and overlay video'],
  ['posix', 'packages/assets/src/transcribe.test.ts', 'local whisper CLI'],
  ['posix', 'packages/generation/src/providers/baku/baku.test.ts', 'isolated Baku sessions'],
  ['native', 'packages/hosting/src/interchange-target.test.ts', 'compares case-insensitively where the file system folds case'],
  ['linux', 'packages/hosting/src/interchange-target.test.ts', 'keeps case where the file system does not fold it'],
  ['darwin', 'packages/workbench/agy/src/adapter.test.ts', 'refuses to start agy on macOS without Seatbelt, for turns and discovery',
    'hands a Keychain sign-in over in its own runtime directory with the RFC 0041 locks, and launches as before afterwards', 'hands over to a wrapper script as well, and reports a missing sign-in as one'],
  ['darwin', 'packages/workbench/agy/src/keychain.test.ts', 'names a case alias by its stored spelling, the path the launch then starts', 'verifies the real signature with codesign',
    'refuses another Google-signed binary that is not the agy CLI', 'accepts the official agy CLI'],
  ['posix', 'packages/workbench/agy/src/keychain.test.ts', 'runs codesign off the event loop, once for concurrent checks, and remembers only verdicts',
    'fails closed when codesign times out or cannot start, and checks again next time'],
  ['win32', `${CORE}/acp/runtime.test.ts`, 'matches credential variables case-insensitively on Windows'],
  ['win32', `${CORE}/auto-approval.test.ts`, 'Windows: 8.3 directory aliases still resolve real paths and junction boundaries', 'Windows: case, long-path prefixes, and mixed separators do not change boundaries'],
  ['darwin', `${CORE}/full-reach.test.ts`, 'full reach under Seatbelt'],
  ['darwin', `${CORE}/kill-tree.test.ts`, 'ordinary process lifetime'],
  ['win32', `${CORE}/resolve-executable.test.ts`, 'Windows executable resolution'],
  ['posix', `${CORE}/resolve-executable.test.ts`, 'POSIX: leaves executable and PATH lookup unchanged'],
  ['darwin', `${CORE}/sandbox.test.ts`, 'names paths by their stored spelling, not a case alias Seatbelt would miss', 'macOS sandbox enforcement',
    'macOS: Claude runtime writes succeed while secrets and other homes remain denied', 'macOS allows owned runtime writes while denying real configuration, application secrets and other data writes',
    'refuses Keychain clients under any writable root reached through an APFS alias or another Agent home', 'refuses clients under effective runtime homes, reserved roots and workspaces other sandboxes were given',
    'Seatbelt lets only the listed executable start the Keychain tool and keeps its configuration locked', 'Seatbelt keeps a launch without the Keychain locks, and what it starts, out of the Keychain runtime directory',
    'Seatbelt denies changing managed settings and their directory while allowing sibling writes', 'under Seatbelt'],
  ['win32', 'packages/workbench/deepseek/src/resolve-dsh.test.ts', 'Windows: resolves PATH .cmd shims and the LOCALAPPDATA npm cache without executing them'],
  ['posix', 'packages/workbench/deepseek/src/resolve-dsh.test.ts', 'POSIX: ignores PATH entries without executable mode bits', 'POSIX: ignores cached bins without executable mode bits'],
  // The gates clear VIS_DSH_PATH, so the installed program is never started
  ['optIn', 'packages/workbench/deepseek/src/sandbox.test.ts'],
  ['posix', 'scripts/desktop-packaging.test.ts', 'runs vis through absolute and relative symlinks without losing the app directory or arguments'],
  ['darwin', `${STUDIOD}/acp-probes.test.ts`],
  ['darwin', `${STUDIOD}/hand-over-process.test.ts`],
  ['darwin', `${STUDIOD}/ordinary-process.test.ts`],
  ['darwin', `${STUDIOD}/agy.test.ts`, 'runs model discovery under Seatbelt in the studiod layout and keeps later turns on the Keychain path',
    'names the installed agy to every launch with full reach, found again each time'],
  ['win32', `${STUDIOD}/asset-paths.test.ts`, 'matches roots regardless of letter case and refuses another drive on Windows'],
  ['posix', `${STUDIOD}/desktop-runtime.test.ts`, 'reads PATH from a real login shell'],
  ['posix', `${STUDIOD}/hosting-config.test.ts`, 'POSIX: hosting files are private on creation and replacement'],
  ['darwin', `${STUDIOD}/keep-awake.test.ts`, 'the real macOS helper runs until it is released'],
  ['posix', `${STUDIOD}/media-import-errors.test.ts`, 'reports a real mode-000 file as a permission error'],
  ['posix', `${STUDIOD}/media-search.test.ts`, 'rebuilds an index that something else deleted while it was open'],
  ['win32', `${STUDIOD}/outbound-http.test.ts`, 'keeps one login for a Windows data directory however its path is spelled'],
  ['linux', `${STUDIOD}/outbound-http.test.ts`, 'keeps POSIX data directories that differ only in case apart'],
  ['posix', `${STUDIOD}/provider-config.test.ts`, 'POSIX: configuration file mode bits restrict access to the current user'],
  ['posix', `${STUDIOD}/skills.test.ts`, 'POSIX: preserves executable bits'],
  ['posix', `${STUDIOD}/source-relink.test.ts`, 'replaces a link whose target is gone'],
  ['darwin', `${STUDIOD}/space-host.test.ts`, 'reserves project directories and workspaces so the Keychain exception never admits an executable there'],
  ['optIn', `${STUDIOD}/timeline-export.test.ts`, 'measures two ten-second 1080p clips plus music with the detected real encoder'],
  ['posix', `${STUDIOD}/transcribe.test.ts`, 'prefers the local CLI in auto and times out cleanly'],
  ['posix', `${STUDIOD}/windows-runtime.test.ts`, 'binds both sockets for a long data directory'],
  ['win32', `${STUDIOD}/windows-runtime.test.ts`, 'Windows: busy named pipes report an existing studiod and release the single-instance lock after failure',
    'Windows: case variants, directory junctions and nonexistent child directories use the same canonical address', 'Windows: vis.cmd uses absolute Node / JS paths; PATH has one canonical key with the entry point first',
    'Windows: inside the desktop app vis.cmd runs Electron as Node, scoped by setlocal (RFC 0046)', 'Windows: reads, writes, overwrites and deletes the test-only PasswordVault entry, with cleanup in finally',
    'Windows: abort waits for a running PowerShell child to exit'],
  ['posix', `${STUDIOD}/workspaces.test.ts`, 'POSIX: rejects project roots and existing workspaces with non-writable mode bits'],
  ['posix', `${STUDIOD}/zip.test.ts`, 'POSIX: archive import preserves executable bits'],
]

/** Whether no test of the file can run on this system. */
export const runsElsewhere = (file, host = process.platform) => HOST_TESTS.some(([where, path, ...titles]) => path === file && !titles.length && !HOSTS[where].includes(host))

/** Whether a skipped test from a Vitest JSON report is one of the named exceptions on this system. */
export const isHostSkip = (file, test, host = process.platform) => runsElsewhere(file, host) || HOST_TESTS.some(([where, path, ...titles]) =>
  path === file && !HOSTS[where].includes(host) && titles.some(title => title === test.title || test.ancestorTitles?.includes(title)))
