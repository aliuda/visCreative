# RFC 0054: Project packages

Status: implemented (2026-11-27), import hardening revised 2026-11-28. Builds on [RFC 0002](0002-sqlite-storage.md) (one `space.db` per project), [RFC 0027](0027-asset-library.md) (assets, settings, series) and [RFC 0053](0053-collaboration-contract.md) (`actor_user_id`).

## Problem

A project lives in one data directory on one computer. An author who wants to move a film to another machine, hand it to someone else, or keep a self-contained copy has no supported way to do so: copying `space.db` drags along Agent sessions, transcripts, generation jobs, undo stacks and local paths, and nothing checks a copy that comes back.

This RFC defines a portable **project package**: a folder that carries the work and leaves the local machinery behind. Export works offline. Import treats every package as untrusted input, so the same format can also be exchanged with any other host that speaks it.

## Product principle check

- **Mechanism, not taste.** The package moves content as it is. Nothing is reordered, summarized or judged.
- **The author's work is protected.** Export never changes the project. Import always creates a new project and never touches an existing one; a refused package leaves nothing behind.
- **No inference behind the author's back.** The privacy checklist only points at text that looks like a path, an address or a key. It never blocks, never edits content, and never shows a suspected secret in full.
- **Default paths stay optional.** History is included by default and can be left out; export and import are plain actions in the project menu.

## Package format (format version 1)

A package is a directory, by default named `<project name>.visproject`:

```
manifest.json
project.db
blobs/<first two hex digits>/<sha256>
```

`blobs/` uses the same hash-addressed layout as a project's own blob store, so import copies files without renaming them. Nothing else belongs in a package: no other files, no SQLite side files (`-wal`, `-shm`, `-journal`), and no links.

