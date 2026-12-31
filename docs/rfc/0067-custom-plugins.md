# RFC 0067: Custom plugins

Status: accepted. Slices 1 and 2 implement the loader, catalog, Settings and dark themes. The metric displays in slices 3 and 4 are specified below. See the [author guide](../plugins.md).
Baseline: `public/main` at `defddd0bf`. All paths refer to that commit.

## 1. Summary

A plugin is a folder with one `plugin.json` in `<dataDir>/plugins/<id>/`. The app checks it and lists it in Settings > Plugins. No app source changes and no restart.

Phase 1 plugins contain **declarative data only**. A plugin can contribute the following.

- **Themes**: colors for 18 fixed keys, checked for readable text and visible lines before they apply.
- **Views**: small displays of numbers the app measures. The author chooses where each one shows: chat, canvas or the plugin sidebar.

Two reference plugins, `vis.output-speed` and `vis.deep-sea`, ship with the app, off by default, and use the same loader as user plugins.

**Limits to accept**

- Plugins choose which speed metrics appear. They cannot invent one; that needs code, so it needs Phase 2.
- Codex and ACP agents can show live speed and first output. Claude sends complete blocks, so it can show only a turn average.
- An average needs complete usage and reliable timing. An agent without them may still show live speed.

## 2. Package and lifecycle contract: `vis.plugin/1`

### 2.1 Manifest

```json
{
  "apiVersion": "vis.plugin/1",
  "id": "vis.output-speed",
  "version": "1.0.0",
  "name": { "en": "Output speed", "zh-CN": "<localized name>" },
  "description": { "en": "Shows how fast the Agent writes." },
  "capabilities": ["metrics.outputSpeed"],
  "settings": [{
    "key": "show-live",
    "type": "boolean",
    "label": { "en": "Show live speed" },
    "default": true
  }],
  "contributes": {
    "views": [{
      "id": "speed",
      "name": { "en": "Output speed" },
      "surfaces": {
        "chat.statusChip": { "live": "speed.live", "idle": "speed.average" },
        "chat.popover": { "rows": ["speed.average", "latency.firstOutput", "usage.outputTokens", "time.active"] },
        "canvas.hudChip": { "live": "speed.live", "idle": "speed.average" },
        "overlay.popover": { "rows": ["speed.average", "latency.firstOutput"] },
        "sidebar.panel": { "rows": ["speed.live", "speed.average", "latency.firstOutput", "usage.outputTokens", "time.active"] }
      }
    }]
  }
}
```

| Field | Rule |
|---|---|
| File | UTF-8 JSON, at most 64 KiB and 8 levels deep. Duplicate keys are refused before parsing |
| `apiVersion` | Exact literal. An unknown value reports "needs a newer app version" |
| `id` | Its own 96-character schema (the shared `Id` stops at 64). 2 to 4 dot-separated segments of `[a-z0-9-]`, none empty or edged with `-`. Must equal the folder name; never repaired into another |
| Refused IDs | `vis.` outside the bundled root; Windows device names as the first segment, such as `con.theme` or `lpt1.blue` |
| `version` | Three dot-separated numbers, optionally followed by prerelease and build labels, up to 64 characters |
| `name`, optional `description` | `en` required, `zh-CN` optional; at most 60 and 240 characters; no control or bidirectional characters; plain text |
| `capabilities` | `theme`, `metrics.outputSpeed`; unique; must match what `contributes` uses |
| `settings` | Optional array of up to 16 fields. See below |
| `contributes` | Up to 8 themes and 4 views, at least one entry in total. IDs unique, `[a-z0-9-]`, at most 32 characters |
| `surfaces` | Names from §4.1. Declare at least one chip or panel per view. Chips take `live` and `idle`. Panels and popovers take 1 to 6 unique `rows`. Each popover requires its own chip in that view. Reject `overlay.modal` with `reserved_surface` |

Every object is strict. Unknown fields, including `script`, `entry` and `defaultSurfaces`, are errors. Only the author can choose placements.

#### Per-plugin settings

The host renders each field. No callback, expression, URL, arbitrary input, CSS or executable entry is supported. Fields have a unique `key` of 1–48 characters from `[a-z0-9-]`, a localized `label` with the same rules as a name, an optional localized `description`, a `type` and a matching `default`.

- A `boolean` field uses a checkbox or switch and a Boolean default.
- A `select` field declares 1–16 strict `{ value, label }` options. Values are unique nonempty strings of up to 64 characters without control or bidirectional characters. Its default must equal one of them. The host shows the localized labels.

Missing values use the declared defaults. Values are local to the plugin. A setting cannot grant a capability, place a view or define new behavior. The host alone can attach meaning to the values, including which measured rows to display in a later slice.

### 2.2 Roots

