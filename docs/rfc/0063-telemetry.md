# RFC 0063: Opt-in telemetry

Status: design approved; Phase 0, the desktop client of Phase 1a and the hosted client of Phase 1b implemented (2026-12-28). **Nothing is collected or sent yet:** no build has an endpoint, and without one there is no question, no setting and nothing stored. The server route and the live checks come first. The website's RFC C020 (App telemetry) is the companion for the server route, its storage and the hosted page. This RFC owns the events, the desktop client and its consent. The limits and responses both describe are one contract and change together.

Extends the handshake of [RFC 0004](0004-runtime-and-agent-entry.md), the packaging of [RFC 0046](0046-desktop-app.md) and, from Phase 1, the outbound router of [RFC 0056](0056-outbound-http-proxy.md).

## Problem

We cannot tell whether a release starts, generates and exports more reliably than the one before it, or how many people a failure reaches. Issue reports come from the few who write them. We want to answer those questions without identifying anyone and without collecting anything an author did not agree to.

It will not say why the app failed before its daemon answered, how one person's experience changed over time, or whether authors liked a result. It does not measure taste, and nothing it collects feeds back to Agents or the product.

## Decisions

| # | Decision | Consequence |
|---|---|---|
| 1A | **Opt-in.** Off by default. One first-run prompt with two equal buttons, and a switch in Settings. No answer means off | Fewer and less typical users; every figure describes consenting profiles only |
| 2A | **No install ID.** The client computes "first exposed" and "first affected" flags locally, plus separate retention flags | Releases can be compared. One profile cannot be followed, and later questions cannot be asked of old data |
| 3A | **Phase 1 covers Desktop (macOS, Windows) and hosted Web** (`ready`, `connect`, `export`, `day_active`) | Two small senders and two consent stores |
| 4A | **The website's existing Rust and PostgreSQL server**, with a new `POST /v1/app-events` route, its own table and connection pool, fixed SQL and a light admin view | No third party. The website's own analytics route and tables are not reused |

## Surface and host

Where the person is and where the work runs are separate fields:

- **`client_surface`**: `desktop_mac` | `desktop_win` | `web_local` | `web_hosted`. Each UI connection declares its surface, and an operation keeps the surface that started it. Work started by an Agent or the daemon has no surface, so its rows **omit the field** and are left out of every comparison between surfaces. It is never guessed from how the daemon was launched.
- **`execution_host`**: `local_studiod` | `hosted_canvas`.

| Surface → host | Phase 1 | Phase 2 | Not covered |
|---|---|---|---|
| `desktop_mac`, `desktop_win` → `local_studiod` | Startup after attach, setup, generation, project operations, export, active days | Agent turns, hand-overs, friction, project creation and return | Failures before the daemon attaches |
| `web_hosted` → `hosted_canvas` | Ready, connect, export, active days | Project return | Generation, Agents and hand-overs do not exist there |
| `desktop_*` → `hosted_canvas` | None | Connect, export | Needs a rule that only one of the two pages reports |
| `web_local` → `local_studiod` | Schema support, no data | Same | Runs from source builds, which have no endpoint |

Compare surfaces only on what they share: ready, export and active days.

## Consent

**Until the stored choice is known to be yes, nothing is written, queued or sent.**

