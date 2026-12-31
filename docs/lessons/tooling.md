# Tooling lessons

## A session can be renamed before its first work card arrives

The [gateway test](../../services/studiod/src/gateway.test.ts) saw the new title at revision 1, and a final activity card missed the test deadline on slow scans. After a scan takes at least 50 ms, the [gateway](../../services/studiod/src/gateway.ts) waits four times its duration before the next regular scan. That pause can combine creation and rename in one refresh (as [RFC 0003](../rfc/0003-core-contracts.md) allows) or delay delivery beyond the one-second activity limit.

When testing a revision change, wait for the original card before sending the rename. To test throttling, advance the daemon clock separately from socket polling, let a scan see the last update inside the window, and check delivery on the subscribed connection.

## A public author override can flag existing README links

During [plugin development](../rfc/0067-custom-plugins.md), the staged privacy check flagged unchanged public links in both READMEs. A per-command `git -c user.name=…` override also changes the personal terms the hook sees. Set the author and committer through Git’s per-commit identity environment variables instead. Keep the hook enabled and check both identities in the resulting commit.

## A random event ID can resemble part of a project ID

The [hosted telemetry test](../../apps/web/e2e/browser-host-telemetry.e2e.ts) flagged a project ID leak when a random event UUID contained `cccc`. Use a [project ID](../../apps/web/e2e/hosted-site.ts) with a character outside the hexadecimal alphabet so the test can still catch four-character fragments anywhere in the payload.

## A pending scan can still be checking the source files

The [relink gateway test](../../services/studiod/src/source-relink-gateway.test.ts) sometimes read an undefined abort signal. With `waitMs: 0`, the [pending reply](../../services/studiod/src/owned-flights.ts) can arrive before [the scan](../../services/studiod/src/source-relink.ts) reaches the file reader. Wait for the reader’s signal to report `aborted === false` before closing the connection, then check that it becomes true.

## Chromium can request a dictionary before a window opens

Disabling spell checking on a window still lets Chromium request a dictionary for the session’s locale. Clear the session’s languages immediately outside macOS. The request bypasses `webRequest`, so the [desktop smoke test](../../apps/desktop/e2e/smoke.e2e.ts) starts with a fresh German profile and checks HTTPS connections at a loopback proxy.

## A refused or repeated RPC can flush earlier work cards

The [scene permission tests](../../services/studiod/src/gateway.test.ts) saw the project event sequence advance by one on Windows even though the canvas stayed unchanged. The [gateway](../../services/studiod/src/gateway.ts) can defer a slow work card refresh until another request finishes, including a refusal. Take the baseline cursor from a fresh `events.subscribe` snapshot, which settles pending cards first. Keep the exact sequence and canvas comparisons after the refusal.

The [session title test](../../services/studiod/src/gateway.test.ts) saw the sequence advance by two during a replay. The refresh published both the new session's first card and the renamed session's updated card. Take a fresh cursor after each successful rename, including a manual one, before checking that the next request emits nothing.

## Private evaluation bundles can outlive a run

A killed evaluation can leave a daemon containing local fixture paths in the distribution directory. The [evaluation build](../../apps/web/agent-eval/alignment-build.mjs) needs the daemon’s runtime assets beside it. Share [the bundle settings](../../services/studiod/build-options.mjs) for version and channel metadata and [exclude evaluation bundles during staging](../../apps/desktop/stage.mjs) even when cleanup never ran.

Desktop tests resolve [the packaging helper declarations](../../apps/desktop/packaging-helpers.d.mts) before the JavaScript implementation. Keep both exports in sync to avoid a missing-export error during typechecking even when the bundle builds.

## A committed tag edit can still be pending in the preview

In the [preview tags test](../../apps/web/e2e/canvas-preview-tags.e2e.ts), clearing the last tag sometimes left it in storage. The admin connection saw the first write before the preview received its reply. The [metadata form](../../packages/library/ui/src/media/AssetMetadataForm.tsx) accepts edits while saving, but disables submission. After filling the next draft, wait for **Save changes** to become enabled before pressing Enter.

## Memory browser tests need both a rendered result and their own fixtures