| Folder | Use |
|---|---|
| `studiod/dist/plugins` | Bundled, read-only, resolved relative to the daemon module |
| `<dataDir>/plugins` | Local plugins |
| `<dataDir>/plugins-staging` | New content before it moves into place |
| `<dataDir>/plugins-recovery` | Replaced and removed plugins. Never discovered. Keep the newest three manifest-only backups per ID. Leave folders with additional author files intact |

The data folders are siblings on one volume, so moves are renames. The daemon refuses links and junctions and records folder identity at startup. It checks the roots, **each plugin folder and each picked source folder** before and after use. If a root changes identity, local plugins turn off and Settings says why.

### 2.3 Discovery

The daemon scans at startup and on `plugins.rescan`, which runs when Settings > Plugins opens or the author presses **Reload**. There is no `fs.watch`.

1. Load bundled plugins. They have their own capacity.
2. Load local plugins that hold a grant (§2.5), directly by ID.
3. Fill the remaining slots out of 64 local folders in ID order. Past 256 folder entries, skip this step and report the overflow.

Manifests open read-only, without following links or blocking on special files. The open handle must be a regular file with one hard link, and the read stops at 64 KiB plus one byte whatever size the file reports. Where the platform lacks those flags, as on Windows, identity is compared before and after opening.

One bad plugin never breaks another. A problem is a fixed code plus a path of known field names and indices. Unknown field names, file contents and absolute paths are not echoed. Lists stop at 8 problems per plugin and 64 plugins.

### 2.4 Import, replace and remove

Import copies **only `plugin.json`**.

1. **Preview.** The daemon checks that the picked folder name equals the ID, reads its manifest once, validates it, and keeps those exact bytes in memory behind a random handle. A handle lasts 10 minutes; at most 4 exist.
2. **Review.** The preview returns the source digest, the installed digest or "not installed", both versions, and capabilities added or removed.
3. **Commit.** The client sends the handle and the installed digest it saw. The daemon writes the same bytes and never reads the source again. If the installed digest changed, the commit is refused.

Changes run one at a time: write and flush to staging; record `pending` (ID, old and new digests, recovery name); move the old folder to recovery and the new one into place; then update state and clear `pending` in one transaction. A failed move restores the old folder.

**Startup recovery** when `pending` is present:

| Found at the destination | Action |
|---|---|
| New digest | Finish the state update |
| Old digest, so nothing moved | Clear `pending`; the old plugin continues |
| Nothing, and recovery holds the old folder | Restore it, clear `pending` |
| Nothing, and this was a first install | Clear `pending`; the author imports again |
| Anything else | **Leave it untouched**, deactivate that ID, and ask the author to review it |

Clean up daemon-created staging folders after recovery. Preserve any unexpected content. **Remove** checks the digest the author saw, moves the folder to recovery, and clears its grant and placement. A pending removal with an empty destination and a matching backup finishes the removal. A pending removal with the old folder still present leaves it installed. Zip import waits for the marketplace and will feed the same preview.

### 2.5 State, grants and placement

One JSON row in `app.db` `settings`, key `plugins`, no migration:

```json
{
  "schema": 1,
  "revision": 7,
  "grants": {
    "vis.output-speed": {
      "source": "bundled", "digest": "sha256:<hex>",
      "contributions": ["view:speed"], "capabilities": ["metrics.outputSpeed"]
    }
  },
  "config": { "vis.output-speed": { "show-live": false } },
  "placement": {
    "theme": null,
    "surfaces": {
      "chat.statusChip": [{ "plugin": "vis.output-speed", "view": "speed" }],
      "canvas.hudChip": [],
      "sidebar.panel": [{ "plugin": "vis.output-speed", "view": "speed" }]
    }
  },
  "pending": null
}
```

- **A grant is what the author agreed to. Placement is where it shows.** Every surface holds an ordered list; the host's capacity (§4.1) limits it. Moving a granted view to another surface it declares needs no new consent.
- **A folder on disk is never consent.** A grant starts when the author chooses a contribution or confirms a replacement. On renewal, drop placements the new version no longer declares. A full sidebar rejects new views unless an inactive placement can yield its slot. If the plugin asks for more than that contribution needs, the full set is shown first.
- **Local plugins:** any digest change stops the plugin, and its row offers "Use this version". Identical bytes restore it.
- **Bundled plugins:** an app update may change the digest. The grant continues only if contributions and capabilities are unchanged.
- A changed source or added capability needs new consent. Removing a plugin revokes its grant. Clients receive only effective placements. The daemon retains inactive placements for an exact restoration or explicit renewal.

Configuration is separate from both consent and placement. A single-field write checks the displayed digest, current manifest declaration and revision in the same serialized operation. Only declared values survive in the catalog. Renewal discards incompatible saved values and removal prunes the entire plugin entry. Disabling clears this plugin’s placements and retains its settings and consent.

### 2.6 Protocol