- **Authority.** `{ choice, generation, noticeVersion }` in the `app.db` settings, written only by `ui` callers. `null` means undecided, which is off. `preferences.set` requires `locale` today, so the new field is optional beside it.
- **No backfill.** Collection starts with operations that begin after the choice. Launchers write no marker files.
- **Opt-out variables.** `VIS_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1` beats a stored yes. An app opened from the Dock or Start menu may not see shell variables, so the Settings switch is the main control.
- **Launchers declare themselves, and silence means no.** The daemon outlives the app and is shared by every UI on its data directory. Each connection with a `ui` credential declares its surface, version and opt-out state in its handshake. If one opts out **or declares nothing** (an older app, the standalone web host, the development client), an enabled daemon aborts the request in flight, purges the queue and stays off until it exits. The stored choice is unchanged. Agent connections are not launchers and do not count.
- **Older daemon.** It advertises no telemetry capability, so nothing is collected. The app never sends by itself.
- **Turning it off.** Commit "no" and raise `generation`, abort the request in flight, then purge. Rows carry their generation and only the current one is sent, so a crash between the steps cannot leak old rows.
- **Hosted Web.** A separate opt-in kept in that browser. `DNT` or `Sec-GPC` means no prompt and no events. Tabs share one origin, so every tab listens for the `storage` event: revoking in one tab aborts requests and stops collection in all of them. Each tab also reads the stored choice again before every write and send, because an event can arrive late.
- **What deletion means.** Turning it off erases the local queue and flags. Delivered rows, including any in flight at that moment, carry no ID and cannot be found again. They expire on the schedule below. The consent text says so.

## Events

Every row carries `event_id` (random, fixed at creation, reused on retry), `event_name`, `schema_version`, `occurred_day` (UTC day, fixed at creation, no finer time), `app_version`, `studiod_version`, `build_channel`, `client_surface`, `execution_host` and, for local surfaces, `os_platform` and `os_version_major`. A version matches `^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(-(preview|preview-win|alpha|beta|rc)\.[0-9]{1,4})?$` on both sides, because a free prerelease tag could carry a name. A row is at most 1 KB of JSON. Hosted rows have no `studiod_version`; their `app_version` is the hosted build's own version, which it receives in Phase 1b. A row without a surface has no app either, so its `app_version` is the daemon's version.

| # | Event | Phase | Key properties | Question |
|---|---|---|---|---|
| 1 | `startup_finished` | 1 | `outcome`, `stage` (web_host / ui_load / hello), `attach` (started / reused), duration. On hosted Web this is "ready" | Is startup slow or failing? |
| 2 | `connect_finished` | 1, hosted | `outcome`, `stage`, duration, error | Can people get into hosted projects? |
| 3 | `setup_snapshot` | 1, desktop | Vendor provider, ffmpeg, Agents: yes / no / unknown, once per release. Never starts a probe | Is setup the drop-off? |
| 4 | `generation_finished` | 1, desktop | `kind`, `provider_class`, `provider`, `outcome`, `is_regenerate`, duration, error | Which provider or error first? |
| 5 | `project_operation_finished` | 1, desktop | `op` (open / migrate / restore / save), `outcome`, error. `save` reports only its first exposure and first failure | Is author data at risk? |
| 6 | `export_finished` | 1 | `format`, `outcome`, duration, length bucket, error | Is the last step reliable? |
| 7 | `day_active` | 1 | Retention fields below. Needs a UI action | Do people come back? |
| 8 | `turn_finished` | 2 | `agent`, `outcome`, duration, error | Which adapter needs work? |
| 9 | `hand_over_ended` | 2 | `reason`, duration, job-count bucket | Do unattended runs finish? |
| 10 | `friction_rollup` | 2 | Daily undo and stop counts, bucketed | Did a release add friction? |
| 11 | `output_discarded` | 2 | `how`, `kind`, `actor`. Descriptive only, never a measure of acceptance | How often is output removed? |
| 12 | `project_created` | 2 | `kind`, `is_episode`. Leaves out the project the daemon creates itself | Is series work adopted? |
| 13 | `project_opened` | 2 | `is_return`, once per project per day | Do people return to a project? |

Durations are bucketed. `provider` is an ID from the built-in list, or `custom`. No event has free text, a path, a prompt, a name, a URL or a local ID.

**One row per operation.** `telemetry.db` keeps a local ledger row, written when an operation starts, with the starting versions and surface. The first final outcome closes it and queues one event; later transitions find it closed. A generation that ends `unknown` can resume, so it is held for 72 hours and then reported as it stands. A row without an outcome after 14 days is reported as `not_observed` under the release that started it. An outcome without a ledger row is ignored.

**Outcomes:** `succeeded`, `failed`, `cancelled`, `interrupted`, `unknown`, `not_observed`. `media.interrupted` is written on an orderly stop as well as after a crash, so it is `interrupted`, never a crash.