On Ubuntu CI, a linked card received focus before React committed its highlight. Both conflict cards also still matched the Reject locator after the database had applied the winning proposal. Early assertions left the link in the project and interrupted the proposal edit, so later revert and export cases failed on data they inherited. See the [memory browser tests](../../apps/web/e2e/project-memory.e2e.ts), [link and revert cases](../../apps/web/e2e/project-memory-phase2.e2e.ts), and [public CI run](https://github.com/aliuda/visCreative/actions/runs/47599820753).

Poll focus and the temporary highlight in one browser read. Wait for a conflict group to detach before using the remaining proposal, and identify it by its distinct reason. Seed export and run-revert fixtures in the cases that use them. Revert should remove the run-created edge and preserve a separate author-created edge.

## Pagination fixtures need explicit timestamps

Working Habits pagination tests expected the last inserted row on page two, but fast runners inserted several rows in the same millisecond. The database orders tied rows by UUID, so the page boundary could fall before a different row. See the [Working Habits tests](../../services/studiod/src/working-habits.test.ts) and [public CI run](https://github.com/aliuda/visCreative/actions/runs/47595701473).

Inject a strictly increasing clock when a test expects insertion order. To check the cursor across a timestamp tie, freeze the clock and assert both pages against the sorted IDs.

## A stalled DPAPI helper needs its own deadline

The Windows Server 2022 CI DPAPI round-trip reached Vitest's timeout even with a 90-second budget. The test's deadline left the child running and gave no indication where it stalled. The old script invoked `Add-Type`, which triggered PowerShell module preparation in a local probe. The runner log did not identify the stalled phase. See the [cloud credential tests](../../apps/cli/src/cloud-credentials.test.ts) and [public CI run](https://github.com/aliuda/visCreative/actions/runs/47286561595).

Load the framework assembly by its full name, close stdin after writing the three input lines, and bound each child process. Report only fixed phase names from stderr. Give an explicit DPAPI decryption rejection its own exit code. A startup failure, output overflow or timeout can occur with a valid saved credential, so surface it as a helper failure. Test the wrong-entropy rejection with real DPAPI.

## Chromium page waits have a separate CI budget

The scene card render test timed out at three seconds on macOS CI. Playwright's page timeout expired before Vitest's longer CI test timeout while Chromium competed with other tests. See the [scene links render test](../../apps/web/src/client/scene-links-render.test.ts) and [public CI run](https://github.com/aliuda/visCreative/actions/runs/47286561595).

Give Playwright a 15-second CI page wait inside Vitest's 20-second budget. Keep the same locator and visibility check.

## Raw Node requires extensions throughout a TypeScript import chain

- **Symptom:** the CI runner tools check fails with `ERR_MODULE_NOT_FOUND` for `runtime/studiod-env`, even though its entry import names `platform.ts`.
- **Cause:** Node 24 strips TypeScript types and resolves relative ESM imports as written. Vitest and TypeScript's bundler resolution can resolve extensionless imports that raw Node cannot.
- **Instead:** use explicit `.ts` extensions on relative TypeScript imports reached by raw Node. Keep `allowImportingTsExtensions` enabled in the shared `noEmit` config so TypeScript can check the same files, and run the CI entry import directly with Node.
- **Found in:** [Runner tools check](../../.github/workflows/ci.yml), [public CI run](https://github.com/aliuda/visCreative/actions/runs/47272594044).

## A review deep link leaves the comments panel over the canvas

- **Symptom:** the hosted-editor browser case times out clicking “Open shot previz” after the timeline download.
- **Cause:** the preceding deep link opens the comments panel over the right side of the canvas. Browser hit testing placed the panel over the previz button even when the case passed in isolation.
- **Instead:** verify the linked thread, then click “Close comments” before moving on to the canvas card actions.
- **Found in:** [Hosted-editor browser acceptance](../../apps/web/e2e/browser-host.e2e.ts), Windows full-suite verification.

## Scenario groups can depend on earlier browser cases

- **Symptom:** filtering to the projects and workspaces group fails on an empty starting canvas and missing workspace fixtures.
- **Cause:** the group inspects state created by earlier cases in the same browser session, outside its own describe block.
- **Instead:** run the entire file to verify this scenario. Keep the assertions about the original project's nodes and sessions when switching projects.
- **Found in:** [Web UI browser acceptance](../../apps/web/e2e/web.e2e.ts), Projects and workspaces.

## A Windows native dialog can open behind the browser

- **Symptom:** a background process blocks in a modal folder picker that the user cannot see. Repeated clicks start more pickers.
- **Cause:** a detached Windows process can be denied keyboard focus. On Windows 11, Win32 hit testing showed the WinForms picker without an explicit owner was covered, even with `-NonInteractive` removed. Showing the console adds another window and still provides no reliable foreground activation.
- **Instead:** keep the console hidden and give the dialog a visible HWND with a transparent topmost owner excluded from the taskbar. Hold the picker slot until the child closes. A separate watchdog runspace can monitor the parent while the STA thread is in native code. Signal that runspace before joining it on normal completion, since PowerShell otherwise waits for the watcher on exit.
- **Found in:** [RFC 0022](../rfc/0022-windows.md#6-文件系统交互), `services/studiod/src/windows-directory-picker.ts`.

## Node reads the environment proxy switch when the daemon starts

- **Symptom:** an HTTPS provider works in a proxy-aware client, while studiod loses the submission response.
- **Cause:** the proxy variables reach the Node 24 child, but its Fetch proxy support needs `NODE_USE_ENV_PROXY` enabled at startup. The Windows detached PowerShell launcher inherits the environment prepared by the desktop shell.
- **Instead:** validate the effective HTTP and HTTPS origins before spawning either Node or the Windows launcher. An unsupported proxy setting can fall back to direct routing when proxy activation is automatic. An explicit opt-in, including `--use-env-proxy` in `NODE_OPTIONS`, needs a sanitized startup error because Node may reject the value before JavaScript starts. Preserve the opt-out and `NO_PROXY`. Generate a fresh test CA and leaf key in the CONNECT fixture so private key blocks stay out of Git history.
- **Found in:** [RFC 0046 environment proxy](../rfc/0046-desktop-app.md#environment-proxy-at-launch) and `scripts/studiod-env.test.ts`.

## Linux CI media tools need a retained build and capability checks

- **Symptom:** Ubuntu CI fails before tests with a 404 downloading FFmpeg, then failure collection also exits with permission errors under `/tmp`.
- **Cause:** the rolling FFmpeg `latest` release stopped carrying the 9.0 filename when its release branches changed. Ubuntu 24.04's FFmpeg 6.1 cannot run timeline export's `-/filter_complex` option. Separately, `find /tmp -path ...` still descends into unrelated private directories.
- **Instead:** pin a month-end build from FFmpeg-Builds (retained for two years, unlike the 14-day daily builds) and its SHA-256, plan to refresh it before retention expires, and verify both extracted tools, the ASS/subtitles filters and a real file-based filter graph before publishing the bin directory to `GITHUB_PATH`. Scope artifact searches to expanded `/tmp/vis-*` roots and use NUL-delimited paths.
- **Found in:** [CI workflow](../../.github/workflows/ci.yml), [public CI run](https://github.com/aliuda/visCreative/actions/runs/46272806867), [upstream retention policy](https://github.com/FFmpeg-Builds/FFmpeg-Builds#release-retention-policy), 2026-11-29.

## Windows fixture shutdown must await the daemon's Agent cleanup

- **Symptom:** all session-panel browser cases pass, but teardown cannot remove an empty workspace directory held by an active fake Agent.
- **Cause:** `ChildProcess.kill('SIGINT')` force-terminates the daemon on Windows. Its shutdown handler never gets to dispose adapters and await Agent exits; waiting for the daemon alone does not establish that its children stopped.
- **Instead:** request `runtime.shutdown` through the fixture's existing open authenticated connection and await the daemon's exit before removing directories. Bound the RPC and exit waits separately, clear their timers and listeners, and tolerate expected disconnection errors. Its normal shutdown awaits adapter disposal and child exits. Keep browser closure inside cleanup protection and force-stop remaining owned processes in `finally` (the whole tree on Windows, escalating to `SIGKILL` when needed); another POSIX `SIGINT` cannot bypass a pending daemon shutdown. Await bounded process exits before directory removal and keep the existing cleanup assertions and retry budget.
- **Found in:** [session-panel browser acceptance](../../apps/web/e2e/session-panel.e2e.ts), Windows `EPERM` after 506 passing full-suite cases, 2026-11-29.

## Navigation can abandon observed WebSocket requests without a close event

- **Symptom:** the work-board cache-reuse case waits forever for one pending read after reload, although every read from the new document has completed.
- **Cause:** Playwright clears its old WebSocket registry on main-frame navigation, so an interrupted request can lose both its response and close events. A page-wide set of numeric RPC IDs retains that request and also conflates IDs reused by different sockets.
- **Instead:** track pending IDs in a separate set per socket and discard the old document's sets on main-frame navigation. Late replies and closes then affect only their own socket; keep the zero-pending and exact cache-reuse assertions.
- **Found in:** [work-board browser acceptance](../../apps/web/e2e/work-board.e2e.ts), reload during an in-flight `work.changes` read, 2026-11-29.

## Frame membership can make a layout transaction spend seconds on queries

- **Symptom:** organizing 1,000 nodes or replaying its history takes seconds, and the Windows CI test times out.
- **Cause:** each layout step prepares its own queries for rows, frame membership and complete event views. Frame creation also records every membership it changed, so those explicit membership steps can dominate undo and redo even after the layouts are batched.
- **Instead:** read and write each consecutive run of layouts together, then recompute membership from the final geometry and hydrate the changed views once. Keep frame creation, deletion and explicit membership steps ordered around each run because they capture or restore membership for history.
- **Found in:** [RFC 0052 organize](../rfc/0052-canvas-layout.md), `packages/canvas/core/src/organize.test.ts`.

## Batched history reads must include per-user field guards

- **Symptom:** a fast layout replay loses another user's changes or returns to one node query per layout when per-user history is enabled.
- **Cause:** a membership-only row projection lacks `kind`, `z`, metadata and frame values needed by RFC 0053's field guards. Reading those fields separately for every step defeats batching.
- **Instead:** batch-read full node rows for both history capture and conflict validation in chunks of at most 500 IDs, skip empty ID lists, and reuse the map for the guarded fields. Keep null-safe stack ownership, user-scoped redo clearing and operation attribution. Test a host-stamped organize batch at different sizes with bounded node reads, and verify that conflicting undo and redo leave nodes, history, operations and events unchanged.
- **Found in:** [RFC 0053 per-user history](../rfc/0053-collaboration-contract.md#2-per-user-undo-and-redo), `packages/canvas/core/src/organize.test.ts`.

## A new worktree does not contain ignored caption fonts

- **Symptom:** the browser suite passes while an entire caption file is skipped, and the unit skip count rises by seven compared with main.
- **Cause:** dependency installation and build do not fetch the ignored built-in font files. Missing fonts skip seven timeline-text browser cases, four font metadata checks and three real ASS caption checks.
- **Instead:** run `pnpm fonts:fetch` before the acceptance gates; it verifies the pinned binaries and licenses. Compare skip counts with the reference run and inspect the concrete skip guards before reporting completion.
- **Found in:** [RFC 0050 step d review](../rfc/0050-clip-transforms.md#step-d-review-corrections-2026-11-15), [font setup](../../resources/fonts/README.md).

## Asar file lists use the build host's separators

- **Symptom:** a post-pack guard finds runtime node_modules inside a macOS shell asar but would silently accept the same contents on Windows.
- **Cause:** `@electron/asar` constructs `listPackage` entries with `node:path.join`; Windows entries contain backslashes, so a literal `/node_modules` check never matches.
- **Instead:** normalize list separators before applying the shared shell-contents guard, and cover both Windows and POSIX entries. Keep runtime packages outside asar through the existing explicit extraResources mapping.
- **Found in:** [shared desktop builder configuration](../../apps/desktop/electron-builder.config.mjs), `apps/desktop/src/packaging.test.ts`.

## Strict Windows media tests still need the detached launcher's system tools

- **Symptom:** a packaged smoke with a system-only PATH times out before the first window, and teardown waits on a startup error dialog.
- **Cause:** `powershell.exe` lives in `System32/WindowsPowerShell/v1.0`, rather than directly in `System32`; restricting PATH to the latter prevents the shell from launching detached studiod. Separately, Node's default argument quoting escapes the quotes intended for `cmd /s /c`, so executing the runtime `vis.cmd` fails even though the shim is correct.
- **Instead:** include both Windows system directories while excluding user media tools, use `windowsVerbatimArguments` for explicitly constructed cmd command lines, and bound app closure before stopping only Playwright's owned child tree. Identify the daemon through the isolated named pipe's server PID, verify its executable, entry and creation identity, and wait for its actual exit before deleting data or repackaging.
- **Found in:** [RFC 0046 Windows packaging](../rfc/0046-desktop-app.md#as-built-windows-packaging-2026-11-13), `apps/desktop/e2e/packaged.e2e.ts`.

## Scene readiness polls must include WebGL initialization

- **Symptom:** the first Escape review case fails on Windows before sending any key, while later review cases pass.
- **Cause:** the fixture waits for Add view to become enabled, which requires a ready WebGL viewport and an asynchronous scene build. Vitest's default one-second poll expires during the first renderer initialization under CI load; Playwright's page timeout does not extend that poll.
- **Instead:** give only the mount readiness poll an explicit `10_000` ms budget, as with the previz persistence wait. Keep the enabled condition and all Escape assertions intact.
- **Found in:** [scene review browser fixture](../../apps/web/src/client/scene-proposal-review-render.test.ts), Windows CI, 2026-11-13.

## Separate notifications need separate delivery waits

- **Symptom:** silent work deletion reaches another project's inbox, but the immediately following slot-notification assertion fails on Windows.
- **Cause:** the gateway sends inbox and slot updates as two NDJSON messages. A named pipe can deliver them in separate data callbacks; observing the first message does not establish that the second has arrived. A request response on another connection provides no such ordering either.
- **Instead:** wait for both notification methods before asserting them. Preserve token invalidation, handshake refusal and cross-project delivery assertions; do not change gateway permissions or combine unrelated event contracts to accommodate transport chunking.
- **Found in:** [work deletion gateway regression](../../services/studiod/src/gateway.test.ts), Windows CI, 2026-11-13.

## Browser persistence polls have their own timeout

- **Symptom:** the previz image-picker import passes alone but its persisted underlay is still null when the full browser suite's poll expires under load.
- **Cause:** choosing a file starts asynchronous upload and persistence work. Vitest's `expect.poll` defaults to one second independently of Playwright's page timeout; concurrent browser jobs can consume that budget before the underlay is saved.
- **Instead:** poll the same persisted underlay with an explicit `10_000` ms timeout, matching nearby slow UI waits, and retain the exact not-null assertion. Do not replace the readiness condition with a sleep or extend unrelated assertions.
- **Found in:** [previz image import acceptance](../../apps/web/e2e/previz.e2e.ts), 2026-11-13; [Home overlay `openTitle`](../../apps/web/e2e/home-overlay.e2e.ts), 2026-12-22. There the header read "Choose project" when the poll expired: it renders before the socket opens and `space.list` returns, and with the browser's CPU throttled 16 times a cold load took 1.1–1.25 seconds from `domcontentloaded` to the project title, over one socket with no reconnect.

## Public snapshots cannot recover their archive source from ancestry

- **Symptom:** squashing a release drops the archive's agent co-author trailers, and the next release cannot determine which archive commits are new from `public/main`.
- **Cause:** public snapshots intentionally share no ancestry with archive commits. Recovering attribution by scanning the entire archive repeats old credits and risks exposing personal co-authors.
- **Instead:** keep the previous source in the archive's local `refs/vis/public-snapshot`, seed it explicitly for an existing publication, and advance it only after a successful push. Scan the exclusive-to-inclusive source range, write one generic credit per allowlisted agent email instead of copying trailer text (a copied name publishes the model and version), and privacy-check the completed message before printing credits. A dry run or `--since` override never changes the record.
- **Found in:** [RFC 0042 agent credit](../rfc/0042-open-source-practices.md#agent-credit-and-the-local-range-record-2026-11-13), `scripts/release-public.test.ts`.

## Media paths for the daemon do not reach Agent shell tools

- **Symptom:** packaged media jobs succeed but an Agent shell reports ffmpeg missing on a machine without a separate installation.
- **Cause:** studiod uses explicit media paths while Agent environments keep only their allowlisted login-shell PATH.
- **Instead:** derive the configured media directory once in studiod and pass it to the shared Agent PATH helper: vis first, user tools next, bundled fallback last without duplicates. Keep Electron flags outside the allowlist. Test a real sandboxed shell resolving both bundled tools and encoding a lavfi clip with adjacent dylibs, rather than only checking a policy string or daemon media jobs.
- **Found in:** [RFC 0046 Agent media PATH](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `agent-path.test.ts` and the packaged smoke.

## A smaller media package still needs an exact source offer

- **Symptom:** shipping exact source archives made the preview much larger; simply excluding them would remove the source-access information.
- **Cause:** build output and application runtime contents served different purposes but shared one directory copy.
- **Instead:** retain c2's archives for separate hosting, exclude only `source/` from app staging, and generate `SOURCE-OFFER.txt` from the same `BUILDINFO.json` component versions, licences and SHA-256 values. Keep licences and build metadata in the app, guard against source-directory reintroduction, and require the configured source URL plus exact recipes in d1's release workflow. Local previews may use the maintainer-approved on-request wording with a warning until that host is chosen.
- **Found in:** [RFC 0046 source-hosting decision](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `ffmpeg-source-offer.test.ts`.

## A failed capability probe is not a permanent capability result

- **Symptom:** installing ffmpeg or recovering from a busy encoder left local operations unavailable until studiod restarted.
- **Cause:** the shared encoder detector cached its rejected promise indefinitely.
- **Instead:** share concurrent probes and cache successful results, but evict the exact cached promise on rejection. Keep compatibility order in one exported constant, use it for trim/render/mock and their preflight, and reserve hardware-first selection for timeline export. Never mutate cached quality arguments to customize a renderer's CRF.
- **Found in:** [RFC 0046 packaging review](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `encoders.test.ts` and `lgpl-encoding.test.ts`.

## Package staging needs an explicit target and executable boundary

- **Symptom:** a linked `vis` launcher lost its app directory, a standalone pnpm binary was parsed as JavaScript, or a second architecture target reused the first target's native files.
- **Cause:** resolving only `$0`'s directory, treating every package manager as a Node script, and deriving output targets independently of staged native dependencies.
- **Instead:** resolve symlink chains before the launcher's relative paths; run JS entries through Node and other executable entries directly; record the staged target and reject conflicting builder arguments. Test the launcher through absolute and relative links and execute a real native binary in the package-manager dispatch regression.
- **Found in:** [RFC 0046 packaging review](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `scripts/desktop-packaging.test.ts`.

## Test cleanup must retain ownership checks through its fallback

- **Symptom:** multiple `lsof -t` lines produced NaN, or a shutdown failure skipped temporary-directory removal and left the daemon alive.
- **Cause:** assuming one open-file PID and putting cleanup only after successful RPC/wait operations.
- **Instead:** filter all candidate PIDs by the app executable and daemon entry, bound shutdown, and use `finally` for owned-process termination and cleanup. Revalidate the isolated lock before signalling to avoid PID reuse; retain data when stopping the process cannot be confirmed. Test failed and hung RPCs, SIGTERM escalation, and a process that cannot be stopped.
- **Found in:** [RFC 0046 packaging review](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `apps/desktop/src/process-helpers.test.ts`.

## Bundled-media acceptance must also disable login-shell PATH import

- **Symptom:** a packaged-media smoke test can still find Homebrew ffmpeg after its parent PATH was stripped, or unit fixtures ignore `VIS_FFMPEG_PATH` and run the system tool.
- **Cause:** the desktop app intentionally imports PATH from the login shell; direct adapter tests and older fixture subprocesses invoke `ffmpeg` by name instead of studiod's environment wiring.
- **Instead:** for the isolated packaged gate use a system-only PATH and a shell that exits without returning a login PATH, then require the bundled ffmpeg and assert no system executable is available. For direct provider tests, set `VIS_FFMPEG_PATH` and prepend that same bundle directory to PATH so fixture calls use it too. Fixture input clips can use MPEG-4; composition tests should use the detected encoder rather than require GPL libx264, while keeping pixel and alpha assertions.
- **Found in:** [RFC 0046 c1/c2 integration](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `apps/desktop/e2e/packaged.e2e.ts` and `render-provider.test.ts`.

## Electron installation and packaging need separate native dependencies

- **Symptom:** a fresh install has no Electron binary, or a packaged app fails to load SQLite while the source app works.
- **Cause:** pnpm's build-script allowlist omitted `electron`, and the source and Electron runtimes can have different native-module requirements. Electron 45 also installs its binary lazily on first use rather than through a postinstall script, so that first launch may include a download.
- **Instead:** allow `electron` in `onlyBuiltDependencies`. Stage a real copy of better-sqlite3, remove all prebuilds, compile against the selected Electron headers with the target architecture, and keep only its runtime JS and rebuilt addon. Never rebuild pnpm's shared source dependency in place. Set the packaging Electron cache explicitly in `electronDownload.cache`; the installer's `electron_config_cache` environment variable alone does not relocate electron-builder's downloads.
- **Found in:** [RFC 0046 step c1](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `apps/desktop/stage.mjs`.

## macOS canonicalizes temporary executable paths

- **Symptom:** a relocated app runs correctly but a sandbox acceptance check reports `/private/tmp/...` instead of the expected `/tmp/...` executable.
- **Cause:** `/tmp` is a symlink on macOS; Node reports the canonical executable path.
- **Instead:** compare `realpathSync` of both executable paths. Keep the executable identity assertion, and always shut down the test's studiod before removing temporary directories, including after an assertion fails.
- **Found in:** [RFC 0046 step c1](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `apps/desktop/e2e/packaged.e2e.ts`.

## Fake Agents still need separate data and project directories

- **Symptom:** a macOS browser acceptance fixture waits for a fake Agent's completion but receives only `sandbox_read_only`; the same fixture works on Windows.
- **Cause:** its project directory is nested inside its studiod data directory. The real macOS sandbox correctly refuses a writable workspace overlapping application data, even when the Agent process is fake.
- **Instead:** create sibling `data/` and `projects/` directories under the fixture's temporary root, and pass the same `data/` path to studiod, the Agent runtime and endpoint construction. Keep the sandbox restriction and completion assertion intact.
- **Found in:** [RFC 0046 step c1](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `apps/web/e2e/previz-blockout.e2e.ts`.

## extraResources skips a root node_modules directory

- **Symptom:** signing a staged native executable fails with "No such file or directory" although it exists in the staging tree.
- **Cause:** electron-builder's generic file filter excludes a source root's `node_modules`, even for an `extraResources` mapping. A mapping of the parent resource directory silently omits all runtime packages.
- **Instead:** add a separate mapping from the staged `node_modules` directory to `resources/node_modules`, then verify the packaged app from a copied DMG. Native addons, the SDK executable and media binaries stay outside asar and receive the ad-hoc signature. Supply an empty entitlements plist with hardened runtime and automatic entitlement injection disabled for this preview stage; the builder otherwise injects its hardened-runtime defaults even when hardened runtime is false.
- **Found in:** [RFC 0046 step c1](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `apps/desktop/electron-builder.config.mjs`.

## A staged app must also be the builder's project root

- **Symptom:** the shell asar unexpectedly contains workspace source, tests and zod, although its staged manifest declares no dependencies.
- **Cause:** when the staged dependency collection is empty, electron-builder falls back to its original project directory and collects that directory's production dependencies.
- **Instead:** use the staged app as `projectDir`, pass the Electron version explicitly, and fail packaging if the shell asar contains node_modules. Runtime modules are staged independently under extraResources.
- **Found in:** [RFC 0046 step c1](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `apps/desktop/package.mjs`.

## LGPL ffmpeg needs encoder selection at every H.264 call site

- **Symptom:** timeline export works with an LGPL ffmpeg while a mock operation, trim/split or opaque render fails with "Unknown encoder 'libx264'".
- **Cause:** those paths embedded a GPL encoder name independently of timeline export's existing detection. Encoder-specific options such as CRF are not interchangeable with hardware or OpenH264 options.
- **Instead:** share the cached listing and one-frame trial from `detectVideoEncoder`, pass the selected executable path through, and use each profile's input, filter and output arguments. Mock placeholders prefer libx264, VideoToolbox, then OpenH264; cache this priority separately from hardware-first exports. Leave transparent VP9 encoding independent and retain faststart for opaque renders. Unit tests inject a listing containing only OpenH264 and check that each consumer uses its bitrate profile without CRF.
- **Found in:** [RFC 0046 step c1](../rfc/0046-desktop-app.md#as-built-step-c1-2026-11-13), `packages/generation/src/providers/lgpl-encoding.test.ts`.

## A macOS cross-build needs a target CPU in every build system

- **Symptom:** an Intel FFmpeg dependency is compiled with ARM feature probes, or a bundle works only in its build prefix.
- **Cause:** `-arch x86_64` controls Clang's output but does not change CMake's host processor. Shared libraries also retain their source-install IDs and rpaths, and editing those invalidates Mach-O signatures.
- **Instead:** set CMake's Darwin system, target processor and OSX architecture together; give Meson an explicit cross file and disable subproject downloads. Restrict pkg-config to the private source prefix, disable optional library autodetection, copy the complete dylib dependency closure (resolve libvpx's bare dylib ID only inside that prefix), rewrite IDs/dependencies/rpaths to `@loader_path`, then ad-hoc sign every modified Mach-O. Verify dependency paths, architecture, real caption/alpha pixels and hardware/software H.264 again from a relocated directory with `DYLD_*` cleared. FFmpeg reports the licence with `-L`, not `-version`.
- **Found in:** [RFC 0046 step c2](../rfc/0046-desktop-app.md#as-built-step-c2-2026-11-13), `scripts/build-ffmpeg-macos.mjs` and `scripts/ffmpeg/verify.mjs`.

## FFmpeg's disabled autodetection needs explicit system iconv linkage on macOS

- **Symptom:** compilation succeeds but linking `libavcodec` fails with undefined `_iconv`, `_iconv_open` and `_iconv_close`.
- **Cause:** with `--disable-autodetect`, FFmpeg's configure probes iconv in libc without adding macOS's separate system libiconv link flag; explicitly enabling iconv leaves its code compiled in.
- **Instead:** keep library autodetection disabled and add `--extra-libs=-liconv`, linking the SDK's system library. Check every resulting Mach-O with `otool -L` so a Homebrew iconv cannot enter the bundle.
- **Found in:** [RFC 0046 step c2](../rfc/0046-desktop-app.md#as-built-step-c2-2026-11-13), FFmpeg 9.0.2 configure and the arm64 source build.

## Media fixtures also select encoders through output extensions

- **Symptom:** MP3 probing tests fail on an LGPL bundle although it has a working MP3 decoder.
- **Cause:** the fixture writes `audio.mp3` without `-c:a`; FFmpeg selects the default MP3 encoder, which requires libmp3lame. A search for explicit encoder names does not find it.
- **Instead:** inspect fixture output formats as well as codec flags, and run the media suites with both binary overrides and the bundle directory first on `PATH`. Build LAME's shared library from source with its frontend and external decoder disabled. Keep the bundle LGPL; report fixtures that explicitly require libx264 rather than silently substituting another encoder in a wrapper.
- **Found in:** [RFC 0046 step c2](../rfc/0046-desktop-app.md#as-built-step-c2-2026-11-13), `packages/assets/src/media.test.ts`.

## Ephemeral localhost ports are shared with unrelated probes

- **Symptom:** provider tests passed alone but intermittently recorded an unauthenticated `GET /` or an empty request body during the full suite.
- **Cause:** desktop applications and browser extensions probe random localhost ports. Binding a fake HTTP server to `127.0.0.1:0` does not isolate its request log from those processes.
- **Instead:** use the shared [isolated HTTP fixture](../../scripts/testing/isolated-http.ts), which gives each server an unguessable base path and returns 404 outside it before recording or parsing. Give configurable adapters only that base URL; for fixed provider hosts, prepend it in the injected loopback transport. Strip the prefix before routing and TOS signature verification so original paths, signed hosts, authentication failures and unexpected adapter calls retain their assertions. Never filter recorded requests by authentication or expected routes to hide probe traffic.
- **Found in:** [fake-server isolation regression](../../scripts/testing/isolated-http.test.ts), 2026-11-11.

## A prepared worktree may predate the requested base

- **Symptom:** full browser tests repeatedly hit a scene number-field race that was already fixed on `main`.
- **Cause:** the named feature branch started before the required base revision and did not contain the fix. A matching branch name and a clean worktree do not establish ancestry.
- **Instead:** verify `git merge-base --is-ancestor <required-base> HEAD` before editing. If it fails, replay the feature commits onto the requested base before investigating failures in unrelated product areas, and rerun validation against that corrected tree.
- **Found in:** [RFC 0043 reference-label correction](../rfc/0043-video-references-and-media-hosting.md#reference-label-correction-2026-11-11); the missing scene regression was fixed in `5ae65a82`.

## Catalog-derived saves drop unrelated settings

- **Symptom:** saving provider settings would remove media hosting configuration.
- **Cause:** the UI rebuilds provider configuration from `providers.list`, which intentionally exposes hosting readiness without hosting details. A hosting field in `providers.json` would disappear on every such save and could also invalidate provider loading.
- **Instead:** keep hosting in its own validated `hosting.json`, reject it in provider updates, and treat a bad hosting file as unavailable without changing it or provider configuration.
- **Found in:** [RFC 0043 review](../rfc/0043-video-references-and-media-hosting.md#1-hosting-setting).

## `pnpm` is missing from `PATH` in non-interactive shells

- **Symptom:** `pnpm: command not found` from a background shell, an Agent's command runner or a hook, although `pnpm` works in your terminal.
- **Cause:** pnpm installed through a shell profile or a version manager is only on `PATH` after an interactive shell has loaded that profile.
- **Instead:** run `npx --yes pnpm@<version> <command>` with the version from `packageManager` in `package.json`; no global install is needed. Scripts and hooks should call `node` directly, as `scripts/hooks/` does.
- **Found in:** RFC 0041 step d, recorded in `CONTRIBUTING.md`.

## The local privacy check flags ordinary words and your public handle

- **Symptom:** `pnpm check:privacy` or the release dry run reports `[personal term] (home directory name)` on lines such as `customSizeHint`, or `(git user.name)` on `CODEOWNERS`, `LICENSE` and repository links.
- **Cause:** the local layer adds your git name, email and home directory name automatically and matches every term as a case-insensitive substring. A short directory name (three letters, say) turns up inside ordinary identifiers, and a git name that is your public GitHub handle belongs in the files that name the maintainer.
- **Instead:** add `!<term>` to `~/.config/vis-creative/private-words.txt` for each automatic term that is public or too short to be meaningful. List the values that really are private there instead (a work email domain, your full name), so the check gets stricter rather than quieter. Do not add `privacy-allow` markers for these: the hit is a property of your machine, not of the line.
- **Found in:** RFC 0042 step c, the first release dry run.

## TOS v4 resembles AWS signing but derives a different signing key

- **Symptom:** a request has plausible canonical headers but TOS refuses its signature.
- **Cause:** TOS derives `kDate` from the raw secret, without the AWS `AWS4` prefix. Presigned requests also use `UNSIGNED-PAYLOAD`, whereas header signing hashes the body. URI encoding must preserve object-key slashes and encode query slashes, spaces and reserved characters with uppercase percent escapes.
- **Instead:** verify both header and query signatures against the published TOS vectors before trusting a local fake, and make the fake independently verify every upload, read, list and delete. When routing signed test requests to loopback, preserve the original signed `Host` with `node:http`; modern `fetch` may replace it.
- **Found in:** [RFC 0043 §2](../rfc/0043-video-references-and-media-hosting.md#2-host-side-upload-service), [TOS header vector](https://docs.volcengine.com/docs/6349/74839), [query vector](https://docs.volcengine.com/docs/torch-object-storage/url-contains-a-signature).

## Upload deadlines must follow network inactivity rather than total elapsed time

- **Symptom:** a large reference on a slow connection failed at 60 seconds despite ongoing transfer, and buffering it doubled its memory cost.
- **Cause:** a total AbortSignal deadline and a copied file Buffer measured time rather than socket progress. A producer reading disk is also not evidence that the network is moving.
- **Instead:** hash a pinned file with one streaming pass, rewind it for a signed upload with Content-Length, and use socket inactivity plus the caller's cancellation signal. Exercise both slow informational-response progress and a peer that stops reading, with a shorter injected stall window.
- **Found in:** [RFC 0043 hosting review](../rfc/0043-video-references-and-media-hosting.md#2-host-side-upload-service), `tos-upload.ts`.

## Redaction must survive a restart and encoded vendor echoes

- **Symptom:** a vendor diagnostic retained a signed URL after the operation's in-memory URL list was gone, or when the URL was encoded twice.
- **Cause:** request-local secrets and raw query matching do not cover recovery reads or repeatedly encoded separators.
- **Instead:** load only the non-secret configured access key ID for synchronous redaction, scrub TOS URLs and signature/credential fields in raw, JSON-escaped and URI-encoded forms, and leave ordinary encoded result IDs unchanged. Also redact documented AKLT-shaped IDs independently of the current configuration so key rotation does not expose an earlier ID. Test the redactor on a fresh manager with no upload in flight.
- **Found in:** [RFC 0043 §2](../rfc/0043-video-references-and-media-hosting.md#2-host-side-upload-service), `hosting-redaction.ts`.

## A fallback hook must not run when the primary hook already answered

- **Symptom:** listing model limits failed through the legacy hook even though the adapter supplied valid model-specific limits.
- **Cause:** the legacy result was computed before the nullish fallback selected the newer declaration.
- **Instead:** call the legacy hook only when the primary declaration is absent, and test with a legacy hook that throws when it should not be consulted.
- **Found in:** [RFC 0043 §5](../rfc/0043-video-references-and-media-hosting.md#5-contract), `providers.ts`.

## Independent hosting stores need reconciliation after partial failure

- **Symptom:** a failed hosting save cleared a working secret, or a credential write succeeded while the UI and adapters still showed the old readiness.
- **Cause:** the file and credential store cannot commit atomically. Writing a new access key ID before deleting its old secret can mark mismatched credentials ready if deletion fails. A failed follow-up presence check also says nothing about whether the write succeeded.
- **Instead:** delete the secret before saving an access key change or replacing an orphan configuration; if deletion fails, keep the old file. Reread configuration and check credential presence once after each operation, even on failure. Preserve a successful operation's result when readiness becomes unknown. Refresh adapters and settings subscribers for every mutation outcome, without a revision counter; catch refresh failures with a generic log line that cannot replace the mutation result. A secret without a valid previous configuration has an unknown identity, so saving any new configuration clears it with a confirmation at save time.
- **Found in:** RFC 0043 hosting reviews rounds 2 and 3, `hosting.ts` and `gateway.ts`.

## Unknown readiness is different from a known missing credential

- **Symptom:** a credential store locked at startup left hosting unavailable until another settings write.
- **Cause:** caching a failed presence check as a successful absence check.
- **Instead:** keep failed checks unknown and retry from the next settings/catalog read at most once every 30 seconds until a check succeeds. Successful presence and absence checks stay cached until a hosting mutation: deleting a Keychain entry outside the app intentionally stays stale, and the next upload detects that deletion as `hosting.upload_failed`. Cache parsed hosting configuration too, invalidating inside mutations; studiod is the only writer, so hand edits require a restart.
- **Found in:** RFC 0043 hosting review round 2, `hosting.ts`.

## A streamed upload must own its cancellation and byte boundary

- **Symptom:** transport construction left an upload body and abort listener live, or a file appended after hashing sent bytes outside its signed length.
- **Cause:** cleanup registered only after creating the request, and an unbounded stream that read through the new end of the file.
- **Instead:** detach cancellation and destroy the body in `finally`, including constructor failures; bound both reads to the statted length. Do not destroy the successful hash read before rewinding its shared handle, because that closes the handle needed by the upload. Cache only the digest by path, size, modification time, inode and change time in a small bounded map, never the file contents. Size and modification time alone miss replacements and restored timestamps.
- **Found in:** RFC 0043 hosting review round 2, `tos-upload.ts`.

## Path expectations written with `/` fail on Windows

- **Symptom:** unit tests pass on macOS but fail on Windows with `C:\outside\draft.txt` received where `/outside/draft.txt` was expected, or a Seatbelt policy that does not contain `join(home, '.mavis')`.
- **Cause:** the code under test resolves paths with `node:path`, which uses the platform separator and adds a drive letter, and the Seatbelt policy writes each path through `JSON.stringify`, which doubles backslashes. A template such as `` `${dir}/draft.txt` `` or a raw POSIX literal only matches on POSIX.
- **Instead:** build expected paths the same way the code does: `join(dir, 'draft.txt')`, `resolve('/outside/draft.txt')`, and `` `(subpath ${JSON.stringify(path)})` `` for policy lines. Run `pnpm check` on Windows before calling a change cross-platform.
- **Found in:** MiniMax tests (`profile.test.ts`, `services/studiod/src/minimax.test.ts`), 2026-11-10.

## An esbuild external also excludes its subpaths

- **Symptom:** the `vis-scene.js` render bundle loaded in Chrome but failed on an unresolved `three/addons/loaders/GLTFLoader.js` import.
- **Cause:** `external: ['three']` in esbuild marks `three` and every `three/*` subpath as external, so the loader stayed a bare specifier that the import map does not resolve.
- **Instead:** externalize only the exact module (`/^three$/` through a plugin filter) so `three` comes from `/lib/three.module.js` and the loader is bundled.
- **Found in:** [RFC 0037 step c](../rfc/0037-interactive-scene-nodes.md#rendering), `build-render-scene.mjs`.

## `process.execPath` is not Node inside the desktop app

- **Symptom:** in an Electron build, children that studiod launches as "the current Node" (the `vis mcp` server, Windows `vis.cmd`, npm-installed Agent CLIs resolved from `.cmd` shims) open another app window or exit instead of running their script.
- **Cause:** under Electron, `process.execPath` is the app binary. It behaves as Node only when `ELECTRON_RUN_AS_NODE=1` is in that child's environment, and Agent environments are rebuilt from an allowlist, so the variable studiod itself was started with does not reach them.
- **Instead:** launch Node children through `process.execPath` and add `nodeChildEnv(command)` from `@vis/workbench-core` to that spawn's environment or MCP server config; `vis.cmd` sets it after `setlocal`. Do not add the variable to the Agent allowlist, where it would turn every Electron app the Agent starts into Node.
- **Found in:** [RFC 0046 step a](../rfc/0046-desktop-app.md#as-built-step-a-2026-11-11).

## On Windows, a child of the Electron main process keeps the app from exiting

- **Symptom:** the desktop app started studiod with `spawn(..., { detached: true, stdio: 'ignore' })` and `unref()`. After quit the window closed but the Electron main process stayed alive for as long as studiod did, and a parent reading the app's stdout or stderr (Playwright's `app.close()`, a terminal pipeline) never saw the pipes close.
- **Cause:** a process created directly by the Electron main process after `ready` inherits handles of that process, including its output pipes, whatever `stdio` and `detached` say. The same spawn before `ready`, or from plain Node, does not behave this way.
- **Instead:** on Windows start a process that must outlive the app through the shell: PowerShell `Start-Process` with the script on stdin and the paths passed as base64 (`windowsStartScript` in `apps/desktop/src/studiod-process.ts`). The process then has no output handles from the app, so it writes its own log (`VIS_STUDIOD_LOG`), and the launcher's exit code says only whether the launch worked. POSIX keeps the direct detached spawn.
- **Found in:** [RFC 0046 step b](../rfc/0046-desktop-app.md#as-built-step-b-2026-11-12), `apps/desktop/e2e/smoke.e2e.ts`.

## A cross-compiler runtime's sources follow its Built-Using field

- **Symptom:** the Windows FFmpeg source offer could include the runner's newest GCC sources instead of the ones the linked mingw-w64 runtime (libgcc, libstdc++, winpthread) was actually built from.
- **Cause:** Ubuntu's `gcc-mingw-w64` packages can stay built from an older `gcc-13` source version than the one `apt` currently offers.
- **Instead:** record the exact installed package versions and their `Built-Using` field, fetch that exact GCC source and distribution patches (from the primary source archive when `apt` no longer indexes the version), and list them with their runtime exception and archive hashes. See `scripts/build-ffmpeg-windows.mjs`.
- **Found in:** [RFC 0046, Windows FFmpeg](../rfc/0046-desktop-app.md).

## check:privacy only scans tracked files

- **Symptom:** `pnpm check:privacy` reports a clean tree even when new, still untracked files hold key-shaped fixtures that the staged check would refuse.
- **Cause:** the default mode reads `git ls-files`; untracked files are invisible to it.
- **Instead:** stage new files and run `node scripts/check-privacy.mjs --staged` before committing. Build synthetic keys at run time (`['sk', '...'].join('-')`) and use placeholder users and `example.com` addresses in fixtures.
- **Found in:** [RFC 0054](../rfc/0054-project-packages.md), `project-package-privacy.test.ts`.

## A drive letter in a name escapes path.resolve on Windows

- **Symptom:** a project imported under the name `C:escape` was given a folder outside the projects directory.
- **Cause:** `resolve(projectsDir, 'C:escape')` treats `C:escape` as relative to the current directory of drive C, not to `projectsDir`. Removing only `/` and `\` leaves drive-relative names, `:` stream names (`foo:ads`) and reserved device names (`CON`, `NUL.txt`) intact.
- **Instead:** turn any name from outside (a manifest, a request) into one segment with `safeDirectoryName`, then check `relative(parent, path)` is non-empty, does not start with `..` and is not absolute before creating or deleting anything. Claim folders with a non-recursive `mkdirSync` and retry on `EEXIST`; an `existsSync` probe followed by a recursive create lets two concurrent imports share one folder.
- **Found in:** [RFC 0054](../rfc/0054-project-packages.md), `services/studiod/src/project-package.ts`, `space-host.ts`.

## A path hashed as an identity must name the directory as stored on Windows

- **Symptom:** proxy credentials saved under `C:\Users\me\.vis` were not found when studiod started with `c:\users\me\.vis`, the same NTFS directory, and the authenticated route failed closed.
- **Cause:** Node's JavaScript `realpathSync` keeps the caller's spelling of the drive letter and every name on Windows; only `realpathSync.native` returns the spelling stored on disk (and resolves junctions). Hashing the JavaScript real path gave one directory several namespaces.
- **Instead:** on Windows, derive an identity from `realpathSync.native`; keep POSIX on the path as given, where case matters. Test the identity with a respelled path, not only a copied directory.
- **CI coverage:** a Windows temporary directory can arrive through an 8.3 alias, which the JavaScript resolver preserves and the native resolver expands. Use the native spelling when asserting the proxy account. For the Seatbelt policy renderer, mirror its macOS-only native resolver so the policy-string test keeps Windows drive aliases where the renderer does.
- **Found in:** [RFC 0056](../rfc/0056-outbound-http-proxy.md), `storeNamespace` in `services/studiod/src/outbound-http.ts`, [public CI run](https://github.com/aliuda/visCreative/actions/runs/47277579604).

## A CONNECT socket in a test proxy needs its own error handler

- **Symptom:** a proxy test passed but Vitest reported unhandled `ECONNRESET` errors on Windows only.
- **Cause:** after an `http.Server` emits `connect`, the socket is no longer the server's: its error handler is removed. When the client process exits, Windows sends a reset, and the socket emits `error` with no listener.
- **Instead:** attach `socket.on('error', ...)` to every socket a test server hands to you (`connect`, `upgrade`, `connection`) before writing to it.
- **Found in:** [RFC 0056](../rfc/0056-outbound-http-proxy.md), `scripts/studiod-env.test.ts`.

## Windows path.relative folds case, which merges case-sensitive siblings

- **Symptom:** a containment check built on `path.win32.relative(root, candidate)` accepts `...\cs\media\x.png` for the root `...\cs\Media`, although on a case-sensitive NTFS directory (`fsutil file setCaseSensitiveInfo`) those are different folders.
- **Cause:** `win32.relative` compares components case-insensitively. Node also cannot open without following a final reparse point, nor read a handle's kernel path, so pathname checks alone can be raced.
- **Instead:** compare components exactly, apart from the drive letter, and make the deciding check on the opened handle: `CreateFileW(FILE_FLAG_OPEN_REPARSE_POINT)` then `GetFinalPathNameByHandleW`, both in the `fs-handle-path` N-API helper, which hands the handle to Node through `uv_open_osfhandle` so `fs.read` and `fs.close` work on it. Strip the `\\?\` prefix before comparing. Without the helper, refuse every upload root instead of falling back to `realpath`.
- **Found in:** RFC C019 §9.2, `apps/cli/src/upload-containment.ts`, `apps/cli/native/fs-handle-path/`.

## promisify(fs.read) resolves an object, not a byte count

- **Symptom:** a copy loop typed `promisify(read) as (...) => Promise<number>` compiles only with a cast and never sees `0` at the end of the file.
- **Cause:** `fs.read` has a custom promisified form that resolves `{ bytesRead, buffer }`.
- **Instead:** wrap the callback form yourself, or read `bytesRead` from the result. Avoid `as` casts on promisified fs functions.
- **Found in:** `apps/cli/src/upload-snapshot.ts`.

## A new table breaks import of every older project package

- **Symptom:** once migration 0037 added the memory tables, a level-36 package failed import as `database:unreadable` instead of importing, and the hosted rebuild refused it at validation.
- **Cause:** package validation looped over the current `PACKAGE_LOCAL_TABLES` and `PACKAGE_CONTENT_TABLES` and queried each one, but an older package has no such table. The hosted rebuild also skipped `openSpaceDb`, which avoids WAL, and so validated an unmigrated file against the current level.
- **Instead:** check and scan only the tables the package's own level defines (`expectedSchema(level)` and the package's `sqlite_master`, already verified equal). On the hosted path, migrate forward with `openSpaceDbAtMigration(file, latestSpaceMigration())`, which keeps a single rollback-journal file, before validating. Keep a test that builds a package at the previous level and imports it through both paths.
- **Found in:** [RFC 0057 Phase 1 notes](../rfc/0057-project-memory-and-working-habits.md#phase-1-backend-implementation-notes-2026-12-05), `packages/hosting/src/project-package.ts`, `packages/hosting/src/memory-package.test.ts`.

## Optional work inside a turn transaction needs a savepoint, and SpaceTx has none

- **Symptom:** a memory packing failure would have rolled back the whole snapshot transaction and failed the turn as `ref_unresolvable`.
- **Cause:** `SpaceTx` is a `Pick` of the database without `transaction`, so a nested drizzle transaction is unavailable, and a bare `try` would keep the failed hook's partial writes.
- **Instead:** issue `SAVEPOINT` / `ROLLBACK TO` / `RELEASE` on `db.$client` around the optional hook. The connection is synchronous, so the savepoint belongs to the open transaction. Also hand service closures the zod-parsed params, never the raw ones, or defaults such as `edits: {}` are missing (`memory.update` with only `repinAnchors` crashed that way).
- **Found in:** `packages/workbench/core/src/session-service.ts` (`savepoint`), `packages/library/core/src/memory/service.ts` (`mutate`).

## zod `.partial()` keeps field defaults, so a patch schema fills omitted fields

- **Symptom:** a title-only `memory.update` erased the entry's rationale, rejected options, scope tags and anchors.
- **Cause:** `MemoryEntryEdits` was `MemoryEntryFields.partial()`. In zod 4 a field with `.default()` still yields its default when the key is absent, even after `.partial()`, so the parsed patch carried `rationale: ''`, `rejectedOptions: []` and `anchors: []`, which then replaced stored values.
- **Instead:** spell out a patch schema with plain `.optional()` fields and no defaults, and merge only keys whose value is not `undefined`. Test a sparse patch against an entry that has every field filled.
- **Found in:** [RFC 0057 review fixes](../rfc/0057-project-memory-and-working-habits.md#phase-1-review-fixes-2026-12-05), `packages/protocol/src/memory.ts` (`MemoryEntryEdits`, `applyMemoryEdits`).

## An FTS5 table inside `space.db` breaks packages and the table classification test

- **Symptom:** a full-text index for `history.search` created inside `space.db` adds five shadow tables (`_config`, `_content`, `_data`, `_docsize`, `_idx`) that the package schema comparison and the test that classifies every `space.db` table both reject, and they cannot be emptied with `DELETE FROM` on the shadow tables.
- **Cause:** FTS5 stores its index in real tables named after the virtual table. Anything in `space.db` is part of the package contract.
- **Instead:** keep derived search data in its own file next to `space.db` (`history-index.db`), rebuild it from per-source watermarks before each query and in full when the file is missing or damaged (drop it on `SQLITE_CORRUPT` / `SQLITE_NOTADB` and retry once), redact text with the export scanner before indexing, and delete it with its `-wal` and `-shm` files when the project is deleted. Transcript items gain revisions while they stream, so their watermark must follow `updated_at` and an updated item replaces its indexed row. Apply visibility in the same SQL `WHERE` as the match, so snippets and counts never see rows the caller may not read. Use `tokenize = 'trigram'` for Chinese infixes and fall back to a bounded `instr()` scan below three characters.
- **Found in:** [RFC 0057 History search](../rfc/0057-project-memory-and-working-habits.md#history-search-phase-2), `services/studiod/src/history-search.ts`.

## Paths that bypass the canvas callback miss same-transaction health checks

- **Symptom:** a generation delivery, a placeholder release or a series detach changed what a memory anchor pins, but the entry only went stale at the next dispatch sweep.
- **Cause:** `refreshReviews` runs from the canvas service's `onChanged` callback, and those writers change slots, nodes or settings without going through it.
- **Instead:** every such writer already appends an event in its own transaction (`slot.revised`, `node.created` / `node.deleted`, `entity.*`), so `refreshMemoryHealth(tx, at, changed?)` reads the events after a watermark kept in `memory_telemetry` and rechecks only anchors on those targets through `memory_anchors_target`; callers that know their targets can pass them as well. Wrap writers that bypass the callback (`memoryAwareDelivery` in `services/studiod/src/memory-context.ts`, the entity and series `onEntitiesChanged` / `onEntityRevised` hooks, the open-time series detach). Never read `node.updated`: layout moves must not trigger a quote scan. A deleted node reports its child slots.
- **Found in:** [RFC 0057 Phase 2 backend notes](../rfc/0057-project-memory-and-working-habits.md#phase-2-backend-implementation-notes-2026-12-05), `packages/library/core/src/memory/health.ts`.

## FTS5 keeps deleted text in the file, so test deletions by searching

- **Symptom:** a test that a revision emptied of text left no posting behind failed because the old words were still in the bytes of `history-index.db`.
- **Cause:** FTS5 deletes are logical until segments merge; the raw file keeps the text for a while. The real bug was different: an emptied revision never removed its old posting, so searches still found it.
- **Instead:** assert behavior (`search('umbrella', …)` returns nothing) rather than file contents, and invalidate a source's postings whenever its new text is empty, not only when it changes. Check the index schema (the FTS5 `docs` table and the required columns) before use and rebuild once; a second failure must surface as a real error instead of looping.
- **Found in:** `services/studiod/src/history-search.ts` and its tests.

## Match JSON columns on parsed values, and never build one SQL branch per id

- **Symptom:** Forget left a full entry in a replayable receipt when the portable id held a quote (`portable"harbor`), and failed outright with `Expression tree is too large (maximum depth 1000)` once more than a thousand resolved proposals named the entry.
- **Cause:** `instr(result, id)` compares the raw id with JSON text, where `"` is stored as `\"`; and joining one `instr(...) > 0` per proposal id with `or` grows the expression tree past SQLite's depth limit.
- **Instead:** select the candidate rows by an indexed column (`method in (...)`), let drizzle parse the JSON, and walk the values against a `Set` of ids in code (`carriesMarker` in `packages/library/core/src/memory/forget.ts`). Test with an id JSON escapes and with more than a thousand markers.
- **Found in:** [RFC 0057 Phase 2 review fixes](../rfc/0057-project-memory-and-working-habits.md#phase-2-review-fixes-2026-12-05), `packages/library/core/src/memory/forget.ts`.

## Never name a render-test flag after a built-in window property

- **Symptom:** a fake-host render test waited for `window.closed` to become `true` after the dialog called `onClose`, and timed out although the recorded calls showed the dialog had finished.
- **Cause:** `window.closed` is a read-only property of `Window`; assigning to it in a page script is silently ignored, so it always reads `false` in an open page. The same goes for `name`, `status`, `length`, `origin` and other built-ins.
- **Instead:** use a name the browser does not own (`window.dismissed`, `window.calls`) for flags the harness sets, as `apps/web/src/client/library-series-render.test.ts` already does.
- **Found in:** [RFC 0057 Phase 3 review fixes](../rfc/0057-project-memory-and-working-habits.md#phase-3-review-fixes-2026-12-06), `apps/web/src/client/memory-series-render.test.ts`.

## An inherited TMPDIR can point at a deleted directory

- **Symptom:** uploads, local media processing and timeline renders all fail with `ENOENT` from `mkdtemp`, while the source files exist.
- **Cause:** `os.tmpdir()` returns `TMPDIR` as is. A process started from a short-lived launcher keeps that launcher's temporary directory after the launcher has removed it.
- **Instead:** create runtime temporary directories with `makeTempDir` from `@vis/assets` (the web host has its own copy in `apps/web/src/host/temp-dir.ts`). On POSIX it falls back to `/tmp` rather than recreating the stale directory. See the [helper](../../packages/assets/src/temp-dir.ts).

## A pure helper added to a fully mocked module disappears from its consumers' tests

- **Symptom:** render execution tests fail with "No encoderForQuality export is defined on the ./encoders mock" after a new export is added to `encoders.ts`.
- **Cause:** `timeline-render-execution.test.ts` replaces `./encoders` with a factory that returns only `detectVideoEncoder`; any other export the renderer imports from that module becomes undefined under the mock.
- **Instead:** keep pure helpers out of modules that tests mock wholesale (export quality lives in `encoder-quality.ts`), or make the mock spread the original module.
- **Found in:** `packages/assets/src/encoder-quality.ts`, RFC 0024 amendment (2026-12-15).


## A browser render test bundles a second CodeMirror, or reads a CSS fade mid-frame

- **Symptom:** an esbuild-bundled Playwright harness in `apps/web` fails to resolve `@codemirror/*`, or a visibility check on a fading control passes even when the rule that keeps it visible is removed.
- **Cause:** `apps/web` does not depend on CodeMirror, and resolving it from another package would load a second copy whose `EditorState` the panel does not recognize. Separately, `getComputedStyle(...).opacity` during a transition reports an in-between value, so a poll for `'1'` can succeed on the first frame of a fade-out.
- **Instead:** set the bundle's `resolveDir` to the package under test (`packages/writing/ui/src`) and import it relatively, so the harness and the component share one CodeMirror. When a test injects real CSS to check visibility, append `* { transition: none !important }` so each read is the settled state.
- **Found in:** `apps/web/src/client/writing-find-render.test.ts`, `apps/web/src/client/viewed-images-render.test.ts` (2026-12-19).

## A fake Codex must keep its item ids unique across app-server processes

- **Symptom:** in an e2e with several turns, only the first turn's tool calls and reply appear in the transcript. Later turns run and write to the canvas, but a test waiting for their reply times out. A helper matching an earlier reply by prefix passes by accident.
- **Cause:** studiod can start a new app-server process for a later turn. A fake that numbers turns and items from 1 in each process reuses ids, and the transcript upserts items by id, so later items merge into the first turn's.
- **Instead:** prefix every turn and item id with a per-process random value. In the test, count the replies before sending and wait for a new one, rather than the latest reply with a matching prefix.
- **Found in:** [RFC 0058 Phase 1.3](../rfc/0058-timeline-editor-roadmap.md#phase-13-implementation), `apps/web/e2e/fake-timeline-review-agent.mjs`, `timeline-review.e2e.ts`.

## `cpSync` can fail on Windows for destinations with `%` in the path

- **Symptom:** a test that copies a folder to `moved dir #1 %41 剪辑` finds nothing at the destination; reading it throws `ENOENT`.
- **Cause:** Node 24's `fs.cpSync` on Windows did not create that destination; the same copy to a plain path works.
- **Instead:** when a test needs awkward characters in a path (spaces, `#`, `%`, CJK), copy file by file with `mkdirSync({ recursive: true })` and `copyFileSync`, and assert that the copy exists before testing anything else on it.
- **Found in:** [RFC 0058 Phase 1.4](../rfc/0058-timeline-editor-roadmap.md#phase-14-implementation), `services/studiod/src/interchange.test.ts`.

## A platform argument does not change Node's path semantics

- **Symptom:** `isInside('/Data', '/data/blobs', 'linux')` is true when the test runs on Windows.
- **Cause:** `node:path` follows the host platform; on Windows `relative()` ignores case whatever platform the caller passes.
- **Instead:** treat a `platform` parameter as a policy switch only, and run checks that depend on another platform's path rules on that platform (`it.runIf`).
- **Found in:** `packages/hosting/src/interchange-target.test.ts`.

## A folder claimed on the author's disk must be findable without the database

- **Symptom:** after a crash during an editable export's finalize, restart recovery removed the staging folder but left a half-filled `<timeline> r<n>` folder in the author's target.
- **Cause:** finalize claimed the folder with `mkdir` and wrote the incomplete marker, but the path reached the task row only afterwards, in `onClaim`. A crash between the two left recovery with no record of the folder.
- **Instead:** write the task ID into the marker, and let recovery scan the claim candidates for a marker naming that task. Never remove a folder whose marker names another task or that has no marker; an empty folder from a crash between `mkdir` and the marker write stays, because it cannot be told apart from the author's own.
- **Found in:** [RFC 0058 Phase 1.4](../rfc/0058-timeline-editor-roadmap.md#phase-14-implementation), `packages/hosting/src/interchange.ts` (`cleanupInterchange`), `services/studiod/src/interchange.test.ts`.

## A test path from tmpdir() is not the canonical path the code returns

- **Symptom:** export target tests passed locally on Linux but failed on macOS (`/private/var/...` against `/var/...`) and on Windows runners (`runneradmin` against `RUNNER~1`).
- **Cause:** `resolveInterchangeTarget` returns `realpathSync.native` of the target. `os.tmpdir()` lies under the `/var` symlink on macOS and is an 8.3 short name on hosted Windows runners, so a path built from it never equals the canonical one.
- **Instead:** canonicalize the temporary directory with the same `realpathSync.native` before building expected paths, and compare whole paths (`dirname(bundleDir)`), not a substring split on one separator.
- **Found in:** `packages/hosting/src/interchange-target.test.ts`, `services/studiod/src/evidence-gateway.test.ts`.

## A browser test that needs an unsaved timeline draft races the autosave

- **Symptom:** the timeline review render test timed out on a hosted macOS runner while waiting for the "You have unsaved changes" guard; it takes about 350 ms locally.
- **Cause:** the draft autosaves 500 ms after an edit. On a loaded runner the clicks between the edit and the guarded action took longer, the draft was saved, no guard opened, and the click on the guard's button waited until the test timeout.
- **Instead:** pause the page clock (`page.clock.pauseAt`) before the edit and resume it when the test wants the save to happen, so the draft stays unsaved however slow the runner is. Resume the clock in `beforeEach` so a failed test cannot leave it paused. Never pause at a time read from the page (`pauseAt(await page.evaluate(() => Date.now()))`): the page clock runs on during the round trip, and `pauseAt` throws `Cannot fast-forward to the past` on a slow runner (seen on hosted Windows). Pause a margin ahead instead, longer than the test timeout, and make the edit after the pause so the jump cannot fire its autosave.
- **Found in:** `apps/web/src/client/timeline-review-render.test.ts`.

## A list count can match a filter that has not run yet

- **Symptom:** the right dock test lost the Library's scroll position (`expected +0 to be 180`) on some runs, as if collapsing the dock had reset it.
- **Cause:** 24 of the 25 imported files match the search. While the unfiltered list was still catching up with the import it also read 24, so the test scrolled too early; the debounced search then replaced the grid, which rightly starts at the top.
- **Instead:** wait until the unfiltered list shows every imported file before searching, so the filtered count can only come from the search.
- **Found in:** `apps/web/e2e/right-dock.e2e.ts`, 2026-12-22.

## A closed project keeps the schema of the build that last opened it

- **Symptom:** a read-only query over closed projects works on new projects and fails with `no such column` on older ones.
- **Cause:** migrations run when a project is opened. `readSpace` and `openSpaceDbReadOnly` deliberately do not migrate, but the drizzle schema always describes the newest version.
- **Instead:** check `pragma_table_info` before selecting a recently added column, and define what its absence means. Test against a file made with `openSpaceDbAtMigration`.
- **Found in:** [RFC 0059 D3](../rfc/0059-long-form-writing-roadmap.md#decisions-2026-12-19), `services/studiod/src/series-text.ts` (`readGatherTexts`) and `writing-gather-series.test.ts`, 2026-12-22.

## A browser test written on Linux can fail on every Mac

- **Symptom:** all five `writing-input.e2e.ts` tests failed on macOS, the first on a find option and the rest because its editor stayed open. Once that was fixed, the composition test still saw hundreds of `Unidentified` keydowns.
- **Cause:** the find options use Cmd+Option on macOS, and the test pressed Alt. It also passed a Windows key code as `nativeVirtualKeyCode` to `Input.dispatchKeyEvent`; on macOS that is another key, and Chrome repeats it.
- **Instead:** pick shortcuts by `process.platform`, as the app does, and leave `nativeVirtualKeyCode` out, as Playwright does.
- **Found in:** `apps/web/e2e/writing-input.e2e.ts`, 2026-12-22.

## Boxes read one by one can straddle a layout change

- **Symptom:** the work board heading test failed in 2 of 5 runs alone with the tabs 40 px off centre, although the page looked right.
- **Cause:** after `setViewportSize` the board moves once more. The test read the tabs with one `boundingBox()` call and the board with another, and the move fell between them.
- **Instead:** after a resize, poll the whole check with `expect.poll` until one pass holds, and keep its assertions as they are. Reading every box in one `evaluate` avoids mixed reads but can still see the layout before the move.
- **Found in:** `apps/web/e2e/work-board.e2e.ts`, 2026-12-23.

## Drizzle generation can fail for one database and still exit zero

- **Symptom:** `pnpm --filter @vis/storage db:generate` prints "No schema changes" and writes no migration after a `space.db` schema change.
- **Cause:** the space snapshots of 0042 to 0044 were merged by hand from two branches. One began with a UTF-8 BOM, which drizzle-kit cannot parse; it logs the error and exits zero, so the app and series runs follow and hide it. The later two shared one id, pointed past 0042 and lacked its table, so removing the BOM alone would have generated a migration that creates existing objects again.
- **Instead:** read the space section of the output and confirm a new SQL file that holds only the intended change. When two branches both add a migration, drop the later branch's SQL, journal entry and snapshot and generate it again after the merge. To repair snapshots, replay the affected schema steps with drizzle-kit in a scratch folder, compare its SQL with the committed files and copy only the snapshots. Never change committed SQL, not even a BOM: databases and packages record its hash.
- **Found in:** `packages/storage/migrations/space/meta`, RFC 0058 2.2.

## A migration generated on a parallel branch can be skipped without an error

- **Symptom:** two branches each generate the next `space.db` migration. After both are merged, a database that already ran one of them either lacks the other's table or fails with "table already exists".
- **Cause:** drizzle decides by time, not by name or hash. It runs a migration only if its journal timestamp is later than that of the last one applied, so a migration generated earlier but merged later is skipped silently.
- **Instead:** let the branch that merges second take the first one's journal and snapshot, delete its own SQL file and run `db:generate` again. It gets the next number and a later timestamp; a second run must report no changes. Never rename the file or edit the journal. Until then, give every branch its own data directory, because a database opened by one build cannot follow the merged history.
- **Found in:** RFC 0058 2.4 and 2.6, developed in parallel.

## Windows refuses to delete a SQLite file that is still open

- **Symptom:** a media index test passed on macOS and Linux but failed on Windows with `EPERM` from `rmSync` on `media-index.db`.
- **Cause:** the test removed the index while the search service still held it open. POSIX unlinks an open file; Windows does not.
- **Instead:** close the owner before calling `removeMediaIndex`, as project deletion does. Keep a deletion under an open handle in a test that skips Windows. The media index tests make `rmSync` refuse open index files on every platform, so a missing close fails locally too.
- **Found in:** `services/studiod/src/media-search.test.ts`, Windows CI, 2026-12-23.

## A lazy image outside the viewport never finishes loading in a browser test

- **Symptom:** polling `complete && naturalWidth > 0` on a transcript image times out, although the image is in the DOM and its URL works.
- **Cause:** the image has `loading="lazy"`, and Chrome may not request it while it is far enough outside the visible area.
- **Instead:** call `scrollIntoViewIfNeeded()` on the image before polling, and keep the assertion.
- **Found in:** [viewed-images.e2e.ts](../../apps/web/e2e/viewed-images.e2e.ts).

## A simulated platform still uses the paths of the host

- **Symptom:** tests of the macOS sandbox passed on macOS and Linux and 30 of them failed on Windows, where every project folder in the application data was refused. Writing the missing refusal tests then showed that the top of the file system was accepted as a workspace, on every host.
- **Cause:** `platform: 'darwin'` changes the policy, not `node:path`. `relative()` returned backslashes to a pattern written with `/`. The prefix checks compared with `root + sep`, which is `//` for `/`, so nothing counted as being below it.
- **Instead:** decide containment with `segmentsWithin`, `isWithin` and `pathsOverlap` from `packages/workbench/core/src/containment.ts` and compare names, never text. Test both `posix` and `win32` rules on every host, and assert the reason of a refusal, not only that there was one.
- **Found in:** `packages/workbench/core/src/sandbox.ts`, `containment.test.ts`, 2026-12-27.

## A click that times out late in a long browser file can be a blocked daemon

- **Symptom:** hand-over browser tests timed out on clicks after some fifty work items, in a different test each time. The failure screenshot showed the card that had been missing.
- **Cause:** every finished request, also one that only read, rebuilt all work cards from the database. A page sends dozens as it opens, so the daemon's event loop stood still for up to six seconds.
- **Instead:** measure event loop lag per test and take a CPU profile before extending a timeout. The gateway now rebuilds cards only after a write, on another day or when a held-back card is due.
- **Found in:** `flush` in `services/studiod/src/gateway.ts`, `gateway-poll.test.ts`, 2026-12-27.

## A test that only slows down with its position in the file points at the daemon

- **Symptom:** a hand-over browser test timed out after 20 seconds on a slow CI runner with every job done and only the end missing. Its four variants took 18, 23, 29 and 31 seconds.
- **Cause:** nothing was stuck; the end came after 21.7 seconds. Each write read all work cards again, and under 1% of the cards read had changed. Every card also built a whole session summary for two of its fields, and every request queried the inbox card by card. Together this kept the daemon busy for over half of the run.
- **Instead:** compare the same step across the file and across older runs before touching a wait. Pin the file to two CPUs (`taskset -c 0,1`) to reproduce a slow runner, and pass `--execArgv=--cpu-prof` to Vitest, because the first suspect found by reading the code was only 5% of the time. Card reads that take 50 ms or more now wait four times as long before the next one. Whoever holds changes back this way must send them before a snapshot is taken and before the app stops, and compare with the card that was sent last, not with the one read last.
- **Found in:** `flush` in `services/studiod/src/gateway.ts`, `view` and `inbox` in `services/studiod/src/work-service.ts`, 2026-12-29.

## Tests started from a Git hook can write into the real repository

- **Symptom:** a hook that runs Vitest passes `GIT_DIR` on to tests that create their own repositories, so their `git init`, `git config` and `git commit` act on the checkout that is being pushed.
- **Cause:** Git exports `GIT_DIR` to hooks, at least when the push comes from a linked worktree, and it outranks the `cwd` a test passes to `git`.
- **Instead:** remove every name that `git rev-parse --local-env-vars` lists before a hook starts tests, as `withoutGitEnv` in `scripts/shift-left-select.mjs` does, and also in the helper that creates test repositories, because `pnpm test` can run inside a hook without the gate. Print the environment from a throwaway hook in a linked worktree to check.
- **Found in:** [RFC 0042 §7](../rfc/0042-open-source-practices.md#7-local-gates-and-hosted-runner-capacity-2026-12-27), `scripts/hooks/pre-push`, 2026-12-27.

## `os.release()` is not the system version

- **Symptom:** a daemon that reports the major part of `os.release()` calls macOS 15 "24", and Windows 11 "10".
- **Cause:** on macOS Node returns the Darwin kernel's version. Windows 11 still identifies as 10.0 and differs only in its build number, from 22000 up. Electron's `process.getSystemVersion()` has the right macOS version, but studiod is a separate process that can also run on plain Node.
- **Instead:** let the desktop app pass Electron's answer in `VIS_OS_VERSION`, normalize it with `osVersionMajor` from `runtime/os-version.ts`, and report nothing when the version is unknown.
- **Found in:** [RFC 0063](../rfc/0063-telemetry.md#phase-0-as-built), 2026-12-28.

## A disposable SQLite file still waits five seconds for a lock

- **Symptom:** a write to a locked `telemetry.db` would hold the daemon's event loop for five seconds, although nothing asked it to wait.
- **Cause:** better-sqlite3 sets a 5,000 ms busy timeout when it opens a file. A `busy_timeout = 0` pragma comes too late for `journal_mode = WAL`, which already needs the lock.
- **Instead:** open with `{ timeout: 0 }`. A checkpoint also syncs the disk, by default inside whichever write crosses 1,000 pages, so set `wal_autocheckpoint = 0` and checkpoint outside product operations.
- **Found in:** `openTelemetryDb` in `packages/storage/src/open.ts`, [RFC 0063](../rfc/0063-telemetry.md), 2026-12-28.

## A short fixed wait can measure the machine instead of the product

- **Symptom:** the codesign test and the timeline export tests failed in up to a third of their runs, also alone on an idle Mac.
- **Cause:** the time went into work the tests did not mean to time. macOS can take over half a second to start a script it has not seen before, and only milliseconds the next time. A fake render still had its placeholder file measured by the real ffmpeg, started up to five times.
- **Instead:** time the steps before raising a limit. Let a stand-in hang until the test releases it, supply the results of slow steps that have tests of their own, and wait for the end state. Do not assume which of two parallel jobs starts first. Count launches where the code makes them, not in the script that may never start. Then break the guarded behavior to see the test still fail, also for a moment only: a retry hides a refusal that is cached for less time than it keeps trying.
- **Found in:** `packages/workbench/agy/src/keychain.test.ts`, `services/studiod/src/timeline-export.test.ts`, 2026-12-28.

## Windows counts thread CPU time in ticks of 15.6 ms

- **Symptom:** the telemetry hook budget failed on `windows-2022` with `expected 15 to be less than or equal to 2`, while Linux passed the same commit.
- **Cause:** `process.threadCpuUsage()` reads `GetThreadTimes`, which charges a whole scheduler tick to the thread that is running when it ends. Node 24 cuts 15.625 ms to 15. A short call reads as 0 or 15, and once over 1% of the calls meet a tick, p99 is the tick, not the cost of a call.
- **Instead:** cap each CPU sample at the wall time of the same call, since a thread cannot work longer than the time that passed. This still leaves out waiting for the CPU where the clock is precise. On Windows a short slow call can also read as 0, so check rare slow calls on another system.
- **Found in:** `services/studiod/src/telemetry.test.ts`, [RFC 0063](../rfc/0063-telemetry.md), 2026-12-29.

## A page's startup cleanup can delete what a test has just written

- **Symptom:** a test with two tabs wrote 600 telemetry rows in one tab, got 500 back as expected, and then read none in the other, once, on `windows-2022`.
- **Cause:** without a yes, the hosted telemetry client deletes its IndexedDB database as it starts and does not wait for it. The browser orders such requests within one tab, not between two, so on a slow machine the second tab's deletion ran after the first tab's write. Every system can do this.
- **Instead:** wait for each page's startup work before a test writes to storage the pages share. To check such a race, delay the deletion by 5 to 100 ms and see the old test fail and the new one pass. The product can lose rows the same way when one tab opens just as another says yes; that only undercounts, and nothing is kept without a yes.
- **Found in:** `apps/web/src/browser-host/telemetry-db-render.test.ts`, [RFC 0063](../rfc/0063-telemetry.md), 2026-12-29.

## A p99 of one run measures the noise of a hosted runner

- **Symptom:** the telemetry hook budget of 2 ms failed on `macos-15` with 2.295 and 2.959, although it already counted thread CPU time. Alone on a Mac it reads 0.3.
- **Cause:** a slower or shared CPU makes single calls cost more CPU time as well. 40 busy loops beside the test doubled its p99.
- **Instead:** repeat the whole round on a fresh database, at most five times, until one round is within the budget; the budget stays. Do not take the fastest reading of each call across rounds: that hides a stall which hits other calls each time. Check with a slow hook, a hook that slows down as rows pile up, and a 3 ms stall in 2% of the calls.
- **Found in:** `services/studiod/src/telemetry.test.ts`, [RFC 0063](../rfc/0063-telemetry.md), 2026-12-29.

## A fast median can hide a costly telemetry hook

All five rounds exceeded 2 ms at p99 in a [macOS run](https://github.com/aliuda/visCreative/actions/runs/52692149694/job/163071280235) with wall medians near 0.11 ms. In a Linux stress run with JIT disabled, 997 of 1,001 over-budget samples came from job completion. Each completion rebuilt the same flag queries for both the operation and the provider, even past the reporting cap. Profile each hook before changing the benchmark. Reuse [prepared statements](../../services/studiod/src/telemetry-store.ts) per connection and read the current flags inside the transaction.

## "Timed out in waitFor!" means the first call never answered

- **Symptom:** a hand-over test failed once on `windows-2022` with `Timed out in waitFor!` and no assertion message.
- **Cause:** `vi.waitFor` reports the last failed assertion. Without one, its first async call was still pending after the default second, so the status it waited for was never read.
- **Instead:** where the action has already been awaited, read the state once without a deadline. This is also stricter: a wait of some seconds would accept an end that only the one-second watch timer brought. Give waits for what comes by itself five seconds.
- **Found in:** `services/studiod/src/hand-over-hold.test.ts`, [RFC 0062](../rfc/0062-hand-over.md), 2026-12-29.

## One telemetry flush can send more than one request

- **Symptom:** the test of a full `telemetry.db` failed once on `ubuntu-24.04` with `expected 2 to be less than or equal to 1` requests.
- **Cause:** a flush sends batch after batch until the queue is empty. A row that is queued while the first request waits for its answer goes out in a second one, which is right as long as the file has room. The test counted all requests, not those after the failure.
- **Instead:** let the fake server hang on the first request, so that exactly one is in flight when the file is full. Then keep the periodic flush short and wait a few of its turns, to see that nothing more is sent.
- **Found in:** `services/studiod/src/telemetry.test.ts`, [RFC 0063](../rfc/0063-telemetry.md), 2026-12-29.

## A fresh data directory is a first run

- **Symptom:** a test or script that starts the packaged daemon on an empty directory finds no project in `space.list`, and the page shows the starter sample instead of an empty canvas.
- **Cause:** since [RFC 0064](../rfc/0064-first-run-onboarding.md) an empty directory is a first run, which opens the sample and gets no default project. The daemon tells by whether `app.db` existed before it started.
- **Instead:** create an empty `app.db` before the first start to stand for an existing profile, as `spawnNodeFixture` in `apps/web/e2e/platform.ts` and the `verify` skill's `live-run.mjs` do, or create a project, which ends the first run.
- **Found in:** `apps/web/e2e/platform.ts`, `apps/desktop/e2e/smoke.e2e.ts`.

## A process missing from `ps` has not necessarily exited

- **Symptom:** a script that waits for a process to disappear from a list goes on while the process still runs.
- **Cause:** a truncated or failed listing looks exactly like an exit. Checking that the script's own row is there does not help, because other rows can still be missing.
- **Instead:** wait on the process itself: `caffeinate -w <pid>` on macOS, or an open process handle on Windows. `caffeinate -w` also succeeds at once for a PID that is already gone, so look the process up by PID and start time before and after it starts waiting. Do not take a pause for its registration, which under load comes later: wait until `pmset -g assertions` lists the waiter's own PID, which happens only after it has begun to watch. Use lists only to confirm, and only when they show processes known to be alive.
- **Found in:** [RFC 0065](../rfc/0065-in-app-updates.md), `apps/desktop/src/update/mac-handoff.ts`.

## A remote command can report success for a failed test

- **Symptom:** `ssh host '... | grep ...; exit ${PIPESTATUS[0]}'` returns 0 although the tests failed.
- **Cause:** `ssh` runs the text in the login shell of the remote user. In zsh `PIPESTATUS` does not exist, so the exit status is that of an empty argument.
- **Instead:** send the script to `ssh host 'bash -s'`, write the output to a file and keep the exit code of the test command itself.
- **Found in:** the work on RFC 0065.

## An empty `lsof` answer is not an unused file

- **Symptom:** a script decides from `lsof` output that nobody uses a file, although the scan had failed or was cut off.
- **Cause:** `lsof` exits with 1 both when it finds nobody and when something went wrong, so neither its status nor its silence says which it was.
- **Instead:** make sure there is always an answer. Hold the file open in the script (`exec 9<"$file"`) and ask about that file only: a complete scan then exits with 0 and names the script. Tell users apart by the descriptor field: `txt` is a program that runs from the file, a number only has it open, which children of the script do as well.
- **Found in:** [RFC 0065](../rfc/0065-in-app-updates.md), `apps/desktop/src/update/mac-handoff.ts`.

## A new Electron session contacts Google before its first request

- **Symptom:** on Linux and Windows an app whose locale is not English requests `redirector.gvt1.com/edgedl/chrome/dict/…` as soon as a session is created, also one in memory without a window.
- **Cause:** Chromium creates a spell checker with each session and fetches the dictionary for the app's locale. `spellcheck: false` belongs to a window, `setSpellCheckerEnabled(false)` comes too late, and `webRequest` does not see the request.
- **Instead:** call `setSpellCheckerLanguages([])` right after `session.fromPartition`. Check privacy claims on the wire, with `--host-resolver-rules` leading every name to a local server and a locale other than English, and not from the headers the code asks for.
- **Found in:** [RFC 0065](../rfc/0065-in-app-updates.md), `apps/desktop/e2e/updater-wire.e2e.ts`.

## `existsSync` says no when it may not look

- **Symptom:** a cleanup reports that a file is gone although it is still there and works again later.
- **Cause:** `existsSync` answers `false` for every failure, a directory without access included, and `rmSync` with `force` hides that a file was missing.
- **Instead:** remove with `unlinkSync` and accept only success or `ENOENT`. Take the same care with a missing file that stands for something else: studiod's token is written after it listens, so only the endpoint shows whether it runs.
- **Found in:** [RFC 0065](../rfc/0065-in-app-updates.md), `apps/desktop/src/update/windows-handoff.ts`, `apps/web/src/host/studiod-link.ts`.

## A copied executable may not run on macOS

- **Symptom:** a process in the handoff test died before the helper started. A copy of Node failed on some machines, and a re-signed copy of `/bin/sleep` exited with `SIGSEGV` on macOS 15.
- **Cause:** Homebrew's Node launcher loads `libnode` relative to itself. A copy elsewhere ends with `dyld: Library not loaded`, unseen when its output is ignored. The signal alone did not explain the crash of the copied system program.
- **Instead:** compile a small program with `/usr/bin/cc` in the temporary app bundle. Start both copies from that executable and check that `ps` and `lsof` still identify the second one after the first exits.
- **Found in:** `apps/desktop/src/update/mac-handoff.test.ts`, [RFC 0065](../rfc/0065-in-app-updates.md).

## Windows needs a named pipe for local studiod tests

- **Symptom:** the upgrade test failed with `listen EACCES` on Windows before its first upload.
- **Cause:** the test passed a temporary file path to Node's local listener. Windows expects a named pipe even when the temporary directory is writable.
- **Instead:** use [`studiodEndpoint(dataDir)`](../../runtime/studiod-endpoint.ts) for both the listener and the client. It also reserves space for the `.uploads` suffix on POSIX. Use a different data directory to probe an absent daemon.
- **Found in:** [the upgrade shutdown test](../../services/studiod/src/upgrade-shutdown.test.ts), [RFC 0065](../rfc/0065-in-app-updates.md).

## Setting `scrollTop` can precede the scroll event by a frame

- **Symptom:** the conversation tests sometimes jumped to the report or the last message while reading earlier messages.
- **Cause:** the test set `scrollTop` and waited 50 ms. Chromium could still be waiting to deliver the scroll event when React rendered the next message, so the panel was still following the end.
- **Instead:** wait for the expected content to render, listen for the scroll event before moving the viewport, and verify the position it reports before adding content. Check the position again after the new content has gone through layout.
- **Found in:** [the hand-over conversation tests](../../apps/web/src/client/App.hand-over.test.ts), [RFC 0062](../rfc/0062-hand-over.md).

## The Claude catalog timeout starts before the query

- **Symptom:** the first query was missing on macOS CI, and the retry failed with `Cannot read the Claude model catalog` on Ubuntu CI. The process cleanup test can also reach its exit check before a child exists.
- **Cause:** each attempt starts its timer before reading `settings.json`. A slow read can exhaust the 10 ms or 50 ms test budget before the fake SDK runs.
- **Instead:** fake only `setTimeout` and `clearTimeout`. Wait for the fake query to finish setup before advancing the clock, and keep it paused through the retry.
- **Found in:** [Claude adapter tests](../../packages/workbench/claude/src/adapter.test.ts), [macOS CI](https://github.com/aliuda/visCreative/actions/runs/53085961978/job/164386309442).

## `existsSync` returns false for a dangling symlink

- **Symptom:** a sandbox overlap check rejected a link to an existing folder inside application data, yet accepted a link to `<dataDir>/shell/updates` before that folder existed.
- **Cause:** `canonical()` checked `existsSync(absolute)` before calling `realpath`, and fell back to canonicalizing only the parent directory when `existsSync` returned `false`. For a dangling symlink `existsSync` returns `false`, so the link target was never followed.
- **Instead:** when `existsSync` is `false`, check `lstatSync(absolute).isSymbolicLink()` and follow `readlinkSync(absolute)` with a cycle-detection set before recursing on the parent directory.
- **Found in:** `packages/workbench/core/src/sandbox.ts`, `packages/workbench/core/src/full-reach.test.ts`, [RFC 0065](../rfc/0065-in-app-updates.md).

## Two lines in a contenteditable can have the same focus offset

- **Symptom:** Cmd+Down appeared to leave the caret at 4 even though the mention list switched to the second line.
- **Cause:** Chrome put the two four-character lines in separate text nodes. `Selection.focusOffset` counts from the start of the focus node, so both ends read 4.
- **Instead:** type at each boundary and check the full draft and the active mention. This also catches a selection that would replace text.
- **Found in:** [composer mention tests](../../apps/web/src/client/composer-mention-render.test.ts).

## A focus poll can expire before the browser answers once

- **Symptom:** after Escape, Vitest reported `expect.poll() function didn't resolve in time` without a received focus label.
- **Cause:** in Vitest 5 the one-second poll budget includes the first round trip to the browser. That message means the callback timed out before any mismatch was recorded.
- **Instead:** wait for the opening button to match `:focus` in Playwright and check that the dialog is gone.
- **Found in:** [hand-over preview test](../../apps/web/src/client/App.hand-over.test.ts), [macOS CI](https://github.com/aliuda/visCreative/actions/runs/53005640433/job/164122804500).