All methods are UI-only, listed in `GLOBAL_METHODS` and dispatched before project lookup.

| Method | Purpose |
|---|---|
| `plugins.list` | Catalog, problems, grants, validated configuration, effective placement, revision. Never scans or broadcasts |
| `plugins.rescan` | Scan now. Raise the revision only if the catalog changed |
| `plugins.setActive` | Select one theme, toggle one view on one named surface, approve a changed version or disable one plugin. Bind new consent to the displayed digest |
| `plugins.setConfig` | Save a single Boolean or listed choice for the named plugin and digest |
| `plugins.previewImport`, `plugins.commitImport`, `plugins.remove` | §2.4 |

- Changes, including rescans, carry `requestId` and `expectedRevision` and return the committed revision. A repeated request returns its first result; an outdated revision is refused and the client rereads.
- After each new revision, `events.pluginsChanged { revision }` goes to every UI connection. Clients reread on it and on reconnect, and discard older results.
- **Availability is positive and daemon-controlled.** Local `preferences.get` gains optional `plugins: { available: true }`. If it is missing, there is no Settings entry, no `plugins.*` call, no plugin surface, and the default theme. Hosted web and remote project connections never send it.

### 2.7 Path to a marketplace

- `vis.plugin/1` is **permanently declarative**. `vis.plugin/2` may carry code, and requires proven isolation, verified publisher ownership and fresh execution consent. A `/1` grant never carries over.
- Phase 2 code would return the same chip and row data, so surfaces and placement stay the same.
- A local publisher segment is only a label; the UI must not present it as verified. Trust data lives in app state, outside the manifest.

## 3. Execution and security model

The page holds the author's gateway token (`apps/web/src/client/main.tsx`), so plugin code must never run there. A plain Worker is not enough, because it keeps the page's origin and network access.

| | Declarative (Phase 1) | Isolated JavaScript (Phase 2) |
|---|---|---|
| Token or network reach | None; nothing executes | Depends on isolation that must be proven |
| Can hang the UI | No; input is bounded and host code renders | Needs deadlines, termination and a breaker |
| New metrics | No | Yes |

**Phase 2 direction:** a Worker inside an opaque-origin sandboxed frame with all network blocked. It receives frozen numbers and returns size-limited data. A probe must prove isolation, network blocking and resource limits first.

**What protects the plugin folder from Agents:** on macOS with Seatbelt active, Agent sessions cannot write directly to `<dataDir>/plugins`; reads are not declared private. Windows and restricted fallback modes have no equivalent. The guarantee therefore rests on UI-only methods, inert data, and consent bound to a digest. A program running as the same user could still race the folder checks, but what loads is still validated, inert data.

## 4. Display surfaces

### 4.1 Catalog

The app owns every surface: its position, size, colors, labels, update rate and closing behavior. A plugin supplies only content for surfaces it names.

| Surface | Content | Capacity | Phase 1 |
|---|---|---|---|
| `chat.statusChip` | One value | 1 | Active |
| `chat.popover` | Rows, opened from the chat chip | 1 open | Active |
| `canvas.hudChip` | One value | 1 | Active |
| `overlay.popover` | Rows, opened from the canvas chip | 1 open | Active |
| `sidebar.panel` | Rows, one section per view | 4 stacked | Active |
| `overlay.modal` | To be defined with its first use | 1 open | **Reserved**: a manifest naming it is refused with `reserved_surface` |

- The author places chips and panels in Settings. The chat chip may open only `chat.popover`, and the canvas chip only `overlay.popover`. A popover follows its chip and cannot be placed independently. A chip without a declared popover is plain text, not a button.
- Every view has its own `SlotErrorBoundary` on every surface. A failure removes only that slot and adds a note in Settings.
- Each surface receives one stable element that reads a small store. A new value redraws only that slot, never the canvas or the conversation.
- **Future modal rules:** version 1 refuses it everywhere. A future modal opens only from the author's own press, never by itself and never above another dialog. It uses the existing `vis-dialog`, closes on Escape, returns focus, and scrolls inside a bounded size.

### 4.2 Chat

```text
<-  Storyboard, act two                          Save as skill   ...
In progress   [Codex] [Claude]                          ≈ 42 tok/s
```

- **Chip:** right end of the second `.vis-session-heading-row`. Faint text, tabular figures, stable width, no box at rest, no animation, at most one update per second.
  With no value there is no chip and no gap. Width is measured before the agent tabs wrap, and the chip hides first. Check both languages at the 320 px dock minimum.
- **Popover:** top layer, so the panel cannot clip it. Escape closes it and focus returns to the chip. No header icon is needed.

### 4.3 Canvas

Every other position is already used on `public/main`:

| Position | Occupied by |
|---|---|
| Top left, center, right | History; view switch, organize bar and pipeline result; collaboration strip |
| Bottom center, bottom right | Toolbar; zoom controls with the minimap above |
| **Bottom left** | Free while the canvas is at least 951 px wide. Below that the toolbar moves here |

