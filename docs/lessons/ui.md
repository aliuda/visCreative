# UI lessons

## Unscoped picker CSS inside `overflow: hidden` scrolls the dock header out of view

- **Symptom:** typing `@` in the Session composer clips the session header and Back button off the top of the right dock (`scrollTop > 0`) and lifts the composer away from the bottom.
- **Cause:** `apps/web/src/client/app.css` styled `.vis-mention-picker` globally with `position: absolute; top: 100%` for `CommentsPanel`, hijacking `SessionPanel`'s in-flow `.vis-mention-picker` and placing it below `aside.vis-session-panel`. `scrollIntoView({ block: 'nearest' })` then scrolled `.right-dock-panes` (`overflow: hidden` is a programmatic scroll container with no user scrollbar).
- **Instead:** scope comment-panel rules under `.vis-comments-composer`, use `overflow: clip` on non-scrolling structural wrappers (`.right-dock-panes`, `.right-dock-pane`, `.vis-session-content`), and assert `scrollTop === 0`, header hit-testing, and in-flow picker bounds in `session-panel.e2e.ts`.
- **Found in:** `apps/web/src/client/app.css`, `apps/web/src/client/right-dock.css`, `packages/workbench/ui/src/session.css`, `apps/web/e2e/session-panel.e2e.ts`.

## Wait for posted text inside its comment thread

