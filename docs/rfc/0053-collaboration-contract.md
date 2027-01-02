# RFC 0053: Collaboration client contract

Status: contract and local behavior implemented (2026-11-25); client collaboration UI implemented (2026-11-28, §7). The local `studiod` advertises no collaboration and keeps today's behavior; the presence, comment and review methods are defined for hosts that serve several people and are answered with `unavailable` locally. Builds on [RFC 0002](0002-sqlite-storage.md) (operations and undo), [RFC 0003](0003-core-contracts.md) (`canvas.apply`, revisions) and [RFC 0004](0004-runtime-and-agent-entry.md) (handshake).

## Problem

visCreative assumes one author per project. Every user write is recorded as `{ kind: 'user' }`, there is one undo stack, and editors can assume that a `revision_conflict` came from an Agent. A backend that lets several people work in the same project cannot be built on that contract without guessing:

1. **Writes have no person.** `operations`, `slot_revisions` and views (`SlotView.writer`, `SlotVersionView`, `BatchView`) record whether a user, an Agent or the system wrote, but not which user.
2. **Undo is shared.** `canvas.undo` takes the newest `done` entry in the project, so one person's undo would revert another person's work, and one person's new write would clear everyone's redo.
3. **There is no capability negotiation.** A client cannot tell whether the host it connected to supports collaboration, or how to name the people it sees.
4. **Some editors drop typing.** On `revision_conflict`, canvas text cards, media and script prompts, and script table cells discarded the author's unsaved draft and only offered a copy of it in a toast. That was tolerable when the other writer was usually an Agent the author had just asked to work. With a second person it silently loses work.

## Product principle check

- **Mechanism, not taste.** Identity, undo ownership, presence and comment threads are mechanism. Nothing here judges content or ranks contributions.
- **The author's work is protected.** A conflict never discards a draft; the author chooses between their draft and the other version. Undo never reverts another person's write: it refuses with `canvas.history_conflict` instead.
- **Defaults stay optional.** A local project looks and behaves as before. Collaboration is a capability a host may offer; nothing in the client requires it.

## Contract

### 1. Actors carry an optional user id

```ts
type Actor = { kind: 'user'; userId?: string } | { kind: 'agent'; sessionId: string }
```

- `userId` is opaque, host-assigned and 1 to 128 characters; the canvas core rejects anything else with `invalid_params` (`canvas.invalid_user_id`), so an empty string can never open a history stack distinct from `null`. The client never derives it from an email or account name, and never sends it as a request parameter: the host stamps it from the authenticated connection.
- Storage: `operations`, `slot_revisions` and `undo_entries` have a nullable `actor_user_id`. Agent and system writes, and every write in a local project, store `null`. Existing `space.db` files migrate with `null` everywhere.
- Views: `SlotView.writer.userId`, `SlotVersionView.userId` and `BatchView.userId` are optional and omitted when null. Local views parse exactly as before.

### 2. Per-user undo and redo

When the host passes the caller's `userId` (local: none, which means `null`):

- `canvas.undo` picks the caller's newest `done` entry whose `actor_user_id` matches; `canvas.redo` picks the caller's next `undone` entry in original order. Matching is null-safe: `null` matches only `null`, so the local single-author stack behaves exactly as today.
- A new user write clears only that user's `undone` entries. Another person's redo survives.
- Existing safety checks stay: if the node presence, slot revision or frame membership the entry restores has changed underneath, the call fails with `revision_conflict` / `canvas.history_conflict` and changes nothing.
- Entries owned by a host user additionally record the node fields they would restore (layout including frame membership, meta, frame title/color, generation settings, inputs) and refuse when any of them has changed since. With per-user stacks another person's later move is no longer above the entry, so without this check undo would overwrite it. Local entries do not record these fields, so a local undo behaves as before.
- Creating or deleting a node again (a presence step) guards every non-slot field of the node: position, size, `z`, `frameId`, title, category, purpose, format, shot, generation settings and inputs, and for a frame also its title, color and current member ids. Undoing Alice's create therefore refuses after Bob moved, retitled or rewired the node, or placed a node in her frame, instead of deleting his work with it.
- `canvas.organize` and accepted organize proposals still record a bare user actor, so their undo entries belong to the `null` stack. Threading the caller through `applyOrganize` is follow-up work for a collaboration host.

### 3. Handshake

`runtime.hello` may return:

```ts
capabilities?: { collaboration: boolean }   // absent: false
people?: Record<UserId, { name: string; avatar?: string; color?: string }>
userId?: UserId                              // the connected person
```