- `canvas.hudChip` sits at the **bottom left**, at most 160 px wide, in the existing island style, and shows the open session's value.
- It hides when the canvas is narrower than 951 px, when a floating dock sets `data-canvas-room`, or when it would touch another `[data-canvas-obstacle]` such as the onboarding card.
- Measure the proposed chip rectangle against sibling obstacles across the nearest `[data-canvas-surface]`, excluding the chip itself. Keep its `data-canvas-obstacle="bottom"` element mounted at zero size while hidden. A floating toolbar already open observes only obstacles that existed when it opened. Remeasure when obstacles or the workspace move.
- `CanvasView` gains one optional `hudSlot` prop and knows nothing about plugins.

### 4.4 Plugin sidebar

A separate sidebar on the **left edge**, before `.app-stage` in `.app-main`. The right dock for Library and Sessions stays as it is.

```text
+-------------+----------------------------------+----------------+
| Plugins   < |                                  | Library        |
|             |                                  | Sessions       |
| Output speed|             Canvas               |                |
| Live   ≈ 42 |                                  |  right dock    |
| Average  31 |                                  |                |
|            ||<- drag this edge to resize       |                |
+-------------+----------------------------------+----------------+
```

**What drag does: it changes the sidebar's width, and nothing else.**

| Action | Result |
|---|---|
| Drag the right edge | Width from 240 to 420 px, limited by available room. It stops at the minimum and never collapses by accident |
| Double-click the edge, or Enter on it | Back to 280 px |
| Arrow keys on the edge | 20 px steps |
| Collapse button, header button or command palette | Collapse or expand |

**Collapsed means 0 px**, with no rail. A header toolbar button, shown only while a view is placed in the sidebar, brings it back. If no view targets the sidebar, neither the sidebar nor the button exists. Focus moves between the collapse button and the header button, as in the right dock.

**Room.** The right dock is sized first, by its current rules, and the sidebar uses what is left:

`room = window - right dock - Team panel - content minimum`

Reserve 720 px for the canvas and 480 px for the board and standalone work page. Count a collapsed right dock as 44 px. When the open right dock floats, always put the sidebar in popover mode. Count the floating dock once at its visible width in `canvasUnderDock`. At 1024 px, allowing a 260 px sidebar beside a floating 360 px dock would leave only 404 visible pixels, even though an unadjusted calculation would report 664 and miss the 486 px tight breakpoint.

Also use popover mode during onboarding step 4. Its arrow tracks the workspace but points at a fixed header switcher. Restore the saved state when the step ends.

- Room of 240 px or more: the sidebar is docked and takes real width, so it never covers the canvas. A 1440 px window with the default 400 px dock leaves 320 px.
- Less than that: the sidebar is not docked. The header button opens the same panels in a popover, and the saved open state is kept for when room returns. The dock's split view already works this way.
- While the right dock is being dragged, the canvas may briefly fall below its minimum. The sidebar adjusts when the pointer lifts.

**Reliable dragging.** The right dock already has a tested handle in `RightDock.tsx`. Its logic moves into one shared hook, `useEdgeResize`, used by both:

- Pointer capture, so the drag continues outside the window or over media.
- Reverse drag and arrow directions for the left edge. Keep the right dock’s split-pane drag division. Width stays inside the component until the pointer lifts, then saves once.
- A project switch or closing the panel drops the drag.
- New for both: window blur, a cancelled pointer, or a move with no button pressed also ends it. The last width is saved.

**Persistence.** `localStorage` key `vis.pluginSidebar` holds only `open` and `width`. It is one value for all projects, because plugins are global. It holds no plugin content. Invalid values fall back to open at 280 px.

**Other views.** The writing overlay keeps the underlying canvas budget unchanged. Its header is inert, so provide a writing-toolbar toggle and return focus there. Close plugin popovers and suspend their shortcuts under timeline, preview and other modal editors. Keep the sidebar below those layers. The hosted browser app and cloud canvas have no sidebar.

**Rejected movements.** Dragging to the right edge would affect the dock, the Team panel, the floating-dock inset and the split threshold. Free floating would cover nodes and compete with every canvas obstacle.

### 4.5 Settings > Plugins

The Plugin Center occupies the existing Settings content pane. Its installed catalog and detail page share selection and revision state. All buttons are non-submitting. Search and other inputs cannot submit the surrounding form. Copy lives in both languages in `messages.ts`.

**Installed catalog.** Show one card per plugin, including a plugin that offers several themes or views. Search locally and filter by All, Themes or Views. Each card identifies source, version and contribution types, previews theme swatches, summarizes active placements and offers a quick toggle. Import folder and Reload remain in the header. A future marketplace can sit beside the installed catalog. There is no inactive tab or link for it today.