The package folder is named after the project through one rule shared with imported project folders: separators, `:`, `*`, `?`, `"`, `<`, `>`, `|`, control characters and unpaired surrogates become `-`; leading and trailing dots and spaces are removed; reserved Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1`–`COM9`, `LPT1`–`LPT9`, with or without an extension) get a `_` prefix; the result, prefix included, is at most 120 characters and 200 bytes in UTF-8, cut between characters before trailing dots and spaces and reserved names are looked at, and an empty result becomes `project`. The rule is `safeDirectoryName` in `packages/protocol`. Since 2026-12-27 new projects use it too ([RFC 0008](0008-projects-and-workspaces.md)). The resolved path must stay inside the chosen folder.

### manifest.json

```ts
{
  formatVersion: 1,
  productVersion: string,     // studiod version that wrote the package
  storageMigration: number,   // idx of the newest space.db migration applied to project.db
  projectName: string,
  exportedAt: number,
  counts: { nodes: number, assets: number, versions: number },  // live nodes incl. frames, assets, slot revisions
  blobs: [{ sha256: string, size: number }],
  totalSize: number,          // project.db bytes + every blob
  options: { includeHistory: boolean },
}
```

The schema is `ProjectPackageManifest` in `packages/protocol/src/project-package.ts`; unknown keys are refused.

### project.db

Export copies the open `space.db` with the SQLite online backup API, then strips the copy: every local-only table is emptied, local columns are cleared, the copy switches to a rollback journal and `VACUUM` rewrites every page so stripped rows do not survive in free pages. The full schema is kept, so a package has exactly the product schema at `storageMigration` and local tables are present but empty.

## What moves and what stays local

**Moves**

- Live nodes and frames with position, size, `z`, frame membership, inputs, titles, categories, purposes, formats, shot links, export links and generation settings.
- Every live slot, including prompt slots, with its current content.
- Slot version history (on by default). Older versions keep their content and writer kind; the links to local generation jobs, providers, models and the prompt actually sent are not carried, because the jobs stay local.
- All assets with their versions, blobs, author labels (display name, category, tags, which fields the author set) and media metadata, including the name of the imported file, never its folder, and its start timecode (RFC 0058 2.4). Fonts the author installed are font assets and move with them; the checklist lists them and marks the ones timelines use.
- Shot labels of video versions (RFC 0058 2.2) with their time range, text and whether the author or an Agent wrote them last. The writing session is cleared.
- The author's timeline comments (RFC 0058 2.6) with their time, text and resolved state, with or without history. The table holds no person or session.
- Live settings (characters, scenes, props, styles) and their member assets. A setting linked from a series already holds project copies of its media; the package keeps it as a standalone setting and drops the series link.

**Stays local**

- Agent sessions, their work directories, messages and transcripts; agent instances and turns.
- Work items, work messages and the board.
- Generation jobs, attempts, outputs, delivery bindings, input snapshots, media tasks and script batches.
- Pending Agent proposals of every kind (settings, text, scene, organize, timeline) and library organize runs.
- The event log, undo stack, idempotency keys and contract migration markers.
- Deleted nodes, slots and settings (they only serve the local undo stack), operation descriptions, and series links.
- Cached previews (waveforms, filmstrips, posters), preview proxies, detected shots and the media search index; they are rebuilt from the blobs on demand.

**Actor normalization.** Operations keep only the writer kind. `actor_session_id` and `actor_user_id` become `NULL` on export and again on import, and so does `slot_revisions.actor_user_id`: an imported local project has one author (RFC 0053 `null` stack), and Agent writes stay marked as Agent without a local session. A script's owning `sessionId` becomes `null`.

## Pre-export checklist

`space.exportPreview` returns, without changing anything:

- counts of what moves (nodes, frames, slots, current and older versions, assets, asset versions, settings, fonts) and what stays (sessions, work items, work messages, jobs, media tasks, script batches, proposals, library runs, events, undo entries), and the bytes of every blob that moves;
- bundled fonts, each with `usedByTimelines`;
- non-blocking warnings, each naming the place (`node`, `entity` or `asset` with its id and label), whether the match exists only in older versions, and a redacted excerpt. Kinds:
  - `path`: Windows drive paths, UNC shares, `~/…` and absolute POSIX paths under common roots (URL paths are ignored);
  - `email`: shown as the first character and the domain;
  - `secret_like`: `sk-…`, `AKIA…`, `ghp_…` (and other GitHub token prefixes), and long tokens that mix upper case, lower case and digits with high entropy. Shown as the first four characters and the length only.

Windows paths match with either slash; an address with a very long domain is shortened to the 80-character excerpt limit.

The scan covers node titles, categories, frame titles and generation settings, every moving slot revision (text bodies and every string inside script, timeline, previz and scene documents, walked to a depth of 64), setting names and descriptions, asset labels, imported file names, shot labels and timeline comments. The list stops at 200 entries and says so.

## Untrusted import

`space.importPackage` never mounts a package. In order:

1. The package path must be an absolute directory. `manifest.json` must be a regular file of at most 8 MiB that parses as `ProjectPackageManifest`. A `formatVersion` or `storageMigration` newer than this build is `space.package_too_new`; `storageMigration` below 36 (the level packages were introduced at) is invalid; more than 100,000 nodes is `space.package_too_large`.
2. The folder holds only the regular files `manifest.json` and `project.db` and, optionally, a real `blobs` directory. `blobs/` holds only real directories named by two lowercase hex digits, each holding only regular files named by a hash with that prefix, and the files on disk are exactly `manifest.blobs`. Any link (symbolic link or directory junction), side file or stray entry is refused. Entries are listed without following links.
3. `project.db` must be a regular file of at most 2 GiB, and `project.db` plus every listed blob at most 64 GiB (`maxTotalBytes`), both as the manifest states and as measured on disk (`space.package_too_large`). It is streamed into the hidden import directory; the copy stops the moment it passes the limit and is measured again afterwards. It must start with the SQLite header in rollback-journal mode.
4. The copy is opened read-only with `trusted_schema = OFF` and `query_only = ON`. `PRAGMA integrity_check(1)` must return `ok`.
5. `sqlite_master` must equal, entry for entry, the schema this build produces at `storageMigration` (built from the shipped migrations). Unknown tables, columns, indexes, triggers and views are refused. `__drizzle_migrations` must hold exactly the product's migration hashes.
6. Every local-only table must be empty, and `PRAGMA foreign_key_check` must pass.
7. Only the portable tables are read. Every value of every column is validated by the `PACKAGE_COLUMNS` zod schemas in `@vis/protocol`; JSON documents (node generation, shot and export links, frames, asset label fields, setting refs, scripts, timelines, previz and scene documents) go through the product's own document schemas and are stored as validated. A JSON column nested deeper than 32 levels (`maxJsonDepth`) is refused before it is parsed, and node generation settings are limited to 64 KiB (`maxGenerationBytes`). Deleted rows are refused; local columns are normalized to `NULL`. Cross-row rules the schema cannot state are then checked:
   - content matches its slot type;
   - a slot with `current_revision = 0` has no revisions, and any other slot has that revision and no newer one;
   - only frame nodes carry a frame document, a node's `frame_id` names a frame other than itself, and following `frame_id` never loops (frames may sit inside larger frames);
   - no node is its own input;
   - timelines (clip sources and caption fonts), previz panels (underlay, sketch, image, blockout), scenes (model objects and view stills) and setting refs only name asset versions in the package, and a setting's pending source node exists;
   - every `blobs` row is used by an asset version.
8. Manifest counts, the blob list and `totalSize` must match the database exactly. Every blob is a regular file at its hash path whose size and SHA-256 are verified while it is streamed; a blob that grows past its listed size stops the copy at once.
9. The validated rows are inserted, in one transaction with deferred foreign keys, into a brand-new `space.db` created by the product's migrations at the package's level, which the normal open then migrates forward to the current level.
10. Only then is the directory moved into place and the project registered in `app.db` under a new id, with a fresh project folder and display name that share one suffix: `<name>`, then `<name> (2)`, `<name> (3)`, … The first `n` is taken whose folder is free under the projects directory and whose display name no registered project uses (compared case-insensitively, including projects whose folder lives elsewhere and projects in the trash), so an imported copy never shows up in the project switcher under the same name as its source. Project names are at most 200 UTF-16 code units (`PROJECT_NAME_MAX`); when the suffix would exceed that, the name before it is shortened (never inside a surrogate pair, trailing spaces trimmed), so a copy can be exported and imported again. The folder name follows the package naming rule above, must resolve inside the projects directory, and is claimed with a non-recursive create so concurrent imports never share one; the display name is checked again inside the registering transaction, and an import that lost the name to a concurrent one releases its folder and takes the next suffix. The `requestId` is checked again after the rebuild, before each folder is claimed, and inside the registering transaction: a concurrent retry that finished first wins, and this attempt removes what it built and returns the same result. Author skills marked for new projects are added as for `space.create`.

Any failure removes the import directory and every file it created, registers nothing, and returns `invalid_params` with one of three stable reasons: `space.package_invalid`, `space.package_too_new` or `space.package_too_large`. `params.check` names the failed check for diagnostics (`files:unexpected`, `schema`, `local_rows:<table>`, `rows:<table>.<column>`, `references:frame`, `blobs:hash`, `counts`, `total`, …). A package file that cannot be read (permissions, a link loop) is `space.package_invalid` with `files:unreadable`.

## Contract

| Method | Callers | Params | Result |
| --- | --- | --- | --- |
| `space.exportPreview` | UI | `{ spaceId }` | `ExportPreview` |
| `space.exportPackage` | UI | `{ spaceId, targetDir, includeHistory = true }` | `{ path, manifest }` |
| `space.importPackage` | UI | `{ requestId, path, name? }` | `SpaceSummary` |

All three are registered for `ui` only. An Agent caller is refused by the method registry with `forbidden` (`runtime.caller_forbidden`), whatever the prompt says. `space.importPackage` is idempotent by `requestId`. `space.exportPackage` writes a new folder inside an existing `targetDir` and never overwrites: a second export is named `<name> (2).visproject`.

## UI

- The project menu gains **Export project… / 导出项目…** in each project's actions and **Import project… / 导入项目…** under New project.
- The export dialog lists what moves and what stays with counts and size, an **Include version history / 包含版本历史** checkbox (on by default; warnings found only in older versions disappear when it is off), the bundled fonts, the privacy warnings, and the target folder (default: the projects directory).
- The import dialog takes the package folder and an optional project name. A refused package shows the localized reason and creates nothing; a successful import opens the new project. Retrying the same inputs reuses the request id; changing the folder or the name starts a new request.
- Neither dialog closes while its export or import is running. If the checklist cannot be read, the export dialog offers Retry.

## Implementation notes

### Server-side package contract

The server-side package build and rebuild interfaces are exported by `@vis/hosting`. A host building a package clears user identities (`actorPolicy: 'clear'`). The build contract defaults to `copyBlobs: true`. A host serving bytes separately can select `copyBlobs: false` and use the manifest's hash and size for each file.

On rebuild, `actorPolicy: { kind: 'local' }` clears user identities. With `{ kind: 'author', userId }`, user writes belong to that author. Agent writes retain their actor kind and have no session. Blob handling is either `{ mode: 'copy', blobsDir }` or `{ mode: 'external', present(sha256, size) }`. The latter requires every declared blob to be present at its declared size. The host validates the rebuilt database with the importer's checks and reads each blob's kind and MIME from the validated rows.

For inventory, `@vis/hosting` re-exports `inspectProject` from `@vis/storage`. It accepts an open project database or a path and reads one snapshot. It reports the stored migration level, distinct actor user IDs, and each referenced hash with its size, kinds and number of asset versions. Archived assets and older versions count. Hosts can apply stricter file limits on import. For example, cloud fonts are limited to 30 MiB and binary GLB models to 32 MiB.

Build takes a live project database path and writes a new package at `outDir`. Rebuild publishes a new file at `outDbPath`. Copy mode writes the verified bytes to `blobsDir` and verifies existing files by hash and size. External mode reads a package containing only the manifest and database and checks each digest against the caller's inventory. After an isolated rebuild, the receiving process calls `validateRebuiltProject` on its private copy with the expected actor policy and exact manifest blob set. It returns the distinct hash, size, kind and MIME combinations from the checked rows. Both rebuild and adoption validate portable rows one at a time. SQLite checks the combined byte length of each row against a 196 MiB limit before passing it to the validator. This allows up to 192 MiB of UTF-8 for a text revision of 64 Mi UTF-16 code units, plus room for its metadata. Adoption accepts up to 100,000 distinct blob descriptors, including alternate kinds and MIME values for the same hash. SQLite checks cross-row relationships, and adoption verifies the autoincrement state against a fresh database. The importer bounds manifest reads on an open regular-file handle and copies database and blob bytes through checked handles. The storage migration level is available as `SUPPORTED_STORAGE_MIGRATION`.

The server package also accepts a product database and asset store for timeline exports. `enqueueTimelineExport` records a queued task at the selected slot revision. After a host grants execution, `runTimelineExport` renders with the supplied tool launcher and the encode-only plan. The host persists the output bytes and passes the staged digest and reserved asset IDs to `finishTimelineExport`. A duplicate completion releases its staged blob lease and returns the recorded result. `failTimelineExport` records the reason on a refused or interrupted task.

### Desktop package implementation

- `packages/protocol/src/project-package.ts`: manifest, preview, method schemas, limits and per-column row schemas.
- `packages/storage/src/open.ts`: `latestSpaceMigration`, `openSpaceDbAtMigration` (a space.db migrated only up to a level) and `openSqliteFile`.
- `packages/hosting/src/project-package.ts` implements export, validation and rebuild. `services/studiod/src/project-package.ts` exposes the Desktop entry points. `project-package-privacy.ts`: the checklist. `space-host.ts` registers imports; `gateway.ts` routes the methods.
- A test fails when a migration adds a table or a column that is not classified as portable or local, so new storage forces a decision here.

## Not in this RFC

- Archives (a single `.zip` file) and streaming transfer between hosts. A host can wrap the folder in either.
- Merging a package into an existing project.
- Moving author skills, providers, keys or any app-wide setting. Skills follow the author's own library on each machine.