**Errors.** Only `code` and `reason` are read from a stored error and matched exactly against a fixed list. Anything else is `other`. `message` and `params` are never read.

## Comparing releases

A *profile* is one data directory, or one browser on hosted Web. For each key **(profile, `app_version`, `client_surface`, operation)** the client keeps two flags: `first_exposed` marks the first recorded outcome of any kind, and `first_affected` the first `failed` one. A row also carries `exposure_age` (UTC days since first exposure, 0 to 6 or 7+) and `in_cap` (among the first 20 attempts in the current 7-day block). Generation has a second, separately named pair per provider. Flags are never added across operations, providers or surfaces, because one profile would count several times.

**1. Eligibility comes before flags.** An outcome that a release comparison must leave out is dropped before any flag or cap is computed, and is not queued:

- generation by the `mock` provider;
- any operation on `local_studiod` whose `app_version` differs from its `studiod_version`. `hosted_canvas` has no studiod and skips this check.

Filtering afterwards would be wrong. A mock success would use up `first_exposed`, the vendor failure after it would carry only `first_affected`, and removing the mock row would leave an affected profile with no exposure. For the same reason local rendering has its own operation key, `local_render`, and the headline `generation` key holds vendor and custom providers only. `day_active` is not a release comparison and has no version check.

**2. No failure without its denominator.** A row with `first_affected` is held until the server has acknowledged the `first_exposed` row of the same key as `stored` or `duplicate`. When the first outcome is itself a failure, one row carries both flags and needs no gate. If the exposure row is rejected, evicted or expires, that key sends no more flags.

**3. Two numbers, always with their counts:**

- **Profile incidence** = profiles affected within 7 days ÷ profiles exposed.
- **Capped attempt rate** = failed ÷ (succeeded + failed) over `in_cap` rows.

Take 99 profiles that succeed once and one that fails 1,000 times in a loop. The raw rate is 1,000 / 1,099 = 91%, the capped rate 20 / 119 = 17%, and incidence 1 / 100 = 1%. Rows without a surface form their own group and are never added to a surface's numbers. Attempts past the cap are queued only when they carry a flag, so a loop cannot fill the queue.

**4. Error breakdowns count attempts, not people.** `first_affected` exists per operation, not per error code. A table by error is made of `in_cap` attempts and is labelled "capped attempts". It cannot say how many profiles met an error, and no view may present it that way.

**Small cells.** A profile-incidence cell is hidden, and merged into `other` before long-term storage, when `exposed_profiles` is under 10. That number is the count of its `first_exposed` rows, and each profile contributes at most one per key, so it counts profiles. **Attempt-only tables, such as the error breakdown, have no such guarantee.** Ten rows can come from one busy profile, so a 10-row threshold protects nobody and is not used as if it did. Summing a per-cell first flag (`cell_first`) does not work either: the same profile sets it again in other cells and on other days, so merged cells count it several times. These tables are read only by the maintainer, say "attempts, number of profiles unknown", and are never published or exported.

**5. Maturity is 22 days.** The 7-day window ends on day 6 after first exposure, and the server accepts rows up to 16 days old: 6 + 16 = 22. Earlier figures are labelled preliminary. Compare equal windows, show counts and an interval, and treat fewer than 30 profiles as anecdotes.

**Retention** is separate. Only `day_active` carries `acquired_version`, `acquired_week`, `cohort_kind` (fresh / preexisting / reset), an age bucket, and first-in-week, first-in-month and first-in-bucket flags. Upgrading does not change the acquisition release.

These figures are descriptive. Provider mix and the people who opt in differ between releases, so none of them proves that a release caused a change. The first instrumented release is only a baseline. Windows and macOS previews can use separate version tracks, which is one more reason to keep the surface in every key.

## Delivery

**Store.** `telemetry.db` is a separate, disposable file with NORMAL sync and no busy wait. Failing to open, migrate or write it turns telemetry off, never the app. Ledger, flag and queue rows change in one transaction, after the product's own commit. The desktop queue holds at most 2,000 rows, 2 MB and 14 days. Hosted Web follows the same rules in IndexedDB with at most 500 rows, 512 KB and 14 days. Rows without flags are evicted first.

