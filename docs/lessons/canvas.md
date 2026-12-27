# Canvas core lessons

## A preview response can arrive after events it already includes

- **Symptom:** the Organize overview opened as stale, or never went stale after a quick edit.
- **Cause:** events written before the preview transaction can be delivered after its response, and events written during the request can be delivered before it. Neither the arrival order nor a flag set while loading tells them apart.
- **Instead:** keep the highest event sequence and any connection gap seen since the request started. Compare them with the preview's `eventSeq` when it arrives, and afterwards mark the overview stale only for a newer sequence or a gap.
- **Found in:** [RFC 0052](../rfc/0052-canvas-layout.md#organize-overview-suggest-settings-and-frame-release-in-the-ui-2026-12-27), `packages/canvas/ui/src/CanvasView.tsx`.

## A matching layout digest can hide a changed setting

- **Symptom:** a preview still applies after its character was renamed or moved to another band.
- **Cause:** a single row can change its meaning without changing any coordinate. Projected script pointers can also keep naming a card after its main version changes.
- **Instead:** resolve exact versions and current projections in the same transaction. Compare the review token as well as the operation digest before writing.
- **Found in:** [RFC 0052](../rfc/0052-canvas-layout.md#local-pipeline-preview-and-frame-release) and `organize-pipeline.test.ts`.

## Growing a frame can change a distant card's parent

- **Symptom:** Tidy captures an outside note or changes a distant working document's frame. Undo can leave that document in the wrong frame.
- **Cause:** translating a frame preserves stored parents. A later layout batch containing any frame recomputes every live parent from geometry, including previously stale ones.
- **Instead:** check initial membership and project all final rectangles with the same center and area rules as the writer. Skip unsafe growth, then pack loose cards against the accepted bounds.
- **Found in:** [RFC 0052](../rfc/0052-canvas-layout.md#group-resolution-and-tidy-safety), `writeLayoutBatch` and `inPlace`.

## Agents only see an error's reason and params

- **Symptom:** diagnostics placed only in other `VisError` details fields (such as the failing patch op) reach the UI but never an Agent using `vis` or `vis mcp`.
- **Cause:** the gateway forwards all details, but the CLI and the MCP `toolError` keep only `code`, `message`, `conflicts`, `reason`, `params` and `hint`.
- **Instead:** put structured diagnostics an Agent must act on (`opIndex`, `opKind`, `clipId`, `path`) in `params` (strings and numbers), not in other detail fields.
- **Found in:** [RFC 0024 amendment 0024f](../rfc/0024-timeline-editing.md#amendment-0024f-atomic-timeline-patches-and-a-render-free-dry-run-2026-12-15), `packages/canvas/core/src/timeline-patch.ts`, `apps/cli/src/mcp-core.ts`.

## Per-user undo must guard every field a presence step takes away

- **Symptom:** with host users, Alice undoes creating a node after Bob moved, retitled or rewired it, or placed a node in her frame; the undo succeeds and Bob's work disappears with the node.
- **Cause:** a presence step only restores `deletedAt`. With one shared stack Bob's later edit sat above Alice's entry and had to be undone first; with per-user stacks nothing stands between them, and the node-presence and slot-revision checks do not see layout, meta, inputs, generation settings or frame membership.
- **Instead:** for entries owned by a host user, record every non-slot field of the node at the time of the write (and a frame's member ids) and refuse with `canvas.history_conflict` when any differs. Layout steps also guard `frameId`, because moving a node back can pull it out of a frame someone else placed over it. Local `null`-user entries keep today's behavior.
- **Found in:** [RFC 0053 搂2](../rfc/0053-collaboration-contract.md), `packages/canvas/core/src/undo.ts` and `collaboration-undo.test.ts`.

## A stripped SQLite copy still holds the deleted rows until it is vacuumed

- **Symptom:** a copy of `space.db` whose `DELETE`s emptied every local table can still show transcript text, job prompts and deleted node bodies when the file is read as raw bytes.
- **Cause:** SQLite only marks deleted rows free; their bytes stay in free pages, and the online backup API also copies the source header, so a copy of a WAL database stays in WAL mode and needs side files to open read-only.
- **Instead:** after stripping a backup copy, switch it to `journal_mode = DELETE`, drop `sqlite_stat*` and run `VACUUM` before it leaves the machine; test the result by searching the file bytes for stripped values. Import accepts only rollback-journal headers.
- **Found in:** [RFC 0054](../rfc/0054-project-packages.md), `services/studiod/src/project-package.ts` and `project-package.test.ts`.

## Undoing a removal must not take other people's later work with it

- **Symptom:** after a delegated agent's node is reverted and the revert is undone, Bob adds a prompt slot to the restored node or wires a new node to it; redoing the revert deletes the node, and Bob's prompt and input edge go with it. The same happens when a person undoes creating a frame after someone attached a new child to it.
- **Cause:** the history checks compared only what the entry itself recorded (slot revisions, node fields). A slot, consumer or frame member that appeared later was not in the record, so nothing noticed it.
- **Instead:** a step that removes a node records which slots and consumers it had (`createdSlots`, `createdRefs` in the inverse JSON, no schema change) and frame membership; `checkHistoryEntry` refuses with `canvas.history_conflict` and `reason: 'slots' | 'references' | 'members'` when anything new depends on the node. A member counts as recorded when an earlier step in the same entry restores it (a `frameId` step, or a layout step whose record shows the node in this frame), so Organize and frame undo keep working; entries written before the fields existed skip only the slot comparison.
- **Found in:** RFC C019 搂6.3 (the delegated-agent lane), `packages/canvas/core/src/undo.ts` and `delegate.test.ts`.

## Keep host-only actors out of the exported `Actor`

- **Symptom:** adding the C019 delegate actor to `Actor` in `apply.ts` broke typechecks in studiod (`media-tasks.ts` read `actor.sessionId` for every agent).
- **Cause:** `Actor` is the public type every service accepts; widening it lets any caller pass a delegate past the effects guard.
- **Instead:** the delegate lives in `ApplyActor`, used only by `applyOps` and the script helpers; `applyDelegateEdit` is the only code that builds one.
- **Found in:** `packages/canvas/core/src/apply.ts`, `delegate.ts`.

## A recorded fact is evidence only while nothing has touched it since

- **Symptom (C019 C2 review):** Bob detached and reattached an input after Alice undid a deletion; Alice's redo still passed and hid Bob's input. A frame Undo deleted a frame and shrank an image another write had grown into it, because the entry had laid the image out earlier.
- **Cause:** the guard treated "this consumer was recorded" and "this entry has a layout step for the node" as proof. Detaching and reattaching leaves an identical edge row, and a layout step says nothing about which frame the node sat in.
- **Instead:** record what makes the fact checkable later: each recorded consumer's `layoutRevision` (`refRevisions`, bumped by every input change) and each laid-out node's frame (`layoutFrames`). Exempt only when they still match; records without them fail closed.
- **Found in:** `packages/canvas/core/src/undo.ts`, `delegate.test.ts` (C2 review round 1 regressions).

## Side effects of a slot write belong to someone's history

- **Symptom:** a delegated agent filled an empty image slot linked to a pending setting; the setting adopted the image as its cover and every script using it got a system revision. Reverting the agent's operation left both behind.
- **Cause:** `writeSlotRevision` adopts pending entity images for every writer, and those writes are outside the operation's change record.
- **Instead:** a delegated write (agent kind with an owner) never adopts, and neither does history replay (undo, redo, revert pass `adoptEntityImage: false`); the setting stays pending until a person fills the slot. Any new cascade from a slot write needs the same question: can the writer's own Undo or revert take it back?
- **Found in:** `packages/canvas/core/src/write.ts`.

## Measure the rectangle a node will really take

- **Symptom:** an agent's 160-wide square image was refused as `crowded_region` by frames below its real bottom, while a create moved off an occupied spot was checked against frames where it asked to go, not where it landed.
- **Cause:** the guard re-derived the size and position instead of using what `applyOps` does (aspect-scaled media height, collision relocation).
- **Instead:** `applyDelegateEdit` applies once in a savepoint that always rolls back, reads the created rectangles, captures their frames, applies for real and checks the rectangles repeat.
- **Found in:** `packages/canvas/core/src/delegate.ts`.

## A delegated export's operation must exist before its asset version, and its output must stay out of its own lane

- **Symptom:** registering a grant's timeline export in the human order (asset version, then `applyOps`) fails with a `FOREIGN KEY` error. With the order fixed, the exporting grant could then overwrite its own output through `canvas_edit`.
- **Cause:** `registerVersion` appends an `asset.versionAdded` event that names its operation, so the operation row has to exist first. The output node's removal goes to the grant's lane so an editor can revert it, and `isWritableBy` treats any slot whose last write is in a grant's lane as that grant's.
- **Instead:** insert the agent operation first and pass it to `registerVersion`. Then call `applyOps` with the internal `delegatedExport` option, which reuses that operation and the fixed node ID, skips the person's Undo and records only the node removal in the lane. `slotOwnership` reports `exportOutput` for any node with `exportOf`, and every delegate write to it is refused with `cloud.content_protected` before the lane check.
- **Found in:** RFC C019 C3b 搂4.4, `packages/hosting/src/timeline.ts`, `packages/canvas/core/src/apply.ts`, `delegate.ts`, `timeline-mcp.test.ts` and `delegate.test.ts`.

## A column inside a drizzle `sql` select field is not qualified

- **Symptom:** the 1.3 author-cut guard never fired. `timelineReviewState` returned null for a timeline the author had created, so Agent writes to the author's cut went through.
- **Cause:** in `` select({ x: sql`(SELECT 鈥?FROM slot_revisions r WHERE r.slot_id = ${s.slots.id})` }) `` drizzle renders the column as a bare `"id"`. Inside the subquery that name binds to `slot_revisions.id`, not to the outer slot, so the count and the user-revision check never match.
- **Instead:** bind a known value as a parameter (`r.slot_id = ${slotId}`), or write the qualified name in the SQL text. Cover such queries with a test that expects a positive result, not only the empty case.
- **Found in:** [RFC 0058 Phase 1.3](../rfc/0058-timeline-editor-roadmap.md#phase-13-implementation), `packages/canvas/core/src/timeline-review.ts`, `timeline-review.test.ts`.
## A unique index on an order column fails in the middle of a reorder

- **Symptom:** moving a chapter fails with `UNIQUE constraint failed: chapters.position` although the final order is a valid permutation.
- **Cause:** SQLite checks a unique index row by row, and rewriting positions to `0..n-1` one `UPDATE` at a time passes through states where two rows share a position.
- **Instead:** keep the order column under a plain index and make density an invariant of the one writer (`writeOrder` rewrites every position in one transaction and announces only the rows that moved). Read the order with a tiebreak on the node ID.
- **Found in:** [RFC 0059 slice 1A](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1a-implementation-2026-12-20), `packages/storage/src/schema/space.ts` and `packages/canvas/core/src/chapters.ts`.

## A required role context finds every caller that never said what space it writes

- **Symptom:** after adding the space-kind guard, a previz test that used to pass is refused with `writing.work_text_only`.
- **Cause:** the guard fails closed: a role without `spaceKind: 'project'` is treated as a work. The test's fake space host had no `kind`.
- **Instead:** keep the guard fail-closed and fix the fixture; give fakes the same required fields as the real `SpaceHost`. Do not default a missing kind to `project` to make a test pass.
- **Found in:** [RFC 0059 slice 1A](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1a-implementation-2026-12-20), `packages/canvas/core/src/roles.ts` and `services/studiod/src/previz-blockout.test.ts`.

## Guard an immutable node at the revision primitive, not at each route

- **Symptom:** a source copy refused `slot.setText` in `canvas.apply`, but undo, redo, proposal resolution and Agent revert could still write its text.
- **Cause:** those routes do not go through `applyOps`; they call `writeSlotRevision` directly from `undo.ts` and the studiod services.
- **Instead:** refuse in `writeSlotRevision` whenever the node has provenance, at every revision including 0, inside the caller's transaction; write the copy's text first and set its provenance last in the same transaction. A check limited to `currentRevision > 0` let an imported copy with an empty slot be written at revision 0. Deleting a copy stays allowed, and package import refuses a copy without its text revision. Keep route-level checks only where they give an earlier, clearer refusal, such as `text.propose`.
- **Found in:** [RFC 0059 slice 1B](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1b-implementation-2026-12-20), `packages/canvas/core/src/write.ts` and `source-copies.test.ts`.

## Revert only reads a delegated Agent's lane

- **Symptom:** a test expecting `revertOperation` to refuse an edit got no refusal and no change.
- **Cause:** `revertOperation` looks up undo entries in a delegated Agent's lane (`actor_user_id LIKE 'mcp:%'`, RFC C019); an author's entry is not revertable there at all.
- **Instead:** to test the revert route, file the entry in an `mcp:` lane first, as `source-copies.test.ts` does.
- **Found in:** [RFC 0059 slice 1B](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1b-implementation-2026-12-20), `packages/canvas/core/src/undo.ts`.

## A restored space database must not reuse work item IDs

- **Symptom:** restoring a work backup next to the original succeeded, but the next studiod start failed with `UNIQUE constraint failed` on `work_slots`.
- **Cause:** work item IDs are unique per space database, but they also key the global `work_slots` table in `app.db`. A byte-for-byte copy of a space carries the original's IDs into a second space.
- **Instead:** when a space database is copied in as a new space, give its work items new IDs (with foreign keys off, then `foreign_key_check`), updating `work_items.parent_id`, `sessions.work_item_id` and `work_messages.work_item_id`, and reset runtime state (turns, agent instances, queues, resume IDs, work directories).
- **Found in:** [RFC 0059 slice 1C](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1c-implementation-2026-12-20), `services/studiod/src/writing-backup.ts`.

## Protecting only the current version lets an Agent wash the protection off

- **Symptom:** a rule that kept Agents from deleting a node whose current version the author chose could be passed in two allowed steps: add a version, then delete the node.
- **Cause:** adding a version is allowed and changes who wrote the current revision, so a check on the current revision alone forgets the author's choice.
- **Instead:** decide ownership from the whole slot history and the node's `node.created` events, and treat missing records as the author's. Undoing a deletion writes no revision but emits `node.created` again under the author's operation, so read every such event, not only the first. `events` has no index on the entity: look up all nodes of a batch in one query.
- **Found in:** [RFC 0061](../rfc/0061-author-media.md), `packages/canvas/core/src/media-guard.ts` and `media-guard.test.ts`.

## To protect an outcome, compare it when it is written

- **Symptom:** Agents could change storyboard panels freely, and a batch worked out from history who had changed a shot's picture. Deleting a storyboard, two writes in one operation, restacking and an estimate made before the edit each gave a wrong answer, and one turned a free approval into a paid job.
- **Cause:** which panel serves a shot depends on every storyboard and their order. Replaying that later needs every past state, and anything decided in between has already used the old answer.
- **Instead:** run the selection the consumer runs before and after the Agent's batch, inside the write transaction, and refuse the batch if the protected result changed. Include everything the selection reads, order too, and compare only what the consumer uses. Do not add a second rule on the consumer's side: when the two disagree, a write that passes one is undone or billed by the other.
- **Found in:** [RFC 0061](../rfc/0061-author-media.md), `packages/canvas/core/src/media-guard.ts` (`watchShots`).

## A frame that grows takes in whatever its new area covers

- **Symptom:** Frame by category with one wide categorized card grew an anchored 500px frame to 948px, and the frame took in an unrelated loose card and a hidden working document.
- **Cause:** the planner avoided visible obstacles only when placing cards. The server then reassigns every live node, working documents included, to the innermost frame around its center.
- **Instead:** after placing in-place frames, project every node the run leaves alone against the final frame rectangles and compare with its parent before the run. If a reused frame or a grown ancestor would change one, give that partition a new frame instead and pack the rest again; in scoped runs keep new frames clear of hidden working documents' centers.
- **Found in:** `packages/canvas/layout/src/index.ts` (`partitions`) and `organization.test.ts`.
