# RFC 0064: First-run guide and starter sample

Status: Phase 1 implemented (2026-12-29). Usage events are a later phase with its own conditions, listed at the end.

## Problem

A new author met an empty canvas in a project they had not made, with no hint of what belongs on it, whether a generation service or an Agent was ready, or where projects come from.

## What it is

A first run opens a small finished scene, the **starter sample**, and a guide of four steps beside it. Every step can be skipped with one click, and nothing covers the canvas.

1. **Explore.** Three cards in a frame, three pictures in the Library and a read-only demo session. No key, no download.
2. **Check services and Agent.** Two rows say what was found, with a way to set up what was not. Continuing without either is always possible.
3. **Place an asset.** Drag the umbrella from the Library, click **Place on canvas**, or let the guide do it.
4. **Create a project.** The guide points at the project switcher.

The project switcher opens the sample and guide again at any time. The guide does not present the tool bar, the board, organize suggestions, skills, the proxy, media hosting or the shortcut list; each of those introduces itself where it is needed.

## Who sees it

Startup decides once, holding the daemon's lock and before it listens, and stores the answer. A profile counts as existing if `app.db` was there before this start, if it holds any project including deleted ones, a saved language or an answer about usage data. An existing profile is never interrupted and gets no sample. No credential store is read for this.

`main.ts` makes the default project only for a profile that neither starts nor stays with the sample.

The first real project ends a first run, however it was made: `graduate` runs when the project list changes and when the guide's state is read.

## The record

One JSON value in `app.db` settings, `ui.onboarding.v1`, shared by every window of the data directory: status (`unseen`, `in_progress`, `completed`, `dismissed`), step, completed steps, the sample's ID and a revision. Every change names the revision it is based on and a stale one is refused. A replay is one window's own and never changes the record.

`onboarding.get`, `readiness`, `openSample`, `advance`, `finish` and `removeSample` are UI-only. `events.onboardingChanged` carries the new revision.

## The sample

The sample is an ordinary project (`kind: 'project'`) to every canvas service, so editing, events, undo and revisions work unchanged. A separate setting, `ui.onboarding.samples`, says which project it is. It is written with the project row and cleared with it, so a guide record that is damaged or comes from a newer version never turns the sample into a project that can run. Startup restores a lost identity from the row, whose folder contains its own ID.

The ID in the guide's record is only a hint. A project is shown, filled or deleted as the sample when it is in that setting and is registered in the sample's own folders, and this is checked again in the transaction that acts. If the guide is missing or names another project, the only project that qualifies is taken and stored under a new revision. If it is not clear which one is meant, opening and removing answer `sample.ambiguous` and nothing is touched. Its files lie in `<data dir>/sample/<id>/project`, never in the author's projects folder.

It is live but listed nowhere: `registry.liveIds()` includes it, while `space.list`, Home, the inbox, execution limits, work across projects, Recently deleted, default folder names and `registry.list()` do not. The browser remembers nothing of it as a project: not the last project, the address, Home's visits or the choice of canvas or board.

**It runs nothing.** Two layers, both refusing by default:

- **Gateway.** `SAMPLE_ADMITTED` in `method-scopes.ts` lists the few reads and canvas edits that may reach the sample. Anything else is refused with `sample.local_only`, whether the call names the sample anywhere in its parameters or runs against the open project. The ordinary deletion methods answer `sample.use_dedicated_removal`.
- **Services.** `openSpaceHost` with `localOnlySample` replaces generation, script batches, work items, sessions, hand-over and the Agent runtime with versions that refuse all but a few reads, creates no adapter, starts no scheduler and reports nothing to telemetry. Series, packages and transfers refuse it in the registry.

**Making it** takes four stages: reserve the project row and its identity in one write, store the pictures, register them and place the cards in one transaction, then publish. Asset IDs derive from the sample's ID, so a retry after a crash finds what exists and adds nothing twice. The starting cards are not in the undo history.

**Removing it** happens only through the project switcher and a confirmation. Skipping the guide or creating a project never removes it. If another window shows the sample, the author is told and asked again. The question is about one sample in one state: if either changes, the dialog closes and nothing is removed.

The removal holds the lock of project changes from its first look at the folders to the end, so no project can be registered in between. A project folder inside the sample's folder stops it. Right before it goes on record it checks the revision and the other windows again. The record (`ui.onboarding.samplePurge`) is written before the first file goes; from then on the sample cannot be opened, and the project row, the identity and that record go together at the end. An interrupted removal is finished at the next start, after the folders have been looked at again. If they cannot go, the app starts and the sample stays closed until a retry works. Removing the sample during a first run also ends the guide.

## Readiness

The daemon answers, because `agents.list` cannot tell a found Agent from one that has no check. A service counts when it is not built in, is available and has the key it needs. For Agents, `detected` beats `unknown` beats `missing`. The guide never moves on by itself, shows unknown as unverified, and offers the install instructions for unknown and missing alike: one Agent without a check is enough to hide that no other was found.

## Order at the start

The sample opens without waiting for the question about usage data ([RFC 0063](0063-telemetry.md)), because that question itself waits for an open project. The guide appears only when it is known that the question is settled: answered, closed, or never asked in this build.

## Where the guide stands

`guide-layout.ts` measures undo, the tool bar, the zoom bar and what a floating dock covers.

| Canvas in view | Steps 1 to 3 | Step 4 |
|---|---|---|
| 1120 px or more | lower left, beside the tool bar | below the switcher, beside undo |
| 360 to 1119 px | lower left, above the tool bar | the same |
| under 360 px | inside the open dock; with the dock closed, one button above the controls | the floating dock closes once to make room; below undo if there is none beside it |

Step 4 hides while the project menu, a context menu or a dialog is open.

## Telemetry

The guide and the sample send nothing, and opening or saving the sample is not counted as a project's. Before any event about the guide is added, all of this has to happen: a new `TELEMETRY_NOTICE_VERSION` with consent asked again, RFC 0063 and both READMEs, closed schemas and fixtures, and the server's side of the contract. Earlier steps are never sent afterwards.
