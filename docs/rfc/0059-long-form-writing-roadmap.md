# RFC 0059: Long-form writing roadmap (works, chapters and adaptation)

Status: accepted (maintainer, 2026-12-19), with the decisions at the end. Proposed and revised the same day after an independent review. Roadmap with the key model decisions only: every phase gets its own design note or RFC amendment with exact contract shapes before implementation. Builds on [RFC 0002](0002-sqlite-storage.md) (one `space.db` per project, global `app.db`), [RFC 0009](0009-work-items-and-board.md) (sessions and work items), [RFC 0023](0023-script-nodes.md) (script nodes and shot rows), [RFC 0027](0027-asset-library.md) (series library and pinned copies), [RFC 0031](0031-manuscript.md) (manuscript editor, text proposals, shot sources, `writing.split`), [RFC 0053](0053-collaboration-contract.md) (actors and conflicts), [RFC 0054](0054-project-packages.md) (portable projects) and [RFC 0057](0057-project-memory-and-working-habits.md) (project and series memory).

Evidence comes from a static source inventory of `main` as of the 2026-12-18 tiered image preview update (reviewed 2026-12-19): the editor, the data model, the agent path from text to storyboard, RFC and privacy constraints, a public market scan and the top five gaps. It is summarized in [Current state](#current-state); the inventory itself is not checked in. File references are relative to the repository root.

## Problem

visCreative already edits book-length Markdown well: a CodeMirror 6 page with live preview, a windowed outline, word counts, autosave with full revision history, per-edit Agent proposals with inline review, DOCX/TXT/Markdown import, and a chapter-level **Break into shots** that writes storyboard rows whose `source` quotes link back to the prose.

What it lacks is a **unit of work**. A manuscript is the current string of one slot on one project's canvas. A chapter is a heading range computed from that string, so it has no identity, status or history of its own, and moving text changes the outline. An episode made by `writing.split` is an unsynchronized copy in another project. The consequences compound for a serialized novel:

- Every save of a 200,000-character manuscript stores the whole body (RFC 0031 measured 11.1 MiB of bodies for 20 revisions), and a conflict forces a whole-draft choice.
- Chapters cannot be listed, reordered, marked as drafted or published, or given a length target.
- A book cannot exist without a production project, and a chapter cannot be adapted in more than one project without copying it by hand.
- When the prose changes after adaptation, shots whose quote no longer matches only show "changed source". There is no record of which text revision a storyboard was made from.

Delivery stops at a raw per-node `.txt` download, and there is no find and replace in the manuscript.

## Owner decisions this RFC builds on

- A standalone long-form writing product for novels and articles, benchmarked against professional writing tools, with Agents able to break a work down directly into storyboards.
- **Standalone** means a work exists on its own, outside any single project, and can be adapted in several projects: different chapters or episodes in different projects, and the same chapter more than once.
- The first success target is a **serialized novel published chapter by chapter**. Writing, revising and publishing individual chapters well comes before whole-book assembly.
- Export at launch: Markdown, DOCX and a printable PDF. EPUB later.

## Goals

- A **work** with ordered **chapters** that keep a stable identity, title, status and history of their own through renames, reordering and rewrites.
- Serial writing table stakes: chapter list and reorder, per-chapter status and publish marker, word counts and targets, find and replace, version history, reliable Chinese input and long-session performance.
- AI co-writing on a selection or chapter in the author's voice, reviewed edit by edit through the existing proposal flow.
- Any chapter can be adapted into storyboard rows in any project, at a **pinned revision**, with every shot traceable to its source passage, and with visible but never automatic consequences when the prose changes later.
- Markdown, DOCX and printable PDF export of a chapter, a range of chapters or the whole work, all at launch.
- A small Agent API: a few primitives, with workflows such as "adapt chapter 12" or "check continuity" composed by the UI or by author skills.

## Non-goals

- Publishing to external serial platforms (accounts, scheduling, reader data). Export and copy only ([decision D7](#decisions-2026-12-19)).
- Scenes as a separate entity in the first phases, corkboards, or a binder of research material.
- Automatic propagation of prose changes into shots, prompts, generated media or timelines.
- Real-time co-editing of one chapter by several people, cloud sync of works, and EPUB. Each is a later decision.
- Built-in judgment of prose quality, voice or pacing. Continuity checks report findings against what the author wrote down; they never score the writing.

## Product principle check

*Mechanism belongs to the product, proposals to the Agent, decisions to the author* (`AGENTS.md`).

- **Mechanism, not taste.** The product stores chapters, orders them, counts words, pins revisions, flags staleness and exports formats. Chapter status names a stage of work, not a quality, and export options (fonts, indentation, chapter headings) are the author's settings with neutral defaults.
- **Proposals to the Agent.** Agents edit chapters only through `text.propose`, and only the author creates, reorders, deletes or marks chapters as published. Text an Agent drafts for a new chapter arrives as a working document that the author can turn into a chapter.
- **Decisions to the author.** Refreshing a pinned source copy, rebinding shots, accepting edits and attaching a work to a project are UI-only, enforced in the gateway by caller and by the work–project relationship, never by prompt wording.
- **Default paths stay optional.** A manuscript text node on a canvas keeps working exactly as today. A work is never required to adapt text, and adapting a chapter is never required to write one.
- **No taste inferred.** Voice is carried by what the author wrote and by memory and skills the author keeps; nothing learns a voice profile in the background.

## Current state

From the inventory. Done = implemented for the stated scope, Partial = a reachable subset, Absent = no implemented surface.

| Capability | Status | Boundary today |
|---|---|---|
| Manuscript editor (CodeMirror 6, live Markdown, wrapping, undo) | Partial | Modal page tied to one project and node; no toolbar, list continuation or formatting shortcuts |
| Find and replace | Absent | Default and history keymaps only; browser find cannot see virtualized text |
| Outline and word counts | Done | Heading ranges computed from the body; Han characters counted individually; no targets or daily progress |
| Chapter identity, status, reorder | Absent | No chapter ID, metadata or drag reorder; moving text changes the outline |
| Autosave and history | Done | Full-body `slot_revisions` per save (idle 5 s, max 30 s); restore as a new revision; no side-by-side diff |
| AI on a selection, in the author's voice | Done / Partial | Rewrite, Continue, Expand, Ask; needs an open session; voice relies on the writing guide |
| Per-edit review | Done | `text.propose` with 1–100 literal edits; author accepts or rejects each; stale anchors refused |
| Gateway authority over prose | Done | User-last-written text is proposal-only for Agents; deletion needs `text.requestDelete` approval |
| Chinese IME | Partial | Relies on CodeMirror composition; manuscript Escape and card shortcuts lack a composition guard; no IME acceptance case |
| Long text | Done | 200,000 Han characters: editor open 72.8 ms, typing p95 4.1 ms (RFC 0031, one machine); cost grows with revisions and shots |
| Splitting into episodes | Partial | `writing.split` copies heading ranges into new series projects, idempotent and resumable; copies never sync |
| Chapter to storyboard | Done | **Break into shots** sends chapter text to the open session; Agents write script rows with `source: {nodeId, quote}` |
| Passage ↔ shot navigation | Done / Partial | Unique literal quotes link both ways; changed or duplicated quotes show "changed source"; no source revision |
| Propagating rewrites | Absent | Prose changes never touch shots, prompts or media (correct), but nothing records what changed |
| Characters, places, world rules | Done | Settings (`entities`) and project memory (`memory_*`, quote anchors) per project; series copies via `series/<id>/library.db` |
| Import | Done | TXT (UTF-8, GB18030 fallback), Markdown, DOCX paragraphs and headings |
| Export | Partial | Canvas download writes each body as UTF-8 `.txt`; no `.md`, DOCX, PDF or EPUB |

## Where this RFC departs from the brief

1. **"Outside projects" does not need a new kind of store.** A work is stored as its **own space**, an independent `space.db` marked as a work in `app.db`, rather than as a new library database or rows in `app.db`. Chapters, per-chapter history, proposals, gateway writer rules, events with `seq`, sessions and memory already exist per space, and a parallel store would have to rebuild every one. The user never sees it as a project: works have their own shelf and no canvas. See [A work is its own space](#a-work-is-its-own-space).
2. **The model lands before any chapter UX.** A chapter list, reorder, status or publish marker built on computed heading ranges would have to be thrown away, so no binder work starts before the work and chapter model exists.
3. **Editor hardening does not wait for the model.** Find and replace, formatting shortcuts, composition guards and an IME acceptance case live in the editor that chapters will reuse. They form Phase 0 and can start now in parallel.
4. **Scenes are deferred.** Serial chapters are the unit the owner wants to write, revise and publish. Headings inside a chapter still drive the existing in-chapter outline. Scene entities wait for evidence that writers need to reorder below chapter level.
5. **Projects hold pinned copies, not live references.** This follows the rule RFC 0027 set for series settings and RFC 0057 for series memory: every project stays self-contained and `space.db` remains its source of truth.
6. **Adaptation does not reuse `writing.split` literally.** Its durable plan stores the whole manuscript body in `app.db` idempotency rows (`services/studiod/src/writing-split.ts:13-33`). Works keep the cross-database pattern (snapshot, per-target receipts, resumable retries) but keep prose in spaces: `app.db` only holds the adaptation index.
7. **Writing sessions keep their execution slot.** Every session creates a work item and takes a global slot (default six; `session-service.ts:667-674`, `work-slots.ts:14-30`). Exempting writing sessions would bypass a global cost and concurrency limit, so the work page gets wait and release controls instead.
8. **Printable PDF is rendered by studiod, not through a new desktop bridge.** studiod already drives a system Chrome through `playwright-core` for the render provider (`packages/generation/src/providers/render/index.ts:96,156`), and `page.pdf()` gives the same output on web and desktop with page-number footers and headless e2e. The desktop preload keeps exposing only the folder picker (`apps/desktop/src/preload.ts:3-6`). See [Phase 1 scope](#phase-1-scope).

## Core model

### A work is its own space

- `app.db` `spaces` gains `kind: 'project' | 'work'` (default `'project'`). A work has its own directory and `space.db` like a project, so its own database lock, migrations, memory, sessions, proposals and history apply unchanged. No prose is stored in `app.db`, whose write lock is shared with execution slots; RFC 0027 kept series libraries out of it for the same reason.
- Works are listed on a **Works** shelf, never in the project list or a series. Opening a work opens the writing page, not a canvas; the canvas service stays underneath, because sessions, memory and proposals bind to it. Until each is supported for works, work export (`.visproject`), cloud transfer and series membership are refused by space kind.
- In a work space the gateway accepts only text nodes: chapters and working documents. Script, timeline, media and other node kinds, and generation jobs, are refused by space kind. A work holds prose. Production happens in projects.
- Sessions run in a work space like in a project, so co-writing Agents get the work's own context. Each takes an execution slot like any session. The board and dispatch exist in the data model but are not surfaced in the first phases.
- Characters, places and world rules for the prose live in the work's own settings and **project memory** (RFC 0057 L3, anchored to chapter quotes). They are prose canon, separate from the visual settings of the projects that adapt the work. They are not shared now; later sharing goes only through explicit author pins ([decision D9](#decisions-2026-12-19)).

Considered and rejected: a `works/<id>/work.db` library database like `series/<id>/library.db`. It fits RFC 0027's model of shared assets, but a work is edited continuously by the author and by Agents in sessions. That needs the whole space machinery (proposals, writer rules, events, sessions, memory), which a library database would duplicate.

### Chapters

- A chapter is a **text node** in the work space. Its node ID is the chapter's stable identity, and its main slot carries the body, so **per-chapter history is the existing `slot_revisions`** at a fraction of today's whole-manuscript cost.
- A new `chapters` table in `space.db` (only populated in works) holds `node_id`, `position` (an order key, so reordering never touches bodies), `status` (`draft | revising | final`, set by the author), optional `target_words`, and a publish marker (`published_revision`, `published_title`, `published_at`). The node title is the chapter title.
- The publish marker is the author's statement that revision *n* went out under a given title. When the body moves past it, the chapter shows **edited since published**. It is a manual marker; nothing is sent anywhere.
- Chapter create, reorder, delete, status and publish marker are **UI-only**. Agents read the order through `work.outline` (see [Agent path](#agent-path)). Text an Agent drafts in a work is always a working document (`purpose = 'working'`). **Make chapter** is an author action, and the new chapter is protected immediately: from then on Agents edit it only through proposals, whoever wrote it last.
- The chapter list is flat. Volume headings found by import or migration are kept as the first heading of the volume's first chapter, so nothing is lost if a grouping is added later ([decision D2](#decisions-2026-12-19)).
- Existing limits apply per chapter, including the 2,000,000-unit proposal and acceptance cap, which no realistic chapter approaches.

### Adapting a chapter in a project: pinned source copies

- **Attach.** A project may use a work only after the author attaches it (UI-only, `work.attach` / `work.detach`). The attachment is a gateway relationship stored in `app.db`, like series membership: it decides which works Agents in that project may list and pin. Several projects can attach the same work.
- **Pin.** Adapting chapter *c* at revision *r* in project *P* creates a **source copy**: a text node in *P*'s `space.db` whose body is chapter *c* at revision *r*, with `work_id`, `chapter_id` and `work_revision` recorded on the node. A source copy is **immutable**: no caller edits its body or its pin fields, and the UI offers **Edit in work** instead. A project can hold several copies of the same chapter, at the same or different revisions, so the same work can be adapted more than once and different chapters can go to different projects.
- **Cross-database writes** follow the `writing.split` pattern (resolve once, write idempotently in the target, record a receipt, resume on retry) without its storage. The chapter revision resolved for a request is bound to that request. The target space writes the body, pin fields, event and receipt in one transaction. No prose is stored in `app.db`, which keeps only a small index of pins (`work_id`, `chapter_id`, `space_id`, `node_id`, `work_revision`) so a chapter can list where it is adapted without opening every project. The project's own node is authoritative, and the index is repaired from it.
- **Packages.** The pin fields are classified as portable, read-only provenance. A copy travels in `.visproject` as ordinary text. On another machine without the work it shows as a copy whose work is not available, and adaptation keeps working. Imported IDs never grant access to a work: access comes only from an attachment in `app.db`, which packages do not carry.
- **Series.** A source copy is ordinary project content. Sibling episodes read it through `series.textRead` under the existing series rules, which include every non-working text node (`services/studiod/src/series-text.ts:10-14`).

### Shots and passages

- Shots keep the existing `source: { nodeId, quote }`, pointing at a **source copy**. Because a copy never changes, a shot stays bound to the exact revision it was written from, and every quote that resolved then keeps resolving. RFC 0031's navigation from shot to passage and back works unchanged inside the project.
- The copy's `work_revision` is the record of which text a storyboard came from. No change to `ShotSource` is needed.
- From the work side, each chapter lists its adaptations (project, script, pinned revision, latest revision). Passage-level markers in the work editor, matching quotes against the current chapter text, come in Phase 2.

### When the text changes

- Editing a chapter never touches any project. Each source copy compares its `work_revision` with the chapter's latest revision (checked on project open and on a `work.changed` event on the app connection, the way `series.changed` works) and shows **newer text in work (r5 → r8)**.
- **Compare** is a separate view. It shows the text diff between the pinned and the newer revision, and for each shot bound to the copy whether its quote still resolves uniquely, became ambiguous or is missing in the newer text. It uses the same matcher as proposals and shot links (`textEditAnchor`, `packages/protocol/src/writing.ts:134-145`).
- **Refresh** (UI-only) pins the newer revision as a **new** source copy. Existing shots stay bound to the original copy. Replacing a copy's body in place would silently attribute an r5 shot to r8 whenever its quote still matched, because a shot link checks only that its quote resolves (`packages/canvas/ui/src/ScriptShotsTab.tsx:192-197`).
- **Rebind** is a separate, explicit author action: it moves the chosen shots' `source.nodeId` to the newer copy, and only for shots whose quote resolves uniquely there. Neither refresh nor rebind changes any other shot field or prompt state, and prompts are never marked stale, because source-only changes do not stale prompts (RFC 0031).
- **Keep pinned** is the default and needs no action. Re-adapting changed passages is the author's choice, done by asking an Agent with both copies in view. Nothing is regenerated or recut automatically.

### Migration from manuscript slots

- **Today's manuscripts stay valid.** A text node on a canvas keeps its editor, proposals, history and adaptation. Nothing is migrated automatically.
- **Turn into a work** (UI-only, idempotent `requestId`) on a manuscript node creates a work and one chapter per selected top-level heading range, using the existing outline ranges. The resolved manuscript revision is bound to the request, and the snapshot and per-chapter receipts live in the new work's `space.db`, not in `app.db`. Text before the first heading becomes its own opening chapter, and a manuscript without headings becomes one chapter. Titles come from the heading text in full, one title source for migration and export (`writing.split` truncates titles to 60 characters today, `writing-split.ts:52`). Each chapter's first revision is the selected text, written by the user. The original node and its shots are untouched, and existing shot sources keep pointing at it. Re-pointing old shots to new source copies would mean guessing, so it is not offered.
- **New work from a file** reuses the TXT, Markdown and DOCX import preview, split at headings with the same rules.
- **Collect series episodes into a work** (Phase 2): episode text nodes from an earlier `writing.split` are copied into chapters in episode order. The episodes keep their own text and stay editable ([decision D3](#decisions-2026-12-19)).

### Invariants

1. A project's `space.db` remains the only source of truth for everything its canvas, scripts and generation depend on. No cross-database live reference and no cross-database transaction.
2. Changing a work never changes a project. A project changes only through an author action (pin, refresh, rebind) or an Agent writing into its own project (pinning from an attached work, writing scripts).
3. Source copies are immutable. Their pin fields change only through explicit pin operations, never through `node.setMeta`, apply, approval, proposal resolution or undo.
4. Chapter text is proposal-only for Agents once it is a chapter, whoever wrote it last, enforced in the gateway.
5. Chapter structure (create, order, delete, status, publish marker) and work–project attachment are UI-only. Access to a work comes only from an attachment.
6. Every cross-space write is idempotent by `requestId` and resumable. No prose is stored in `app.db`.

## Agent path

What an Agent needs, and the smallest additions that provide it:

| Need | How | New? |
|---|---|---|
| Read and edit a chapter, in a session of the work | `canvas.get`, `slot.history`, `text.propose` on chapter nodes, unchanged | No |
| Find works and chapters | `work.outline({workId?})`. In a work's session it returns that work's chapters (IDs, titles, order, status, revision, word count, publish marker). In a project without `workId` it lists the attached works' IDs and titles; with an attached `workId` it returns the chapters plus this project's source copies of each (node ID, pinned revision) | **Yes**, Phase 1 |
| Pin a chapter into its own project | `work.pinChapter({requestId, workId, chapterId, revision?})` → source copy node ID, attached works only; a project write, like `entity.link` | **Yes**, Phase 1 |
| Break a chapter into shots | `canvas.get` on the source copy, then the existing `script.replace` / `script.patch` with `source` on each shot | No |
| Draft a new chapter | Create a working document; the author makes it a chapter | No |
| Read a neighbouring chapter for context, from a project | `work.chapterRead({workId, chapterId, revision?})`, attached works only, read-only | **Yes**, Phase 2 |
| Check continuity | `memory.query`, `entity.list` and the chapter; findings come back as a report or as `text.propose` edits | No |

Three Agent-callable primitives in total (attach, detach, refresh and rebind are UI-only). An Agent in a project with an attached work can break that work into storyboards on its own in Phase 1: `work.outline`, `work.pinChapter`, `canvas.get`, then script operations. "Adapt chapter 12", "continue in my voice" and "check this chapter against memory" are UI actions that compose a message, or author skills (RFC 0033). They are not new verbs. The writing and script guides gain a short note on works and source copies.

The author's **Break into shots in…** on a chapter chooses a project (attaching the work after a confirmation if needed), an explicit session in that project and a target script ID or a new script name. The server pins the source copy, then sends the task to that session with a reference to the copy's slot at its pinned revision (`versionPolicy: 'pinned'`, `packages/protocol/src/session.ts:11-20`), not latest-at-execution. The send uses a `requestId` derived from the adaptation request, so a retry never sends twice. Today's selection actions mint a fresh ID per send and reference the latest text (`apps/web/src/client/writing-editor.tsx:35-40`).

## Roadmap

### Phase 0: editor hardening (can start now, no model change)

- Find and replace in the editor: next and previous, case and whole-word options, regular expressions, replace and replace all. It works on the editor state, not the DOM, so virtualized text is covered. Replace all is one user revision.
- Bold and italic shortcuts and list continuation.
- Composition guards on manuscript Escape and card shortcuts, plus a browser e2e case that drives composition events with Han candidates.
- `.md` download of a text node (today `.txt`).

#### Phase 0 implementation (2026-12-19)

- **Search.** `@codemirror/search` 6.7.3 (MIT; it brings `crelt`, also MIT) supplies the query, cursor, highlighting and replace commands ([decision D5](#decisions-2026-12-19)). The panel is our own React component, mounted through the extension's `createPanel`, so it uses the editor's theme variables and the `zh`/`en` dictionaries; CodeMirror's screen reader announcements are localized through `EditorState.phrases`. The fields line up with the prose column. Keys follow common editor conventions: Mod-F opens it, Ctrl+H (⌥⌘F on macOS, where ⌘H hides the app) opens it with replace, Enter / Shift+Enter or F3 / Mod-G move between matches, Alt+C / W / R (⌥⌘ on macOS) toggle case, whole word and regular expression, Enter in the replace field replaces one match and Mod+Enter replaces all. Escape closes the panel first and the page only after that. Typing in the find field selects the nearest match from the cursor. Counts stop at 1,000 (shown as `1,000+`), and typing in the manuscript recounts only after a 200 ms pause, so a whole-book scan stays off the keystroke path. Closing the panel also collapses replace. The default `searchKeymap` is not used: its go-to-line command means little in wrapped prose.
- **Replace all is one revision and one undo step.** The draft is flushed before the replacement and again right after it, so typing inside the autosave delay lands in the revision before. A second trigger while that runs is ignored, because it would replace inside the text the first one inserted. If the second save hits a conflict, no count is reported and the conflict bar takes over. A transaction extender isolates `input.replace*` transactions in history, so typing just after a replacement cannot merge into its undo step.
- **Locks.** A locked editor (conflict, pending or running review) now also sets `EditorState.readOnly`. The replace commands check `readOnly`, not editability; without this, replace all would have edited a draft whose autosave is paused for a conflict.
- **Whole word with Chinese.** Whole-word matching uses CodeMirror's word categories, where every Han character is a word character. A Han term counts as a whole word only when no Han character touches it, so the option rarely helps in Chinese prose. Real word boundaries would need segmentation; that is not part of Phase 0.
- **Formatting.** Mod-B and Mod-I toggle `**` and `*` around each selection, or insert an empty pair at the cursor. Asterisks are used because CommonMark lets them open and close inside a run of Han characters, while `_` cannot. Enter continues bullet, ordered (incremented) and task items (reset to `[ ]`) with the same indent, splits an item at the cursor, and removes the marker of an empty item to end the list. It does nothing inside fenced code or on a `* * *` scene break. A selection whose edge markers belong to two separate runs, such as `**a** and **b**`, is wrapped rather than unwrapped. Later items are not renumbered, and blockquotes do not continue.
- **Composition.** CodeMirror already ignores key bindings while a composition is changing the document. The gaps were React handlers: the writing page's Escape closed the page in the middle of a composition, and on a canvas text card Escape discarded the draft and Ctrl/⌘+Enter committed it. Those handlers now return when `isComposing` is set or `keyCode` is 229.
- **Download.** Every text node that is not code downloads as UTF-8 `text/markdown` with a `.md` name. `plain` nodes count as Markdown because both the card and the writing page render them as Markdown. Code nodes keep `.txt`. The file is named after the node title (characters a file system refuses become `_`); an untitled node falls back to a name with the author's local date.
- **Tests.** `apps/web/e2e/writing-input.e2e.ts` drives Chromium's IME path through the DevTools protocol (`Input.imeSetComposition` with pinyin, then Han candidates, then `Input.insertText`) and checks that the browser marks Escape and Enter as composing. The cases cover matches outside the rendered viewport, case, whole word, invalid and valid regular expressions, no results, Escape in the panel, replace all as its own revision after unsaved typing, undo isolation, replace blocked during a conflict, the formatting shortcuts, list continuation, and both composition guards. Removing either guard fails the test. The native IME smoke test from the Phase 1 acceptance list stays manual: a protocol-driven composition is not an operating-system IME.

### Phase 1: serial chapters (see [Phase 1 scope](#phase-1-scope))

Ends with the launch export set, printable PDF last. A recoverable local backup of a work lands before Phase 2 starts ([decision D8](#decisions-2026-12-19)).

### Phase 2: writer comfort, continuity and wider adaptation

- Daily word progress (derived from revisions, nothing new recorded), a focus and typewriter mode, and a read-through view of the whole work.
- Search and replace across the whole work, with replacements in chapters applied per chapter as reviewable hunks.
- Side-by-side revision diff and restoring a single hunk.
- **Check this chapter**: an author-started task that reads the chapter with memory entries and settings and reports contradictions with quotes on both sides. Fixes arrive only as proposals. The criteria are whatever the author wrote down, through memory and skills.
- Passage markers in the work editor for adaptations, `work.chapterRead`, collecting series episodes into a work, and work packages, transfer and series membership once their rules are written.

### Phase 3: when evidence asks for it

- Scenes below chapters, a volume grouping, EPUB, compile presets for a whole book, tracked-changes DOCX, and explicit author pins of a work's characters into adapting projects (D9). Cloud sync of works follows the project cloud RFCs (D8).

## Phase 1 scope

Phase 1 delivers writing and revising a serial chapter by chapter, adapting chapters into one project by the author or an Agent, and the launch export set: Markdown, DOCX and printable PDF. The end of Phase 1 is the launch.

1. **Model.** `spaces.kind`, the `chapters` table, source-copy fields on nodes, attachments and the pin index in `app.db`, all through drizzle migrations. Space-kind checks in the gateway. Package validation is updated in the same change (see the [requirements](#phase-1-implementation-requirements)).
2. **Works shelf and work page.** Create a work (empty, from a file, or with **Turn into a work** from a manuscript node). The chapter list supports add, rename, drag reorder, delete (with the usual confirmation), status, target words with progress, current and total word counts, and the publish marker with "edited since published".
3. **Chapter editor.** The existing writing editor with Phase 0 included, one chapter at a time. The draft is flushed when switching chapters, and history, restore and conflict recovery come per chapter.
4. **Co-writing.** A session panel on the work page with wait and release controls for the execution slot. Selection actions and per-edit review are unchanged, and `work.outline` is available to Agents.
5. **Adaptation in one project.** Attach and detach, **Break into shots in…**, `work.pinChapter` for Agents in attached projects, immutable source copies, the staleness badge, Compare, Refresh and Rebind. Acceptance covers one project. The model already allows many, and a second project is a test, not a feature.
6. **Export.** Markdown and DOCX for one chapter, a selected range or the whole work, in chapter order, with titles as headings. **Copy chapter as plain text** for pasting into a serial platform's editor, with author-set paragraph options. DOCX maps headings, paragraphs, emphasis, quotes and lists. It is written with a small in-house zip writer next to the existing reader (`services/studiod/src/zip.ts`) and `node:zlib`, so no new dependency.
7. **Printable PDF**, the last Phase 1 item. A print layout of the same Markdown (each chapter starting on a new page, page numbers, author-chosen fonts, CJK line breaking), rendered by studiod with `page.pdf()` through the existing `playwright-core` and system-Chrome discovery. Web and desktop download the same file, and no desktop bridge is added. Where no Chrome is found, export says so, as the render provider does, and the print view stays available through the browser's own print dialog.

## Phase 1 implementation requirements

Short requirements the Phase 1 design notes must meet, with the evidence behind each. They add no scope.

- **Roles hold whoever the writer is.** Chapter and source-copy roles are enforced transactionally on every write path: promoted Agent drafts, empty slots, metadata, root-session artifact creation, UI apply, approvals, proposal resolution and undo/redo (`services/studiod/src/writing-permissions.ts:6-37`, `packages/canvas/core/src/write.ts:121-125`, `apply.ts:166-171`, `services/studiod/src/gateway.ts:280-303`, `text-deletion.ts:51-55`, `text-proposals.ts:66`, `packages/canvas/core/src/undo.ts:307-344`). In a work, Agent text creation is forced to a working document, as it is for child work items today. Pin fields change only through explicit pin operations.
- **Adaptation is idempotent end to end.** Bind the revision resolved once to the request's original intent. Replay the target receipt before re-reading the source. Write body, pin fields, event and receipt in one target transaction. Repair the index on retry, project open, delete and undo. Test a crash on either side of the commit while the source changes or is unavailable (`packages/canvas/core/src/service.ts:69-75`, `packages/storage/src/idempotency.ts:36-55`). Adaptation flags a missing or invalid source, because script validation checks only the shape of `source` (`packages/canvas/core/src/script.ts:29-45`).
- **Packages and transfers.** Unclassified node columns make package import refuse ordinary projects (`packages/protocol/src/project-package.ts:151,213-218`, `packages/hosting/src/project-package.ts:400-406`). The pin columns are therefore classified as portable provenance, and the `chapters` table as local, empty in every project package. Work export, cloud transfer and `space.setSeries` refuse work spaces (`services/studiod/src/transfers.ts:157-161,199-210`, `series-registry.ts:115-123`).
- **Routing.** The Works shelf is separate from project enumeration, which treats every space as a project (`apps/web/src/client/space.ts:185-199,273-296`, `App.tsx:757`). Do not filter the space registry, because event delivery checks it (`services/studiod/src/gateway.ts:847`, `studiod.ts:212-218`). Cover deep links and reconnect. The space-kind guard covers split, assets and media as well as generation (`gateway.ts:524-555`). Writing sessions take slots like any session (`packages/workbench/core/src/session-service.ts:206-210,667-674`, `services/studiod/src/work-slots.ts:14-30`); the work page shows waiting and offers release without the board.
- **Titles and text.** Migration and export use one title source, keep long titles and preambles, and fall back to a single chapter for headingless articles (`packages/protocol/src/writing.ts:53-78`, `writing-split.ts:52`). Flush the draft before export, the publish marker and pinning.
- **Acceptance.** The DOCX opens in Word and LibreOffice without repair and is checked for relationships, numbering, styles, emphasis, whitespace and CJK text; re-import through our own importer alone is not proof. The PDF is checked on real desktop and web builds for CJK pagination and page numbers. The scale budget for a 300-chapter, 1,000,000-character work covers checkpointed history growth (about 57 MiB of bodies alone at 20 saves per chapter), memory, cold subscription (which loads every current body, `gateway.ts:663-674`), chapter switch, save and typing p95, against the RFC 0031 baseline. Phase 0 tests cover replace off screen, save and undo isolation despite the save debounce, conflicts, Enter and Escape while composing, Escape in the search panel, and a native IME smoke test. All automated tests use isolated SQLite, mock providers and fake Codex only.

## Decisions (2026-12-19)

Decisions D7–D9 are the owner's (maintainer) product decisions, each taking the recommended default. D1–D6 are coordinator defaults adopted after review round 1, which the owner can overturn.

- **D1. Publish state.** A manual per-chapter marker records the published revision and the title it went out under, and shows "edited since published". No scheduled release and no reader statistics.
- **D2. Chapter structure.** Flat chapters first. Volume headings from import or migration are kept in the text, so a grouping can be added later without loss.
- **D3. Series episodes.** Collecting episodes into a work copies their text. The episodes keep their originals and stay editable.
- **D4. Agent drafts.** Agents draft into working documents. The author promotes one with **Make chapter**, and the chapter is protected immediately.
- **D5. Find and replace.** Use `@codemirror/search` (same upstream as the editor, MIT), pending the dependency discussion AGENTS.md requires.
- **D6. Material in a work.** Text only: chapters, plus working documents for notes. No images or media.
- **D7. External publishing (owner).** No posting, scheduling or platform data: export and copy only. Platform integrations would bring accounts, credentials and terms to keep up with, and the publish marker already records what went out.
- **D8. Cloud sync of works (owner).** Local only. A recoverable local backup of a work is provided before Phase 2 starts. A work is a space, so any later sync follows whatever the cloud RFCs decide for projects.
- **D9. Characters shared with adaptations (owner).** Not now. Prose canon in the work and visual canon in adapting projects stay separate; sharing comes later only through explicit author pins, the way series settings and series memory are linked.

## Not in this RFC

Exact contract shapes, UI specs and copy (each phase's design note), scene entities, EPUB, external publishing, cloud sync, real-time co-editing, tracked-changes export, automatic re-adaptation, and any change to the generation, script or timeline contracts beyond reading source copies.