- Local `studiod` returns `capabilities: { collaboration: false }` and neither `people` nor `userId`.
- A `userId` that is missing from `people` renders as "Former member" / "前成员". The client never shows a raw id.
- Writer names in conflict notices and attribution come from one rule: an Agent write names its session; a user write names the person; a local user write names nobody.

### 4. Presence

- `presence.update` (UI only) sends the caller's ephemeral state: cursor in canvas coordinates (or `null`), selection, the node or slot being edited, viewport. The result is `{}`.
- `presence.changed` is a notification `{ spaceId, userId, state | null }`. It is not a stored space event and carries no `seq`; `null` means the person left. Clients rebuild presence from scratch after reconnecting.

### 5. Comments and review requests

All methods are UI only; Agents neither see nor call them. Every write carries `requestId`, and edits of existing state carry `expectedRevision`.

| Method | Purpose |
| --- | --- |
| `comment.list` | Threads in the project, optionally for one node and including resolved ones |
| `comment.create` | Start a thread anchored to a node (optionally a slot, an item inside the slot by its stable `slotItemId` such as a script row or timeline clip, a time on the slot, and a revision) or a canvas point |
| `comment.reply` | Add to a thread |
| `comment.edit`, `comment.delete` | Who may edit or delete is the host's rule (typically the author), enforced by the host; a deleted comment keeps its place with an empty body |
| `comment.resolve`, `comment.reopen` | Close or reopen a thread |
| `review.request` | Ask one or more people to review a node; creates a thread with a review |
| `review.answer` | `approved` or `changes_requested`, with an optional message |
| `review.withdraw` | The requester withdraws an open review |

Comment bodies are plain text of at most 4000 characters (`COMMENT_BODY_MAX`). `comment.create`, `comment.reply` and `comment.edit` take optional `mentions: UserId[]`, echoed on `CommentView`; the host decides whom to notify. A review's `status` is `open`, `complete` (every reviewer answered) or `withdrawn`.

Each returns the whole thread. `comment.changed` is a notification `{ spaceId, threadId, thread? }` (absent `thread`: removed), not a stored event and without `seq`; clients reread `comment.list` after reconnecting. Comments never change canvas content, and resolving or approving never writes to a node.

Local `studiod` answers every method in this section with `unavailable` (`collaboration.unavailable`), with or without a subscribed project, after validating parameters as usual. It never sends `presence.changed` or `comment.changed`.

**Timed anchors (RFC 0058 2.6).** A `node` anchor may carry `timeMs` for a moment or `range: { startMs, endMs }` for a span, in the slot's own milliseconds, such as timeline time. At most one of the two is allowed, `endMs` must be greater than `startMs`, and either needs `slotId`. Clients show the time and jump to it when they can open the slot. Anchors are strict objects, so a host or client from before this change refuses the new fields: a host must accept them, and its readers must be updated, before any client creates one. Local projects do not use this method set for their own timeline comments; see RFC 0058 2.6.

### 6. Editor conflict contract

Every content editor must handle `revision_conflict` this way:

1. Keep the author's unsaved draft exactly as typed. Do not retry automatically on blur, Enter or a timer.
2. Show that the content changed, naming the writer when known (§3), and let the author see the latest version.
3. Offer two explicit actions: **overwrite with my draft** (write the draft against the latest revision) and **discard my draft / load theirs**. Leaving the editor in a non-destructive way keeps the choice pending.

Audit on 2026-11-25:

| Editor | Before | Now |
| --- | --- | --- |
| Canvas text card (`TextNode`) | Draft discarded; toast offered a copy | Draft kept, notice with writer and latest version, overwrite or discard |
| Media prompt panel (`PromptEditor`) | Draft discarded | Same notice |
| Script prompt (`ScriptPromptEditor`) | Draft discarded | Same notice |
| Script table cells (`ScriptCell`, shots and prompts tabs) | Draft discarded, current row shown | Draft kept, writer named, current row shown, overwrite or discard |
| Script shot duration (`DurationCell`) | Typed value reset to the old value | Same notice; the typed duration is kept |
| Manuscript (`WritingEditor`) | Draft kept, load theirs, copy draft | Adds overwrite and a view of their version |
| Timeline (`TimelineArea`) | Draft kept, load theirs, show diff | Adds overwrite |
| Previz (`PrevizEditor`) | Draft kept, load theirs, show diff | Adds overwrite |
| Scene (`SceneEditor`) | Draft kept, load theirs | Adds overwrite and a collapsible list of objects and views only in either version or different in both |
| Asset name, category and tags (RFC 0027, 2026-12-27) | One blind retry overwrote the other version | Draft kept, current values shown, overwrite or discard; independent tag changes merge |
| Setting editor, script asset cards, previz panel notes | Draft kept with an error and retry | Unchanged |