**When it sends.** The daemon exits after ten idle minutes, so a 15-minute timer alone would lose most short sessions until the next launch, or for good.

| Trigger | Desktop daemon | Hosted Web |
|---|---|---|
| First row queued in a run | 30 to 60 s later, at random | Same |
| While running | Every 15 minutes | Every 15 minutes |
| Before leaving | When the daemon becomes idle, and again on the last idle check before exit | On `visibilitychange` to hidden and `pagehide` |

Leaving never waits for the network. A request cut off by exit leaves its rows queued, and `event_id` removes the duplicate later. One request runs at a time, with up to 50 rows and 64 KB, a 5 s timeout and backoff from 1 minute to 6 hours. The leaving triggers respect the backoff too.

On hosted Web the last request is `fetch` with `keepalive: true` and `credentials: 'omit'`, with at most 32 KB, inside the 64 KB browsers allow for all such requests together. `navigator.sendBeacon` is not used: it always sends same-origin cookies, which would tie events to a signed-in account, and it cannot report the answer.

**Proxy.** A new `telemetry` target in the outbound router inherits the global rule, then the launch environment. It has no rule of its own and never borrows a provider's.

**Server.** Each request names its sender (`app_version`, `build_channel`, `client_surface`), which is not stored. `POST /v1/app-events` answers after its database commit:

| Response | Client |
|---|---|
| 200 with `stored`, `duplicate` or `rejected` per row | Delete those rows |
| 400 / 413 | Split the batch in half; drop only a row that fails alone |
| 429 / 5xx / timeout | Keep everything and back off |
| 410: the **sending client's** `app_version` is disabled | Purge and stay off until `app_version` changes |

The queue survives an upgrade, so a newer app can send rows of an older version. If that older version is disabled, the answer is still 200 and those rows come back as `rejected`; the sender stays on.

Rows are unique on `(occurred_day, event_id)`. A late row reopens its day's rollup, which is final after day 16. The server rejects `dev`, never samples at random, and stores no batch, arrival order, IP address, User-Agent or visitor hash. Rate limits live in memory only.

**Off by construction.** The endpoint is a constant that only the release packaging job adds. Source builds, CI, tests and forks have none, and no environment variable can supply one. The build channel is a second check, not the first.

| Copy | Kept for |
|---|---|
| Local queue | 14 days, or until opt-out |
| Raw server rows | 90 days, **excluded from backups** |
| Daily totals | 24 months; incidence cells with `exposed_profiles` under 10 are merged first (see Small cells) |
| Third parties | None. Forwarding needs a new privacy review and fresh consent |

After a restore, expiry runs before the server accepts traffic. Launch also needs a load test on the live host and a check that its error logs, journal and backups match this section.

## Verification contract

**Impact surface.** Product: protocol, `telemetry.db`, hooks in generation, media, writing export and projects, every launcher (desktop, standalone web host, development client), the outbound router, Settings, packaging. Website: hosted page and its consent, ingest route, table, rollups, admin access, backup job, server logging. Documents: this RFC, a server-side RFC, the website's analytics RFC, both READMEs and a privacy notice.

**Invariants**

| Invariant | Measured by |
|---|---|
| **1. No consent, no trace** | For every state under Consent: 0 new files, 0 rows, 0 requests. Killing the process between any two revocation steps sends 0 rows of the old generation |
| **2. Only listed values leave** | Canary paths, prompts, keys, URLs and project names in every hook and error: 0 matches in `telemetry.db`, request bodies, server rows and server logs |
| **3. Telemetry never slows or breaks work** | Added time per hook p99 ≤ 2 ms. A write over 50 ms turns telemetry off for that run. Job and export results are identical with it on or off. Shutdown waits 0 ms |

**Failure fixtures**, each automated before Phase 1 ships:

| # | Failure | Required result |
|---|---|---|
| 1 | **Looping client:** 99 profiles succeed once, one fails 1,000 times | Incidence 1/100, capped rate 20/119, queue within limits |
| 2 | **Upgrade and eligibility:** success on v0.1; on v0.2 a mock success and a run on an older daemon, then a vendor success and failure; one job spans the upgrade | v0.1: 1 exposed, 0 affected. v0.2: 1 exposed, 1 affected, both from vendor rows. The spanning job counts for v0.1. Acquisition stays v0.1 |
| 3 | **Locked, full or corrupt `telemetry.db`** | Generation, quota, slots and export unaffected; telemetry turns off |
| 4 | **Someone else says no:** an enabled daemon is joined by an app with `DO_NOT_TRACK=1`, then in a second run by a launcher that declares nothing; an old daemon; a hosted tab revokes while another is sending | Queue purged and 0 requests until the daemon exits; the old daemon collects nothing; the other tab stops |
| 5 | **Interrupted delivery:** a 3-minute session; the server down for 14 days; one acknowledgement lost; one invalid row in 50; a rejected exposure row | The session arrives without a second launch; 49 rows stored once on their original days and 1 rejected; rollups repaired; no `first_affected` without its exposure |
| 6 | **Repeated outcomes:** `unknown` resumes and succeeds; a cancellation is published twice | One event each |
| 7 | **Dev, CI or fork build with consent on** | 0 requests |

**Reversibility**

- **Two-way:** the Settings switch, an empty endpoint at build time, a server 410 or per-release drop, and deleting `telemetry.db`. A 410 reaches only clients that are online.
- **One-way: delivered data.** It cannot be recalled per person. That is why we collect little, keep raw rows briefly, leave them out of backups and forward nothing. Excluding them from backups has to be in place **before the first row is stored**: a row that reached a backup outlives its 90 days.
- **One-way: trust and shipped schemas.** There is no auto-updater, so old versions keep sending. Schema changes only add, the event list stays public, and a wider purpose needs fresh consent.

## Existing promises

Checked on 2026-12-28: both READMEs, SECURITY, CONTRIBUTING, `docs/` and every RFC. **None promises "no telemetry", "no analytics" or "no tracking".** Related statements that must stay true:

- [RFC 0057](0057-project-memory-and-working-habits.md) has local counters in a table named `memory_telemetry` that "never leave the machine". This telemetry must not read them, despite the name.
- [RFC 0058](0058-timeline-editor-roadmap.md) keeps media analysis and transcripts on the computer.
- [RFC 0055](0055-cloud-account-and-team-inbox.md) and the READMEs say local screens and requests are unchanged without a cloud base URL. Phase 1 has to amend that sentence for authors who opt in.
- The website's analytics RFC says it stores nothing in the browser. Phase 1b needs an amendment there.

Neither README had a privacy section. Phase 1a added one with the event list, and amended the sentence about RFC 0055.

## Phase 0, as built

Useful without telemetry: a bug report can now name the build.

- **Version.** `apps/desktop/package.json` holds the one product version. `scripts/build-info.mjs` compiles it into the daemon, the local web UI and the desktop shell, and `runtime/build-info.ts` reads it. studiod reported a fixed `0.0.0` before. It has one side effect outside the handshake: the real version is now the `productVersion` in exported project packages, and it also travels in the manifest of a cloud transfer (`services/studiod/src/transfers.ts`). Authors start both themselves, the field existed before with the value `0.0.0`, and neither is telemetry. Code that runs unbundled, such as unit tests, reports `0.0.0` and `dev`.
- **Channel.** Every build is `dev` unless `dist:mac` or `dist:win` is given an explicit version (`--version` or `VIS_DESKTOP_VERSION`), as the release workflow does. The channel then follows from that version: a semver prerelease is `preview`, anything else `release`. `package.mjs` passes the version to its builds in `VIS_BUILD_VERSION` together with the flag `VIS_PACKAGE_BUILD=1`, and first removes every inherited spelling of either. Without the flag the version is ignored, so a source build stays `dev` whatever the shell exports. A package made without a version stays `dev` too.
- **System version.** The desktop app hands Electron's `process.getSystemVersion()` to the daemon it starts, in `VIS_OS_VERSION`. `runtime/os-version.ts` reduces it to a major version: 15 for macOS 15.6, 11 for Windows build 22000 and later, 10 below that. On macOS `os.release()` is the Darwin kernel's version, so it is never used; a daemon started from a terminal there reports no system version. Windows can fall back to it, because it has the real build number. Linux has only a kernel version and reports none.
- **Handshake.** `runtime.hello` may return `buildChannel`, `osPlatform` and `osVersionMajor`. All three are optional and `PROTOCOL_VERSION` is unchanged. A client reads a value it does not know as absent; `openStudiodLink`, the connection of the desktop app and the local web host, applies the schema to these three fields.
- **Page.** `<html>` carries `data-app-version` and `data-build-channel`. The desktop app logs a warning when the daemon it joins has another version.