**Plugin detail.** Open a subpage in place, with a back link to Plugins. Show name, ID, version, source and description with an enable or disable control. Only local plugins offer Remove. The configuration panel lists each theme’s palette, the 16-check result and a way to choose the theme or restore the default. Show only the destinations each view declares. Render declared settings as host controls and save edits immediately. The side panel shows runtime status, diagnostics, permissions and the source. Identify bundled plugins and show a relative folder for local ones. Never convey publisher verification.

**Choice.** A quick enable can place an unambiguous contribution. Offer the detail page when the author needs to choose a contribution or destination. Before replacing a single-view placement, name the displaced view. A checkbox changes only its surface and preserves all others. Refuse a fifth sidebar panel in both client and daemon. Disabling clears only this plugin's placements. Author approval of a changed plugin is explicit.

**Diagnostics.** Show a broken plugin as its own card with a diagnostic detail. A local invalid manifest can still be removed if the daemon could safely identify its folder and digest. An unsafe file, untrusted name or changed destination cannot be removed using stale or unverified information. Show the first failed contrast pair. Once metrics are available, also explain missing usage, partial usage, uncertain timing, short turns and missing live text.

## 5. Capability 1: custom themes

### 5.1 Manifest entry

```json
{
  "id": "deep-sea",
  "name": { "en": "Deep Sea" },
  "base": "dark",
  "colors": {
    "surface-canvas": "#0c131d", "surface-chrome": "#131c29", "surface-card": "#1a2534",
    "surface-hud": "#212e40", "surface-modal": "#273549",
    "text": "#e3eaf3", "text-dim": "#b3c0d0", "text-faint": "#98a7ba",
    "accent": "#4fb3d9", "accent-hover": "#74c6e6", "accent-text": "#8fd3ee", "on-accent": "#0b141b",
    "danger": "#f58080", "edge": "#5f7188"
  }
}
```

Values are six-digit hex. The app parses them into numbers and writes its own strings, so plugin text never reaches CSS. `base` accepts only `"dark"`, following `docs/DESIGN.md`.

### 5.2 Color surface

**Settable, all optional (18 keys):** `surface-canvas`, `surface-chrome`, `surface-card`, `surface-hud`, `surface-modal`; `text`, `text-dim`, `text-faint`; `accent`, `accent-hover`, `accent-text`, `on-accent`; `ok`, `warn`, `danger`; `edge`, `input-edge`, `border-strong`. One table maps them to `--vis-*` names, so an internal rename does not break themes.

**Derived when a theme is active.** Without a theme, each keeps its current value, so the default look does not change.

| Color | Derived from | Today |
|---|---|---|
| Accent fill, focus, selected node border | `accent`; the soft accent is `accent` at 18% | Tokens |
| Canvas dot | `surface-card` | `#242424` |
| Thumb and island gradients | Modal and HUD surfaces, 2 to 3% lift | Fixed grays |
| Scene minor grid, opaque | `surface-canvas` with 12.7% white | `#303030` in `scene.css` |
| Problem background on a card | `danger` at 12% over `surface-card` | Fixed tint in `canvas.css` |
| Prompt input remove button | `surface-modal` with 7% white | `#404040` in `canvas.css` |
| Minimap outline | `accent-text` | `#a5a8ff` in `canvas.css` |

The last four become named tokens. `SceneViewport.tsx` already redraws when the root style changes; it will read the grid token and also redraw when forced-colors mode changes. The grid stays opaque because Three.js ignores alpha.

**Protected**

- Media: alpha checkerboard, `on-media`, `scrim`, media backing, minimap mask and media fills.
- Meaning: `sovereign`, `person-*`, and all eight canvas frame colors. Four frame colors (`gray`, `green`, `amber`, `red`) originally pointed at `text-dim`, `ok`, `warn` and `danger` in `app.css:1-10`. Pin those four to the same default values in the base stylesheet so theme changes cannot alter them.
- Structure: shadows, white-alpha borders and fills, fonts, radii, `color-scheme`.

### 5.3 Gate

The gate checks the **merged** palette: theme over pristine defaults, then derived colors.

