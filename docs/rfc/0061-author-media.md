# RFC 0061: The author's media

Status: implemented (2026-12-24), in two parts: the author's media, then the picture a storyboard shot uses. Extends the local operations of [RFC 0021](0021-node-components.md) and the deletion card of [RFC 0031](0031-manuscript.md).

## Problem

An Agent could delete or empty an image, video or audio node the author had made, and its writes aborted a crop or generation the author had running on the same node. When an Agent replaced a picture the author had chosen, almost nothing on the card said so.

Every replacement already adds a version and keeps the earlier ones, so replacing is recoverable. Deleting, emptying and losing running work are what need protection.

## Rule

| An Agent… | Result |
|---|---|
| adds a version in place: replace, crop, trim, speed, generate | allowed; the card says an Agent changed it |
| deletes or empties the author's media node | refused; it can ask for deletion through a card |
| writes to or deletes a node while the author's own generation, crop, trim or speed change is running on it | refused |
| deletes or empties a node the author is splitting or extracting from | refused; a new version is fine |
| changes which node a shot the author set is linked to, or which picture the storyboards offer it | refused |

**The author's media node** is one they made, brought back by undoing a deletion, or chose any version in. They chose a version when they placed or restored it, or when they submitted the job that generated it, including a batch they approved. Any version counts, not only the current one: otherwise an Agent could add a version and then delete the node. Unknown origin counts as the author's.

**Emptying** is held to the same rule as deletion because it takes the media away and adds nothing. The cost is that an Agent cannot empty its own picture in a node the author made; it can replace it.

Agents replace, empty and delete their own media, and fill the author's empty nodes, as before.

## How it works

`packages/canvas/core/src/media-guard.ts` holds the checks. They run inside the write transaction after the replay lookup, so a request accepted earlier still returns its first result. `applyOps` calls them for every Agent write, which covers `canvas.apply`, the write-back of local media tasks and delegated cloud edits. `generation.submit`, `generation.regenerate` and `media.process` check before anything is queued or charged, and delivery checks again: an Agent job accepted before the author started work ends as `conflict`, with its result in the library. An Agent that cancels its own job removes the job's empty result node, unless the author has brought that node back.

Ownership comes from what is already stored: the operation or job behind each version, and the node's `node.created` events. Undoing a deletion emits that event again as the author's. `events` has no index on the entity, so a batch reads it once for all its nodes. There is no schema change.

Refusals: `canvas.media_delete_protected`, `canvas.media_clear_protected` and `canvas.author_work_pending`, each with a hint for the Agent.

A local crop, trim or speed change no longer fails when its node is renamed, moved or resized meanwhile. The result is fitted to the node as it is when written, so only a content change conflicts.

## Which picture a shot uses

A batch uses the newest node linked to a shot as its first frame, last frame or video. When that node is the author's, and holds media or is waiting for their own generation, an Agent's write cannot replace it or change which picture the storyboards offer the shot.

`applyOps` looks at each shot before and after an Agent batch, and refuses the whole batch with `canvas.shot_protected` in two cases:

- **Links:** the author's node is no longer the newest one linked.
- **Storyboards:** they offer the shot another picture, or none any more. A batch turns the first panel, if it is marked as a frame, into a new linked node, so a changed offer would move the shot next time.

Only the outcome is compared. That covers unlinking, relinking, newer nodes, and panels that are added, reordered or unlinked, in any mix. It also covers restacking, which orders storyboards and links made in the same millisecond.

An Agent may always leave the storyboards offering the picture the shot already has. It may also add panels behind the one in use, change notes and durations, and do anything with shots the author has not set. It can still add a version to the linked node, and the shot uses it unless a panel offers another picture: the next batch then takes the panel's, as before. An empty linked node nobody is generating into protects nothing. The `previz` role is not read by batches, so the newest blockout still wins.

## What the author sees

**On the card.** The version count reads **Agent changed · 2/2** while an Agent's version is current over one the author chose. Clicking it shows the author's latest version with **Set as current** beside it. The label is worked out from `slot.history`, whose versions carry an optional `by: 'author' | 'agent'`, so it survives a reload and covers crops, replacements and generated results. It goes once the author chooses a version. On a narrow card it takes the place of the pixel size.

**Deletion card.** `text.requestDelete` also accepts image, video and audio nodes. The card names the node and has **Delete node**, **Deny** and **Locate on canvas**. It appears in the session without taking the focus. It records a digest of the node as the canvas reads it: title, format, place, frame, settings, inputs that still exist, and every slot. Allowing it needs the same digest and no author work depending on the node; otherwise the card expires and nothing is deleted. Undo restores an approved deletion. The same check now applies to manuscripts.

## Limits

- `script.replace` gives every shot a new ID, so an Agent that rewrites a whole script loses its shot links, and later batches may generate those frames again.
- A panel alone does not set a shot. Until a batch or the author links a node, an Agent can put another panel first, and a batch uses it.
- Batches choose panels as before, whoever set them up. Only a batch in a hand-over keeps the picture the author set instead of a panel's ([RFC 0062](0062-hand-over.md)). An Agent's panel that was already first when the author set the shot or chose another version for it still supplies the next batch, and so does one that becomes first because the author changed or deleted another.
- If the author puts a new picture first and no batch has used it yet, an Agent can put the shot's current picture in front of it again. The shot then stays as it is.
- An estimate can be out of date by the time a batch is approved or started, and the batch then runs with the current number of jobs. This is not specific to shots and is left to a separate change.
- There is no way to accept an Agent's version without choosing one again, so the label stays until then.
- Imported packages carry no events or jobs. Generated media there counts as the author's, and an Agent needs a card to delete any media node.
- If the author rechecks a generation with an unknown result after an Agent changed the node, the result goes to the library.
- A running generation is protected from writes, not from being stopped. An Agent can cancel a batch it proposed after the author approved it, and a parent Agent can recall that child, because authors ask for this in chat. No media is lost, but cancelling is not a refund.
- An older client, such as a tab left open during an update, shows no label. For it a media card is a generic request that names what it deletes ("Delete image “…”"), without Locate; the checks on approval are the same. An older daemon gives none of this protection.
