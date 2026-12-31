# RFC 0058: Timeline editor roadmap (agent-native and professional editing)

Status: accepted (maintainer, 2026-12-19), with the decisions at the end. Phase 1 is implemented (1.1 to 1.4) except for one sign-off: FCPXML export stays hidden in the editor until an actual Final Cut Pro import passes. Phase 2 items 2.1, 2.2, 2.3, 2.4, 2.5 and 2.6 are implemented. The design and implementation notes for inspection, timed evidence and review follow the decisions. Builds on [RFC 0024](0024-timeline-editing.md) (timeline documents, snapshots, export), [RFC 0050](0050-clip-transforms.md) (clip transforms), [RFC 0053](0053-collaboration-contract.md) (per-user undo, conflicts, comments), [RFC 0031](0031-manuscript.md) and [RFC 0044](0044-scene-change-proposals.md) (Agent proposals), [RFC 0033](0033-author-skill-library.md) (author skills) and [RFC 0048](0048-agent-native-capabilities.md) (capability surface).

Evidence comes from two static source inventories of `main` as of the 2026-12-18 tiered image preview update (reviewed 2026-12-18): one of how Agents can use the timeline today, one of professional editing capabilities (47 rows). They are summarized in [Current state](#current-state); the inventories themselves are not checked in. File references are relative to the repository root.

## Problem

The timeline editor can already finish short, single-storyline pieces: magnetic main track, captions, timed graphics, a stereo mix with ducking and loudness, transcript editing, local A/B snapshots. Agents already have a broad editing language: `timeline.patch` with 14 operation kinds, a dry run (`timeline.validate`) that matches write validation, and snapshots that hold an alternative without touching the live cut.

Two things are missing for the product's actual edge, AI generation plus Agent collaboration:

1. **Agents cannot check their own work, and authors cannot review it.** A cut can be structurally valid and visibly wrong (framing, overlay timing, unreadable titles, a music bed that buries dialogue). The only way to see the composite is a saved export plus extra assets. The word-level transcripts the author already made are not available to Agents, and local Agent writes replace the live cut with no acceptance step and no author Undo (`packages/canvas/core/src/apply.ts`: undo is recorded only for user and delegated actors).
2. **A rough cut cannot leave the product.** There is no editable handoff (OTIO, FCPXML, XML, EDL): only rendered media and subtitle files. A professional who wants to finish in Premiere, Resolve or Final Cut has to rebuild the cut by hand.

visCreative should not become a small Premiere. This RFC orders the work so Agents edit accurately and verifiably first, and professionals can carry a rough cut out, before any in-app finishing depth.

## Goals

- Agents can inspect the composite, read timed evidence (speech, beats) and measured audio, and verify an edit before and after writing it.
- Authors review Agent revisions of their cut explicitly and can undo any Agent edit as one step.
- A cut exports as an editable timeline that Resolve, Final Cut Pro and Premiere can open with the original media.
- The Agent API stays small and stable: new capabilities are **primitives** (perception, query, review). High-level workflows (beat cut, shorten to 30 s, reframe for vertical) are author skills composed from them.
- Professional cutting gains the routine operations (three-point edits, overwrite, roll/slip/slide) without new document structure.

## Non-goals

- Deep finishing: masks, tracking, keying, node-based grading, effects stacks, buses and sends, multicam switching. Finishing goes to a finishing system via interchange; in-app finishing stays at "good enough" (Phase 3).
- Scrub performance and scrub proxies. A separate in-flight effort owns them (Phase 1: a preview seek gate; Phase 2: range-limited preview-resolution proxies generated only for footage that measures slow to seek). Item 2.4 builds on it and does not redesign it.
- Built-in editorial judgment. The product measures (loudness, true peak, black frames, text overflow); it never declares a cut good or bad.
- New hosted editing surfaces. The hosted MCP surface ([RFC 0005](0005-agent-adapters-and-mcp.md)) keeps bounded reads and whole exports; this roadmap is local first (decisions 3 and 4).

## Product principle check

- **Mechanism, not taste.** Inspection, transcripts, beats and QC are measurements. Thresholds for loudness, pacing or safe areas belong to the author or their skills, never to the validator.
- **Proposals to the Agent.** Agent revisions of the author's cut arrive as proposals; candidates and alternatives stay non-destructive.
- **Decisions to the author.** Accepting a proposal and undoing an Agent edit are author writes, enforced in the gateway (`ui`-only resolve), never by prompt wording.
- **Default paths stay optional.** Reference skills (beat cut, shorten, reframe) are examples the author can edit or ignore. No new tool forces a workflow.
- **No taste inferred.** Transcripts and shot data describe footage, not the author.

## Current state

Done = implemented for the stated scope, Partial = a reachable subset, Absent = no first-class facility.

### Agent-native

| Capability | Status | Boundary |
|---|---|---|
| Create, assemble, set and patch a timeline | Done | One timeline is one revisioned slot; even disjoint edits contend. |
| Fine edits, captions, transitions, transforms | Done | 14 patch kinds, integer ms; caption linkage is opt-in per patch. |
| Dry run (`timeline.validate`) | Done | Structural only: schema, timing, sources, fonts, file presence. No decode or render probe. |
| Alternatives (snapshots) | Done | Five snapshot tools, both callers. `sourceRevision` is the slot revision at save, not proof of the candidate's base. |
| Source frames at time T | Done | `asset.extractFrames`; viewing needs an image-capable runtime. |
| Music generation | Done | MiniMax and mock audio jobs; no duration control or alignment to edits. |
| Read and summarize the cut | Partial | Full doc plus counts. No compact time-window read. |
| Composite frames or contact sheet | Done | Agents can inspect a revision, snapshot or candidate without exporting an asset. |
| Silence and J/L cuts | Partial | `media.analyze audio.silence` on sources; Agents compose the edits themselves. |
| Markers and beats | Partial | Saved markers readable and writable via full doc only. Both callers can detect beats. There is no marker patch op. |
| Mix and audio inspection | Done | Final mix loudness, peaks, full-scale samples and silences. Per-track metering remains in 3.3. |
| Speech transcripts and word cuts | Partial | Agents can read cached transcripts and request local recognition. Word timing depends on the engine. The text editing UI remains author-controlled. |
| Source metadata and labels | Partial | Technical metadata, asset tags, script shot links, and time-ranged labels on video versions. Labels are free text, not structured fields. |
| Shots, descriptions, faces, blur/black flags | Partial | Cuts, keyframes, black, blur and shake measures, labels and text search. No faces and no visual search. |
| Editorial or platform QC | Absent | Structural caps only. |
| Review and attribution | Done | Author cuts take Agent changes only as whole-candidate proposals. The author accepts one in one undo step or undoes an Agent edit. Per-change accept is deferred. |
| Browser edit context | Partial | Agents see saved docs only, not the draft, playhead or selection. |
| Hosted MCP | Partial | Bounded reads, stored previews, whole exports; no editing. |

Tool budget today: the six `timeline.*` tools plus the timeline branches of `canvas_apply` are roughly 13–17k tokens of schema (`timeline_validate` alone about 17k characters); the timeline guide adds about 4–5k on demand.

### Professional editing

| Area | Done | Partial | Absent |
|---|---|---|---|
| Cutting and navigation | Magnetic main track, ripple delete, edge and numeric trims, blade, snapping, clipboard/undo/nudge, dialogue and silence editing | Insert vs. overwrite (insert only), track targeting (drop target and session locks), keyboard transport (no reverse shuttle) | Three-point source/record editing, roll/slip/slide, lift/extract by range |
| Structure and time | Multiple timelines, markers with beat detection, constant speed 0.25–4× | Multitrack (1 main, 2 overlay, 4 audio, 2 text lanes; 30 min; 200 clips per lane, 50 per overlay lane), linked sound (detach copies, no sync link), mixed fps (integer explicit fps, no timecode) | Nested sequences, groups, ramps/reverse/freeze, multicam |
| Sound | Clip and track gain, mute, solo, fades; waveforms | Ducking (export only), integrated loudness (single pass) | Volume keyframes, EQ/effects/pan/buses, live meters |
| Image and graphics | Basic correction, nine transitions | Transform keys (crop and overlay only), PiP (one overlay video plays in preview), titles (four presets, 200 chars), safe-area warning | LUTs, scopes, shot matching, masks, keying, tracking, blend modes |
| Interchange, review, scale | SRT/WebVTT in and out, output and range presets, named versions with compare and restore | Delivery (H.264/AAC MP4, M4A, MOV from the UI), proxies/relink (single-clip version swap), multi-user (optimistic revisions), long programs, 4K (unmeasured) | OTIO, FCPXML, EDL, AAF, NLE XML; timecoded review comments |

Representability: existing document fields can already express the *results* of overwrite, roll, slip, slide and most insert edits through source ranges, splits and ordering. Main-track holes, more lanes or longer programs, groups and sync links, nested sources, time remapping, gain envelopes and fractional sequence rates need contract changes.

## Invariants

Every item keeps these. Item notes refer to them by number.

1. **Document model (RFC 0024).** Immutable version pins, derived canvas inputs, integer ms, transactional writes that check `expectedRevision` and emit events. Dry run and write validation agree.
2. **One step per author edit.** Accepting a proposal, restoring a snapshot or undoing an Agent edit is one author undo step. Agent writes never land silently in the author's undo stack (RFC 0053 §2 per-user stacks).
3. **Export authority.** The FFmpeg render is the truth; the browser preview approximates it. Inspection renders through the export path. Interchange is a structural handoff and never claims visual parity.
4. **Clip transforms (RFC 0050).** Key times in source ms survive trims; preview and export agree.
5. **Collaboration (RFC 0053).** No background overwrite of an author's draft; explicit conflict resolution; per-user undo.
6. **Gateway enforcement.** Permissions follow caller and relationships in the gateway. Resolve actions are `ui`-only; no approval mode or auto-accept can call them.
7. **Privacy boundary.** Analysis runs locally by default. Media leaves the machine for analysis only with explicit per-project consent. Frames reach the Agent's own model exactly as `asset.extractFrames` frames do today; no new outbound path. No credential ever reaches an Agent-visible output.
8. **Cost.** Expensive requests are idempotent by `requestId`; paid analysis uses the same quotas as generation; tests never call paid services.
9. **Small Agent surface.** Prefer a new operation on an existing tool over a new tool. Each addition states its schema cost against the current budget.

## Roadmap

Sizes are relative: S fits in one change in one area, M spans protocol, studiod and UI, L crosses document, media or delivery boundaries.

### Phase 1: verifiable Agent edits and an editable handoff

No `TimelineDoc` change. Storage changes are limited to a local transcript table and proposal storage, whose shape the 1.3 design decides.

**1.1 Composite inspection (implemented).** One read-only primitive, `timeline.inspect`, on a saved revision, a snapshot or a supplied candidate doc:
- `frames`: up to 16 instants on the export clock, rendered through the export filter graph at preview resolution.
- `sheet`: a contact sheet of a range, N frames with burned-in sequence timecode.
- `audio`: a mix overview: per-window peak, short-term and integrated LUFS, true peak, full-scale sample count and silent spans of the whole mix. Per-track meters are deferred to 3.3; nothing in Phase 1 needs them, and they multiply render passes.

Results are cached derived files with paths an image tool can read: no canvas node, asset, revision or undo entry. Rendering is local, bounded in concurrency and cancelled with its turn.
- *Value:* Agents check framing, overlay timing, typography and loudness before and after writing. Authors see the same frames on review cards (1.3).
- *Export fix:* an explicit `[0, duration]` range now preserves `quality` and `audioOnly` when normalized to a whole-revision export.
- *Invariants:* 3 (export path, not the browser approximation), 7, 9 (one tool, three modes).

**1.2 Timed evidence: transcripts and beats (implemented).**
- The project now stores transcripts, including word times when available, as derived data keyed by asset version, source range, engine and language hint. The table is rebuildable and classified local-only in the package rules (`PACKAGE_LOCAL_TABLES`, `packages/hosting/src/project-package.ts`), like other derived and session data (decision 9).
- `media.analyze` gains two read-only operations. `speech.transcript` pages overlapping segments in source milliseconds. `audio.beats` returns beat times. Both reuse the internals of `media.transcribe` and `media.preview`, which stay `ui`-only (`packages/protocol/src/methods.ts`).
- **Forced local execution.** An Agent call reads the cache or runs the local engine; it never takes the `auto` path, which falls back to an OpenAI upload when no local engine is ready (`services/studiod/src/transcribe.ts`, `choose`). Without a local engine and without a cached transcript the call fails with an unavailable error. Paid Agent ASR is deferred.
- Saved beats are already markers in the doc; the gap is detection, not storage.
- *Value:* dialogue cuts, caption fixes and beat-aligned edits based on evidence, not guesses. Authors stop paying to re-transcribe after a reload.
- *Depends on:* the transcript table (storage migration plus package classification).
- *Invariants:* 7, 8, 9 (two operations on an existing tool).

**1.3 Review of Agent edits (implemented; see "Phase 1.3 implementation" below).** Three parts, following the scene and manuscript proposal precedent (RFC 0044, RFC 0031):
- **Timeline proposals.** An Agent submits a whole candidate (doc or ops) against a `baseRevision` with the dedicated `timeline_propose` tool; proposals live in their own `timeline_proposals` table, not among snapshots. A proposal is stored as pending, accepted, rejected or superseded; stale is derived when its base is no longer the live revision. Resolve is `ui`-only. A proposal whose base is no longer current goes stale; the author can still compare it and accept it as an explicit overwrite, or ask the Agent to rebase. Whole-candidate acceptance comes first; per-change accept is deferred, because patch operations interdepend in ways scene items do not.
- **When review is required (gateway).** A timeline is the *author's cut* once any revision in its slot history was written by a user actor. Agent writes that would change it are refused with `timeline.review_required`, and the hint points to proposals. A timeline an Agent created and the author has not edited accepts direct writes (decision 6).
- **Undo an Agent edit.** Every Agent timeline write gets an author action, *Undo Agent edit*, on the session card and in slot history. It is an author write and one undo step. These edits do not join the author's Ctrl+Z stack: interleaving Agent and author entries in one stack makes Undo unpredictable and conflicts with the per-user stacks of RFC 0053.
- **Guide.** The timeline guide teaches inspect, propose and validate as the default verify loop.

Requirements for the 1.3 design:
1. **The guard covers every mutation that can change or detach the author's cut,** not only `timeline.set` and `timeline.patch`: `node.delete` (tombstones the node and its slots) and `node.setInputs` (rewrites the inputs the document derives) as well (`packages/canvas/core/src/apply.ts`, those two cases). It runs in both Agent branches of `canvas.apply` in the gateway, the scene branch and the plain transaction (`services/studiod/src/gateway.ts`, `'canvas.apply'`), after the idempotent replay lookup so a retried request still returns its first result.
2. **The dry run tells the truth.** Slot-aware `timeline.validate` reports review-required instead of `writable: true` for a slot the Agent may not write directly (`packages/protocol/src/timeline-patch.ts`, the validate result).
3. **Accept is one idempotent transaction:** revision check, the stored candidate, derived inputs, proposal status, events and exactly one user undo step. There is no separate status write that could mark a failed save as accepted. Today's snapshot restore is a draft replace followed by an ordinary save (`packages/timeline/ui/src/TimelineEditor.tsx`, `restoreSnapshot`); accept must instead flush or guard the open editor draft first (`packages/timeline/ui/src/draft.ts`) and follow the RFC 0053 §6 conflict contract. After the author confirms a stale proposal, the revision is checked again against what they saw.
4. **Proposal rows are isolated from ordinary snapshots.** Snapshot rename, delete, restore and the 50-per-timeline cap must not apply to them. Today any Agent may rename or delete any snapshot an Agent saved, including another session's (`services/studiod/src/timeline-snapshots.ts`, `assertWritable` checks actor class only). Proposals are stripped from project packages like text, scene and organize proposals, and the package checks that count and copy `timeline_snapshots` are updated (`packages/hosting/src/project-package.ts`: history stripping and the per-timeline limit check).
5. **Revert is defined per operation and slot.** It restores the revision before that operation's first write to the slot. Creation is a separate case, because revision one has no predecessor: undoing it removes the Agent-created timeline, or is unavailable once the author has edited it. Later revisions refuse the revert unless the author confirms an overwrite. When the needed history is missing, for example after a package import without history, the action shows an explicit unavailable state.

- *Value:* the author's cut never changes without the author's click, and an Agent can still work fast on its own drafts.
- *Depends on:* proposal storage and a cap separate from the 50 named versions. 1.1 provides the frames for review cards.
- *Invariants:* 1, 2, 5, 6.

**1.4 Interchange export: OTIO, then FCPXML (M, then S–M).**
- **Mapping.** A pure mapping turns `TimelineDoc` into tracks of clips at one rate (the explicit output fps, or the source's fractional rate under auto), with frame-rounded boundaries and a per-clip drift report.
  - Embedded audio becomes linked audio clips.
  - Main-track transitions become transitions; constant speed becomes a linear time warp; markers carry over.
  - Our transitions overlap clips and shorten the sequence, while OTIO transitions sit between clips and use handles, so the mapping must trim clips to keep every cut on its absolute frame. Timing drift here is the main correctness risk.
  - Text tracks go out as SRT sidecars plus title placeholders.
- **Writers.** OTIO JSON is written first. FCPXML reuses the same mapping and is cheap once it exists. Both are plain TypeScript writers with no new dependency.
- **Media references.** Source start timecode is read from the files at export time, so the document needs no timecode field.
- **Translation report.** It lists everything that did not carry over: color, crop and transform keys, ducking, loudness target, text styling.
- **Export with media.** An option copies the pinned versions under readable names with relative references, plus an optional draft reference render for conform checking.
- **Scope.** Phase 1 is UI-only, because handoff is an author action; Agent access waits until a skill needs it.
- **Verification.** Each format is checked against a reference render of the same revision: absolute cut frames, total duration, linked sound, and relink after the exported bundle is moved. Resolve with an OTIO fixture comes first. FCPXML ships only after an actual Final Cut Pro import passes the same checks. The Premiere path (recent OTIO support, otherwise FCP 7 XML) must be checked against current versions before claiming it (decision 8).
- *Value:* a professional opens the cut in their NLE with the original media and keeps editing.
- *Depends on:* nothing in the document.
- *Invariants:* 1 (read-only on a pinned revision), 3 (the report states what is lost), 7 (local file paths go only where the author saves them).

### Phase 2: professional cutting and evidence at scale

**2.1 Source/record editing and coordinated trims (M–L, implemented).**
- **Operations.** Source monitor marks with sequence I/O, insert and overwrite, lift and extract by range, roll, slip and slide, and persistent track targets.
- **Document.** No change: the results are representable today.
- **One implementation.** The edit logic should live in one pure module used by the editor and by `timeline.patch` validation, so the two never diverge.
- **Constraints.** Lift on the main track must not leave a hole, which the main track forbids, so lift is limited to lanes that allow gaps and the main track gets extract. A large range delete can exceed the 100 operations of one patch. That limits only Agents: the editor always saves the whole validated document.
- **Agents.** Agents keep composing these edits from existing patch operations in one atomic patch. A dedicated operation (`range.overwrite`) is added only if inspection-based evaluation shows Agents getting them wrong.
- **As built: edits.** `editTimeline` in `packages/protocol/src/timeline-edit-ops.ts` is the only implementation of place (insert or overwrite), lift, extract, roll, slip and slide. One table of test vectors runs against it and, for six edits, against the patch an Agent would compose. Layout, fade fitting and caption linkage are shared with `timeline.patch`. Shortening transitions stays in the editor, because a patch must never change a value it did not name.
- **As built: source monitor.** It opens from a media card and covers the preview behind Source and Timeline tabs. Marks are kept per asset version until the editor closes. Keys pressed in it act on the source, except W, D, undo and redo. When all four marks are set and disagree, the sequence range wins, the source Out is ignored and the editor says so; speed never changes to fit.
- **As built: commands.** W inserts, D overwrites, `;` lifts and `'` extracts. One picture track and one sound track are targeted per timeline, remembered in the browser. Lift clears the targeted overlay and audio tracks. Each command is one revision and one undo step.
- **As built: trims.** Roll (N), slip (Y) and slide (U) start every preview from the document at pointer down and write once on release. A revision that arrives during the drag cancels it with a notice. In a slip the picture follows the pointer: dragging right shows earlier source. Alt+Left/Right nudges by one frame.
- **As built: captions.** With linkage on, captions move or go with the material they start on. A roll or slip moves none, because nothing on screen changes its time; a slide moves only those of the sliding clip.
- **Limits.** Insert and extract on the main track do not move music or overlays, as with ripple delete. A cut inside a transition replaces it with a straight cut. The main track cannot have a gap, so a clip placed past its end joins the end. At speeds other than 1 the total length can differ by a few milliseconds. During a drag the lanes and captions show the result, and the picture follows on release. Library audio needs a canvas node before it can be opened as a source. Agents that compose a roll from two trims should patch with `linkCaptions: false`.
- *Invariants:* 1, 2, 4.

**2.2 Time-ranged source understanding (L).**
- **Detection.** Local shot detection, per-shot keyframes and black/blur/shake flags, as `media.analyze` operations with cached results.
- **Descriptions.** Agent-written shot descriptions are stored as time-ranged labels the author can see and edit.
- **Search.** A derived, rebuildable index over transcripts, shot labels and captions, alongside the existing history search.
- **As built: detection.** `media.analyze` gains `video.shots`. One local FFmpeg decode finds cuts (`scdet`) and measures black, blur and shake per shot; the whole source is analyzed once and cached per asset version in a local table. Cuts closer than 200 ms count as one. Results state the reference values the flags compare with: black for half of the shot, blur 12, shake 2% of the frame. A measure the local FFmpeg cannot make is `null` and named. Agents can ask for a keyframe per shot as a local image path; the UI never receives paths.
- **As built: labels.** `media.labelShots` adds, updates and deletes labels in one transaction. Once the author writes or edits a label, an Agent can no longer change, delete or overlap it (`media.label_author_owned`), also after a package import. Agents keep one lane of labels, so a repeated run cannot pile up copies. Labels travel in project packages without session ids, and the export notices scan their text. The analysis cache does not travel.
- **As built: search.** `media.search` finds transcripts, labels and captions of the current timelines. Its index is a separate rebuildable file (`media-index.db`) that is compared with the project by id and revision on every search. Results go through the same turn check and first-use notice as other evidence, and the notice now names shot labels and captions.
- **As built: editor.** The source monitor lists shots after *Detect shots*, with measured values and editable labels. The media bin search also covers speech, labels and captions, and a hit opens the source or the timeline at its time. Hosted projects show none of this.
- **Tool budget.** `media_analyze` grows by 597 characters to 2,140, `media_labelShots` adds 1,826 and `media_search` 747.
- **Limits.** Thresholds were set on generated clips and may need tuning on real footage. Shake sees the picture, not the camera, so a subject that fills the frame and sways can be flagged. Dissolves may not register as cuts. A cached analysis is not repeated when FFmpeg later gains a missing measure. Labels stay with their asset version. A label the author deleted leaves no trace, so an Agent may describe that range again. Undoing a deletion makes the label the author's.
- *Invariants:* 6, 7, 9.

**2.3 Measured QC on export (M, implemented).**
- **Report.** The export task attaches a measurement report: integrated and short-term loudness, true peak, black or frozen spans, text overflow past the safe width, accidental gaps on auxiliary lanes. It builds on the 1.1 audio analysis.
- **Thresholds.** Platform specs are thresholds in author skills or settings, not built-in verdicts.
- **Contract.** A finished `timeline.export` task carries an optional `qcReport`, so `media.get` returns it to the editor and to Agents alike. Times are on the exported file's clock. The report includes the reference values used and names whatever could not be measured.
- **Safety.** The media task measures the finished file with a separate budget of 30 to 120 s. A failure or timeout costs the report, never the export; only a cancel or shutdown stops the task. Reference renders of editable exports and hosted renders are not measured.
- **Limits.** Caption widths use the font's real libass scaling but not kerning or complex shaping. Each list holds the first 50 findings and the full count. After a page reload the editor offers a report again only once another export finishes; the stored one stays available through `media.get`.
- *Invariants:* 3, and the "mechanism, not taste" principle.

**2.4 Proxy identity and relink (L, implemented).**
- **Builds on the in-flight scrub work.** Its range-limited preview proxies become derived versions tied to their originals. The document keeps pinning the original; a proxy is never pinned.
- **Relink.** Batch relink replaces missing or offline sources by name, duration and timecode as one undo step. Relink of interchange imports (3.5) reuses it.
- **As built: what a source is recognized by.** An import keeps the file name, without any folder, and the start timecode in two nullable `asset_versions` columns. Versions from before that use their display name, and their timecode is read in the background while the file is still there.
- **As built: finding files.** `media.sourceStatus` compares files by presence and size. `media.relinkScan` looks through chosen files and folders and through versions already in the project. Identical bytes are an exact match under any name. Otherwise name, length and start timecode are compared, and a match is certain only when at least two agree, none contradicts and nothing else fits as well. Everything else waits for the author.
- **As built: relinking.** `media.restoreSource` puts identical bytes back, and no clip changes. For other files `relinkTimeline`, a pure function, points every clip at its new source in one document, so the whole batch is one `timeline.set`, one revision and one undo step. In and out points, positions, speed and fades stay. If one clip needs more than its new file has, nothing changes and every such clip is named.
- **As built: proxies.** The scrub proxies are shown as files derived from their original, with state and size (`media.proxyStatus`), and can be cleared (`media.proxyClear`). They have no asset version, so no clip can pin one. Exports, inspection and interchange read originals only.
- **As built: editor.** Offline clips are striped, and a notice opens the relink dialog, which says in words what agrees and what differs. Media cards mark a proxy that exists or is being made; the source monitor shows its size and clears it. Hosted projects show none of this.
- **Permissions and budget.** All five methods are the author's; Agents neither see nor call them, so the tool catalog does not grow.
- **Limits.** One scan looks at 5,000 entries, 8 folders deep, and reads 300 files that are not identical; it says when it stopped early. Links inside a folder are not followed. Files relinked from disk get canvas nodes, which stay after an undo. A file that disappears while the editor is open is noticed at the next check, when the editor opens or its sources change. Caption fonts are not relinked. A file of the right size with other content counts as online.
- *Invariants:* 1 (pins stay on originals), 2.

**2.5 Reference skills (S each, implemented).** Beat cut, shorten to N seconds, vertical reframe and silence tightening, written as editable author skills (RFC 0033) on Phase 1 primitives. They are shipped as examples, optional and outranked by the author's own skills. A small scripted evaluation on mock media checks that each skill's output validates and inspects as intended; runs with real Agents need maintainer approval.
- **Contract.** `skill.libraryList` returns seven examples as `references`. `skill.installReference` is UI-only and idempotent by `requestId`; it copies one into My skills as an ordinary, editable skill and never writes to a project. The list stays where it is: the row then says **In My skills** and opens that skill, and a notice leads to it until dismissed. The label means only that a skill of this name is there, since names are all the two have in common. From there RFC 0033 applies unchanged, so no sandbox rule changes.
- **Creator alignment (2026-12-28).** Three more examples work independently. `ground` checks intent against the material, `reframe` separates subject from treatment, and `sharpen` drafts for the chosen model ([RFC 0045](0045-model-doc-links.md)). Select a project copy with slash and send a nonempty message. Pacing follows the stated goal. Advice stays in chat. A choice alone authorizes neither persistence nor spend. The [hand-over](0062-hand-over.md) changes asking and waiting for its turn only.
- **Protect existing work.** Even a confirmed single-cell prompt suggestion stays in chat for existing script rows because a shot shares one prompt state. New Agent-owned shots can carry prompts. Pin confirmed anchors through style refs only. Check usage before updating a style. Every linked script goes stale, so confirm that impact or save a separate style. Changing an existing script's style also needs confirmation. Other briefs stay in chat unless the author requests a text node.
- **Rollback.** Upgrade or revert strict enum readers and the daemon together. Older clients reject unknown reference IDs. Installed library and project copies remain ordinary editable skills on disk.
- **Precedence.** Project copy, then the author's library skill, then the example. An Agent reads a library skill only when the author made it Global ([RFC 0033 step c](0033-author-skill-library.md)) or used it in the project. Names are compared after NFC normalization and lowercasing. A clash returns `skill.library_name_conflict` and leaves the author's skill as it was; deleting that skill offers the example again.
- **Checks.** Tests hold every tool name and JSON example in the skills to the live method schemas, and run each editing recipe on generated clips with no model or network. They show that the documented steps work, not how well a model follows them.

**2.6 Timecoded review comments (M, implemented).** RFC 0053 comment anchors gain a time or span on a timeline slot, and proposals can cite them. This is a collaboration schema change.
- **As built: anchors.** The `node` anchor takes `timeMs` or `range` in the slot's own milliseconds, never both, and only with a `slotId`. Older anchors are unchanged.
- **As built: local comments.** A local project keeps the author's own review comments in `space.db`. `timeline.comment.list` is open to the author and Agents; `create`, `edit`, `setResolved` and `delete` are the author's alone, enforced in the gateway. They are separate from RFC 0053's `comment.*`, which stays unavailable in a local project. A write makes no canvas revision and no undo step. The table stores no person or session.
- **As built: Agents.** Reading goes through the same turn check and first-use notice as transcripts, and the notice names timeline comments. `timeline.propose` takes up to 20 `commentThreadIds`, which must belong to the same timeline. Accepting a proposal resolves nothing. A cited comment that is deleted later never blocks the proposal.
- **As built: editor.** Open comments are speech bubbles on the ruler, with a bar for a span; cue markers keep their own shape. *Comments* in the header lists, adds, edits, resolves and deletes them. A new comment points at the playhead, or at the In/Out range when both marks are set, and keeps the time at which typing began. Review lists the comments a proposal cites and seeks to each.
- **As built: hosted projects.** The comments panel shows the time of a timed comment, and jumping opens the timeline there. The client does not create timed anchors yet, because anchors are strict: an older host refuses the new fields.
- **Packages.** Comments travel with their timeline, with or without history, and the export notices scan their text. Proposals and their citations stay behind.
- **Tool budget.** `timeline_comment_list` adds 672 characters and `timeline_propose` grows by 172 to 1,215.
- **Limits.** A timeline keeps 500 comments. There are no replies, since a local project has one author. A comment keeps its time when the cut changes and does not follow a clip; the panel says when the timeline has a newer revision, which any saved edit causes. Bubbles closer than 24 pixels share one with a count. Undoing a delete makes a new comment, so older citations still read as deleted. No comment can be added while a snapshot or proposal is on screen. Text that was not added is lost when the editor closes.
- *Invariants:* 6, 7, 9.

**2.7 Schema budget (S).** Measure whether `timeline_validate` can describe its `doc` and `ops` inputs by reference instead of repeating the full schemas, which would save a few thousand tokens. Ship only if tool-use accuracy holds.
- **Status: implemented in part (2026-12-23).** `timeline_snapshotCreate` describes `doc` by reference. `timeline_validate` keeps its inline patch-op schema, because accuracy dropped without it.
- **Comparison with real Agents.** 54 Codex turns: nine scenarios, three runs each, against the full schemas and against a version in which `timeline_validate`, `timeline_propose`, `timeline_inspect` and `timeline_snapshotCreate` all used references. With references, the first `timeline_validate` call was free of shape errors in 16 of 26 runs (61.5%) instead of 17 of 24 (70.8%), and all deterministic checks passed in 22 of 27 runs (81.5%) instead of 24 of 27 (88.9%). Mean shape errors per run were slightly lower, 0.96 instead of 1.11. In TV1 the first call missed the required `output.fps` in all three runs, and in T3 it misplaced `clipId` in two of three; neither happened with the full schemas. In TV3 two of three runs sent a whole `doc` instead of ops. `timeline_snapshotCreate` had no shape errors and passed all three runs on both sides.
- **Schemas.** Characters of `tools/list` as `vis mcp` serves it, summed over 74 tools: 149,271 before, 141,822 after, 7,449 less (about 1,860 tokens). `timeline_snapshotCreate` goes from 8,749 to 1,230. `timeline_validate` stays at 17,109, unchanged: nearly all of it is the ops, and its `doc` was already an open object (spelling it out would add 7,613). `timeline_propose` (1,215 to 1,250) and `timeline_inspect` (1,891 to 1,926) now name `canvas_apply` for `doc`; they used to name `timeline_validate`, which does not describe it. `timeline_propose` still names `timeline_validate` for `ops`. Parsing and diagnostics are unchanged.
- **Limits of the evidence.** Three runs per scenario on one Agent show clear regressions, not equivalence. DeepSeek could not be measured. The shipped combination was not run as a whole: `timeline_validate` matches the full-schema side and `timeline_snapshotCreate` the reference side.
- **Measuring.** `apps/web/agent-eval` scores a refused author cut on its pending proposal, without accepting it, and separates calls that break the schema from calls that break an editing rule. Scenarios TV1–TV5 cover patch ops, a check without a write, linked captions, text tracks and a snapshot of a supplied document.
- **Follow-up (2026-12-31).** [RFC 0066](0066-progressive-mcp.md) prototypes a progressive listing that leaves specialist schemas, the timeline ones included, out of `tools/list` and sends them with the guide or on request. The evidence above is why it has to be compared with real Agents before it is kept.

### Phase 3: structure and "good enough" finishing (gated)

These items start only when the owner names a reference project that needs them (decision 2).

- **3.1 Longer programs and more lanes (M–L).** Raise `maxDurationMs`, audio and overlay lanes and per-lane clip caps after measuring render and preview cost. RFC 0024 planned this as limit changes, not shape changes, but older builds and packages then reject newer documents, so a document version or compatibility rule is needed. Main-track holes are a shape change and are not planned.
- **3.2 Nested sequences (L).** A clip source that is another timeline node pinned to a revision, with cycle detection, a cached pre-render, and OTIO `Stack` mapping.
- **3.3 Audio automation and monitoring (L).** Volume keys (reusing `Animated`), live and per-track meters (including the per-track mode deferred from 1.1), and live ducking audition matching export.
- **3.4 Light finishing (M).** `.cube` LUT import and basic scopes (waveform, histogram). Masks, keying and tracking stay out.
- **3.5 Interchange import (L).** Bring a conformed OTIO or FCPXML cut back as a new timeline, with relink (2.4) and an import report.
- **3.6 Hosted parity.** Snapshots, fonts and export controls on the hosted editor, after the local work (decision 3).

## Phase 1 scope

The coordinator proposed five candidates. Verdicts against the inventories:

| Candidate | Verdict |
|---|---|
| Composite inspection | **Keep, trimmed.** It is the highest-impact Agent gap, needs no model change, and provides the frames 1.3 shows the author. Per-track meters move to 3.3. |
| Agent access to transcripts and beats | **Keep, reshaped.** Transcripts are not persisted today, so the first step is a local-only storage table, not an access path. Agent calls are forced local, and paid Agent ASR is deferred. Beat data already reaches Agents as markers; what is missing is detection. |
| Review of Agent edits (candidate plus accept/discard, author Undo) | **Keep, reshaped and resized to L.** Proposals reuse the snapshot create path but are isolated from ordinary snapshots. "Review required" is decided in the gateway across every mutation that can change or detach the cut. Accept is one transaction. "Undo" is an explicit guarded revert, not entries in the author's Ctrl+Z stack. It needs its own design RFC first, so it starts after 1.1 and 1.2 rather than with them. |
| Three-point editing with overwrite/insert and coordinated trims | **Move to Phase 2 (2.1).** Nothing in Phase 1 depends on it. It is in-app editing ergonomics, which the framing says not to lead with. Once handoff exists, fine trimming can happen in the NLE. Phase 1 already spans protocol, storage, studiod and UI. It touches only the timeline UI model and the patch validator, so it can run in parallel if a worker is free. Decision 7 keeps it in Phase 2, because the milestone is a rough cut handed to finishing. |
| OTIO (and FCPXML if cheap) | **Keep OTIO; FCPXML right after,** on the same mapping. |

**Does a model change have to come first?** No. Every Phase 1 item reads or writes existing `TimelineDoc` fields. The caps (30 minutes, one main, two overlays, four audio lanes) block long-form work, not the default first milestone of an offline cut of a short or medium piece. Raising them before a reference project exists would be speculative (Phase 3.1).

**Phase 1 is done when:**
- An Agent can inspect frames, a contact sheet and a mix overview of a candidate doc without creating nodes.
- An Agent can read a cached transcript and detect beats locally, and no Agent call can reach a paid transcription service.
- An Agent revision of an author-edited timeline can only arrive as a proposal, through any write path; the author accepts it in one undo step or undoes any direct Agent edit.
- A cut exports to OTIO and opens in Resolve with the original media and a translation report. Cut frames, total duration and linked sound match a reference render, and relink still works after the bundle is moved. FCPXML passes the same checks in an actual Final Cut Pro import before it ships.
- `pnpm check` passes, unit and e2e tests (fake Codex, no paid calls) cover propose, accept and stale and the guarded write paths, and the writers are tested against fixtures that were verified by hand in the target NLE.

## Decisions (2026-12-19)

Decisions 1, 5, 6, 10 and 11 are the owner's (maintainer) product decisions. The others are coordinator engineering decisions that adopt the recommended defaults.

1. **First milestone (owner):** a rough cut handed to finishing; finished short-form videos are delivered directly from visCreative.
2. **Scale (coordinator):** plan against today's caps (30 minutes, existing lanes); Phase 3.1 needs a named reference project.
3. **Hosted parity (coordinator):** local first; the hosted surface keeps reads and whole exports.
4. **First audience for Agent features (coordinator):** local editing sessions; the hosted MCP surface gets no editing in this roadmap.
5. **What may leave the machine (owner):** transcript text, beat data and inspection frames may go to the current session's remote Agent model, as asset frames do today, with a notice to the author on first use. Media analysis itself stays local; a cloud engine runs only with explicit per-project consent, under quotas.
6. **Review (owner):** Agent edits to a timeline the author has edited go through proposals; a timeline an Agent created and the author has not touched accepts direct writes.
7. **Three-point editing (coordinator):** Phase 2, first item. It is not pulled forward, because the milestone is a rough cut handed to finishing.
8. **Handoff NLE (coordinator):** DaVinci Resolve first (OTIO), then Final Cut Pro (FCPXML); Premiere is claimed only after testing a current version.
9. **Transcripts in project packages (coordinator):** no; they stay local derived data, because they hold speech content and can be rebuilt.
10. **First-use notice (owner):** non-blocking, shown once per session.
11. **Transcripts made with any engine (owner):** an Agent may read a cached transcript whatever engine the author used to make it; the result reports which engine that was.

## Phase 1 design: 1.1 and 1.2

The design note required for items 1.1 and 1.2. It changes no `TimelineDoc` field and adds one local table.

### Agent surface

**`timeline.inspect` → `timeline_inspect`** (new; callers `agent`; 1.3 widens it to `ui` together with a scoped image handle for review cards). One top-level object, with combinations checked at parse time:

- **Source, exactly one:** `nodeId` + `slotId` with an optional `revision` (default current; earlier revisions of that slot are readable), `snapshotId`, or `doc` (an unsaved candidate). The advertised schema describes `doc` by reference to `canvas_apply` `timeline.set` (2.7) instead of repeating the full document schema; it is still parsed in full.
- **`mode: 'frames'`:** `atMs`, 1–16 integer instants in `[0, duration)`, duplicates allowed.
- **`mode: 'sheet'`:** optional `range` (default whole timeline) and `count` 2–24 (default 12).
- **`mode: 'audio'`:** optional `range`, and optional `silence: { thresholdDb, minSilenceMs }` with the same defaults as `audio.silence`.
- **`waitMs`:** 0–25000, default 20000 (§ Bounded waits).

All results carry `status` and the resolved source (slot and revision, snapshot, or candidate). Ready results also carry a document hash and the duration.

- **Frames:** `fps`, `width`, `height`, and per requested instant `{ atMs, frameIndex, frameStartMs, path }` in the caller's order. The frame at T is `floor(T × fps / 1000)` on the export clock. If the program ends before that frame, it is the last emitted frame, with its real index. Frames fit within 960 × 960.
- **Sheet:** one image of N tiles at the midpoints of N equal segments of the range. Repeated frames are drawn again, not padded. Each tile fits within 320 × 320 pixels including a 24-pixel strip below the picture, so the label never obscures captions. The strip shows the sequence time `HH:MM:SS.mmm` of its frame (never clip or source time). The result lists tile instants and frame indices.
- **Audio:** measured at the export mix output (after ducking, loudness normalization and the limiter, before encoding):
  - **Loudness:** integrated loudness, loudness range, true peak.
  - **Samples:** sample peak and `fullScaleSamples`.
  - **Windows:** at most 240, each with peak and maximum short-term loudness.
  - **Silent spans.**
  - Values that cannot be measured are `null`, and measures the local FFmpeg lacks are listed as unavailable.
- Picture modes on a document without picture fail with `timeline.no_picture`. A candidate that fails validation fails with `timeline.inspect_invalid`, which points to `timeline_validate` for the issues.

**`media.analyze` → `media_analyze`** (callers unchanged) gains two operations next to `audio.silence`, whose parameters and untagged result stay as they are:

- **`audio.beats`:** `params: { range?, cursor? }`. Returns the resolved `assetVersionId`, `durationMs`, optional `bpm` and `confidence`, and `beatsMs` in source milliseconds within the range, at most 2,000 per page with `nextCursor`.
- **`speech.transcript`:** `params: { range?, language?, cursor? }`. Returns the resolved `assetVersionId`; `provenance: { engine, language, cached }`; `coverage`; `truncated`; and segments in the existing transcript shape (words are present only where the engine produced them, never fabricated).
  - **Paging:** a page holds the segments that overlap the range, so a segment that starts before a trimmed clip but plays inside it is included. Order is stored order. A page holds at most 300 segments, 3,000 words and 48,000 characters.
  - **Cursor:** opaque, and it pins the stored transcript. If that transcript was replaced, the next page fails with `media.cursor_stale`.

Times are source milliseconds; the guide gives the clip-to-sequence mapping. `media.transcribe`, `media.transcribeEngines` and `media.preview` stay `ui`-only. Schema budgets: `timeline_inspect` at most 3,000 JSON characters, `media_analyze` at most 2,400 (960 today).

**How images reach the model.** Like `asset_frames`: the result holds local paths to cached image files, and the Agent opens them with its own image tool. Images it views appear in the session (RFC 0051). There is no inline image data and no new outbound path.

### Render reuse and export authority

Inspection compiles the same filter graph as export, from the same resolved sources and fonts (invariant 3).

- **Picture mode:** a plan mode that never takes the stream-copy shortcut. It omits the export window cut, audio and the encoder-specific filter, and burns captions on the **full timeline clock**. Inspection renders the timeline frame-accurately. Fast exports (stream copy) use whole clips when their out points are within 50 ms of the source end. These differences can accumulate across cuts.
- **Frame selection:** one ordered FFmpeg pass per request. The sink restores a `1/fps` time base before indexing frames, because the composite runs on FFmpeg's microsecond time base. If the render ends before the requested frame, the cache records the last emitted index separately. Later requests reuse the JPEG at that index after checking that it still exists.
- **Sheets:** composed from cached frames in a second, small pass.
- **Mix overview:** a dedicated runner reads the export mix as raw PCM, alongside an `ebur128` meter branch (which ends in a null sink). The meter writes metadata to stderr. Stdout carries only 48 kHz stereo float PCM. The runner derives progress from the number of sample frames received and never writes an audio file.

### Bounded waits, cancellation and delivery

- **Routing.** The gateway creates one evidence router per open project host. It uses that host’s database, previews and shared jobs, and the daemon’s single transcription queue.
- **Content keys, no job ids.** Every read is keyed by its content: the document hash, the content hashes of pinned media and fonts, and the normalized request. A repeated identical call joins the work in progress or reads its cached result, even when the client generated a new request id. There is no job table, poll method or request id on these reads.
- **What runs at call time:** only synchronous reads (turn check, document, pinned version identities).
- **What runs inside the shared job:** file resolution, validation, source probes and rendering. An inspection has a 30-minute deadline including queue time. Each project runs one render at a time. Each runner applies its own timeout after acquiring the slot.
- **Bounded wait.** A call waits at most `waitMs`, capped at 25 s to stay under the local MCP client's 35 s request deadline, then returns `pending` with the resolved source and a retry delay. The Agent repeats the same call with a positive `waitMs`.
- **Cancellation.** Stop, recall and session close remove that session's interest. A job is aborted only when no session still waits on it, and the abort reaches FFmpeg.
- **Delivery.** Before a result or the first-use notice is delivered, the gateway checks again that the caller's turn is still the live turn that made the call. Jobs are drained before a project's database closes.

### Cache

Derived files live under the project's data directory (`cache/inspect`), not in the project folder.

- **Keys:** one entry per frame, per sheet and per mix overview, each keyed by content. Every caller's response is assembled from its own request.
- **Publishing:** entries are published atomically. An entry with missing or unreadable metadata, or with metadata whose image is missing, is treated as broken and replaced.
- **Eviction:** by size (512 MiB) and age (7 days), least recently used first, never below one hour of age. When nothing older can be evicted, the entry is refused (`media.inspect_cache_full`).
- **Housekeeping:** the first inspection on each project host checks the FFmpeg version before cache access. A version change clears the cache. Deleting a project removes it.
- **No side effects:** inspection creates no canvas node, asset, revision, undo entry or media task.

### Transcripts

- **Local table.** A table in the project database holds derived transcripts, keyed by asset version, source range, engine and language hint, with the detected language and a truncation flag. It emits no events and is classified local-only for project packages (decision 9).
- **Shared cache.** The editor stores every successful transcription there, and its default-engine requests check the table before choosing an engine. An author therefore does not pay to transcribe the same range again after a reload. An explicitly chosen engine always runs. “Transcribe again” bypasses saved text. The UI sends `refresh: true` for an Auto repeat. It uses the same engine selection as a cache miss, preferring local Whisper and falling back to the configured OpenAI service when local recognition is unavailable.
- **Forced local for Agents.** A cache miss from an Agent runs only the local engine. That path never takes the `auto` choice, never queries engine availability and never resolves a provider. Without a local engine it fails with `media.asr_local_missing` or `media.asr_model_missing`.
- **Agent miss limits.** Recognition of more than ten minutes per miss is refused (`media.transcript_range_too_long`), because the transcription queue is shared with the editor. A whole-source request on media of unknown duration needs an explicit range (`media.duration_unknown`).
- **Queue.** All recognition shares one queue, and each queued read-through request checks the cache again before it runs.
- **Where text lives.** Transcripts stay on this machine and out of project packages. Text an Agent receives is also kept in the local session history, like every tool result. Both are stripped from packages.

### First-use notice

The first time a session's Agent receives a ready inspection result, beat data or transcript text, studiod adds a notice to that session's transcript. It explains that new analysis requested by the Agent runs locally, that saved transcripts may come from earlier cloud recognition, and that images, transcript text, beats and audio measurements the Agent reads go to its model provider. It does not block (decision 10). It is persisted, so an author who was not watching sees it later, and it needs no new storage. It is per session, because sessions in one project can run Agents with different providers.

### Invariants

- **1, 2, 5:** read-only. Candidates are validated, never saved. The author's open draft is never read. No undo entries.
- **3:** same compiler, sources and fonts; full-clock captions.
- **4:** transforms are inherited from the unchanged composite.
- **6:** callers enforced in the gateway; the turn is checked at entry and before delivery; forced-local transcription is enforced in code.
- **7:** analysis is local; images leave only through the Agent's own image tool; transcripts stay local; notice per session.
- **8:** no Agent path to a paid engine; content-keyed deduplication.
- **9:** one tool with three modes and two operations, with stated schema budgets.

### Recorded deviations from the roadmap text

- **Full-scale samples instead of a clipping count.** The mix ends in a limiter at full scale, so a clipping count measured at the mix output could never fire. The overview reports `fullScaleSamples` (samples held at the limiter ceiling, a measure of how hard it works) and true peak (above 0 dBTP the encoded file may clip). Upstream overload before the limiter belongs to the per-track monitoring of 3.3.
- **Content keys instead of request or job ids.** Invariant 8's idempotency is met by content-keyed jobs and caches, which also deduplicate retries that carry a new request id.

## Phase 1.3 implementation

- **Guard.** A timeline is the author's cut once any kept revision of its slot was written by a user operation (`author_edited`). It is also treated as the author's cut when its revision history has a gap (`history_missing`), so the check fails closed. Agent batches that would change or detach it (`timeline.set`, `timeline.patch`, `node.delete`, `node.setInputs`) are refused atomically with `timeline.review_required` in both Agent branches of `canvas.apply`. Slot-aware `timeline.validate` reports `reviewRequired` instead of `writable: true`.
- **Proposals.** Agents submit a whole candidate with `timeline_propose` (doc or ops, `baseRevision`). Proposals live in their own table, not among snapshots. A newer proposal from the same session supersedes its pending one, each timeline holds at most 20 pending proposals, and resolved rows are pruned to the latest 20. The UI reads proposals with `timeline.proposal.list` and `timeline.proposal.get` (the candidate for the A/B compare) and resolves them with `timeline.proposal.resolve`. Accept checks `expectedRevision`, requires `overwrite: true` for a stale proposal, checks the live revision again and writes the candidate as one user operation, so a single Ctrl+Z on the canvas undoes it.
- **Undo Agent edit.** `timeline.agentEdits` lists each Agent operation per timeline with its revert state: available, overwrite (with the number of later revisions) or unavailable (`author_edited`, `history_missing`, `changed_since`, `already_reverted`). `timeline.revertAgentEdit` restores the revision before the operation, or removes an Agent-created timeline the author never edited. It refuses later revisions unless the author confirms an overwrite. It is one author undo step.
- **Closing an edit card.** The × on an Agent edit's session card hides that card and leaves the edit and its undo alone; the editor's Review panel still lists it. `timeline.hideAgentEdit` (UI only) stores the choice per project in `app.db` settings, because browser storage is lost when the local web port changes at the next start. `timeline.agentEdits` marks the edit `hidden`. A later Agent edit of the same timeline shows a new card, and an older one never comes forward. Pending proposals have no ×: they wait for Review or Reject.
- **Review UI.** The session card shows pending proposals and the newest Agent edit per timeline, with before and after contact sheets from `timeline.reviewImages`. The images are opaque handles served under `/local-images`, never file paths. A stale proposal adds the current sheet. The editor's Review panel lists proposals and edits, compares the candidate read-only as B against the current timeline A, and asks before replacing a newer cut. Accept and Undo Agent edit first guard an unsaved or conflicting draft (save first, discard, cancel). Every refusal is shown with a next step instead of failing silently: a revision conflict asks again, and a resolved proposal, a changed node or missing history is reported.
- **Deviations.** Proposals got their own Agent tool and table instead of reusing the snapshot create path, which keeps them out of snapshot rename, delete, restore and the 50-version cap (requirement 4). "Ask Agent to rebase" is not built; the author asks in the composer.

## Phase 1.4 implementation

Slices 1.4A (OTIO) and 1.4B (FCPXML) are implemented. FCPXML is written from the same mapping; the backend exports it, but the dialog keeps it hidden until an actual Final Cut Pro import passes the verification above (`INTERCHANGE_SIGNED_OFF.fcpxml` stays false; the local key `vis.interchange.unverified = '1'` reveals it with an unverified badge).

- **Method.** `timeline.exportInterchange` is UI-only and runs as a media task (`MediaTaskOperation` adds it beside the `media.process` operations, which stay unchanged, as do the Agent schemas). It takes a pinned revision, a format, an existing target folder, `copyMedia` (default on), `referenceRender` (default off) and the interface locale for the Markdown report. An Agent cannot start one, and `media.get` answers an Agent with the same `not_found` an unknown task ID gets, before any wait. `media.cancel` stops it. The finished view carries `interchange`: the bundle folder, its files and a summary of the report.
- **Frame mapping.** The render's frame math moved into a shared frame grid (`frameAt` rounds, overlays start at `ceil`, the program length is `ceil`), so the mapping replays the renderer's own fold. Each main-track cut sits on the frame where the render's crossfade is centred, and a source that runs short of its handle is held on its last frame and reported (`handle_tail_clone`). Under auto output the sequence takes the first main source's exact fractional rate; an audio-only timeline falls back to the output fps or 30. Tests compare the mapping with the render plan at nine rates, including 24000/1001, 30000/1001 and 60000/1001.
- **Timecode.** The source start comes from the video stream's timecode, then a `tmcd` track, then the container, and a conflict between them is reported. Drop-frame applies only at 30000/1001 and 60000/1001. A correction to the 1.4 design notes: `00:01:00;02` at 29.97 is frame 1800, not 1798.
- **Bundle.** `<timeline> r<revision>/` holds `<timeline>.otio`, `translation-report.json` and `.md`, one SRT per non-empty text track under `subtitles/`, media copies under `media/` with relative `target_url`s (or absolute `file://` URLs without copies), and `reference-render.mp4` or `.m4a` when asked for. Names are made safe for Windows and kept unique case-insensitively, and media names, then the timeline name, are shortened until every path fits the Windows 259-character budget, else the export is refused with `interchange.path_too_long` before any file exists. The target is resolved to its real path and refused when it lies inside the app data or project folder.
- **Atomic finalize.** Everything is written in a hidden staging folder directly inside the target. Finalize claims the bundle folder with a plain `mkdir` (` (2)` … ` (99)` on `EEXIST`, never a rename over an existing folder), writes `.vis-incomplete` holding the task ID into it, records the folder on the task, moves the staged entries in and removes the marker as the commit. A failure, a cancel or a restart removes the task's own staging folder and any candidate folder whose marker names this task, so a crash between the claim and recording it leaves nothing behind; nothing else is touched. Only a crash in the instant between `mkdir` and the marker write can leave an empty folder, which recovery keeps because it cannot be told apart from one the author made. A cancel that lands after the commit leaves the complete bundle.
- **FCPXML (1.4B).** A pure TypeScript writer emits FCPXML 1.11 from the shared IR through a typed element tree, so the document is well-formed by construction: one `<format>` for the sequence and one per media rate and size, assets with their `media-rep`, Cross Dissolve and Audio Crossfade effects, and a primary storyline of `asset-clip`, `gap` and `transition` elements. Every transition next to a clip with sound carries both `filter-video` and `filter-audio`, and the curve difference is reported as `audio_crossfade_curve`. A retimed clip gets a two-point `timeMap` anchored at its document start; items connected to it are placed at the map's value for their record frame. Markers, clamped to the last frame, sit on the spine item that holds them. Text-only and audio-only timelines get a single spine `<gap>`. FCPXML needs Copy media (`interchange.copy_required` otherwise), because it references the copies by absolute RFC 3986 `file://` URL; the document is therefore written last, inside the claimed folder while `.vis-incomplete` is still there, so a failed write or a cancel removes the whole folder. Real FCP import, `xmllint --dtdvalid`, the crossfade and *Relink Files* after a move remain the sign-off on a Mac.
- **Editor.** “Export project (OTIO)…” sits in the Export split button's options, below the render choices, and opens one dialog: the folder (system picker, or typed or pasted where no picker opens), one checkbox for the reference render, then progress with Cancel export and Close (Close has the focus), then the bundle path with Copy path and Open folder, the non-zero report counts and up to eight grouped items labelled as in `translation-report.md` (`InterchangeOutput.issues`). Open folder is `fs.reveal` with the task ID: studiod opens only the folder a succeeded editable export of that project recorded, never a path from the client. An export left running after the dialog closes shows its progress in the header and ends with a toast that opens the folder or the result. When saving the draft fails, the dialog closes so the editor's message is in view. With a second format on offer the names drop “(OTIO)”. Hosted projects do not offer it.
- **Agents.** `media.get` answers an Agent asking for an editable export task with the unknown-task error after one read that never waits, so neither the answer nor its timing shows the task exists.

## Not in this RFC

Detailed designs of each item, multicam, effects stacks and audio routing, VFR frame maps, masks, tracking and keying, editing from the hosted surface, and scrub performance (owned by the separate effort referenced above).