**Left for Phase 1.** The surface and opt-out declaration in the handshake parameters, because nothing would read them yet. The hosted page also gets no version or channel here: its bundle must be a pure function of the source, with no environment values. Its commit is already in its URL, and Phase 1b gives it its build version and channel.

## Phase 1a, as built (desktop client)

| Part | Where |
|---|---|
| Event list, limits, consent and RPC schemas | `packages/protocol/src/telemetry.ts`; shared rows in `telemetry-fixtures.json` |
| `telemetry.db` | `packages/storage/src/schema/telemetry.ts`, own migrations |
| Ledger, flags and queue; delivery; consent; hooks | `services/studiod/src/telemetry-store.ts`, `telemetry-sender.ts`, `telemetry-consent.ts`, `telemetry.ts` |
| Declaration, second start; startup report | `apps/desktop/src/launcher.ts`; `startup-report.ts` |
| Question and Settings section | `apps/web/src/client/Telemetry.tsx` |

- **RPC.** `preferences.get` / `preferences.set` carry `telemetry: { choice, generation, noticeVersion }`. `locale` stays required, a call without `telemetry` leaves the consent alone, and a client cannot send `generation`. `telemetry.record` takes `startup_finished` and `day_active`; the daemon sees everything else itself. `telemetry.status` returns the state and up to 50 queued rows. All are UI only.
- **Handshake.** `runtime.hello` takes an optional `client: { surface, appVersion, telemetry: 'allowed' | 'opted_out' }`. A value the daemon does not know reads as silence. The answer has `telemetry: true` only where the daemon can collect. Only the desktop app declares itself; the standalone web host and the development client stay silent, as decided above.
- **An app speaks only for a daemon like itself.** A release daemon can outlive its app and be joined by another build. A dev build, one without an endpoint and one whose version is outside the grammar therefore declare nothing, which turns that daemon's telemetry off. An opt-out variable is always declared.
- **Second start.** It only focuses the running app, so it hands over its own declaration through the single-instance lock. Anything but "allowed" makes the running app declare an opt-out, on a new connection at once and on every later one. An older app hands over nothing, which counts as no.
- **Generation of a consent.** The end of a yes raises it: a withdrawal, or a new answer after the text changed. A first "no" has nothing to invalidate. A consent that cannot be read counts as undecided and never stops the daemon; the next answer continues from a generation that was never used.
- **`telemetry.db` belongs to one generation.** Withdrawing empties every table, then deletes the file. A deletion can be refused, and emptying can fail too, so opening the file under another generation empties it first. Rows, flags, acquisition and activity of an earlier consent are never read.
- **`telemetry.db` is not opened before a launcher has declared itself in this run.** What the daemon sees until then, such as a migration or a recovered job, waits in memory, at most 1,000 entries, and is dropped if the launcher says no. With an opt-out in its own environment the daemon empties the queue when the first connection arrives.
- **Deadlines hold at every read.** A row of 14 days is neither sent nor shown, and an operation past its 72 hours or 14 days closes as it stood, whatever happens to it later. The regular pass only tidies up.
- **A 410 is kept in the `app.db` settings,** as the version it named. Withdrawing consent deletes `telemetry.db`, and turning the switch off and on must not revive that version.
- **Replays are not operations.** A save or restore that is answered from the record of an earlier request is not counted again.
- **A launcher that says no** empties the queue and ledger but keeps the flags: rows already delivered count this profile as exposed, and a second first exposure would count it twice. Exposures that were still queued are marked as never delivered, so their keys send no more flags. Turning the switch off deletes the whole file, flags included.
- **The question** is a dialog without a primary button. Escape closes it without an answer, and the next start asks again. It does not appear after an opt-out, nor in a build without an endpoint, which also has no Settings section.
- **Added to the rows:** `provider_exposure_age`. The per-provider pair has its own first exposure, and the server finds a cohort as day minus age, so the age of the headline key would put it in the wrong one.
- **Provider.** A listed service counts as itself only at an address from its own region list. Behind any other URL it is `custom`; the URL is compared and never stored.
- **Surface of a batch.** Shots of a storyboard batch are submitted by a timer in the daemon, so they have no surface, also when the author started the batch.
- **Project operations.** `open` is the first time a project opens in a daemon run. A refusal, such as a revision conflict or a missing project, is not an outcome. `migrate` covers the migration at daemon start; one that runs inside a restore counts as that `restore`. A failed migration stops the daemon before a launcher connects, so it is not reported, like every failure before the daemon is attached.
- **Exports** are timeline renders, MOV files, editable timelines and chapter files. Copied text, project packages and work backups are not exports.
- **Setup** uses answers the app already had: the Agent and service lists its own screens asked for, and whether ffmpeg came configured. What nobody asked is `unknown`, and so is an Agent the app lists without checking that it is installed.
- **The 50 ms limit** applies to writes beside a product operation. Checkpoints, which can sync the disk, run only after a flush.
- **Agents** cannot read `telemetry.db`: both macOS sandbox policies list it with the other databases.
- **Endpoint.** `VIS_TELEMETRY_ENDPOINT` is read by `scripts/build-info.mjs` while an explicit version is packaged, must be a plain https URL, and is compiled in. Packaging then refuses a version outside the grammar, since that app would silently never collect. The release workflow does not set it yet.