A Playwright text wait failed in strict mode just after sending a comment. The push event can render the posted body before the send response closes the composer. Both elements can briefly match the exact text. See the [collaboration UI browser test](../../apps/web/e2e/collaboration-ui.e2e.ts) and [public CI run](https://github.com/aliuda/visCreative/actions/runs/47286561595).

Wait for the exact text within the thread's accessible article and verify that the composer detaches after the send.

## Restore the mention caret when the draft commits

- **Symptom:** typing `please` immediately after choosing `@Bob` can submit `@Bob leasep`.
- **Cause:** a queued animation frame restores the caret after a keystroke has already advanced it.
- **Instead:** restore the selection in a layout effect when the controlled draft commits. Keep the exact typed draft, rendered comment and sent mention IDs in browser coverage.
- **Found in:** [Comments composer](../../apps/web/src/client/CommentsPanel.tsx), [public CI run](https://github.com/aliuda/visCreative/actions/runs/47277579604).

## A conditional key action can stretch the connection test

- **Symptom:** after saving a service key, Test connection moves and grows to the width of the key field.
- **Cause:** Clear key adds a fourth child to the three-column key-entry grid, pushing Test connection into the first column of a new row.
- **Instead:** put Test connection below the key-entry grid and check its position and width when saving and clearing a key.
- **Found in:** [RFC 0028 connection diagnostics](../rfc/0028-agent-and-provider-registries.md#connection-and-submission-diagnostics), `ProviderSettings.tsx` and `providers.e2e.ts`.

## A nested disclosure can trigger the popover toggle handler

- **Symptom:** the model picker repeatedly loads options after a failed request, and its setup instructions flicker.
- **Cause:** React propagates the child disclosure's synthetic toggle to the parent popover. Opening setup on failure restarts the load, which closes setup until the next failure.
- **Instead:** check `event.target === event.currentTarget` before treating a toggle as a popover open or close. Exercise both an automatically opened disclosure on error and manual toggles after retry.
- **Found in:** [RFC 0041 Antigravity setup](../rfc/0041-acp-agents.md#antigravity-cli), `AgentConfigPicker.tsx` and `agent-registry.e2e.ts`.

## A busy label can resize the field beside it

- **Symptom:** the path field shrinks when the folder picker opens and grows when it closes.
- **Cause:** a fixed flex item takes the width of its current label, leaving the path input to absorb the label's width change.
- **Instead:** put both labels in the same grid cell and hide the inactive one with `visibility` so it still contributes to sizing. Use the visible label as the button's accessible name. Compare both the button and the field geometry across idle and busy states.
- **Found in:** [RFC 0022 folder picker](../rfc/0022-windows.md#6-文件系统交互), `DirectoryPickerButton.tsx` and `project-package.e2e.ts`.

## Dialog input rules stretch checkboxes

- **Symptom:** in the export dialog at 1440 px, the "Include version history" checkbox sits in the middle of the row and its label is pushed to the right edge, wrapped onto two lines.
- **Cause:** `.vis-work-dialog input` gives every input `width: 100%` and text-field padding; a checkbox inside a flex row takes that width too.
- **Instead:** give checkbox rows their own rule (`flex: none; width: auto; padding: 0`) and keep the label beside it with `align-items: center`. The project package e2e checks the checkbox width and that the row stays one line.
- **Found in:** [RFC 0054](../rfc/0054-project-packages.md), `ProjectPackage.tsx`, `app.css` (`.vis-package-check`).

## A conflict result is not a finished save

- **Symptom:** after another writer saves first, a canvas text card, prompt panel or script cell returns to the server text and the author's typing survives only in a toast's copy button.
- **Cause:** the small editors treated every settled commit as the end of editing and cleared the local draft, whether the result was `ok` or `conflict`.
- **Instead:** keep the draft on `revision_conflict`, stop blur, Enter and timers from retrying, show the winning version with its writer, and leave the decision to explicit overwrite and discard actions (overwrite writes the draft against the latest revision). In draft-controller tests, note that `updateHost` keeps a copy of the host: replacing `host.commit` afterwards has no effect, so use one mock that delegates to mutable behavior.
- **Found in:** [RFC 0053 §6](../rfc/0053-collaboration-contract.md#6-editor-conflict-contract), `CanvasView.tsx` (`useTextDraft`), `ScriptCell.tsx` and the writing, timeline, previz and scene draft controllers.

## Label padding is not foreground content

- **Symptom:** a motion-glyph browser assertion fails by 0.03125 CSS pixels on Windows, before any overlay edit.
- **Cause:** the assertion compares the glyph with the clip label's gradient and padding box. Normal line height and the middle-aligned inline image icon depend on font metrics; the visible label content actually starts almost nine pixels below the glyph. DPR 1 and 2 produce identical boxes.
- **Instead:** compare the glyph bottom with a DOM Range around the label's foreground text and icon. Keep the strict no-overlap inequality and the persisted keyframe assertions; neither a tolerance nor a layout delay describes this invariant.
- **Found in:** [RFC 0050 Windows acceptance correction](../rfc/0050-clip-transforms.md#windows-export-and-label-acceptance-2026-11-25), `timeline-keyframes.e2e.ts`.

## Transcript variants must survive turn grouping

- **Symptom:** image-view receipts form thumbnail groups in `groupTranscript`, but disappear from the session or break its step renderer.
- **Cause:** `workTranscript` builds turn blocks from paired calls again; its pair index, step builder and statistics previously handled only the `tools` variant.
- **Instead:** preserve every paired tool variant through both grouping layers, count image calls in turn statistics, and keep both call and result IDs on the rendered group for history anchoring. Cover the final `workTranscript` output as well as the lower-level grouping helper.
- **Found in:** [RFC 0051](../rfc/0051-viewed-images-in-transcript.md), `toolGroups.ts`, `workBlocks.ts` and `WorkBlock.tsx`.

## A crop edit must retain the lock that permitted it

- **Symptom:** a Free resize enters a preset's tolerance and the next resize becomes constrained; rejected refits change the selected lock; unresolved media constrains crop mode as if the source were square.
- **Cause:** the editor kept deriving defaults after author edits, stored choices before knowing the edit result, and supplied placeholder dimensions to preset matching.
- **Instead:** derive defaults until an accepted explicit choice or an accepted crop geometry edit with known media dimensions, then store that edit's lock by clip id and prune it on removal. Key add/remove and ease changes never register locks; an accepted reset clears them. Capture whether dimensions are known as well as the lock and constraint at gesture start, and never store a lock from an unknown-size gesture even if metadata resolves before release. Store only after acceptance and use resolved metadata consistently across Inspector and crop mode. Keep layout placeholders out of aspect constraints. Check requested keyboard-axis permissions before clamping; hold capped drag axes in the preview and report a wholly capped gesture once. Read numeric notice counters through the latest ref in a stable refusal callback, so a producer retained before selection changes reports into the current context. Derive missing-notice restoration from clip presence and discard the expired notice after commit without a state update during render; ignore text-field shortcuts that the timeline does not handle.
- **Found in:** [RFC 0050 final follow-up](../rfc/0050-clip-transforms.md#step-cd-final-follow-up-2026-11-15), `CropEditor.tsx`, `TransformInspector.tsx` and `overlay/OverlayLayer.tsx`.

## Crop layout assertions must wait for the source frame size

- **Symptom:** the full-frame crop browser test reads a zero-width source frame while its move handle already spans the source.
- **Cause:** ResizeObserver publishes the crop container size after mount; separate immediate bounding-box reads can straddle that update.
- **Instead:** poll for non-zero source dimensions and compare both handle dimensions with the current source frame in the same poll, retaining the original tolerance.
- **Found in:** [RFC 0050 step d](../rfc/0050-clip-transforms.md#step-d-implementation-2026-11-15), `timeline-keyframes.e2e.ts`.

## Playback paints must preserve user-action state

- **Symptom:** the first crop edit changes Output to Free, a refusal disappears on the next frame, or a successful key edit erases another timeline notice.
- **Cause:** derived document defaults were reused as editor state, and independent producers painted the same status without ownership.
- **Instead:** derive the default lock from the current crop's source-pixel aspect until an accepted explicit choice or crop geometry edit with known dimensions stores the active lock, and prune stored locks when the clip disappears. Keep commit messages until the next crop action, clock navigation, their blocking state changes or playback reaches an editable position, and attach an owner to notices that can be cleared by more than one control. After gesture start, suppress small minor-axis drift only when the dominant axis is at least twice as large; near diagonals move both axes. Derive notice visibility from document content and selection so a save acknowledgement cannot erase fresh feedback. Advance explicit numeric context counters on content/selection changes and let a stable refusal callback read their latest ref; avoid memoized identity tokens and state updates during render, and keep documents out of notices. Missing-clip feedback survives removal until pointerdown, an editing key outside text fields (including undo/redo), selection change or restoration of that clip; focus and assistive navigation preserve it, and a second removal cannot revive it. Return placement refusals from the shared edit helper; selecting a capped overlay remains possible without reporting a refused edit.
- **Found in:** [RFC 0050 second review](../rfc/0050-clip-transforms.md#step-c-second-review-corrections-2026-11-15), `CropEditor.tsx`, `transform-context.tsx`, `OverlayLayer.tsx` and `TimelineArea.tsx`.

## Sampling a gesture does not mean every sampled property was edited

- **Symptom:** a horizontal overlay nudge adds a y key, an unrelated capped axis blocks movement, or moving a crop silently changes its aspect.
- **Cause:** gesture commits wrote every sampled coordinate, and default lock state was reapplied to existing geometry. Crop-handle permissions also came from a render-time clock read that did not update after a seek.
- **Instead:** compare at contract precision and key only changed properties; check each moving axis at the same clamped source time used by the write. Preserve existing crop dimensions for movement, derive a matching preset from the existing crop or show Free when none matches, and open an absent crop at the full frame. Paint live limits in a small clock subscriber and recheck them when committing. Retiming refusals must restore the gesture draft before changing selection or playhead.
- **Found in:** [RFC 0050 step c review](../rfc/0050-clip-transforms.md#step-c-review-corrections-2026-11-15), `overlay/placement.ts`, `CropEditor.tsx` and `KeyLane.tsx`.

## Capture-phase timeline shortcuts run before a key handle

- **Symptom:** pressing Delete on a transform diamond deletes its clip, and Escape in crop mode clears the clip selection before leaving crop mode.
- **Cause:** the timeline registers shortcuts on the window in capture phase. Stopping propagation inside a React handle happens after that listener has already acted.
- **Instead:** let focused key and crop controls own their unmodified keys in the capture listener, and route crop-mode Escape to the editor before clip-selection handling. Keep undo/redo available. Compare crop as well as placement in document equality: an omitted field silently discards crop-only edits and misidentifies save echoes. Clip media must not share a clipping wrapper with crop handles; let the source frame's controls extend beyond its edges.
- **Found in:** [RFC 0050 step c](../rfc/0050-clip-transforms.md#step-c-implementation-2026-11-15), `TimelineArea.tsx`, `model/edit.ts` and `CropEditor.tsx`.

## A keyed gesture must distinguish selection from an edit

- **Symptom:** clicking an animated overlay adds a key, or Delete immediately after retiming a diamond deletes the selected clip.
- **Cause:** a static gesture could safely commit its unchanged value on pointer-up, but an animated edit inserts a key at the playhead even when the sampled value is unchanged. Retiming also changes the React key of the diamond and removes the focused element.
- **Instead:** commit overlay pointer gestures only after movement, and preserve the selected key's focus across its time change before the next keyboard event. Cover both an unchanged document after selection and focus after retiming in the browser.
- **Found in:** [RFC 0050 step c](../rfc/0050-clip-transforms.md#step-c-implementation-2026-11-15), `overlay/OverlayLayer.tsx`, `KeyLane.tsx` and `timeline-keyframes.e2e.ts`.

## A reused image keeps the previous source's natural size until load

- **Symptom:** a newly assigned image appears briefly stretched, and placement presets disagree with a rotated preview despite correct decoded video dimensions.
- **Cause:** `naturalWidth`/`naturalHeight` alone do not establish which image is decoded. Separately, keeping decoded dimensions only in Preview leaves Inspector and output-setting calculations on stored orientation.
- **Instead:** require a complete image whose `currentSrc` matches its assigned `src` before using its dimensions, including preloaded slots. Keep decoded dimensions per immutable asset version in the editor resource cache, and let Preview, Inspector, presets and output settings read the same resolved metadata. Report empty numeric fields as invalid and explicitly restore document values after rejected or no-op commits.
- **Found in:** [RFC 0050 second step b review](../rfc/0050-clip-transforms.md#second-step-b-review-corrections-2026-11-15), `model/resources.ts`, `player/transform.ts` and `Inspector.tsx`.

## A reused preview element cannot retain the implicit output frame

- **Symptom:** after the third clip, a timeline whose first image has no stored dimensions changes its main-picture fit while overlays keep the original output frame; phone video can also appear stretched before metadata arrives.
- **Cause:** deriving output from whichever alternating element still contains the first source loses that size when the element is reused. Stored video dimensions can be pre-rotation, and per-dimension fallbacks can combine unrelated orientations or invent a square while decoding is pending.
- **Instead:** let Preview retain the first source's decoded dimensions and pass one resolved output to all players. Prefer the complete decoded pair, then a complete stored pair; hide media until one exists, repaint on readiness (including hidden spares), and keep overlay controls positioned independently of media readiness. Cache static paints and millisecond animation samples, rounding down so a hold boundary cannot be skipped.
- **Found in:** [RFC 0050 step b review](../rfc/0050-clip-transforms.md#step-b-review-corrections-2026-11-15), `Preview.tsx` and `player/transform.ts`.

## Cropping the overlay slot also clips its editing handles

- **Symptom:** a cropped picture either leaks outside its placement box or loses the outer half of its selection and resize handles.
- **Cause:** scaling a full source inside the placement requires clipping, but the slot also owns controls that extend beyond its bounds. Applying `overflow: hidden` to that slot clips both.
- **Instead:** fit the slot from `clipTransformAt` and clip the media itself with a source-relative CSS inset before translating/scaling it. Main-track elements can use dedicated clipping containers because they own no handles. Paint transforms while a preloaded element is hidden and again before making it visible; paused seeks and readiness events need the same mapping as playback.
- **Found in:** [RFC 0050 step b](../rfc/0050-clip-transforms.md#step-b-implementation-2026-11-15), `player/transform.ts` and `overlay/OverlayLayer.tsx`.

## A remounted board can disagree with its host's data scope

- **Symptom:** opening the board briefly reads current-project data before loading all projects, or reads both scopes when reopened.
- **Cause:** the board's local scope resets on mount while the host's fetch scope survives Canvas/Board switches.
- **Instead:** initialize both scopes to the same default and reset the host while the board is unmounted. Cover the first opening and a return from Current project with RPC-scope assertions, while selecting Current project explicitly in tests of expanded card details. Cache checks after a reload must await a new read and its completion: request counters can already contain reads made before the reload.
- **Found in:** [RFC 0009 amendment](../rfc/0009-work-items-and-board.md), `WorkBoard.tsx` and `apps/web/src/client/WorkUI.tsx`.

## An edge can exist in React Flow's store without a rendered path

- **Symptom:** generation output and its source edge are present in the browser's store, but no edge DOM appears, even after a ten-second wait. The result node has measured dimensions but no cached handle bounds.
- **Cause:** handles already render unconditionally. React Flow measures them before returning the first dimensions callback to controlled node state. If a content or status update intervenes while that node still omits `measured`, React Flow interprets the omission as reinitialization and clears its handle cache. A later dimensions acknowledgement does not restore those bounds, and an unchanged-size node need not emit another resize. Provenance arrives with asset delivery; no later canvas reread, animation or viewport culling gates this edge.
- **Instead:** give each new flow node an empty `measured` record and preserve it through reconciliation until React Flow supplies dimensions. Leave width and height unset in that record rather than inventing measurements. Regress the gap by holding dimension callbacks, updating content, then acknowledging the dimensions and checking both cached handles and the exact edge count; retain the original source-edge waits. The serial web fixture shares its page and project, so an early failure can skip cleanup and cascade into later cases.
- **Found in:** [RFC 0025 first-measurement correction](../rfc/0025-performance.md#first-measurement-handle-retention-2026-11-13), [controlled-node browser regression](../../apps/web/e2e/canvas-rendering.e2e.ts).

## An attachment receipt can precede its reference number

- **Symptom:** picking an unattached canvas source inserted a missing-reference chip or silently skipped insertion even though attachment succeeded.
- **Cause:** the Add reference action resolves on the RPC receipt, while its canvas event and React reference numbering can arrive later. The old insertion guard correctly accepts only numbered attached references.
- **Instead:** preserve the search selection, await attachment, then wait for the attached reference to appear before inserting the marker. Keep the editor busy until that handoff completes, and leave the search text untouched on failure; text undo must never undo the attachment. Block edits without toggling `contentEditable` during the request: the toggle can discard focus and reset the restored caret to the start, so immediately typing after a pick prepends text.
- **Found in:** [RFC 0021 amendment](../rfc/0021-node-components.md#amendment-pick-canvas-media-with--maintainer-2026-11-11), `PromptRefInput.tsx`.

## Raw drag coordinates can miss a canvas node during fitting

- **Symptom:** the text-card drag acceptance panned the canvas while the stored node position stayed unchanged; the same case passed alone.
- **Cause:** two equal viewport samples can occur while fit animation frames are delayed. A raw bounding box and mouse move do not wait for the actual drag handle to become stable, so the subsequent press can hit the pane.
- **Instead:** hover the handle through a Playwright locator before measuring and pressing. Its actionability checks wait for a stable, reachable element; keep the persisted-position assertion and drag distance intact rather than adding a sleep.
- **Found in:** [canvas drag acceptance](../../apps/web/e2e/canvas-organization.e2e.ts).

## A full-size `nodrag` container makes its canvas node immovable

- **Symptom:** script cards and audio nodes could not be dragged; only the small title label above the node moved them.
- **Cause:** `nodrag nopan` sat on the script card body and the audio player, and both fill the node at 100% width and height, so React Flow never started a drag from inside the node.
- **Instead:** put `nodrag` only on the controls that own the pointer (inputs, seek strips, editors) and leave the node body as a drag surface. Plain buttons do not need it, because a press without movement still clicks. Cover each node kind with a body-drag e2e that checks the stored position.
- **Found in:** `ScriptNode.tsx`, `AudioPlayer.tsx`, [canvas drag acceptance](../../apps/web/e2e/canvas-organization.e2e.ts).

## Canvas visibility must not decide whether an attached reference exists

- **Symptom:** `@` offered no choices and existing chips became missing references after attached image or video sources were hidden as working nodes.
- **Cause:** selected-node snapshots and prompt editors resolved input IDs against the filtered visible canvas list. Valid media then had neither a resolved node nor a reference number.
- **Instead:** retain the complete project node list for selected-node reference lookup while keeping layout and picking on visible nodes. Exercise Add reference, upload and incoming inputs, then hide sources and verify both chips and persisted markers; keep unselected media snapshots lightweight.
- **Found in:** [RFC 0021 §8](../rfc/0021-node-components.md#8-输入面板), `CanvasView.tsx`.

## A deferred number-field reset can corrupt the next edit

- **Symptom:** after a scene key-time collision was rejected, replacing the time with `2` sometimes moved the key to the duration's end instead.
- **Cause:** the number field copied its committed value into draft text in a passive effect after blur. Refocusing before that reset completed let it replace the next edit or invalidate the browser's text selection: an intended `2` became `32`, then clamped to `5` seconds.
- **Instead:** display the committed value directly while blurred and initialize draft text in the focus handler. Keep typing independent of deferred prop synchronization, including when a parent rejects a commit; test refocusing before pending effects run.
- **Found in:** [RFC 0037 step c](../rfc/0037-interactive-scene-nodes.md#step-c-motion), `packages/scene/ui/src/fields.tsx`.

## A named settings link needs an explicit destination

- **Symptom:** the prompt panel's Media hosting settings link opened the general generation-services pane.
- **Cause:** it reused a settings callback that carried no section, so opening the dialog did not select hosting.
- **Instead:** carry the hosting destination through the existing settings callback and verify the active pane in a browser test before filling any fields. Keep the model picker's general services action on its default destination.
- **Found in:** RFC 0043 integration, `PromptPanel.tsx` and `App.tsx`.

## Poster previews do not provide reference duration metadata

- **Symptom:** video references show a poster but the panel cannot check per-clip or total-duration limits before submission.
- **Cause:** canvas slot views contain the pinned asset ID, not duration, and a poster image never emits video metadata events. Loading a video decoder for every poster also defeats poster-first previews.
- **Instead:** resolve pinned asset metadata through the host's existing asset resolver and cache durations by immutable version. Fetch only missing versions, retain the resolver in a ref, and do no work for an empty video list. Let the server validate missing durations with a non-blocking note; offer retry only after an actual fetch failure. An operation subject does not need this metadata fetch. Read video limits and the optional hosting requirement from the model catalog; provider names cannot tell whether a model is local or needs hosting.
- **Found in:** [RFC 0043 §7](../rfc/0043-video-references-and-media-hosting.md#7-ui), `packages/canvas/ui/src/use-video-references.ts`.

## A popover opened from `contextmenu` closes at once on macOS and Linux

- **Symptom:** right-clicking a work card showed its menu for a moment, then it disappeared. Windows was fine.
- **Cause:** macOS and Linux fire `contextmenu` while the button is still down. A `popover="auto"` opened in that handler sees the following button release outside itself and light-dismisses. Windows fires `contextmenu` after the release.
- **Instead:** on platforms that fire before the release, open the popover after the `pointerup`/`mouseup` that ends the gesture; open it directly where the event already follows the release. Cover it with an e2e right-click that checks the menu is still visible after the release.
- **Found in:** 1d21f32 (`packages/workbench/ui/src/work/WorkCardMenu.tsx`).

## Area-weighted placement throws the prompt panel to a far corner

- **Symptom:** on a dense canvas, selecting an image put its prompt panel in a distant canvas corner instead of under the image.
- **Cause:** candidates were scored by overlap area (px², weighted) plus distance (px), and every card's label counted as a hard control. Covering any neighbour outweighed any distance, so an empty corner always won.
- **Instead:** try the positions attached to the selected card first (below, above, left, right) and take the first that clears only what must stay clear: that card, its own controls and fixed canvas controls. Search free space only when none fits.
- **Found in:** `packages/canvas/ui/src/prompt-panel-bounds.ts`.

## Unifying node widths stretches media

- **Symptom:** after Organize, portrait images showed as squares with heads and feet cropped.
- **Cause:** `arrangeCanvas` set every member to the group width but kept its height; media cards use `object-fit: cover`.
- **Instead:** scale image and video heights with the new width, and send `h` in the `node.layout` op.
- **Found in:** `packages/canvas/ui/src/organization.ts`.

## Reading-order row bands need a fixed top edge

- **Symptom:** nearly aligned cards lose their left-to-right order, or a chain of slightly lower cards collapses distinct rows.
- **Cause:** sorting directly by y ignores manual alignment drift; comparing pairwise y tolerance or extending a row from its last member does not define stable row boundaries.
- **Instead:** sort by absolute top edge first, anchor each row band to its topmost member, then sort each row by x with node ID as the final tie-break. Verify a second organize after applying frame creation, node layouts and the server's final center-point membership rule, including selected-only anchored frames.
- **Found in:** [RFC 0016 reading-order correction](../rfc/0016-canvas-organization.md#2-摆放不再重叠), `packages/canvas/ui/src/organization.ts` and `organization.test.ts`.

## Organizing placeholders leaves cards overlapping once images land

- **Symptom:** after Organize, images in a frame covered the row below once their generations finished.
- **Cause:** Organize laid out 320×180 placeholders; delivery then grew each card to its asset's aspect ratio without moving the cards below.
- **Instead:** `fitNodeToAsset` pushes the cards it newly reaches down its column by the growth, in the same operation and undo step. Only inside a frame: on the open canvas, or onto a nested frame, a push would change frame membership behind the author's back.
- **Found in:** `packages/canvas/core/src/fit.ts`.

## React event targets do not survive a deferred state updater

- **Symptom:** editing a hosting field removed the settings dialog and raised a page error before the next field could be filled.
- **Cause:** the functional `setState` updater read `event.currentTarget.value`; React can execute that updater after the handler returns, when `currentTarget` has been cleared.
- **Instead:** read the input value inside the event handler, then close over that value in the updater. Exercise sequential field edits in the browser, because static render tests cannot catch it.
- **Found in:** [RFC 0043 §1](../rfc/0043-video-references-and-media-hosting.md#1-hosting-setting), `MediaHostingSettings.tsx`.

## The rotate gizmo swallows clicks on the knee marker

- **Symptom:** in the 3D scene, a standing figure's knee marker could not be selected; hips and shoulders could.
- **Cause:** the rotate gizmo sits on the figure root or the selected joint, and its ring radius is about 0.5 m at the default camera distance. A knee is 0.52 m above the feet and 0.42 m below the hip, so it lies on the ring pick area. `TransformControls` sets `axis` on hover, and the viewport treated every press with an axis as a gizmo grab and skipped selection.
- **Instead:** on a click that stayed within 4 px, let a marker under the pointer win over the gizmo only if that gizmo gesture committed nothing; a small real drag still commits, and then it must not also reselect. Drop the remaining gizmo presses, so one on empty space keeps the current selection.
- **Found in:** `packages/scene/ui/src/SceneViewport.tsx`.

## Stepping a joint angle past 90° on Y snaps it to an unrelated pose

- **Symptom:** a keyboard nudge on a bent elbow at Y=50° (Shift+Right) gave (-150, 80, 0); a neck at its 55° stop jumped to (-35, 55, -35).
- **Cause:** the step was added to one XYZ Euler angle, converted to a quaternion and clamped. An XYZ decomposition keeps Y within ±90°, so an angle past it reads back with X and Z flipped by 180°, and `clampJointRotation` then picks the nearest stops of those flipped angles.
- **Instead:** clamp the edited axis to its limit before converting (`setJointAxis` in scene-core), and use it for every single-axis edit. At exactly ±90° Y the decomposition is gimbal locked and folds Z into X, so compare orientations there rather than angles.
- **Found in:** `packages/scene/core/src/pose.ts`, `packages/scene/ui/src/nudge.ts`.

## Scene edits must go through the playhead once motion exists

- **Symptom:** after merging keyboard nudges with the motion editor, arrow keys on a keyed object changed nothing visible, and playing a visibility key rebuilt the whole stage every frame.
- **Cause:** the nudge wrote the static transform, which a transform track overrides, and the viewport's rebuild signature still included `hidden` and `tracks`, which change without new geometry.
- **Instead:** edit what `sampleScene(doc, t)` shows and write it back through `editMotionObject`, which sets or updates a key when the property has a track. Keep the rebuild signature to geometry (sources and structure) and apply placement, visibility and poses in place.
- **Found in:** [RFC 0037 step c](../rfc/0037-interactive-scene-nodes.md#as-built-steps-c-and-d-2026-11-10), `SceneEditor.tsx` and `SceneViewport.tsx`.

## Scene proposal acceptance must adopt its own external revision explicitly

- **Symptom:** accepting a proposal after editing in the scene editor showed a conflict even though the local edits were saved first.
- **Cause:** the draft deliberately treats incoming writes after local interaction as conflicts. Proposal acceptance commits a separate author write through the gateway, so its event is not an editor-save echo.
- **Instead:** register the mounted draft with the project host, flush it before acceptance, reread the saved revision and resolve against it. After the accepted revision is read, explicitly adopt it only if the draft still has that flushed base revision and no unsaved work. Keep edits made during the request and leave genuine revision conflicts for an author retry. Preview remains an overlay sampled at the playhead, never a draft edit or an output still.
- **Found in:** [RFC 0044 step b](../rfc/0044-scene-change-proposals.md#as-built--step-b), `scene-proposals.ts` and `packages/scene/ui/src/draft.ts`.

## Fake CLI calls do not create transcript tool receipts

- **Symptom:** a browser fixture created valid proposals in the database but rendered no session cards.
- **Cause:** the fake Agent invoked the CLI directly without emitting Codex's `mcpToolCall` start/completion notifications. Service state cannot substitute for the structured historical receipt used by card derivation.
- **Instead:** emit the same tool lifecycle events as the adapter receives, including the actual successful CLI result as the tool-result text. Assert both live state and receipt-derived cards in the browser.
- **Found in:** [RFC 0044 step b](../rfc/0044-scene-change-proposals.md#as-built--step-b), `apps/web/e2e/fake-codex.mjs`.

## Preview navigation is separate from document editing

- **Symptom:** scrubbing or orbiting dismissed a proposal preview, and hovering a different change replaced a pinned choice.
- **Cause:** a root change/pointer handler treated navigation as an edit, while one boolean could not identify the pinned proposal independently of hover.
- **Instead:** end preview on document changes, keep playhead and viewport navigation read-only, and retain the pinned proposal ID across hover/focus changes. Resolve the requested proposal before consuming Escape, so loading or terminal proposals do not swallow the close action. Compare rendered samples and camera positions in interaction tests.
- **Found in:** [RFC 0044 step b](../rfc/0044-scene-change-proposals.md#as-built--step-b), `SceneEditor.tsx`.

## Proposal outlines need their own resource cleanup

- **Symptom:** proposal outlines retained GPU buffers when the viewport closed.
- **Cause:** `BoxHelper` is a line helper, while the general scene disposer handles meshes; leaving it attached to the helpers scene did not release its geometry and material.
- **Instead:** let the outline owner remove and dispose every helper on teardown as well as when its selection changes. Verify geometry and material disposal against real helpers, including a repeated teardown.
- **Found in:** [RFC 0044 step b](../rfc/0044-scene-change-proposals.md#as-built--step-b), `proposal-outlines.ts` and `SceneViewport.tsx`.


## Display catalogs must not block review data

- **Symptom:** opening a review waited for a slow model catalog, each review reload issued another request, and cards showed a raw id while the drawer showed the display label.
- **Cause:** optional display metadata was awaited with the review load, and card/drawer labels had separate implementations.
- **Instead:** render review data independently, share a per-kind client cache for pending, successful and briefly failed catalog reads, and resolve labels after render. Keep one indexed session-label helper and a separate stable accessible name for the session button; show effort-only and tier-only settings too. Hold a catalog response in the browser test and verify review actions remain usable before releasing it.
- **Found in:** [RFC 0049 review corrections](../rfc/0049-child-agent-model.md#review-corrections-2026-11-13), `packages/workbench/ui/src/agentModels.ts` and `work/sessionLabels.ts`.


## Obstacle packing must shift a complete reading-order row

- **Symptom:** repeated selected organization changes the order when only one column hits an unselected card.
- **Cause:** pushing individual cells down can split a row, so the next reading-order pass sees a different sequence.
- **Instead:** compute column widths and per-row heights first, then shift every cell in a colliding row by the same amount. Apply this to in-place framed partitions too, keeping unselected members and nested frames as obstacles even when a frame is selected. Preserve the existing frame growth rules and test a second plan after applying geometric membership.
- **Found in:** [RFC 0052 step a](../rfc/0052-canvas-layout.md#step-a-implementation-2026-11-25), `packages/canvas/layout/src/index.ts`.

## A preview digest protects planned operations

- **Symptom:** a source move can keep an Organize digest unchanged even though the canvas changed.
- **Cause:** the digest hashes target operations; a node already scheduled to move can still have exactly the same target after the edit.
- **Instead:** test outcome-changing and outcome-preserving edits separately. Reject changes to the previewed ops, accept identical ops, and avoid claiming the digest proves the source canvas was unchanged.
- **Found in:** [RFC 0052 §4](../rfc/0052-canvas-layout.md#4-canvasorganize-server-side-apply), `organizePlanDigest`.

## Open-canvas packing must avoid final frame bounds

- **Symptom:** an in-place selection containing both framed and open-canvas cards can give an open card frame membership after apply.
- **Cause:** the frame grows around its selected members after the open partition has already packed against its old bounds. Membership then uses final center points.
- **Instead:** arrange framed partitions first and pack the open partition against their final growth, including ancestor frames. Preview existing frames at those same final bounds, and verify membership and idempotence after applying the plan.
- **Found in:** [RFC 0052 step a](../rfc/0052-canvas-layout.md#step-a-implementation-2026-11-25), `packages/canvas/layout/src/index.ts`.

## Empty script shots must not reserve layout rows

- **Symptom:** organizing a script with generated nodes for only a few shots leaves uneven blank space between them.
- **Cause:** each empty shot contributed a zero-height row that still added the standard node gap.
- **Instead:** filter documented shots to those with linked members before calculating row offsets, retaining script order and appending orphan-shot rows afterward. Check exact adjacent-row spacing and a second plan for both whole-canvas and selected organization.
- **Found in:** [RFC 0052 step a](../rfc/0052-canvas-layout.md#step-a-implementation-2026-11-25), `packages/canvas/layout/src/index.ts`.

## Grow frame ancestors before changing an inner frame

- **Symptom:** creating or fitting an inner frame can briefly detach it or assign its old parent to it.
- **Cause:** each `node.layout` and `frame.create` recomputes center-point membership immediately; a larger inner frame can outgrow its parent before the next operation expands that parent.
- **Instead:** calculate conservative ancestor growth against the prospective inner bounds, then apply those ancestor layouts from outside in before creating or fitting the inner frame, all in one batch. Fit direct members, including nested frames themselves, and verify member centers remain inside without moving any member.
- **Found in:** [RFC 0052 step b](../rfc/0052-canvas-layout.md#step-b-implementation-2026-11-25), `packages/canvas/ui/src/frameBounds.ts`.

## Snapped drags must retain the raw pointer layout

- **Symptom:** a guide disappears when Alt/Option is pressed but the card stays snapped, or the committed position jumps back to React Flow's unconstrained pointer position.
- **Cause:** keyboard modifier events do not emit another drag event, and React Flow's stop payload can still contain the raw pointer position. Selection drags also use React mouse events, while individual node drags use native mouse/touch events.
- **Instead:** retain the last raw drag payload, recompute snapping and frame constraints on both Alt key transitions, adapt selection events through `nativeEvent`, and use the same final layout for the preview and the single commit. Remove guide axes that frame clamping invalidates. Test modifier changes without moving the pointer, and check persisted positions and one-step undo.
- **Found in:** [RFC 0052 step c](../rfc/0052-canvas-layout.md#step-c-implementation-2026-11-25), `CanvasView.tsx` and `selectionLayout.ts`.

## A frame-only selection gives its toolbar a negative layer

- **Symptom:** a multi-selection toolbar has bounds and visible buttons, but the canvas pane intercepts its clicks when only frames are selected.
- **Cause:** React Flow derives the toolbar's z-index from its selected nodes; frames deliberately render below ordinary cards with a negative z-index. Its single-node obstacle lookup also cannot identify a group anchor.
- **Instead:** keep the selection toolbar above the pane with a positive minimum layer and expose the group's bounds through the existing canvas-obstacle mechanism. Verify a frame-only selection can align through the toolbar, moves each member once, and undoes in one step; also verify placement after panning under fixed controls.
- **Found in:** [RFC 0052 step c](../rfc/0052-canvas-layout.md#step-c-implementation-2026-11-25), `SelectionToolbar.tsx`.

## A deleted proposal selection must not become the whole canvas

- **Symptom:** previewing an Organize suggestion after its selected nodes are deleted can unexpectedly include unrelated nodes.
- **Cause:** filtering stored IDs down to `[]` changes the category/script planner's meaning to whole-canvas organization.
- **Instead:** retain the nonempty stored scope while planning against current nodes; the planner naturally skips missing IDs. Use that same scope after the author changes controls. Show an empty preview with only Dismiss when no work remains, and test an unrelated surviving node explicitly.
- **Found in:** [RFC 0052 step d2](../rfc/0052-canvas-layout.md#step-d2-implementation-2026-11-25), `CanvasView.tsx` and `canvas-organize-proposals.e2e.ts`.

## An unrelated held key must not block canvas deletion

- **Symptom:** a drag persists and its card remains selected, but the following Delete does nothing. In the shared browser fixture, the leftover card then covers another card's resize handle and causes later failures.
- **Cause:** React Flow's deletion shortcut tracks every pressed key by its case-sensitive `key` value and matches the entire set. A stale `Y` from an earlier redo makes the next Delete look like `Y+Delete`. Releasing Shift before a letter also reproduces this with ordinary browser input: keydown is `Y`, keyup is `y`, and the old entry survives.
- **Instead:** handle unmodified Delete and Backspace directly on keydown, respecting editors, consumed events, suspension, modifiers and key repeat, and disable React Flow's duplicate deletion shortcut. Reuse the existing server deletion and frame-confirmation path. Regress a complete uppercase/lowercase key release followed by a real drag and deletion, without adding sleeps or weakening the persisted-layout checks.
- **Found in:** [RFC 0052](../rfc/0052-canvas-layout.md), `CanvasView.tsx` and [canvas deletion regression](../../apps/web/e2e/canvas-delete.e2e.ts).

## Overlays inside the prompt toolbar need their own pointer events

- **Symptom:** the draft conflict notice under a generation prompt renders, but its buttons cannot be clicked; the canvas receives the pointer instead.
- **Cause:** `.react-flow__node-toolbar:has(.vis-prompt-shell)` sets `pointer-events: none` so picking can reach nodes behind the panel, and only `.vis-prompt-shell` turns them back on. Any sibling of the shell inherits `none`.
- **Instead:** give interactive siblings in that toolbar `pointer-events: auto` explicitly, and drive them with a real click in e2e rather than a programmatic event.
- **Found in:** [RFC 0053](../rfc/0053-collaboration-contract.md), `canvas.css` and the generation prompt conflict case in [web.e2e.ts](../../apps/web/e2e/web.e2e.ts).

## Host notices cannot out-stack a modal dialog

- **Symptom:** with the script editor open, a host conflict toast is drawn behind it. `document.elementFromPoint` at the toast's center returns the editor's table, so the copy-draft button cannot be reached.
- **Cause:** the editor is a `<dialog>` opened with `showModal()`. Modal dialogs live in the browser top layer, above every z-index, and everything outside the topmost modal is inert. Raising the toast's z-index cannot fix that.
- **Instead:** `NoticeStack` portals the toast stack into the topmost open modal dialog and renders it in place inside the app root otherwise. Its z-index still has to clear the fixed full-screen editors that are not dialogs (writing, timeline, lightbox). For any new floating UI that must work over editors, check the hit target with `elementFromPoint` in a real browser, not just its box.
- **Found in:** [RFC 0053](../rfc/0053-collaboration-contract.md), `NoticeStack.tsx`, [notice-stack-render.test.ts](../../apps/web/src/client/notice-stack-render.test.ts) and the script editor conflict case in [script-table.e2e.ts](../../apps/web/e2e/script-table.e2e.ts).

## React Flow's node lookup does not change identity when nodes move

- **Symptom:** comment pins and presence outlines stay where a node was after it moves; they only catch up on an unrelated rerender.
- **Cause:** `useStore(state => state.nodeLookup)` returns the same `Map` instance on every update. React Flow mutates the lookup in place, so a selector that returns it never signals a change.
- **Instead:** subscribe to a value that is replaced on each update (`state.nodes`) and read `nodeLookup` through `useStoreApi().getState()` inside a callback keyed on that value. Assert in a real browser that the overlay moves with the node.
- **Found in:** [RFC 0053](../rfc/0053-collaboration-contract.md), `Collaboration.tsx` and [collaboration-render.test.ts](../../apps/web/src/client/collaboration-render.test.ts).

## Render harnesses must put the locale provider above every hook that reads messages

- **Symptom:** a render test of a hook-driven UI shows Chinese copy although the harness passes `locale="en"`.
- **Cause:** the harness component called `useMessages` (through a hook) and rendered `LocaleProvider` inside its own output, so the hook read the default context (`zh-CN`). The app is fine because `LocaleApp` wraps `App`.
- **Instead:** in harnesses, render `<LocaleProvider>` around the component that calls the hooks, as the app does.
- **Found in:** [RFC 0053](../rfc/0053-collaboration-contract.md) and [collaboration-render.test.ts](../../apps/web/src/client/collaboration-render.test.ts).

## A one-time ticket cannot ride a socket that reconnects by itself

- **Symptom:** after a cloud canvas socket drops, the client keeps reconnecting and every attempt is refused, or a revoked member is silently let back in while a ticket is still valid.
- **Cause:** the local RPC client reconnects with backoff and calls `onOpen` again, which is right for the local daemon's long-lived token. A cloud canvas ticket is redeemed by the first `runtime.hello`; replaying it on a new socket is either refused or, worse, would outlive an access change.
- **Instead:** open cloud canvas sockets with `reconnect: false`, send `runtime.hello` once per socket, and let the author ask for a fresh ticket (Reconnect) after a drop. Treat close `4003` and `cloud.access_ended` / `cloud.role_forbidden` as final. Test frames, not just the UI: the ticket must appear only inside the hello params and never in the socket URL.
- **Found in:** [RFC 0055](../rfc/0055-cloud-account-and-team-inbox.md), `space.ts`, [space-cloud.test.ts](../../apps/web/src/client/space-cloud.test.ts) and [cloud-collab-integration.e2e.ts](../../apps/web/e2e/cloud-collab-integration.e2e.ts).

## A test fixture's fake clock leaks into absolute timestamps

- **Symptom:** a client that checks a cloud ticket's `expiresAt` before using it reports every fixture ticket as expired.
- **Cause:** the loopback cloud fixture counted time from `10000` ms, so `expiresAt` was in 1970 while the browser compared it with `Date.now()`. Assertions that only compared fixture-relative values never noticed.
- **Instead:** start fixture clocks at the wall clock and keep assertions relative to the fixture's `now()`.
- **Found in:** [RFC 0055](../rfc/0055-cloud-account-and-team-inbox.md) and `services/studiod/src/testing/cloud-server.ts`.

## A second connection inherits the app's global handlers and navigation

- **Symptom:** with a cloud project open, Ctrl+Z silently undid an edit in the hidden local project; jumping from the Work inbox into the local project that was already selected left the cloud canvas on screen; a slow ticket opened a cloud canvas after the author had gone back to local work or signed out.
- **Cause:** window-level shortcuts and `conn.selectProject` callers were written when only one canvas existed, and a local `selectProject` to the current project is a no-op. The ticket request only checked whether the controller was disposed, not whether the session or the author's intent had changed while it was in flight.
- **Instead:** have global handlers stand down while another workspace owns the canvas, and give that workspace its own handler bound to its own connection. Route every local navigation through one helper that closes the other workspace first. Tag async opens with epochs (session and intent) and drop results whose epoch moved on.
- **Found in:** [RFC 0055](../rfc/0055-cloud-account-and-team-inbox.md), `App.tsx`, `CloudCanvas.tsx`, `cloud-connection.ts` and [cloud-collab-integration.e2e.ts](../../apps/web/e2e/cloud-collab-integration.e2e.ts).

## Two transports can report the same loss in sequence, and the later one must not erase the earlier explanation

- **Symptom:** after a device was revoked on the web, the cloud canvas showed "access ended" for about a second, then the app jumped back to the local project with no explanation (W3-QA-01).
- **Cause:** the canvas socket closed `4003 / cloud.access_ended` first; about a second later the Team inbox stream got a 401, the account was cleared, and an effect that closed the cloud workspace whenever `signedIn` became false removed the card. Mocked tests drove one transport at a time and never saw the second event.
- **Instead:** keep the author's own action (pressing Sign out) apart from a loss in the background. Losing the account still drops credentials, the socket and collaboration at once, but the workspace ends in place (`conn.end('signed_out')`), and a connection that already ended keeps its first reason. Only the author leaves the card. Test the full sequence across both transports.
- **Found in:** [RFC 0055](../rfc/0055-cloud-account-and-team-inbox.md), `App.tsx`, `CloudCanvas.tsx`, `space.ts`, `cloud-connection.ts` and [cloud-collab-integration.e2e.ts](../../apps/web/e2e/cloud-collab-integration.e2e.ts).

## A message dictionary entry cannot be a nested object

- **Symptom:** typecheck fails in `messages.ts` after grouping related labels, such as badge names per notice kind, under one key.
- **Cause:** `defineMessages` from `@vis/ui-kit` accepts only a string or a function that returns a string for each entry, so both locales stay flat and checkable key by key.
- **Instead:** use one flat key per label (`settingsModelDeprecated`, `settingsModelRegion`) and choose between them in the component.
- **Found in:** [RFC 0028 model catalog batch 1](../rfc/0028-agent-and-provider-registries.md#model-catalog-batch-1-2026-12-01), `apps/web/src/client/messages.ts` and `ProviderSettings.tsx`.

## A prevented Escape does not keep a modal dialog open

- **Symptom:** pressing Escape twice while a transfer is starting can make the dialog vanish while React still renders it, so the entry point cannot reopen it.
- **Cause:** Chromium (and Electron) honors `preventDefault()` on a dialog's `cancel` event only once without user activation in between; the next Escape closes the `<dialog>` natively without asking.
- **Instead:** a dialog that must stay open (`WorkDialog`'s `closeDisabled`) also listens for the native `close` event and calls `showModal()` again while the step runs. Disable the header close button too, so the state is visible rather than silently ignored.
- **Found in:** `packages/workbench/ui/src/work/WorkDialog.tsx`, `apps/web/src/client/CloudProjectTransfer.tsx` and [cloud-project-transfer.e2e.ts](../../apps/web/e2e/cloud-project-transfer.e2e.ts).

## A label wrapped around a filled field stops matching its own name

- **Symptom:** an e2e `getByLabel('Statement', { exact: true })` found the empty field in the New memory dialog but timed out in the Edit dialog, where the same field was filled.
- **Cause:** when a `<label>` wraps its control, Chromium folds the control's current value into the label text, so the field's accessible name becomes "Statement Teal shadows…". A screen reader announces that too.
- **Instead:** pair the label by id (`<label htmlFor={id}>` next to the control, `useId()` for the id), as `Field` in `packages/library/ui/src/memory/MemoryFields.tsx` does. Keep wrapping labels for checkboxes, which have no text value.
- **Found in:** [RFC 0057](../rfc/0057-project-memory-and-working-habits.md#phase-1-memory-tab-implementation-notes-2026-12-05) and [project-memory.e2e.ts](../../apps/web/e2e/project-memory.e2e.ts).

## RPC params are typed after parsing, so schema defaults must be passed

- **Symptom:** the library UI failed typecheck on calls such as `memory.runStart` without `budget`, or `memory.proposalResolve` without `reviewed`, even though the zod schemas give both a default.
- **Cause:** `MethodParams<M>` is the schema's parsed (output) type, where a defaulted field is required. The UI host is typed against it.
- **Instead:** pass the default explicitly (`reviewed: []`, `budget: { maxItems, maxChars }`) and type composite values with `MethodParams<'memory.setAutoOrganize'>['autoOrganize']` rather than rebuilding the shape by hand.
- **Found in:** `packages/library/ui/src/memory/OrganizeDialog.tsx`, `RunBundle.tsx` and `MemorySettings.tsx`, [RFC 0057 Phase 2 UI](../rfc/0057-project-memory-and-working-habits.md#phase-2-ui-implementation-notes-2026-12-05).

## Make a "never in bulk" rule structural, not a filter

- **Symptom:** a review-only memory proposal (it touches a do-not or locked entry) must never be preselected, taken by Select all or accepted with the rest, but a disabled or filtered checkbox is easy to reselect through a later state change.
- **Cause:** every path that builds the selection (initial state, Select all, the accept handler) would need the same filter, and one missed path is enough.
- **Instead:** give the item no checkbox at all and its own accept button, and also drop it in the one function that turns the selection into the accepted list (`bulkSelection` in `packages/library/ui/src/memory/model.ts`). The e2e asserts the item has zero checkboxes after Select all.
- **Found in:** `packages/library/ui/src/memory/RunBundle.tsx` and [project-memory-phase2.e2e.ts](../../apps/web/e2e/project-memory-phase2.e2e.ts).

## Fail one RPC in e2e by routing the WebSocket

- **Symptom:** the failed-send path of Organize memory (send fails, so the run is reverted at once) cannot be reached with the real fake agent, which always accepts the message.
- **Cause:** the web client speaks JSON-RPC over one `/ws` socket, so there is no HTTP request to intercept per method.
- **Instead:** in a separate page, `page.routeWebSocket(/\/ws(?:\?|$)/, route => { const server = route.connectToServer(); route.onMessage(...) })` answers the one matching request with a JSON-RPC error (`data: { code, reason }`) and forwards everything else with `server.send(message)`. Route before the first navigation, and close the page afterwards so other tests keep a real socket.
- **Found in:** [project-memory-phase2.e2e.ts](../../apps/web/e2e/project-memory-phase2.e2e.ts).

## A container rule that stretches inputs also stretches checkboxes

- **Symptom:** in Memory settings and the Organize memory dialog, checkboxes and radios sat in the middle of the row with their labels pushed to the far right.
- **Cause:** `.memory-fields input { width: 100% }` matched checkboxes and radios too, so each control took the full row and the browser centered the box inside it. The same happened to a nested anchor list that inherited `.memory-options ul { display: grid }`.
- **Instead:** reset the exceptions next to the broad rule (`.memory-fields input:is([type=checkbox], [type=radio])` keeps a fixed size; `.memory-options ul.memory-anchors` keeps its flex row), and look at screenshots of every new dialog before calling it done.
- **Found in:** `packages/library/ui/src/memory/memory.css` and [project-memory-phase2.e2e.ts](../../apps/web/e2e/project-memory-phase2.e2e.ts) screenshots.

## Text that fits on Linux can wrap in the macOS system font

- **Symptom:** the one-line Antigravity hint in the model picker took two lines on macOS 27, while the same browser test passed on Ubuntu.
- **Cause:** the hint needs 283 px in the macOS system font and about 262 px in Arial. The 300 px picker left 274 px.
- **Instead:** leave room for the widest platform font when a line must not wrap, and keep the one-line assertion. The picker is 320 px wide, which its left-edge clamp in `AgentConfigPicker.tsx` already allowed for.
- **Found in:** `packages/workbench/ui/src/session.css` and `apps/web/e2e/agent-registry.e2e.ts`, 2026-12-23.

## A form inside Settings submits the whole Settings dialog

- **Symptom:** pressing Enter or Save in the Working habits editor would submit the provider settings form around it, or nothing at all, because browsers ignore a nested `<form>`.
- **Cause:** `ProviderSettings` renders every section inside one `<form>`; a section that brings its own form nests forms, which HTML does not allow.
- **Instead:** inside Settings, give an editor `role="group"` with an `aria-label`, `type="button"` actions and an explicit Enter handler (skip it while an IME is composing). Keep its section out of the dialog's submit and footer.
- **Found in:** `apps/web/src/client/WorkingHabits.tsx`, [project-memory-phase3.e2e.ts](../../apps/web/e2e/project-memory-phase3.e2e.ts).

## A dialog that keeps the entry it was opened on sends a stale revision

- **Symptom:** Publish to series answered "This memory changed elsewhere" instead of offering the overwrite-or-adopt choice, after the entry was edited while the card menu was open.
- **Cause:** the dialog received the entry object from the menu click and sent its `revision` as `expectedRevision`; the store had already reread a newer one.
- **Instead:** keep only the id in dialog state and pass the live entry from the store (`entries.get(id) ?? snapshot`); reload derived reads such as a diff when the revision changes. In e2e, wait for what the author would see (the Modified locally badge, the Newer in series button) before acting.
- **Found in:** `packages/library/ui/src/memory/MemoryTab.tsx`, `SeriesMemory.tsx`, [project-memory-phase3.e2e.ts](../../apps/web/e2e/project-memory-phase3.e2e.ts).

## A review-only flag computed when the card rendered is stale by the time the author accepts

- **Symptom:** a run proposal that looked bulk-selectable was accepted in bulk although, at that moment, it touched a do-not or locked entry: the author had edited its kind to `do_not` in the card, or a merge would move a link from a locked entry onto its target.
- **Cause:** `reviewOnly` was computed once for `memory.runList` and the UI trusted it; the edits and the links a merge moves were never part of the check.
- **Instead:** treat the UI's lock as a convenience and recompute `reviewOnly(tx, row, edits)` inside the accepting transaction, including edits and moved edge ends; a bulk request that contains such an item fails as a whole (`memory.review_only_required`) and only `mode: 'single'` accepts it. Send reviewed digests per item too, never one run-wide list, or one item's frozen editor digest is replaced by another item's newer view of the same entry.
- **Found in:** [RFC 0057 Phase 2 review fixes](../rfc/0057-project-memory-and-working-habits.md#phase-2-review-fixes-2026-12-05), `packages/library/core/src/memory/proposals.ts`, `runs.ts`.

## Match Alt shortcuts by physical key

- **Symptom:** Alt+X never clears the timeline In/Out marks on macOS.
- **Cause:** Option+X types a symbol (`≈` on a US layout), so `event.key` is never `x` while Option is held.
- **Instead:** match Alt (Option) shortcuts with `event.code` (`KeyX`), and keep plain-letter shortcuts on `event.key` so other layouts still work. Run the text-entry guard first in either case.
- **Found in:** [RFC 0024 review speed pack](../rfc/0024-timeline-editing.md#review-speed-pack-issue-35-2026-12-15), `packages/timeline/ui/src/model/shortcuts.ts` (`rangeAction`).

## An async editor action must re-read the live draft before it edits

- **Symptom:** while a clip's silences were analyzed, selecting and deleting another clip brought the deleted clip back; Use new version during analysis cut the new version at the old version's pauses.
- **Cause:** the Inspector part that started the analysis held the draft from its last render. After it unmounted, its result was applied to that stale document, and nothing checked that the clip still played the media that was analyzed.
- **Instead:** drop a pending result when its caller unmounts or changes target (a generation counter), read the draft through a getter at apply time, and require the same clip, pinned version, range and speed; otherwise report that the clip changed and edit nothing. Keep the async flow outside React (`av-polish-actions.ts`) so these races are tested with the real draft controller and deferred host promises.
- **Found in:** [RFC 0024 Pack C review corrections](../rfc/0024-timeline-editing.md#review-corrections-2026-12-15), `av-polish-actions.ts` and `av-polish-actions.test.ts`, 2026-12-15.

## A grid of form rows grows to the longest select option

- **Symptom:** at 1440×900 the Inspector's Loudness select (`-16 LUFS (Mobile/Podcast)`) and the output preset select beside it ran 32 px past the panel's right padding, although each select had `min-width: 0; max-width: 100%`.
- **Cause:** `.vis-tl-output` was `display: grid` with an implicit `auto` column. An auto track sizes to its items' min-content, and a `<select>`'s min-content is its widest option, so the column, and every row in it, widened. The `min-width: 0` on the select only lets it shrink inside its own flex row.
- **Instead:** give such grids `grid-template-columns: minmax(0, 1fr)` and let selects shrink with `text-overflow: ellipsis`. When an e2e measures layout in the timeline editor, open the page with `reducedMotion: 'reduce'`: the dialog's open animation scales from 0.98, which skews edges by a pixel or two.
- **Found in:** [RFC 0024 Pack C with range export](../rfc/0024-timeline-editing.md#pack-c-with-range-export-2026-12-15), `timeline-area.css`, `timeline-av-polish.e2e.ts`, 2026-12-15.

## A render harness on about:blank has no crypto.randomUUID

- **Symptom:** a timeline editor browser test renders nothing and every locator times out.
- **Cause:** `about:blank` is not a secure context, so `crypto.randomUUID` is undefined; `newId` calls it while the timeline area renders (a `useRef` initial value is evaluated on every render).
- **Instead:** shim `crypto.randomUUID` in the test page before loading the bundle, and print `pageerror` messages before suspecting the feature. The app itself always runs in a secure context.
- **Found in:** [timeline quick wins render test](../../apps/web/src/client/timeline-quick-wins-render.test.ts), RFC 0024 amendment (2026-12-15).

## A memo comparator that skips callbacks keeps their old closures

- **Symptom:** after a track is unlocked, dragging its clip still says the track is locked, but only when the clip was selected while it was locked.
- **Cause:** `ClipView`'s `memo` comparator deliberately ignores callback props (`startDrag`), so a clip redraws only when a compared prop changes. A redraw during the lock captured a `startDrag` that sees the lock; unlocking changed no compared prop, so that closure stayed.
- **Instead:** any state a skipped callback reads must also be a compared prop. `ClipView` takes `locked` for exactly this, even though it only reads it through `startDrag`. Test it by changing the state after a redraw that captured the old value, not only from a fresh render.
- **Found in:** [timeline quick wins render test](../../apps/web/src/client/timeline-quick-wins-render.test.ts), `TimelineArea.tsx` (`ClipView`), RFC 0024 amendment (2026-12-15).

## A button disabled while it works drops focus out of its dialog

- **Symptom:** after Save snapshot, Escape no longer closes the Snapshots panel; the e2e polls forever for the panel to go away.
- **Cause:** the Save button is disabled while the request runs, and a focused element that becomes disabled loses focus to `body`. The editor's Escape handling is a React `onKeyDown` on the editor root, so a key pressed on `body` never reaches it.
- **Instead:** when an action disables its own control, put focus back inside the dialog once it settles (the panel refocuses its name field in the next frame). Test keyboard dismissal right after the action, not only from a freshly opened dialog.
- **Found in:** [timeline snapshots e2e](../../apps/web/e2e/timeline-snapshots.e2e.ts), `SnapshotsPanel.tsx`, RFC 0024 amendment (issue #45, 2026-12-15).

## An await between a click and an edit lets the document change underneath

- **Symptom:** Restore from the Snapshots panel silently overwrote another client's revision: the save went out with the newer `expectedRevision` and no conflict appeared.
- **Cause:** the restore awaited `timeline.snapshotGet` before editing. Meanwhile an unedited draft adopts incoming revisions (`draft.ts` `updateHost`), so when the read returned, the edit was based on a revision the author never saw. The server's revision check cannot catch this; the client sent the newest revision itself.
- **Instead:** capture the document the author chose to replace at the click, and let the draft controller compare it with its live document when the edit applies (`draft.replace(next, base)`), refusing on any change other than an acknowledged save of the same document. Test with the read delayed, not only the write.
- **Found in:** Wave 1C review of issue #45, `TimelineEditor.tsx` (`restoreSnapshot`), [snapshot render test](../../apps/web/src/client/timeline-snapshots-render.test.ts) (2026-12-15).

## A rendered draft snapshot misses an edit made in the same turn

- **Symptom:** a library drop and a click waiting on the same node creation both reported success, but only the click's clip was saved.
- **Cause:** both adds resumed in one microtask flush. Each read the draft through its part's latest render, and the second part had not rendered since the first add's `draft.edit`, so it edited a document without the first clip and replaced it.
- **Instead:** after an await, read the draft through `draft.latest()`, which returns the controller's newest snapshot, and build the edit on that. Test it with two pending host promises resolved together while the caller holds an old snapshot.
- **Found in:** [RFC 0024 markers review corrections](../rfc/0024-timeline-editing.md#markers-beats-and-library-audio-issues-2729-2026-12-15), `library-audio-actions.test.ts` and `timeline-markers.e2e.ts`, 2026-12-15.

## Read an option's disabled state from the element, after the data that sets it arrives

- **Symptom:** in the Transcript e2e, `locator('option[value="openai"]').isDisabled()` returned `false` although the option rendered with `disabled` and the label "(unavailable)"; an earlier poll on the local option also passed before the engine list had loaded.
- **Cause:** Playwright's `isDisabled()` does not report the `disabled` attribute of an `<option>`. Separately, the panel enables every engine until `media.transcribeEngines` answers, so polling for "enabled" succeeds on the first render.
- **Instead:** poll for something only the loaded state shows (the "(unavailable)" label), then read `(option as HTMLOptionElement).disabled` with `evaluateAll`. See [the transcript e2e](../../apps/web/e2e/timeline-transcript.e2e.ts) (#44 Part B).

## Built-in caption fonts 404 in a checkout without the fetched font files

- **Symptom:** a browser e2e that collects console errors fails with `Failed to load resource: 404` for `/fonts/noto-sans-sc` as soon as a caption is on screen.
- **Cause:** the bundled fonts live in `resources/fonts/files`, which CI fetches but a fresh worktree does not have; the preview requests the font for every caption.
- **Instead:** fail on page errors and on console errors other than the `/fonts/` route, or fetch the fonts first. Do not hide other resource errors. See [the transcript e2e](../../apps/web/e2e/timeline-transcript.e2e.ts).

## A threshold that means "silence" deletes words when another edit reuses it

- **Symptom:** at 4× speed, cutting every word but one deleted the whole clip, including the word the author kept (#44 review).
- **Cause:** text cuts reused silence removal's rule that a range under 100 ms at a clip's edge is a sliver. A 250 ms word plays for 62 ms at 4×, and the range holding it was the only one left, so it counted as an edge.
- **Instead:** pass the edit's own notion of what must stay (`protect` in `rippleCutClip`: ranges holding unselected speech) and refuse explicitly when it cannot be kept. Test short words at high speed with a nonzero In, not only one-second words at 1×. See `packages/timeline/ui/src/model/transcript.test.ts` and [RFC 0024 review corrections](../rfc/0024-timeline-editing.md#review-corrections-round-1-2026-12-15).

## A controlled React Flow commits twice for every node move

- **Symptom:** a 40-step multi-card drag at 300 cards took 112 React commits and 61 canvas renders, about two commits per frame, even after pointer moves were coalesced to one preview per animation frame.
- **Cause:** with a `nodes` prop, React Flow copies the prop into its store in an effect (`StoreUpdater`), so every preview renders the canvas once for the new array and then again for the store's subscribers.
- **Instead:** during a drag, write the preview straight to the store with `useStoreApi().getState().setNodes(next)` and keep React's copy at the drag-start positions. Route every other `setFlowNodes` through the preview while one is active, and hand React Flow a new array at the stop, because the store resyncs only when the prop changes. See `previewNodes` in `packages/canvas/ui/src/CanvasView.tsx`.

## React Flow's `dragging` flag also leaks into box selection

- **Symptom:** a tempting way to keep a culled card with work in progress mounted under `onlyRenderVisibleElements` is to set `dragging: true` on it, because React Flow always renders dragged nodes.
- **Cause:** `getNodesInside` from `@xyflow/system` serves both culling and the selection box, and returns any node with `dragging` (or without measured handles) whatever rectangle it is asked about. A card flagged that way is selected by every selection box.
- **Instead:** set the flag only on nodes that really move in a drag, which is what React Flow itself does, or while no selection box can start: a modal dialog makes the canvas inert (CanvasView pins the rendered cards then, so a resize cannot unmount the card that owns the dialog), and an image pick turns `elementsSelectable` off (CanvasView pins the picking card, whose editor waits for the pick). Keep unsaved work in node state that survives the unmount (`packages/canvas/ui/src/node-state.ts`). Chrome blurs a focused element that is removed, and a middle-button pan blurs too, so a focused draft is saved by its own blur handler. Node state is what keeps the drafts nobody is focused on, such as a rejected save waiting for the author's choice.

## A custom property on the canvas restyles every card

- **Symptom:** in low detail, every zoom frame restyled the whole canvas; a 25-step zoom gesture over 1000 cards spent 69–86 ms in Recalc Style.
- **Cause:** `--vis-zoom` was written on `.vis-canvas-wrap` on every zoom frame. Custom properties inherit, so each change restyled every element of every card, although only text summaries read it.
- **Instead:** write the variable only on the elements whose rules read it. `createZoomScale` in `packages/canvas/ui/src/zoom-scale.ts` tracks them with a React 19 ref callback and writes new values straight to them.

## A card label that grows can push the toolbar off its card

- **Symptom:** after card labels were scaled to stay readable, the version strip covered **Open timeline** on a card near the top of the canvas.
- **Cause:** `FloatingNodeToolbar` avoids the box of `.vis-node-label`, not its text. The scaled box was 8 px taller, so the toolbar no longer fit above the card and moved below it, where the timeline version strip is not one of its obstacles.
- **Instead:** let the label give up its spare height as it scales (`.vis-node-label` in `canvas.css`), and run the toolbar specs after changing its size. Collaborators' name tags follow the same height in `collaboration.css`.
- **Found in:** [readable zoom levels](../rfc/0025-performance.md#readable-zoom-levels-2026-12-23), 2026-12-23.

## A zoomed-out text card holds its title twice

- **Symptom:** `getByText(title)` fails in strict mode after Fit canvas, though it worked at 100%.
- **Cause:** below zoom 0.70 the card's summary shows the title, and the label above the card holds it too, even while it is hidden.
- **Instead:** use `getByTitle(title)` for the label, or scope the locator to the part you mean.
- **Found in:** `apps/web/e2e/canvas-rendering.e2e.ts`, 2026-12-23.

## `clip-path` also clips clicks

- **Symptom:** a wider box or a larger `::before` on a ruler marker does not make it any easier to click.
- **Cause:** `clip-path` on the button limits its hit area, children and pseudo-elements included, to the drawn shape.
- **Instead:** keep the button's own clip path at its full box and draw the shape in `::before` with its own clip path. Check hit areas with `elementFromPoint`, not with the bounding box.
- **Found in:** `.vis-tl-marker` in `packages/timeline/ui/src/timeline-area.css` and `apps/web/e2e/timeline-hit-targets.e2e.ts`, 2026-12-23.

## A selection-box drag reports through both sets of drag handlers

- **Symptom:** dragging the rectangle of a Shift-marquee selection submitted the move twice, snapped and then raw, so one undo only went back to the snapped layout.
- **Cause:** for a drag without a node id, the selection rectangle, `XYDrag` calls `onNodeDragStart/Drag/Stop` and also `onSelectionDragStart/Drag/Stop`. It also sets no `dragging` class on the cards then; only a grabbed card's own drag state adds it.
- **Instead:** handle drags only through the node handlers and let the stop act only while a drag is active (`finishDrag` in `packages/canvas/ui/src/CanvasView.tsx`). In e2e, wait for a selection-rectangle drag by watching the cards move, not for `.react-flow__node.dragging`.

## A drag whose grabbed card is deleted never stops

- **Symptom:** when another session deleted the card being dragged, the canvas stayed in its drag: the preview and snap guides stayed up and later drags misbehaved.
- **Cause:** `XYDrag` aborts a drag once its grabbed node is gone and the pointer moves: it stops reporting moves, and on release reports the raw positions with `dragging: false` but calls no stop. A `mouseup` listener added at drag start cannot catch that release either, because d3-drag registers its window `mouseup` in the capture phase and stops immediate propagation.
- **Instead:** at drag start, listen for `pointerup`, `pointercancel` and `blur` in the capture phase (d3 leaves pointer events alone). After the task, if the drag is still active and the element the pointer went down on has left the document, roll the drag back to the stored positions (not React's copy) and ignore every position the rest of that gesture reports; the stop of a normal drag lays the cards out itself, so no React Flow position needs to apply during a drag. Detach the listeners at the stop and on unmount.

## A modal dialog removed from the document stays `open`

- **Symptom:** cards pinned while the script editor was open stayed pinned after the editor's card was deleted, and later selection boxes picked them up.
- **Cause:** removing an open modal `<dialog>` fires no `close` event and leaves its `open` attribute, so an observer of the `open` attribute alone never sees the dialog go.
- **Instead:** while a modal is open, also observe `childList` and recheck `dialog:modal` (`watchModalDialogs` in `packages/canvas/ui/src/modal-dialogs.ts`).

## State a card holds dies when culling unmounts it

- **Symptom:** panning away and back lost a previz prompt, the paid model picked for it, split points and the conflict of a save that settled off screen; a resized off-screen card stayed culled at its old size.
- **Cause:** under `onlyRenderVisibleElements` a card unmounts whenever it leaves the viewport, taking its `useState`, refs and late async results with it. React Flow also keeps a reused node's `measured` size and handles, so culling tested the old bounds.
- **Instead:** keep such state in the canvas node-state store (`packages/canvas/ui/src/node-state.ts`) under a name that does not change on the first save, for example a slot role rather than a slot id. Let an async completion change it only if its own request is still the current one, and prune it when the node is deleted. Closing a panel must not forget text the author typed: Escape in the previz panel controls once did, although a click outside kept it. Drop `measured` when a node's size changes from outside (`toFlowNode`).

## A card a few dozen pixels wide still decodes its whole original

- **Symptom:** a project with a 13,500×6,750 image and a dozen 4K photos panned and dragged at 8–10 FPS; a trace showed most of each frame in `WaitForCommitCompletion` and 170–240 ms `GpuImageDecodeCache::DecodeImage` tasks, though the cards were 60–100 CSS px wide.
- **Cause:** canvas `<img>` elements pointed at the original asset. Chromium decodes the full image (at best a mip level of it), and once several large originals overflow its decode cache they are decoded again on later frames, which the compositor waits for.
- **Instead:** draw the cached preview (`packages/canvas/ui/src/PreviewImage.tsx`). Main image cards use `TieredImage`, which switches to the original only when the preview would be magnified, with hysteresis and a subscription to the boolean alone, and returns to the loaded preview if the original fails. Version strip thumbnails and timeline stills use `PreviewImage`, which stays on the preview and falls back to the original only if the preview fails. Keep the original wherever the author inspects or takes the media: full preview, download, export. `apps/web/perf/canvas-media.perf.ts` reproduces the case; point `VIS_PERF_CLIENT_DIR` at an older client build to compare.

## An inline render prop re-renders the memoized canvas on every App render

- **Symptom:** selecting a card, a streamed transcript update or any notice rendered the whole canvas again, although none of its inputs had changed.
- **Cause:** App passed `renderScriptSettingPicker={props => …}`; a new function on every render defeats the canvas `memo`. Selection was App state too, so every click rendered App first.
- **Instead:** pass stable callbacks (`useCallback`) to `CanvasView`, and keep state only a few readers need outside App: the canvas selection lives in `apps/web/src/client/selection-store.tsx`, read by the @ list. In collaborative projects App itself subscribes to feed the comments panel, so a click still renders App there (`useSelection(selection, view.collaboration === true)` in `App.tsx`); the stable props keep the memoized canvas out of it.

## A preview that changes format needs its own cache key

- **Symptom:** after image thumbnails started keeping alpha as PNG, a transparent image that already had a cached thumbnail would still be served the old checkerboard JPEG.
- **Cause:** image thumbnails had been cached under the poster key with metadata that only checks the file's checksum, so the stale entry stays valid.
- **Instead:** give the changed variant its own key (`thumbnail` in `createPreviewCache`, `packages/assets/src/preview.ts`) rather than bumping `PREVIEW_RENDERER_VERSION`, which would also throw away every cached waveform, filmstrip and poster. A later fix to thumbnails alone bumps `THUMBNAIL_VERSION`. The web host picks the content type from the cached file's extension.

## A portrait phone photo got a landscape thumbnail

- **Symptom:** the canvas card of a portrait JPEG taken on a phone showed a 960×720 thumbnail of an upright picture squeezed sideways; at fit zoom the card cropped most of it.
- **Cause:** the thumbnail was sized from the stream's rotation side data, which an EXIF orientation does not set. ffprobe reports EXIF rotation on the decoded first frame, while ffmpeg autorotates the frame before the scale filter, so the target size and the picture disagreed.
- **Instead:** for still images, probe the first frame too (`-read_intervals %+#1` with `frame_side_data=rotation`), as the import probe in `packages/assets/src/media.ts` already does, and size the output in the upright orientation. Test with an EXIF orientation 6 JPEG and check both the dimensions and which edge each colour band lands on (`packages/assets/src/preview.test.ts`).

## A seek written during a seek hides every scrub frame

- **Symptom:** dragging the timeline playhead over one loaded H.264 clip froze the preview until release and then showed Loading, although each single click seek drew its frame in about 10 ms.
- **Cause:** every pointer move wrote `currentTime`. A write while the element is still `seeking` makes the browser drop the earlier seek's frame, so 61 writes produced one frame at the end. After a seek lands, Chrome also keeps decoding ahead, and a seek issued during that waits for it. On a ~100 Mbit/s GOP-30 1080p file a seek issued right after the previous one landed costs ~70 ms, against 5–10 ms when isolated. The loading timer also measured the whole chain of waits rather than the time since the last frame.
- **Instead:** let at most one seek per element be in flight (`alignMedia` in `packages/timeline/ui/src/player/playback.ts`): hold newer targets as `pending`, and on `seeked` seek once more to the clock's latest position. A seek in flight longer than `SEEK_PATIENCE_MS` is replaced, so a stalled fetch cannot pin the preview. Time Loading per element and restart an element's wait when one of its seeks lands (`createWaits`). Don't debounce to the trailing edge (it freezes feedback), and don't reset the indicator on input (that hides a real stall). Faster scrubbing on heavy media needs proxy media, not more seeks.
- **Found in:** edit-node scrubbing Phase 1, `player/media.test.ts` (seek gate).

## A held final seek waited forever behind a stalled one

- **Symptom:** after a paused scrub ended over a slow region, the preview stayed on an older frame with Loading shown, and only moved when another input arrived.
- **Cause:** the patience check in `alignMedia` only ran when something ticked. Paused media has no animation frames, releasing the pointer emits nothing, and the Loading timer stopped once the indicator was due. The first fix armed a timer for the held seek's deadline, but filtered deadlines with a second `performance.now()` reading: a tick that began just before the deadline held the seek, then dropped the deadline as already past.
- **Instead:** keep one wake timer per player (`createWake` in `packages/timeline/ui/src/player/playback.ts`) armed for the earlier of the Loading threshold and each held seek's `issuedAt + SEEK_PATIENCE_MS`, and filter deadlines against the time the tick began, firing at once for one that passed during the tick. A deadline only survives while its entry is still pending, so this never polls.
- **Found in:** edit-node scrubbing Phase 1 review, `player/media.test.ts` (held final target tests).

## A seeking video reports HAVE_METADATA, so "has a frame" is not "can show a frame"

- **Symptom:** the scrub proxy flickered back to the original about half the time during a drag in Chrome, and the hidden original was sought again, so motion stayed near 12 frames/s. Fake-media unit tests passed.
- **Cause:** the layer required `readyState >= 2` on every tick. While a seek is in flight Chrome drops `readyState` to HAVE_METADATA even though the element keeps painting its last frame. A second bug hid behind it: the "no seek completed for a second" stall timer was not reset between drags, so the first seek of the next drag read the previous drag's start time and dropped the proxy.
- **Instead:** decide once per source whether an element has landed (a `loadeddata`, `seeked` or `canplay` with `readyState >= 2` and not seeking) and keep showing it through later seeks; reset any stall timer when a seek lands and when a gesture starts. Verify presentation changes in a real browser, because fakes keep `readyState` wherever the test left it.
- **Found in:** [RFC 0024 scrub proxies](../rfc/0024-timeline-editing.md#amendment-scrub-proxies-edit-perf-phase-2-2026-12-19), `packages/timeline/ui/src/player/scrub.ts` and `player/media.test.ts`, 2026-12-19.

## A frame callback can belong to an earlier seek

- **Symptom:** in review, the scrub release could drop the proxy while the original still showed the frame of a seek written during the drag, not the release target.
- **Cause:** `requestVideoFrameCallback` fires for the next presented frame, whichever seek produced it. A callback armed just after the final write can be answered by a frame from the seek still in flight. A `seeked` event cannot be stale the same way, because `seeking` stays true until the latest write lands.
- **Instead:** check the callback's `metadata.mediaTime` against the target and re-arm when it does not match, since the callback is one-shot. A fixed window is wrong both ways: at 30 fps 45 ms admits the previous frame, and below 22 fps it rejects the target's own frame. Accept only the frame holding the target, using the source frame rate: `target - 1/fps < mediaTime <= target` with a millisecond of slack. Test with a queued old frame delivered after the final write, at 30 fps and at 16 fps.
- **Found in:** [RFC 0024 scrub proxies](../rfc/0024-timeline-editing.md#amendment-scrub-proxies-edit-perf-phase-2-2026-12-19), `packages/timeline/ui/src/player/scrub.ts` and `player/media.test.ts`, 2026-12-19.

## Markdown hands components a percent-encoded image destination

- **Symptom:** an Agent wrote `![shot](<C:/my project/shot.png>)`; the path resolved, yet the reply showed only the alt text.
- **Cause:** the resolver received the destination as written (with the space), but react-markdown passes the `img` component the normalized URL (`my%20project`), so the lookup by source missed.
- **Instead:** collect the destinations from the parser that renders (each rendered image asks for its own src), not with a regex over the raw text, which misses parentheses, reference-style images and escapes. Try both the `src` and its `decodeURI` form, because an Agent may write an encoded space or a literal `%`. Keep browser tests for those cases.
- **Found in:** [RFC 0051 amendment](../rfc/0051-viewed-images-in-transcript.md#amendment-read-only-local-images-2026-12-19), `AgentMarkdown.tsx`, `viewed-images.e2e.ts`.

## CodeMirror commands check readOnly, not editability

- **Symptom:** with the writing page locked for a save conflict, Replace all would still rewrite the draft whose autosave is paused.
- **Cause:** the lock set only `EditorView.editable`. That stops typing, but `@codemirror/search` replace commands (and other state commands) check `EditorState.readOnly`.
- **Instead:** lock with both facets in the same compartment, and keep checking `readOnly` in custom commands such as the formatting shortcuts. Disable the panel's replace controls from the same lock flag.
- **Found in:** [RFC 0059 Phase 0](../rfc/0059-long-form-writing-roadmap.md#phase-0-implementation-2026-12-19), `WritingEditor.tsx` (`lockedState`) and `writing-input.e2e.ts`.

## Static CodeMirror decorations do not follow edits

- **Symptom (avoided):** recomputing highlights only after a typing pause would leave them at old offsets in between, possibly past the end of the document.
- **Cause:** `EditorView.decorations.of(set)` is a fixed value. CodeMirror does not map it through changes; it looked right only because the set was rebuilt on every keystroke.
- **Instead:** keep the ranges in a `StateField` that maps them on `docChanged` and provides the decorations, and replace them with an effect after the pause. When the whole text is replaced, dispatch only the part that differs, or every position collapses.
- **Found in:** [RFC 0059 Phase 2](../rfc/0059-long-form-writing-roadmap.md#phase-2-writer-comfort-continuity-and-wider-adaptation), `packages/writing/ui/src/sources.ts` (`shotAnchors`, `replaceChange`).

## A control that disables itself drops keyboard focus

- **Symptom:** after Replace all removes every match, Escape no longer closes the find panel.
- **Cause:** the clicked button disables itself when nothing is left to replace. Focus falls back to `<body>`, outside the dialog's key handler.
- **Instead:** move focus to a stable field before the control disables, here the replace field. A panel rendered by React through CodeMirror's `createPanel` also has to focus its own input on mount, because it renders after CodeMirror's `mount()` hook.
- **Found in:** [RFC 0059 Phase 0](../rfc/0059-long-form-writing-roadmap.md#phase-0-implementation-2026-12-19), `search.tsx` and `writing-input.e2e.ts`.

## A closing event for a deleted document is not a gap

- **Symptom:** a gap check that flags any event for an unknown node makes the client resubscribe for a full snapshot after every chapter deletion.
- **Cause:** the client treats an event for a document it has never seen as missed history. Chapter deletion emits `node.deleted` and then `chapter.updated` with `chapter: null` for the same node, which the reducer had already removed.
- **Instead:** count only a `slot.revised` or a `chapter.updated` that carries live metadata for an unknown node as a gap (`workGap` in `store.ts`), and test the closing event explicitly.
- **Found in:** [RFC 0059 slice 1A](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1a-implementation-2026-12-20), `apps/web/src/client/store.ts` and `work-docs.test.ts`.

## Sibling elements must not share a key

- **Symptom:** the work page stacked one more "Adapted in" bar above the editor each time a chapter opened or saved, with no warning in the browser console.
- **Cause:** the bar and the editor sat in the same JSX children list and were both keyed by the chapter's node ID. React treats explicit keys in a children list as list keys, and duplicate keys leave earlier elements in the DOM. The production build prints no duplicate-key warning.
- **Instead:** prefix keys that reuse an ID when siblings share the same parent (`adaptations-${nodeId}`), and have the e2e check that the bar appears once after chapter switches.
- **Found in:** [RFC 0059 slice 1C](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1c-implementation-2026-12-20), `apps/web/src/client/WorkPage.tsx` and `apps/web/e2e/writing-works-phase1.e2e.ts`.

## Choosing a wrapper by state remounts what it wraps

- **Symptom (avoided):** folding a chapter's adaptations into the editor header needed a wrapper around `WritingEditor` for chapters only. Rendering the wrapper for a chapter and the bare editor for a working document would remount the editor the moment the open document became a chapter, dropping an unsaved draft.
- **Cause:** React keeps state only while the element type at a position stays the same. `cond ? <Wrapper><Editor/></Wrapper> : <Editor/>` swaps the type, so the subtree is thrown away even with an identical key.
- **Instead:** render one component in both cases and let it decide what to add (`ChapterEditor` takes `chapter: … | null`; the hook returns nothing for a document).
- **Found in:** [RFC 0059 slice 1C](../rfc/0059-long-form-writing-roadmap.md#phase-1-slice-1c-implementation-2026-12-20), `apps/web/src/client/WorkPage.tsx`.

## Ctrl+End does not move the caret on macOS, and a list must not swallow Cmd+Down

- **Symptom:** a composer render test passed on Linux and Windows but failed on macOS: after `Control+End` the @ list still belonged to the first line.
- **Cause:** Playwright replays macOS editing commands, and Ctrl+End maps to none there, just as in a native Mac text field; the macOS gesture is Cmd+Down. The composer's @ list also took every ArrowDown as list navigation, so Cmd+Down never reached the textarea while the list was open.
- **Instead:** in a render test, press each platform's own gesture (`process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End'`); for a native field `ControlOrMeta+End` is no help, since Cmd+End maps to nothing either (CodeMirror binds Mod-End itself, so the writing e2e can use it). A list claims only bare arrows and lets modified arrows move the caret.
- **Found in:** `packages/workbench/ui/src/SessionPanel.tsx` (`pickerKey`), `apps/web/src/client/composer-mention-render.test.ts` (2026-12-20).

The [Cmd+Down test](../../apps/web/src/client/composer-mention-render.test.ts) reported offset 4 at the end of a nine-character draft after the switch to contenteditable. Chromium put the second line in its own block, so `focusOffset` counted only that line. Check that the selection is collapsed inside the editor and use [the composer's linear caret](../../packages/workbench/ui/src/ComposerInput.tsx) to count across line breaks and skill capsules.

## A canvas render test must wait for the opening fit and read compared rectangles together

- **Symptom:** `collaboration-render.test.ts` failed on a macOS runner: a name tag was 236px from the top where the ring under it was at 111px, and in another run a ring sat 360px to the right of its node.
- **Cause:** React Flow shows nodes before the opening `fitView` lands (it waits for measured sizes, then pans through d3-zoom). Waiting for a node's text is not enough, and two `boundingBox()` calls are two round trips: the fit (`translate(360px, 150px)` in this harness) landed between them. The overlay itself is not at fault: it sits in `ViewportPortal`, inside the same transformed element as the nodes.
- **Instead:** after mounting, wait until the viewport transform has left the identity and held across two poll ticks (read synchronously; awaiting `requestAnimationFrame` inside `expect.poll` overran its 1s default on a loaded Windows runner), and read every pair of rectangles you compare in one `page.evaluate`.
- **Found in:** `apps/web/src/client/collaboration-render.test.ts` (`mount`, `rects`), 2026-12-20.

## A window capture listener takes keys before an open dialog does

- **Symptom:** with a clip selected and the editable export dialog open, Delete or S on its checkbox or buttons edited the clip behind it, and the first Escape cleared the selection instead of closing the dialog.
- **Cause:** the timeline's shortcuts listen on `window` in the capture phase, so they run before the dialog's `onKeyDown` can stop the event. Checkboxes and buttons are not text entry, so the text guard let the keys through.
- **Instead:** return early while a dialog with `aria-modal="true"` is open inside the editor (`innerModal`). Always include `aria-modal` in that query: the editor and its popovers are `role="dialog"` too. The early return also releases keys the listener used to swallow, so the editor's own handler stops them; otherwise undo reaches the canvas behind. Give the dialog `tabIndex={-1}` and keep backdrop presses from focusing the editor, or Escape misses the dialog after a click on empty space. Wrap Tab inside the dialog too (`tabTarget`), not inside the whole editor, or focus moves behind it.
- **Found in:** `packages/timeline/ui/src/TimelineArea.tsx`, `TimelineEditor.tsx` and `apps/web/e2e/timeline-interchange.e2e.ts`, 2026-12-22.

## A panel that lifts its height cap for a popover jumps away

- **Symptom:** opening the version settings in the prompt panel moved the whole panel, send button included, to another part of the canvas.
- **Cause:** a scrolling panel clips popovers that open out of it. Lifting `max-height` together with `overflow` let the panel grow, and its placement then picked a different side of the card.
- **Instead:** turn off only the clipping while a popover is open. Lift the cap only for a panel whose content was already scrolling, measured before the popover opened.
- **Found in:** `packages/canvas/ui/src/prompt-panel.css`, `packages/canvas/ui/src/prompt-panel-bounds.ts`.

## A popover inside the prompt panel must follow the panel, not the window

- **Symptom:** after the window got shorter, an open model picker kept its old height and ran off the top of the canvas; after it grew back, the picker stayed cut to the short height.
- **Cause:** the picker measured its anchor on the window's `resize` event, but the prompt panel is placed later, from a `ResizeObserver` or the next frame, so the measurement described the panel's previous spot.
- **Instead:** `usePromptPanelBounds` announces every placement with `PANEL_PLACED`, and popovers inside the panel measure again on it. In browser tests, read the popover and the button it must clear in one `evaluate` and poll: two `boundingBox()` calls can straddle the move.
- **Found in:** `packages/canvas/ui/src/prompt-panel-bounds.ts`, `ModelPicker.tsx`, `ParamsSummary.tsx` and `apps/web/e2e/providers.e2e.ts`, 2026-12-22.

## React Flow sizes the minimap SVG from its `style` prop

- **Symptom:** the minimap was cut off at its right and bottom edges.
- **Cause:** `<MiniMap>` reads `style.width` and `style.height` for the SVG and falls back to 200×150. A CSS size shrinks only the box around it.
- **Instead:** pass the size through `style`, and draw the outline as a shadow, because a border takes its width out of the box.
- **Found in:** `packages/canvas/ui/src/CanvasMiniMap.tsx`.

## WebGL drops the alpha of a theme colour

- **Symptom:** after `--vis-panel-border` becomes translucent white, the 3D scene grid would draw its minor lines in solid white.
- **Cause:** `SceneViewport` reads the token with `getComputedStyle` and passes it to a three.js `Color`, which ignores alpha.
- **Instead:** give the element that WebGL code reads an opaque value for the token. Before making a token translucent, search for `getPropertyValue`.
- **Found in:** [RFC 0019 surface ladder](../rfc/0019-ui-polish-batch1.md#1-主色), `scene.css` (`.vis-sc-surface`).

## A hidden panel keeps its scroll only if it keeps its size

- **Symptom (avoided):** switching the right dock from Library to Sessions and back would return the media grid to the top, with the search text still there.
- **Cause:** `display: none` (and the `hidden` attribute) gives the panel no box. A virtual list that measures itself with a `ResizeObserver` then sees a width of 0, computes a shorter list, and the browser clamps the scroll position to it. A panel squeezed into a collapsed 44px rail does the same.
- **Instead:** stack the panes in one grid cell and hide the inactive one with `visibility: hidden`, which also takes it out of the tab order and the accessibility tree. While the dock is collapsed its body keeps the open width inside a clipped surface. Pause media when a pane hides, since unmounting no longer does.
- **Found in:** `apps/web/src/client/RightDock.tsx`, `right-dock.css` and `apps/web/e2e/right-dock.e2e.ts`, 2026-12-22.

## AltGr is reported as Ctrl+Alt

- **Symptom (avoided):** a Ctrl+Alt+L shortcut would take the key from an author typing `ł` with AltGr+L on a Polish keyboard.
- **Cause:** Windows reports AltGr as Ctrl and Alt held together. On macOS, Option changes `event.key` instead (`⌥⌘L` arrives as `¬`).
- **Instead:** return early on `event.getModifierState('AltGraph')`, and compare `event.code` only when `event.key` is not a plain letter, so other layouts keep their own L.
- **Found in:** `apps/web/src/client/RightDock.tsx` (`dockShortcut`) and `dock-layout.test.ts`, 2026-12-22.

## A memoized timeline clip keeps the callbacks of an old tool

- **Symptom:** after choosing Roll, Slip or Slide, dragging a clip still moved it as with Select.
- **Cause:** `ClipView` compares selected props and ignores callbacks, so `startDrag` keeps the state it closed over.
- **Instead:** pass every state that `startDrag` reads as a compared prop, as `locked` and `tool` do, and cover the drag in a browser test.
- **Found in:** [RFC 0058 2.1](../rfc/0058-timeline-editor-roadmap.md), `packages/timeline/ui/src/TimelineArea.tsx` and `apps/web/e2e/timeline-coordinated-trims.e2e.ts`, 2026-12-22.

## Seeking right after an edit stops at the old end

- **Symptom:** after a clip was inserted at the end, the playhead stopped where the timeline used to end.
- **Cause:** the playback clock learns a new duration in an effect after the render, and clamps a seek to the duration it knows.
- **Instead:** update the clock with the edited document before seeking (`seekIn`).
- **Found in:** `packages/timeline/ui/src/TimelineEditor.tsx`, 2026-12-22.

## A panel that owns its keys must still let undo through

- **Symptom:** Cmd+Z did nothing right after W inserted a clip from the source monitor.
- **Cause:** the focus stays in the monitor, and the timeline's window listener ignored every key pressed there except the two commands.
- **Instead:** when a panel keeps keys to itself but can start an edit elsewhere, let undo and redo reach that edit's history, unless the panel has a history of its own. Test the undo without moving the focus first.
- **Found in:** `sourceMonitorOwns` in `packages/timeline/ui/src/model/shortcuts.ts` and `apps/web/e2e/timeline-three-point.e2e.ts`, 2026-12-22.

## A text field inside a panel that owns its keys needs its own guard

- **Symptom:** typing a label in the source monitor would mark In and Out, play the source or close the monitor.
- **Cause:** the monitor handles I, O, Space and Escape for everything inside it. `sourceMonitorOwns` keeps the timeline out, not the monitor itself.
- **Instead:** check `isTextEntry` before Escape and the transport keys, and focus a new field in a layout effect so the next letter cannot reach the monitor.
- **Found in:** `packages/timeline/ui/src/SourceMonitor.tsx` and `apps/web/e2e/timeline-shots.e2e.ts`, RFC 0058 2.2.

## `aria-modal` was also the app's test for "something covers the canvas"

- **Symptom (avoided):** dropping `aria-modal` from the writing page, so the dock beside it is reachable, would have let Home open over it and enabled the board and canvas commands. With the focus in the dock, `Mod ⇧ B` would also have switched the board behind the page.
- **Cause:** Home, the dock and the command palette read `aria-modal` to learn what is covered. The page also stops its own key events, which hid that the board shortcut had no such check.
- **Instead:** mark a covering editor that is not modal with `data-covers-app`, make what lies under it `inert`, and test every global shortcut with the focus in the panel beside it.
- **Found in:** `packages/ui-kit/src/commands.ts`, `WorkUI.tsx` and `apps/web/e2e/writing-agent-dock.e2e.ts`, [RFC 0031](../rfc/0031-manuscript.md#agent-sessions-beside-the-page-2026-12-23), 2026-12-23.

## A jump needs the project to switch in the same tick

- **Symptom:** after `selectLocalProject` awaited a save, "Edit in work" opened the work but not the passage.
- **Cause:** `jumpTo` sets the target and switches at once. An effect drops a target whose space is not the current one, so one `await` before the switch loses it.
- **Instead:** keep `selectLocalProject` synchronous up to `conn.selectProject`. Save first in the caller that needs it, as `selectProjectFromSessions` does.
- **Found in:** `apps/web/src/client/App.tsx` and `apps/web/e2e/writing-reverse-markers.e2e.ts`, 2026-12-23.

## A new canvas corner panel breaks tests that click "empty" canvas

- **Symptom:** specs far from the feature time out on `.react-flow__pane` clicks at (20, 20).
- **Cause:** they used the corner as a neutral place to clear the selection, and the undo and redo panel now covers it.
- **Instead:** click away from every `data-canvas-obstacle`, and run the full e2e suite when adding a panel.
- **Found in:** `packages/canvas/ui/src/CanvasHistoryControls.tsx` and `apps/web/e2e/web.e2e.ts`, 2026-12-22.

## There are two notice stores

- **Symptom:** a new `Notice` field works in the local app but not on the website host.
- **Cause:** `App.tsx` and `browser-host/notices.ts` each schedule the dismissal of a notice.
- **Instead:** change both when the timing of a `Notice` changes, and cover the website host in `notices.test.ts`.
- **Found in:** `apps/web/src/client/App.tsx` and `apps/web/src/browser-host/notices.ts`, 2026-12-22.

## Giving the focus back to a contenteditable does not give back its caret

- **Symptom:** after the command palette closed, the canvas prompt had the focus but typed letters were lost.
- **Cause:** the prompt saves on blur and replaces its text nodes, so the browser's selection is gone.
- **Instead:** remember the selection as character offsets before opening and restore it after `focus()`. Test by typing, not only by checking `document.activeElement`. The field is also read only until the save returns and cannot be focused before that, so wait for `contenteditable` to come back; the e2e test holds the save to cover it.
- **Found in:** `packages/ui-kit/src/CommandPalette.tsx` and `apps/web/e2e/command-palette.e2e.ts`, RFC 0060, 2026-12-22.

## A stylesheet imported from the ui-kit entry breaks in-memory bundles

- **Symptom:** `viewed-images-render.test.ts` failed with "Cannot import ... into a JavaScript file without an output path configured".
- **Cause:** tests that bundle the ui-kit with esbuild and no output path cannot take CSS.
- **Instead:** export the stylesheet from `packages/ui-kit/package.json` and import it in the host, as with `theme.css`.
- **Found in:** `packages/ui-kit/src/command-palette.css` and `apps/web/src/client/App.tsx`, RFC 0060, 2026-12-22.

## A small image card still pays for its original on every resize

- **Symptom:** dragging the dock edge with the Library open drops to a few frames a second in a photo project, while scripts, layout and React stay cheap in the trace.
- **Cause:** the cards drew original photos. A new card size makes Chromium decode the full image again, and the main thread waits for that in `WaitForCommitCompletion`. The cost follows the pixels of the source, not of the card.
- **Instead:** draw the cached `media.preview` thumbnail or poster wherever a picture is shown small, with the original only as a fallback. Look at decode and commit wait in a trace before optimizing renders. A harness that awaits each pointer move slows the hand down with the page and hides the dropped frames; send moves on wall-clock time.
- **Found in:** [RFC 0025](../rfc/0025-performance.md#thumbnails-in-the-library-2026-12-23), `VirtualMedia.tsx`, `apps/web/perf/library-dock.perf.ts` and `right-dock.e2e.ts`.

## A hidden canvas still hears the keyboard

- **Symptom:** with a crop open on the canvas, Escape in the board's project filter left the filter open and discarded the crop.
- **Cause:** the canvas stays mounted under `display: none` while the board shows, and its open panels listen for Escape on `window` in the capture phase, before any handler on screen.
- **Instead:** guard such listeners with the canvas's `hidden` state, or check `getClientRects()` when the key arrives, and keep the draft. Inside a node, `hidden` has to be part of `selectCanvasNode`: nodes read a narrowed copy of the canvas context.
- **Found in:** `packages/canvas/ui/src/CanvasView.tsx`, `OperationPromptPanel.tsx` and `apps/web/e2e/work-board.e2e.ts`, 2026-12-23.

## Mount time is not a start time

- **Symptom:** leaving a session whose Agent was still thinking and coming back restarted its elapsed time at 0s.
- **Cause:** a running work block with no entries yet counted from a `useRef(Date.now())` set at mount, and switching sessions remounts it. A turn can go minutes before its first entry, so the fallback was the normal case.
- **Instead:** count from a persisted time the backend reports, here `activeTurnStartedAt` in the session summary. Test by leaving and reopening the view with the daemon clock set back.
- **Found in:** `packages/workbench/ui/src/WorkBlock.tsx` and `apps/web/e2e/silent-turn.e2e.ts`, 2026-12-23.

## An invisible flex item still takes room, and `scrollWidth` hides a cut-off fraction

- **Symptom:** a label on a narrow card shrank to "Ag…" beside empty space. After the fix it still read "Agent chang…", while a test comparing `scrollWidth` with `clientWidth` passed.
- **Cause:** the title beside it is only transparent until hover, so it still shared the shrinking. `scrollWidth` and `clientWidth` are rounded to whole pixels, and the text was cut by a fraction of one.
- **Instead:** let the item that must stay readable keep its width (`flex: none; max-width: 100%`) and the others shrink. In a test, compare the exact widths of a `Range` over the text and its box, and look at a screenshot.
- **Found in:** [RFC 0061](../rfc/0061-author-media.md), `packages/canvas/ui/src/versions.css` and `apps/web/e2e/author-media.e2e.ts`.

## A dialog takes the text rules of the element it is written in

- **Symptom:** the text of a confirmation ran out of the dialog on one line and its buttons stood apart, although every test that clicked through it passed.
- **Cause:** the `<dialog>` was a child of a status line with `white-space: nowrap` and rules for its own `button`. The top layer changes where a dialog is painted, not what it inherits or which selectors match.
- **Instead:** render a dialog beside the component that opens it, not inside its styled row. In e2e, compare `scrollWidth` with `clientWidth` in new surfaces, and look at each screenshot at full size: a click works on cut-off text too.
- **Found in:** [RFC 0062](../rfc/0062-hand-over.md), `packages/workbench/ui/src/HandOverStatus.tsx` and `apps/web/e2e/hand-over.e2e.ts`.

## A notice inside a control takes the room of the controls beside it

- **Symptom:** when a saved model was gone, the notice in the generation prompt cut the settings summary to "Count …"; in a narrow English prompt it ran under the send button and its own button was out of the box.
- **Cause:** the notice was a `nowrap` line inside the model picker, one flex item of the footer row. A line of its own there still sets the picker's width, so the picker grew to fit the words and the summary shrank.
- **Instead:** make a notice about a control a full-width line of the row's container, with text that can wrap. In a test, compare the places of the controls with the notice and after it is dismissed.
- **Found in:** `packages/canvas/ui/src/ModelPicker.tsx`, `model-picker.css` and `apps/web/e2e/removed-model-notice.e2e.ts`, 2026-12-25.

## A cache shared through a WeakMap still leaks its event subscription

- **Symptom:** after the Library host changes, each unknown `asset.updated` event reads the whole media list once per earlier host; after one failed first read, reopening a dialog keeps Save disabled.
- **Cause:** the connection's listener set holds the callback, which holds the cache and its host, so the `WeakMap` entry is never collected. A one-way `started` flag also blocks every later retry.
- **Instead:** tie the subscription to the listener count: subscribe and read with the first listener, unsubscribe and invalidate reads in flight with the last, and read again when a consumer returns.
- **Found in:** [settings/data.ts](../../packages/library/ui/src/settings/data.ts).

## A list cleared for a reload is unknown, not empty

- **Symptom:** after a reconnect, the review of a still-pending groups suggestion unlocked its columns and scope, and the author could apply a separate layout and dismiss the suggestion.
- **Cause:** the suggestions hook cleared its list before rereading it, and the review treated "missing from the list" as "closed".
- **Instead:** keep a `loaded` flag that only an answered read sets. While it is false, anything open on an item counts as still there but cannot be acted on; decide closed only from an authoritative read.
- **Found in:** `apps/web/src/client/organize-proposals.ts` and `packages/canvas/ui/src/CanvasView.tsx` (`reviewUnknown`).

## What the author does before the project is known must survive it

- **Symptom:** on Windows the dock expanded right after a reload and then fell back to its 44px rail; the next resize test failed with it.
- **Cause:** the page draws the dock from the remembered project before `space.list` answers. A change in that time had no project to be saved under, and the same project arriving read the old layout from storage over it.
- **Instead:** keep early changes apart as a patch, apply and save them when the expected project opens, and drop them when another one opens. Test the order with a project that arrives on command, not with the speed of the machine.
- **Found in:** `apps/web/src/client/dock-layout.ts`, `dock-layout-render.test.ts`, 2026-12-27.

## A drag must end with the thing it changes

- **Symptom:** switching projects while holding the dock's edge gave the new project the dragged width. When its dock was closed, the width appeared the next time it opened.
- **Cause:** the dock stays mounted across projects, so the drag went on and saved to whatever was open at release. Removing the handle fires no `lostpointercapture` on it, so nothing cleared the drag either.
- **Instead:** record at pointer down what the drag belongs to, and end it in a layout effect when that changes or the handle goes away.
- **Found in:** `apps/web/src/client/RightDock.tsx`, `dock-layout-render.test.ts`, 2026-12-27.

## A disabled Save swallows Enter

- **Symptom:** a tag edit followed at once by another one, each with Enter, sometimes saved only the first. An e2e test that waited for the first in the database failed only on slow CI.
- **Cause:** Save was disabled until the reply arrived, and a browser does not submit a form whose default button is disabled. The record is written before its reply arrives, so watching the database does not show that the form is ready.
- **Instead:** while a save is out, keep Save enabled once something new is typed, and send that submission after the current one. Test it with a reply that is held back.
- **Found in:** `packages/library/ui/src/media/asset-session.ts`, `preview-tags-render.test.ts`, 2026-12-27.

## A read overtaken by a later one still has news for its caller

- **Symptom:** restoring a work from a backup said both "restored" and "restore failed: project not found", and left the old work open.
- **Cause:** a change notice started a second read of the project list while the restore waited for its own. `refreshProjects` dropped the overtaken answer and returned, before the later list had arrived, so the caller opened a project the page did not know yet. Creating and importing projects had the same gap.
- **Instead:** give callers that open a project next their own refresh (`refreshProjectsToOpen`), which applies its own list unless one from a later read is already in the view. A read started after a change contains that change, so its caller needs no other read. Keep dropping every other overtaken read, the page's own and those after a deletion: connecting on one can open a project that is gone, or start another read whose failure leaves the page unsubscribed. Do not make a caller wait for a later read: it would inherit that read's failure, and a steady stream of notices would hold it up without end. Only the latest read replaces a deleted open project. Test with lists that differ, answered in both orders.
- **Found in:** `apps/web/src/client/space.ts`, `space.test.ts`, `writing-works-phase1.e2e.ts`, 2026-12-28.

## A portaled form submits the form around it

- **Symptom:** a `<form>` rendered with `createPortal` to `document.body`, so that it is not nested in the DOM, still triggered the submit handler of the Settings form.
- **Cause:** React sends a portal's events to its parents in the component tree, wherever the element sits in the document.
- **Instead:** stop propagation in the portaled form's `onSubmit`, and let the outer handler act only when `event.target === event.currentTarget`. Refuse to save from an editor that is not the visible one.
- **Found in:** `apps/web/src/client/ProxySettings.tsx`, `settings-render.test.ts`.

## Hiding a page is not the same as forgetting its secrets

- **Symptom:** a proxy address such as `http://user:password@host` stayed in a hidden Settings page after the password field beside it had been cleared.
- **Cause:** the cleanup covered the fields named user and password, and an address can carry both. A flag that said "a password was typed" also outlived the field when the mode changed.
- **Instead:** each editor registers how to forget what was typed while there is something to forget. Whoever hides, folds or removes it asks once, calls that, and only then moves on. Count half-typed addresses too.
- **Found in:** `apps/web/src/client/ProviderSettings.tsx` and `ProxySettings.tsx`.

## A sticky bar stops at the padding of its scroll container

- **Symptom:** a notice with `position: sticky; bottom: 0` floated 20 px above the edge, with rows showing under it.
- **Cause:** Chromium measures sticky offsets from the scroll container's box without its padding.
- **Instead:** use a negative offset smaller than the padding, change it together with the padding at other widths, and give the container `scroll-padding-bottom` so focus never lands under the bar.
- **Found in:** `apps/web/src/client/my-skills.css`.

## `non-scaling-stroke` does not see the canvas zoom

- **Symptom:** connection lines kept fading at 25% zoom after `vector-effect: non-scaling-stroke` was added, while the same rule works in the minimap.
- **Cause:** the property undoes transforms inside the SVG, such as the minimap's `viewBox`. React Flow zooms with a CSS transform on an HTML ancestor.
- **Instead:** divide the width by `--vis-zoom`, and let `zoom-scale.ts` write that on the edge layer only.
- **Found in:** `packages/canvas/ui/src/graph.ts` and `CanvasView.tsx`, 2026-12-29.

## A menu inside a canvas card opens behind the next card

- **Symptom:** the **+** menu beside a card was cut off by its neighbor, whatever its `z-index`.
- **Cause:** every React Flow node is a stacking context, and later nodes paint over earlier ones.
- **Instead:** render the menu through `FloatingNodeToolbar`. It lives in the toolbar layer and still belongs to the card in React, so events bubble as before. The Tab order follows the document, not React: move the focus into the menu and back by hand, and listen for outside presses in the capture phase, because the canvas and the dock stop some of them.
- **Found in:** `packages/canvas/ui/src/CanvasView.tsx`, 2026-12-29.

## A sticky fade in a padded scroller stops short of the edge

- **Symptom:** a `position: sticky; bottom: 0` fade inside a text card drew a band through the middle of its last line.
- **Cause:** a sticky element cannot leave its containing block. For a direct child that is the scroller's content box, which ends above the bottom padding, however long the text is.
- **Instead:** put the fade on the parent that does not scroll.
- **Found in:** `.vis-text-card-content` in `packages/canvas/ui/src/canvas.css`, 2026-12-29.

## A closed popover menu is still a `[role="menu"]`

- **Symptom:** card toolbars never appeared while a session was open.
- **Cause:** a rule hid them with `body:has([role="menu"])`. The session composer keeps its approval menu in the document as a closed `popover`.
- **Instead:** match `[role="menu"]:not([popover])` or `[role="menu"]:popover-open`.
- **Found in:** `packages/canvas/ui/src/canvas.css` by `apps/web/e2e/transparent-render.e2e.ts`, 2026-12-29.

## A render test without the stylesheet passes for the wrong reason

- **Symptom:** a test that focused category pills passed on code known to clip them.
- **Cause:** `LibraryPanel` does not import `library.css`; the app does. Without it the pills wrapped onto several lines and nothing scrolled.
- **Instead:** import the stylesheets the app imports, assert the precondition (here, that the row overflows), and run the new test once on the code before the fix.
- **Found in:** `apps/web/src/client/quiet-surfaces-render.test.ts`, 2026-12-29.

## A wheel on the canvas pans by half of its delta

- **Symptom:** a render test that panned a button to a dock's edge failed on a loaded macOS runner with `expected 1.25 to be less than or equal to 1`.
- **Cause:** React Flow's default `panOnScrollSpeed` is 0.5. A poll that turned the wheel by the remaining distance only halved it each time: 160px took nine reads, more than a slow machine fits into `expect.poll`'s default second.
- **Instead:** turn the wheel by twice the distance, only after two reads agree that the canvas is at rest, and read again before the next correction. Do not raise the tolerance.
- **Found in:** `apps/web/src/client/canvas-hud-render.test.ts`, 2026-12-29.

## A row must quote the session that its click opens

- **Symptom:** in a design for the session list, a row with two sessions quoted the one that moved last, and a click opened a conversation without those words.
- **Cause:** a row stands for a work item, and a click opens its main session, the first one that is not archived. "Latest" was chosen separately from where the click goes.
- **Instead:** use `mainSession` for both. Leave out a repeat only when the other line really shows it: a failure takes the place of a question, and both texts may be cut at different lengths.
- **Found in:** `rowPreview` in `packages/workbench/ui/src/work/sessionPanelModel.ts` and `apps/web/src/client/WorkUI.tsx`, 2026-12-29.

## A parent learns about typed input one effect too late

- **Symptom:** asked right after a key press, a dialog says it has no unsaved changes, or still has them after the field was cleared.
- **Cause:** children report through `useEffect` (`onDirtyChange`), so the parent's state follows the input by a render and an effect.
- **Instead:** before a decision that would lose input, stop further input (`inert`), let the page settle, and only then ask. Use a timer rather than `requestAnimationFrame`, which does not run in a hidden window.
- **Found in:** [RFC 0065](../rfc/0065-in-app-updates.md), `apps/web/src/client/updates.ts`.

## A popover changes visibility before its toggle notification

- **Symptom:** Escape reached a page shortcut while a monitor popover was open. Closing the popover under an editor could leave its empty chip mounted.
- **Cause:** the browser delivers `toggle` in a later task. On opening, Escape could still target the trigger. On closing, the popover could be hidden while React still considered it open.
- **Instead:** set native `autofocus` when opening and track both transitions in `beforetoggle`. Test with the queued notifications withheld. Wait for the empty chip to detach independently of the popover becoming hidden.
- **Found in:** [MonitorPopover](../../packages/workbench/ui/src/MonitorPopover.tsx) and its [render test](../../apps/web/src/client/plugin-views-render.test.ts).

## A clicked tab gets its focus ring from a later Shift

- **Symptom:** screenshots of the Library showed a focus ring on the tab the author had clicked, although the style is `:focus-visible` and a click alone draws none.
- **Cause:** Chromium matches `:focus-visible` again at the next key press without Ctrl, Alt or Command, and a bare Shift counts. A screenshot shortcut that starts with Shift is enough.
- **Instead:** where the selected state already shows the place, mark the control when a primary press gives it the focus, hold the ring back while the mark is there, and remove it when the focus leaves or a key moves between the tabs. Marking on `pointerdown` alone goes stale when the press moves no focus, and then hides the ring from the keyboard. End the press on `mouseup`, not with a timer: Chromium held a `setTimeout(0)` back until after the next key. Test with a click followed by `Shift`.
- **Found in:** `LibraryPanel.tsx` and `apps/web/src/client/library-toolbar-render.test.ts`, 2027-01-01.

## A button with an ellipsis still does not shrink

- **Symptom:** in a 320 px dock a long session title pushed the button after it out of the Library.
- **Cause:** the ellipsis was on a span inside the button. `overflow: hidden` lets the span shrink, but the button is a flex item too, and its automatic minimum width is the whole title.
- **Instead:** give the button `min-width: 0` as well, and test the row with a long title and everything that can stand beside it.
- **Found in:** `.library-session-button` in `packages/library/ui/src/library.css`, 2027-01-01.
