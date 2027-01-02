# RFC 0065: In-app updates

Status: Phase 2 implemented (2026-12-30) for packaged previews. Installing from inside the app is compiled in but switched off on both platforms until its [gates](#gates) pass on a real packaged build; until then the app says that there is a new version and links to its release page. The website's part (serving and deploying the feed) is still to do as well; until the feed is published, a check reports that it could not reach the update service.

This replaces the update part of [RFC 0046](0046-desktop-app.md) step d1. Signing (step d2) stays open.

## Problem

An author learned of a new version only by visiting the website, and replaced the app by hand while the background service of the old version could still be running work.

## What the author sees

- **Settings, General, Version and updates:** the running version, the background service's version with a note when it is another one, one status line with one action, the release notes and page, and a switch for automatic checks. Where installing is switched off, nothing can be downloaded: the action is another check, beside a link to the release page. A check stays possible in every state in which an offer waits, because with automatic checks off nothing else would find that the offer was withdrawn or replaced. The link is advice to install by hand there, so it reads the feed first: it opens the newest version's page, none for a version that was withdrawn, and the list of releases when the feed cannot be read.
- **Header:** a gray text item while an update waits. It opens Settings and can be hidden for that version. There is no dialog, toast, system notification or animation.

Checking is automatic by default: 60 to 180 seconds after the start, then about every six hours. Downloading (about 280 MB) and installing happen only when the author asks. An install that is refused says what is in the way and never offers to stop or discard it.

## What is trusted

| Step | Rule |
| --- | --- |
| Feed | One compiled-in address, no redirects, JSON of at most 64 KB that passes the schema. The address of a package must equal the one the app builds itself |
| Download | Redirects are followed by hand, at most three, over HTTPS on the default port, only to `release-assets.githubusercontent.com` |
| Bytes | Exact size, and a SHA-256 that both the feed and `SHA256SUMS` on GitHub name. Both are read again at install, and the helper hashes the file once more before it opens it |
| Requests | A session of their own in memory: no cookies, credentials, referrer or cache, and the same headers for every author. `e2e/updater-wire.e2e.ts` reads them from the wire of a real Electron, on every hop, after servers have set cookies and asked for client hints. The session has no spell-check languages, because Chromium otherwise fetches a dictionary for the author's language when it creates one |

Two origins expose a change to one of them. They do not protect against somebody who controls both, or against a program that already runs as the author. Builds are unsigned, so this proves integrity, not a publisher.

Which updater a build has follows from its compiled-in channel: previews have the bridge, source and release builds none. Whether it may hand over is compiled in per platform (`UPDATE_HANDOFF` in `runtime/build-info.ts`). No variable, setting or feed can choose an updater, an address or a handoff. A profile with `VIS_DATA_DIR` installs no updates, so only one app writes the update files in `<data dir>/shell/updates/`.

## Installing

1. **Prepare.** Read the feed and the checksums again, ask the daemon what it is doing, look for other copies, hash the package, start the helper. Everything still runs, and Cancel works.
2. **Close.** Pause host transfers. Ask the page to save and lock itself, show a progress window, close the others the ordinary way, release the host's connections. Read the feed once more.
3. **Stop.** Ask the daemon to stop. Both its own yes and its proven exit are required; a crash or silence is not a yes.
4. **Hand off.** Check and hash again, authorize the helper, quit.

Any refusal or failure takes the authorization back and restores the page, the host and a daemon. A daemon that has agreed cannot take it back: it ends and a new one starts.

**Calling off can fail too,** and by then the windows are closed. So its parts do not wait on each other's success:

- The permission is taken back first and on its own, then the helper is ended. The app keeps hold of a helper until it has certainly ended, and starts no second one beside it. Only what was seen to work counts: a cancel marker that was written, a permission that was removed, or the system's word that there is none. A directory that may not be read proves nothing. When neither is certain, a notice on the page says that the installer may still open after the author quits. It is kept apart from the update's state, so no check replaces it, and stays until the author closes it or it is settled. The app tries again every 30 seconds and once more as it ends.
- The page, the host and a daemon are brought back whatever happened before.
- A withdrawal is written down as soon as it is read, before anything that can fail.

**Every wait has an end.** A daemon that hangs still accepts connections and says nothing. Connecting, its greeting, each answer, an opt-out on its way, the closing of the windows, the release of the host's connections and the recovery all have a limit, and Cancel ends the ones before the windows close at once. A socket that ran out of time is destroyed, and what arrives late reaches no later attempt. Whatever could not be observed counts as a refusal: only a refused connection or a missing socket shows that no daemon is there, never silence, and never a missing token, because the daemon listens before it writes one. A window that hangs and closes after all, once the update was called off, is replaced by a new one.

**Handoff.** On macOS the helper opens the disk image; on Windows it opens the visible installer without arguments, because `--updated` would stop running copies by force. The app never replaces itself. `UpdateEngine` keeps these mechanics apart from the policy, so a signed engine can take their place.

**The exit is the system's word.** Before it reports ready, the helper registers a wait on the app's own process (`caffeinate -w` on macOS, a process handle on Windows). `caffeinate` does not say when it is ready, so the helper waits until `pmset` lists the power assertion that it takes after the registration. A process list only confirms it, because a partial list looks exactly like an exit.

**Other copies.** Users of the installation are looked for in two lists, and each has to prove that it was complete before its silence counts. On macOS `ps` must succeed and show the first process and the helper. `lsof` is asked only about the app's executable, which the helper holds open itself, so it must succeed and name the helper; "nobody", a scan that broke off and a refused one all fail alike. On Windows both lists must show the helper, and the installer's registry entry is read so that a key that may not be read is not taken for a missing one. Hashing the package takes seconds, long enough to open the app again, so both lists are read once more after it and right before anything opens. Any doubt opens nothing.

## The daemon's side

`runtime.shutdown { reason: 'upgrade' }` now fails with `busy` while anything runs or another UI client is connected. The daemon says so in its handshake (`upgrade: { guard: 1, pid }`); an older daemon would simply stop, so it is never asked, and the author is told to restart the app.

One admission gate (`admission.ts`) counts every request and upload until it settles, and freezes in the same step in which it finds nothing to count. Only `runtime.activity` and `runtime.shutdown` are not counted, or an idle daemon could never agree. Turns, jobs, media tasks, batches, hand-overs, backups and transfer maintenance ask the gate where they begin; what they would have started stays stored for the next start. Paused batches and ones that wait for approval do not block.

## Second starts while the app closes

They open no editor and only bring the progress window forward. An opt-out from telemetry ([RFC 0063](0063-telemetry.md)) is taken over **before** that decision, sent over a short connection that never starts a daemon, and waited for before the daemon is asked to stop. That wait happens twice: before the connection for the request is opened, and again once the daemon has greeted it, because a second start can come in between. An opt-out that did not arrive is said once more, and if that fails too the daemon is not asked. Once the daemon has greeted, "nobody was there to tell" counts as not arrived. Later connections repeat it, so it also holds after a refusal or a restart.

## Unsaved input

Whatever holds input nobody else has registers with `useSaver` in `ui-kit`: the writing, scene, previz and timeline editors, messages typed for any session, prompts and titles on cards, dialogs, inbox replies and Settings. Under that lies a net: any other text field that was typed into and still holds changed text refuses the update, so a form nobody registered keeps the window open instead of losing its text. An editor that saves its own fields says so with `data-saves-itself`. The editors' own `beforeunload` checks are the second proof.

## Releases and withdrawal

The feed describes only the newest release and is published apart from the website, so a rollback of the site cannot bring an old one back. `sync-site --run-id` records sizes and hashes from the evidence of the run that built the release, and the time GitHub published it; recorded values are never replaced. A withdrawal needs `withdrawnReason` in both languages, uses what was recorded, and works when the files are already gone; without recorded files and time the newest release cannot be withdrawn this way, and `sync-site` says so before it writes anything.

The website owns the feed: its own script renders it from the release data and refuses an older version, an undone withdrawal and changed files. This repository has no second copy of those rules. `sync-site` runs that script after it has written the entry, and takes the entry back when the script refuses it.

An app remembers up to 50 withdrawn versions and never offers them again.

**The feed's address and fields are permanent** once a build that reads them has shipped: add optional fields only.

## Database downgrade guard

`openSpaceDb`, `openAppDb`, `openSeriesDb` and `openTelemetryDb` in `packages/storage/src/open.ts` inspect `__drizzle_migrations` before calling Drizzle's `migrate()` (after `reconcilePreMergeCompactMigration` on `space.db`). If a database already has an applied migration with `created_at` greater than the latest `when` in the build's shipped `_journal.json`, or more applied migrations than the build ships, the opener closes its SQLite handle cleanly and throws `DatabaseTooNewError` (`code: 'DATABASE_TOO_NEW'`). This prevents an older build from silently opening a database migrated by a newer version after a manual downgrade; `telemetry.ts` turns off for the run on `DATABASE_TOO_NEW` without deleting `telemetry.db`.

## Gates

A platform hands over only after its gates have passed on a real packaged build. Opening one is a one-line change to `UPDATE_HANDOFF`, reviewed together with that evidence. `selection.test.ts` compiles the selection the way a packaging run does and fails when a gate is opened without it.

| Gate | Needed for | Proves | Status |
| --- | --- | --- | --- |
| G3 | Windows | The helper's own cases, custom and non-ASCII paths, both registry scopes, refused elevation, a cancelled install | Open: they run only on Windows and have not run yet |
| G4 | Both | One full update from a real install, with an editor that refuses, a second profile, an older daemon and a slow quit | Open |
| G5 | macOS | Ordinary and handed-over Agents cannot write to `shell/updates/` | Passed (2027-01-02): verified under real macOS Seatbelt (`packages/workbench/core/src/full-reach.test.ts`) for all ordinary, verified Keychain `agy` and handed-over Agents across missing and existing `shell/updates/` files, renames, hard links, symlinks (including dangling links resolved in `canonical()`), APFS case aliases, `/System/Volumes/Data` and `/.vol` |

## Still to do

- **Website:** serve `/update-manifest.json` from its own folder without the page fallback, and deploy it with a compare-and-swap under the site's lock.
- **Packaged builds:** the evidence for gates G3 and G4 above.