| Check | Minimum | Default | Deep Sea | Counterexample |
|---|---|---|---|---|
| Text tiers, `accent-text`, status and `sovereign` on five surfaces | 4.5 | 4.56 | 4.90 | 4.91 |
| `text`, `text-dim`, `accent-text` on soft accent | 4.5 | 4.64 | 4.90 | 4.95 |
| `text`, `text-dim` on hover and pressed fills | 4.5 | 4.52 | 4.93 | 4.93 |
| `text-faint` on hover fill | Default, unrounded | 3.78 | 4.22 | 4.22 |
| `danger` on the problem background | 4.5 | 4.69 | 5.06 | **4.18** |
| `text` on the prompt remove button | 4.5 | 8.31 | 8.26 | 8.27 |
| `on-accent` on accent and its hover; `person-ink` on accent | 4.5 | 5.55 | 7.70 | 7.70 |
| `accent` on five surfaces | 3.0 | 3.86 | 5.19 | 5.21 |
| `edge` on canvas | 3.0 | 3.41 | 3.73 | 4.13 |
| `input-edge` on canvas | 2.0 | 2.05 | 2.04 | **1.00** |
| Canvas dot on canvas | 1.15 | 1.21 | 1.21 | **1.03** |
| Each surface against the one below it, always lighter | 1.08 | 1.09 | 1.09 | **1.01** |
| Scene minor grid on canvas | 1.35 | 1.42 | 1.42 | 1.50 |
| Minimap outline on HUD | 3.0 | 6.41 | 8.32 | 7.65 |
| `text-dim` against `text-faint`; `text` lighter than `text-dim` | 1.3 | 1.36 | 1.33 | 1.33 |
| Luminance of every surface, maximum | 0.06 | 0.032 | 0.035 | 0.034 |

The counterexample is Deep Sea with surfaces `#303030` to `#343434`, `edge` `#909090` and `input-edge` `#303030`. It becomes a fixed test and must fail for the four bold reasons.

Only the hover floor promises no regression relative to the shipped theme. Compute it without rounding (approximately 3.7833). Input links and dots use floors of 2.00 and 1.15 against shipped ratios of 2.05 and 1.21. These floors do not establish WCAG AA compliance.

### 5.4 Apply and fall back

- The client runs the gate before saving a choice and whenever it applies one. It clears earlier overrides and sets all variables together, or none.
- A refused theme names its first failing pair. If the active theme becomes invalid, the default returns at once and Settings says why.
- Forced-colors mode removes theme overrides. Theme colors are not cached in the browser, so default colors may show briefly at startup.

## 6. Capability 2: output speed

### 6.1 What each agent can show

| Agent | Live and first output | Turn average |
|---|---|---|
| Codex | Yes, from native text deltas | Yes, with complete usage |
| ACP: DeepSeek, Antigravity, MiniMax, CodeBuddy | **Yes, from raw message chunks** | Only when the prompt result reports usage; the documented DeepSeek pilot did not |
| Claude | No; it sends complete blocks | Yes, with complete usage |

ACP support covers the shared runtime, so all four agents use one path. How finely each one splits its text has not been measured. An agent that sends a reply in one or two large chunks shows no live number (§6.4).

### 6.2 `TurnClock`

One monotonic clock per **dispatch**, created by `SessionService` in `workbench-core` and passed to the adapter with the turn. It exists only while a view that uses `metrics.outputSpeed` is placed; studiod injects that answer, so core knows nothing about plugins.

- **Start** for Codex and ACP at prompt send, excluding process startup, session loading and history replay. Claude passes prompt and resume options to the SDK before initialization. Start at that call and label the interval **SDK elapsed time**, including startup. Omit the average if this boundary is uncertain. Stop at the result before cleanup.
- **Pauses** are keyed `tool:<id>` or `approval:<id>`. Active time is elapsed time minus the **union** of pauses, so overlaps are subtracted once. Approvals pause from entry into the pending map until any resolution; automatic replies never enter it.
- **Close** exactly once: on result, rejection, interruption or termination, and before any session cleanup. Late callbacks are ignored.
- **Reset only on redispatch.** A retry inside one dispatch keeps the clock running, so elapsed time matches the reported usage.
- **Uncertainty** removes active time: an unfinished pair, a tool that completes without a reported start, or model text while a tool is open. Compactions and turns that did not complete produce no timing.

### 6.3 Live measurement

The clock also computes the live rate, inside the daemon. Adapters give it the text of each **new piece**, never an accumulated message, and only numbers leave it.

**ACP path** (`workbench/core/src/acp/runtime.ts`)

1. **Measure on arrival.** Guard the session ID, lifecycle and an explicit prompt-sent flag. `run.sent` exists only for certain profiles. At the wire boundary, merge each incoming tool patch into `run.toolCalls` once, then measure transitions and raw text before buffering. Replay after acceptance skips both merging and measurement. Early chunks keep their original arrival time.
2. **Use the raw chunk.** `agent_message_chunk` with text content passes `update.content.text`. `translate.ts` joins chunks into growing revisions of one entry; those revisions are never measured.
3. **Thoughts are not visible text.** `agent_thought_chunk` can set first output, but never adds to speed.
4. **Tools.** The merged status in `run.toolCalls` drives the clock: `pending` ends the segment, `in_progress` starts a pause, `completed` or `failed` ends it.
5. **Finish.** Close on early rejection too, and at the top of `finish` and `terminate`, before the session closes and the process stops.