**Left before anything is sent:** the server route with its backup exclusion, the live sign-off of C020, the adviser's review of the consent text, and the variable in the release workflow. Windows was tested only through the shared code; the packaged app has not been run with an endpoint.

## Phase 1b, as built (hosted canvas)

| Part | Where |
|---|---|
| Rows and sender | `packages/protocol/src/telemetry.ts`; `telemetry-hosted-fixtures.json` holds the server's own hosted cases |
| Buckets, flags and retention, shared with the daemon | `packages/protocol/src/telemetry-rules.ts` |
| Consent, browser signals, where it applies | `apps/web/src/browser-host/telemetry-consent.ts` |
| Queue rules; IndexedDB; hooks and delivery | `telemetry-queue.ts`, `telemetry-db.ts`, `telemetry.ts` beside it |
| Question, button and dialog | `TelemetryConsent.tsx` beside it |

- **Build.** `build:browser-host` makes a `dev` build without telemetry, still a pure function of the source. A release of the website sets three variables: `VIS_PACKAGE_BUILD=1`, `VIS_BUILD_VERSION=<version>` and `VIS_HOSTED_TELEMETRY=1`. The build fails if the version is outside the grammar. The address is the constant `/v1/app-events`, because the page may reach only its own origin. The website's release does not set the variables yet.
- **Where it applies.** Only in a page framed by its own origin, as the website embeds it. It stays out of the way inside Desktop, which is recognized by the app's bridge in any parent page or by Electron in the browser's name. Opened alone, the page has no question and no button.
- **The question** is a bar above the canvas, not a dialog. It takes its own space, takes no focus and can wait. Its two buttons look the same. It appears at most once per page load.
- **The way back** is a small **Usage data** button in the free bottom-left corner of the canvas. It opens the switch and the queued events. With `DNT` or `Sec-GPC` the button stays and says why nothing is collected.
- **Stored before an answer: nothing.** The answer is `vis.telemetry.consent` in `localStorage`; the IndexedDB database `vis-telemetry` exists only while the answer is yes. A no deletes it. The stored answer is read again before every write, inside its transaction, and before every request. `vis.telemetry.pace` holds the times described under Requests. It is removed after a request that succeeds; a tab that is closed while it sends can leave its claim behind, which ends by itself.
- **A no always counts at once.** Timers and the request in flight end before anything is stored, and the queue is deleted whatever `localStorage` answers. When there is no room for the no, the old yes is removed, which is undecided and therefore off in every tab; the question then comes back at a later visit. If even that fails, this page stays off and says that the choice could not be saved.
- **Generations** start at a random number and are raised when a yes ends; 0 means that nobody has agreed yet. The consent record can be cleared while the queue remains, so counting from 0 again could have handed an old queue to a new yes.
- **Rows read back are checked again.** The database is a file of the browser that can be damaged or edited. Each row goes through the event list on every load and is written out anew, since text can hide a second value for a key. Its size, ID and gate are worked out again, and a row that fails is dropped. Only committed rows are sent.
- **`DNT` and `Sec-GPC` are asked at every step.** One that is switched on while the page is open aborts the request, deletes the queue and ends collection until the page is loaded again. A 403 with `privacy_signal` does the same, for a browser that sends the header but does not tell the page. Any other 403 is retried later.
- **No ledger.** A page has nothing that could finish an operation after it closes, so a row is written when the outcome is known. An export that was running when the page closed is not reported, and there is no `not_observed`.
- **Connect** is the first connection of a page load; reconnects are not counted. `stage` is how far it got: `ticket`, `socket` until the handshake, then `snapshot`. A refusal, such as a lost membership, is `failed` with `other`; everything else is `unavailable`. The rate therefore includes links that people may no longer open.
- **Exports.** Format and length are read when the export starts, since the timeline can change meanwhile. A refused request is not an outcome. When the connection drops during an export, the host goes on and the page cannot know the result, so it is `unknown`.
- **Requests** hold at most 32 KB, not only the last one, because any of them may turn out to be the last. They carry `credentials: 'omit'` and no referrer. Tabs take turns with a Web Lock. A tab that is closing cannot wait for one, so every sending tab also writes a claim of five seconds that the others respect, and a backoff applies to all tabs. Two tabs that close in the same instant can still both send; `event_id` removes the duplicate. When a page is hidden, it sends one batch from memory, without waiting for IndexedDB. If a row was still being written at that moment, such as an export that ended just before the tab was closed, a second batch follows when the page lives long enough.
- **A 410** is kept in `localStorage` as the version it named, apart from the consent, so the switch cannot revive it.
- **Cohort.** The first yes in a browser is `fresh` and any later one `reset`. A page cannot tell whether someone used the canvas before.
- **Fixed for both clients:** a timeline with sound only was reported as `mp4`, although it is written as `m4a`.

**Left before anything is sent:** everything listed for Phase 1a, the three variables in the website's release, and its privacy notice.

## Phases

| Phase | Scope | Exit gate |
|---|---|---|
| **0. Prerequisites** | This RFC; real version, channel and system version | A packaged build reports correct values |
| **1a. Desktop** | Consent, lifecycle, `telemetry.db`, ledger, 6 events, server route with late rollups, saved queries, privacy notice | All fixtures that apply pass, and the live host checks are done |
| **1b. Hosted Web** | Its consent and sender; ready, connect, export, active days | The same fixtures where they apply. Phase 1 is complete only now |
| **2. Enrichment** | The other 6 events, Desktop with hosted projects, admin page | Phase 1 data has informed a decision, and each new event has an owner |

**Accepted limits.** Startup failures before attach stay invisible; use `studiod.log` and issue reports. One person on Desktop and hosted Web is two profiles. The endpoint is public and events can be forged, so figures give direction and are never published as claims.

**Out of scope:** crash dumps, session replay, A/B tests and per-user views.