Overwrite in previz and scene also advances the document counter past the other version's `rev`.

Further rules every editor follows:

- Overwrite waits for the newer revision: while the editor has not yet received a revision newer than the draft's base, overwrite does nothing rather than resend the stale revision. After a `node.setPrompt` conflict the web client rereads the node, because the prompt slot may have been created elsewhere.
- While a conflict is pending, Escape and other casual exits keep the draft; only the notice's discard drops it.
- The prompt panel renders the notice inside its shell, so it stays visible and clickable when the prompt is expanded into a modal dialog.
- The host toast that accompanies a text conflict (with its copy-draft button) is one per draft: per slot for text cards and prompts, per row field for script table cells. A repeated conflict on the same draft replaces it with the newest text instead of stacking, and the author's overwrite or discard clears it. Escape leaves it in place. Other identical toasts are also shown once.
- Host toasts stay visible and clickable over open editors. While a modal dialog such as the script editor is open, the toast stack renders inside the topmost one, because a modal sits in the browser top layer and makes the rest of the page inert.
- The script editor banner ("Another editor changed this row") stays up while any of its cells still holds a conflicted draft. Overwriting or discarding the last one clears it, Escape does not, and closing the editor drops the drafts along with the banner. A cell that disappears without that choice (its row deleted, or an end frame prompt whose shot lost its end state) also stops holding the banner, and a save still in flight when the editor closed cannot bring it back; the host toast stays in both cases, since it carries the draft text. The shots table keeps rows with a conflicted draft mounted while they are scrolled out of view. A rejected structural or asset-card write shows the banner until the next write.

## Implementation notes

- Migration `0036` adds the three columns. `writeSlotRevision` copies the operation's user so revision attribution needs no join; `recordUndo` reads it from the operation, so every write path that passes an actor with `userId` is covered without new parameters.
- `CanvasService.undo/redo(params, caller?)` take the host-stamped `{ userId }`. The local gateway passes nothing.
- Batched layout history reads full node rows with `inArray` in chunks of at most 500 IDs for capture and validation, skipping empty ID lists and reusing the rows for field guards. This preserves conflict detection without per-layout node queries. Organize regression tests exercise its internal batch path with a host-stamped actor, including stack isolation, redo preservation, slot writer attribution and atomic undo/redo refusal after another user's `x` or `z` edit; the public Organize identity limitation in §2 still applies.
- `COLLABORATION_METHODS` in `packages/protocol/src/methods.ts` registers the eleven methods as UI only; `isCollaborationMethod` lets the gateway answer before opening a project.
- The web client resolves writer names through `writerName` (`apps/web/src/client/writers.ts`) for all editors. The browser does not receive the handshake directly (the local web host performs it), so `SpaceView.people` stays unset until a collaboration host forwards it with `runtime.hostChanged` (§7).

## 7. Client collaboration UI

Added 2026-11-28. Everything in this section renders only while the host has announced `capabilities.collaboration: true`. A local project mounts none of it and sends none of the §4–§5 methods.

**Host identity in the browser.** The web host performs the handshake, so the browser learns the collaboration subset from a notification:

```ts
'runtime.hostChanged': { capabilities?: HostCapabilities; people?: People; userId?: UserId; runtimeEpoch?: Id }   // strict; no seq
```

A multi-user host sends it after the browser connects, and again whenever people change. The local web host also forwards `runtimeEpoch` (without collaboration fields) so the browser detects a daemon restart and requests a fresh snapshot per RFC 0004. The client checks it strictly, ignoring a payload with unknown keys or an invalid field, and keeps the result as `SpaceView.collaboration`, `people` and `userId`. An update is partial: an omitted key keeps its current value, so a host can send only `{ people }` when someone joins without resetting threads or presence, and an epoch-only update leaves collaboration unset. Any embedding can also call `SpaceConnection.setHost`. A host that announces `collaboration: false` also clears the people map.

**People and colors.** Names come from `people`. An id missing from it renders as "Former member" / "前成员", never as the raw id. A person's color is the host's `color` when it is a plain hex value (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) or one of the palette tokens. Otherwise it comes from a fixed palette of eight theme tokens (`--vis-person-1` to `--vis-person-8`): a stable hash of the user id picks the preferred slot, and people present at the same time take the next free slot in join order, so up to eight collaborators never share a color. Name tags put dark ink on the color. Avatars are shown only for `http(s)` and `data:image` URLs.

**Presence.** The client sends the whole merged state with `presence.update`, at most ten times a second: the first change after a quiet period goes immediately and later ones collapse into one trailing send. The state contains:

- `cursor`: canvas coordinates, or `null` when the pointer leaves the canvas.
- `selection`: at most 200 ids.
- `editing`: the node whose editor has focus (its inline editor, or its prompt panel in the node toolbar), or the node open in a full-screen editor; `null` when the editor closes or loses focus.
- `viewport`: `{ x, y }` is the canvas point at the center of the sender's view and `zoom` its zoom, so a jump lands correctly on any screen size.

Others' presence shows as an avatar strip (click to jump to that person's viewport), outlines in their color with a name tag on the nodes they selected, an "X is editing" tag (dashed outline), and named live cursors. Several people on one node get nested rings and one row of name tags. The layer paints above every node, selected ones included; only pins take clicks. Cursors are on by default; the toggle is remembered per user in local storage. `state: null` removes a person's visuals at once. Others' presence is cleared on reconnect and on a project switch, and our own echo is ignored. After a reconnect the client sends its own viewport, selection and editing again (cursor `null`), since the host forgot them. Presence updates re-render only the canvas overlay.

**Attribution.** When a node's main slot was last written by a host user, hovering it shows "Last changed by {name}", with the time when the slot's history is loaded. Slot version tooltips add "By {name}" for host-user versions. Agent versions keep naming their session, and local writes add nothing.

For a member's delegated agent, node and version attribution show the member's name followed by “(via agent)”. Editors can open **Agent changes** in the comments panel to revert a change. **Undo** restores a reverted change. If the first history read fails, the panel shows the error and **Refresh** retries the read.

**Comment pins.** Open threads pin to their anchor: node, slot and slot-item anchors pin to the node's top-right corner and follow it, and canvas anchors pin to their point. A thread whose node is deleted loses its pin and stays in the panel as "On a deleted node" / "所属节点已删除". The pin returns when the node does (for example, after undo). Resolved threads have no pin. "Add comment" places a pin on the next node or empty spot that is clicked; Escape cancels.

**Comments panel.** Lists threads with Open / Resolved tabs and "Mentions me" / "Assigned to me" filters (an open review that names me as a reviewer), with jump to anchor. It supports creating, replying, editing and deleting your own comments (a deleted comment keeps its place with a localized placeholder), resolving and reopening.

- Bodies are plain text: they render as text nodes, never as HTML or Markdown.
- `@` opens a picker sourced from `people`. The body keeps the readable `@Name`, and `mentions` carries the ids still named in it. Selecting a person places the caret after the inserted mention and its trailing space when the draft updates, so typing can continue immediately.
- `requestId` is bound to the method and its parameters. Only retrying the exact same call after a transport failure (`unavailable`) reuses it, so a resend cannot duplicate a write; any other outcome or any change to the call gets a new one.
- `comment.edit` always sends `mentions`, an empty list included, because an edit replaces the comment's mentions.
- Deletes, resolve, reopen and withdraw send the current `expectedRevision`. An edit sends the revision its draft started from. When a newer version arrives while editing, or a save hits `revision_conflict` (a notice explains and the client rereads `comment.list`), the latest body shows next to the kept draft, and saving over it takes the author's explicit "save over the latest version".
- Reply and edit drafts outlive the thread leaving the list, for example a tab switch or someone resolving it live. A reply draft on a thread resolved meanwhile stays visible there.
- A failed reload shows a retry banner even over an already loaded list, and only the newest `comment.list` response applies.
- `comment.changed` updates a thread in place by revision, and an absent `thread` removes it. A `comment.list` in flight never overrides threads that changed live meanwhile.

**Review requests.** From the panel with one node selected: pick 1 to 20 reviewers from `people`, plus an optional message. The pin and the panel show the review status (Open / Complete / Withdrawn) and each reviewer's Approved / Changes requested / Pending. A reviewer answers or changes their answer while the review is open, and the requester can withdraw it.

**Refusals.** Host refusals are localized by `ErrorData.reason`: `cloud.role_forbidden`, `cloud.unavailable`, `cloud.access_ended`, `cloud.undo_not_yours`, `cloud.method_unknown` and `cloud.comment_forbidden` (`packages/ui-kit/src/error-messages.ts`). They appear in the host notice stack, which stays usable over modal editors.

## Not in this RFC

- A collaboration host, accounts, invitations, permissions between people, or any server that implements §4–§5.
- Presence and comment UI for local projects. The client renders nothing new while `collaboration` is false (§7 covers collaboration hosts).
- Real-time co-editing of one document (operational transforms or CRDTs). Optimistic revisions plus the conflict contract remain the model.