ACP text still reaches the chat only as durable entries. Sending it as `events.transient` too would add a second text path, so this design does not.

**Codex path.** Deltas are stamped on arrival. Backlog entries are measured with that stamp only after their native thread and turn match this run. Synthetic separators are skipped. Native item start and completion, including file changes, drive tool pauses.

**Claude path.** Use the SDK boundary above, track `tool_use` and `tool_result` pairs, union tool waits with actual pending approvals and keep one clock across internal retries.

**Segments.** A rate never spans a gap. A new segment starts, and all samples are cleared, on a tool, an approval, a retry, a new message ID or silence expiry. Item IDs alone are not enough, because Codex does not promise a new one after each tool and ACP may omit message IDs. While any pause is open, or when a piece cannot be assigned to a segment, there is no live number.

### 6.4 Metrics

| Metric | Definition |
|---|---|
| `speed.live` | Estimated tokens per second of visible text, always shown with `≈` |
| `speed.average` | `1000 * outputTokens / activeMs`: **turn throughput**, including model wait and possibly unseen reasoning |
| `latency.firstOutput` | Prompt sent to first non-blank text or reasoning |
| `usage.outputTokens`, `time.active` | Reported output tokens; `activeMs` |

- **Live** covers the last 3 seconds of the current segment. It counts text after the first piece and divides by the time since it. It needs at least 3 pieces and 500 ms. The token estimate uses a fixed rule for CJK and other scripts, checked against recorded samples before release.
- **Expiry:** after 2 seconds without text the number disappears. A tool or approval hides it at once.
- **Average** needs a completed turn, an output count the agent actually sent that is above zero, no `partial` mark, and `activeMs` of at least 500. Live and average are never combined.

### 6.5 Data added

```ts
/** Transient, numbers only: at most one per second per turn, plus one when the live value ends */
export const TurnSpeed = z.strictObject({
  sessionId: Id, turnId: Id,
  live: z.number().positive().nullable(),
  firstOutputMs: z.int().nonnegative().optional(),
})
/** Beside usage on turn_ended and turn.stateChanged; omitted when empty */
export const TurnTiming = z.strictObject({
  activeMs: z.int().positive().optional(),
  firstOutputMs: z.int().nonnegative().optional(),
}).refine(t => t.activeMs !== undefined || t.firstOutputMs !== undefined)
```

- Register `events.turnSpeed` separately, widen the host transient union and branch in the gateway before the transcript fallback. Bypass activity recording, persistence and draft merging. Leave `TransientEvent` unchanged. Validate the payload before updating the client store keyed by project, session and active turn. Send at most one positive update per second. On pause, end or two seconds of silence, cancel queued positives and immediately send one null. Clear on switch or disable. Drop stale values after 2.5 seconds even if the connection fails.
- `timing` is separate from `usage` because `TurnUsage` is strict. Each is validated on its own, only at terminal states. The `turn.stateChanged` payload also gains optional `sessionId`; the client deduplicates by `seq`.
- **Retention:** `usage` and `timing` stay in the project's SQLite event log. Live values and displayed rates are temporary. Telemetry does not change.

## 7. Implementation

### 7.1 Slices

No new workspace package, dependency, migration or boundary rule.

| Slice | Files | Done when |
|---|---|---|
| **1. Loader, catalog, settings** | `protocol`: `plugins.ts`, `methods.ts`, `method-scopes.ts`, `events.ts`, `runtime.ts`. `studiod`: `plugin-loader.ts`, `src/plugins/<id>/plugin.json`, `gateway.ts`, `main.ts`, `build.mjs`. `web`: `Plugins.tsx`, `plugins.css`, `SettingsNav.tsx`, `ProviderSettings.tsx`, `LocaleApp.tsx`, `settings-icons.tsx`, `messages.ts` | Every recovery row in §2.4 and two-window updates pass; Agents, disabled daemons and reserved surfaces are refused |
| **2. Themes** | `ui-kit`: `theme-contract.ts`, `theme.css`, `theme-contrast.test.ts`. `web`: `plugin-theme.ts`, `app.css`. `canvas/ui`: `canvas.css`. `scene/ui`: `scene.css`, `SceneViewport.tsx` | The counterexample is refused; switching works with a scene open; the default look is unchanged |
| **3. Speed and chat** | `protocol`: `usage.ts`, `events.ts`. `workbench/core`: `turn-clock.ts`, `runtime-port.ts`, `session-service.ts`, `acp/runtime.ts`. Codex and Claude adapters. `studiod`: `space-host.ts`, `gateway.ts`. `ui-kit`: `SlotErrorBoundary.tsx`. `workbench/ui`: `SessionPanel.tsx`, `session.css`. `web`: `plugin-views.tsx`, `space.ts` | Fake Codex, Claude and ACP agents produce every row of §6.1 and each missing-value reason |
| **4. Canvas and sidebar** | `canvas/ui`: `CanvasView.tsx`, `canvas.css`. `web`: `PluginSidebar.tsx`, `plugin-sidebar.css`, `use-edge-resize.ts`, `dock-layout.ts`, `RightDock.tsx`, `App.tsx`, `app.css` | Existing dock tests pass unchanged; resize, collapse, blur, project switch and no-room cases pass |

