# Canvas core lessons

## Per-user undo must guard every field a presence step takes away

- **Symptom:** with host users, Alice undoes creating a node after Bob moved, retitled or rewired it, or placed a node in her frame; the undo succeeds and Bob's work disappears with the node.
- **Cause:** a presence step only restores `deletedAt`. With one shared stack Bob's later edit sat above Alice's entry and had to be undone first; with per-user stacks nothing stands between them, and the node-presence and slot-revision checks do not see layout, meta, inputs, generation settings or frame membership.
- **Instead:** for entries owned by a host user, record every non-slot field of the node at the time of the write (and a frame's member ids) and refuse with `canvas.history_conflict` when any differs. Layout steps also guard `frameId`, because moving a node back can pull it out of a frame someone else placed over it. Local `null`-user entries keep today's behavior.
- **Found in:** [RFC 0053 §2](../rfc/0053-collaboration-contract.md), `packages/canvas/core/src/undo.ts` and `collaboration-undo.test.ts`.

## A stripped SQLite copy still holds the deleted rows until it is vacuumed

- **Symptom:** a copy of `space.db` whose `DELETE`s emptied every local table can still show transcript text, job prompts and deleted node bodies when the file is read as raw bytes.
- **Cause:** SQLite only marks deleted rows free; their bytes stay in free pages, and the online backup API also copies the source header, so a copy of a WAL database stays in WAL mode and needs side files to open read-only.
- **Instead:** after stripping a backup copy, switch it to `journal_mode = DELETE`, drop `sqlite_stat*` and run `VACUUM` before it leaves the machine; test the result by searching the file bytes for stripped values. Import accepts only rollback-journal headers.
- **Found in:** [RFC 0054](../rfc/0054-project-packages.md), `services/studiod/src/project-package.ts` and `project-package.test.ts`.