- **Layering:** `ui-kit` stays free of `protocol`, and holds plain color math plus a defaults table that a test keeps equal to `theme.css`. `web` renders every view and passes it to chat and canvas as a slot. The host already imports the CSS in `apps/web/src/client/main.tsx:1`.
- **Packaging:** the daemon build copies `src/plugins` to `studiod/dist/plugins`, which ships outside the ASAR archive. Check source and packaged layouts.
- **Screenshots for the owner before merge**, in both languages: Settings; chat chip and popover; canvas chip; sidebar at 240, 280 and its widest; collapsed; beside the open right dock; the no-room popover at 1280 px; Deep Sea with a scene open.
- **Docs in the same changes:** the RFC, both READMEs, `docs/plugins.md` for authors, and `docs/lessons/` for any trap found.
- **Before release**, with maintainer approval, check how finely each real ACP agent splits its text.

### 7.2 Out of scope

Plugin code, light themes, zip import, a marketplace, signing, automatic updates, project-level plugins, Agent-callable plugin methods, Claude live speed, speed history, cost estimates, custom fonts, icons or CSS, and moving or floating the sidebar.

## 8. Architecture triad

### 8.1 Impact and invariants

Impact: local plugin files, one settings row, durable turn timing, root theme variables, and new slots in chat, canvas and the app frame. Permissions, generation and canvas data do not change.

1. **Plugin content never executes, and a local plugin is active only with bytes the author reviewed.** Bundled plugins may change with an app update under §2.5.
   Assertion: tests feed code fields, CSS functions and duplicate keys, change the source after preview, and stop the daemon between every swap step.
2. **A bad plugin cannot hide a bundled or granted one, or make the app unusable.** Ungranted folders may be left out when limits are reached.
   Assertion: with 300 broken folders, bundled and granted plugins load; the §5.3 counterexample is refused; a throwing view removes only its slot.
3. **A speed appears only when its inputs were measured, and no text is counted twice.**
   Assertion: ACP tests replay an early backlog and compare the measured text with the final message; clock tests cover overlaps, retries, late callbacks and short turns.

### 8.2 Failure counterexamples

| Case | Expected result |
|---|---|
| Source folder changes between preview and commit | The reviewed bytes are installed |
| `plugin.json` is a symlink, a named pipe, a hard link or 10 MB | Refused without blocking or reading past the limit |
| Power loss during a first install, or an unknown folder at the destination | §2.4 recovery; unknown content is never overwritten |
| An Agent on Windows edits an active local plugin | At the next scan the digest differs and the plugin stops |
| A setting specifies an unknown key, wrong type or unlisted option | Refuse it without updating the revision |
| A theme has readable text but invisible input links | Refused, naming `input-edge` on the canvas |
| An ACP agent sends 40 chunks before the turn is accepted | Each is counted once, at its arrival time |
| An ACP agent calls a tool in the middle of a message | Live speed disappears, then restarts in a new segment |
| The window loses focus while the sidebar edge is held | The drag ends, the width is saved, and nothing follows the pointer |
| The right dock is widened until the sidebar no longer fits | The sidebar closes when the pointer lifts and returns when room does |
| Hosted web, or a daemon without plugin support | No plugin surfaces or calls; default theme |

### 8.3 Rollback

- **Author:** choose Default and clear "Show in". Files stay in place.
- **Operator:** `VIS_PLUGINS=off`, read in `studiod/src/main.ts` before the daemon initializes. Both roots are skipped, `plugins.*` is refused, and availability is not sent. A running daemon keeps its earlier setting, so **restart the daemon**.
- **Release:** revert the slices in reverse order. The settings row, folders, sidebar preference and optional fields need no cleanup.

## 9. Locked owner decisions

| # | Decision | Recorded in |
|---|---|---|
| 1 | **Phase 1 is declarative only.** Plugin code waits for an isolated Phase 2 runtime | §2.7, §3 |
| 2 | **Both reference plugins ship with the app, off by default** | §2.2, §2.5 |
| 3 | **ACP agents show live speed and first output in Phase 1**, alongside Codex | §6 |
| 4 | **Display surfaces are designed together:** chat, canvas, a dedicated plugin sidebar that resizes by dragging and collapses, and popover or modal overlays | §4 |

**How decision 4 was applied:** dragging changes the sidebar's width only, and the sidebar stays on the left. Moving it to another side or floating it was evaluated and rejected in §4.4. The modal stays reserved. No open question blocks implementation.
