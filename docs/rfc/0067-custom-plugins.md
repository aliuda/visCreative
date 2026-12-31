# RFC 0067: Custom plugins

Status: Implemented (Phase 1, slices 1–4). See the [author guide](../plugins.md).

## 1. Summary

**Settings → Plugins** is the local Plugin Center. Its first page lists installed plugins. The detail page for each plugin shows its settings, permissions, source and diagnostics. Changes apply across local projects without a restart.

The app ships with two plugins, both off by default. They use the same manifest and loader as local plugins.

- **Deep Sea** (`vis.deep-sea`) supplies a dark theme. Authors can customize 18 color keys. The host checks the result for readable text, visible lines and distinct surfaces.
- **Output speed** (`vis.output-speed`) shows the open session’s numbers in chat, on the canvas and in a resizable left sidebar. Authors choose the locations and figures. Codex and ACP can show live estimates and time to first output. Claude sends complete blocks. A turn average requires complete usage and reliable timing.

The app reads one `plugin.json` per folder. Version 1 is permanently declarative. Only the host can measure new metrics, render controls or define behavior.

## 2. Package and lifecycle contract: `vis.plugin/1`

### 2.1 Manifest

The included [Output speed](../../services/studiod/src/plugins/vis.output-speed/plugin.json) manifest declares all five active surfaces. To use it locally, change the ID and folder name to an unreserved name such as `example.speed`.

```json
{
  "apiVersion": "vis.plugin/1",
  "id": "vis.output-speed",
  "version": "1.0.0",
  "name": { "en": "Output speed", "zh-CN": "输出速度" },
  "description": { "en": "Show estimated live output speed and reported turn statistics.", "zh-CN": "显示实时输出速度的估算值和上报的回合统计。" },
  "capabilities": ["metrics.outputSpeed"],
  "settings": [
    { "key": "show-live", "type": "boolean", "label": { "en": "Show live speed", "zh-CN": "显示实时速度" }, "default": true },
    { "key": "show-average", "type": "boolean", "label": { "en": "Show turn average", "zh-CN": "显示上一轮平均" }, "default": true },
    { "key": "show-first-output", "type": "boolean", "label": { "en": "Show time to first output", "zh-CN": "显示首次输出耗时" }, "default": true },
    { "key": "show-tokens-time", "type": "boolean", "label": { "en": "Show output tokens and active time", "zh-CN": "显示输出 Token 和活跃用时" }, "default": true }
  ],
  "contributes": {
    "views": [{
      "id": "speed",
      "name": { "en": "Output speed", "zh-CN": "输出速度" },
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

Missing values use the declared defaults. Values are local to the plugin. A setting cannot grant a capability, place a view or define new behavior. The host recognizes four Boolean keys for speed views. Each defaults to true in Output speed. A false value hides the corresponding metrics across that plugin’s chips, popovers, panels and runtime status. An undeclared key hides nothing. Other keys and select values are stored without affecting these displays.

| Boolean key | Metrics |
|---|---|
| `show-live` | `speed.live` |
| `show-average` | `speed.average` |
| `show-first-output` | `latency.firstOutput` |
| `show-tokens-time` | `usage.outputTokens`, `time.active` |

### 2.2 Roots

| Folder | Use |
|---|---|
| `studiod/dist/plugins` | Bundled, read-only, resolved relative to the daemon module |
| `<dataDir>/plugins` | Local plugins |
| `<dataDir>/plugins-staging` | New content before it moves into place |
| `<dataDir>/plugins-recovery` | Replaced and removed plugins. Never discovered. Keep the newest three manifest-only backups per ID. Leave folders with additional author files intact |

The data folders are siblings on one volume, so moves are renames. The daemon refuses links and junctions and records folder identity at startup. It checks the roots, **each plugin folder and each picked source folder** before and after use. If a root changes identity, local plugins turn off and Settings says why.

### 2.3 Discovery

The daemon scans at startup and on `plugins.rescan`, which runs when Settings > Plugins opens or the author presses **Reload**. It skips regular desktop metadata files (`.DS_Store`, `Thumbs.db` and `desktop.ini`) before counting entries. A directory named `desktop.ini` is still a candidate. There is no `fs.watch`.

1. Load bundled plugins. They have their own capacity.
2. Load local plugins that hold a grant (§2.5), directly by ID.
3. Fill the remaining slots out of 64 local folders in ID order. Past 256 folder entries, skip this step and report the overflow.

Manifests open read-only, without following links or blocking on special files. The open handle must be a regular file with one hard link, and the read stops at 64 KiB plus one byte whatever size the file reports. Where the platform lacks those flags, as on Windows, identity is compared before and after opening.

One bad plugin never breaks another. A problem is a fixed code plus a path of known field names and indices. Unknown field names, file contents and absolute paths are not echoed. Diagnostics stop at 8 problems per entry and 64 entries.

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

Clean up daemon-created staging folders after recovery. Preserve any unexpected content. **Remove** checks the digest the author saw, moves the folder to recovery, and clears its grant, placements and configuration. A pending removal with an empty destination and a matching backup finishes the removal. A pending removal with the old folder still present leaves it installed.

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
- **Availability is positive and daemon-controlled.** Local `preferences.get` can return `plugins: { available: true }`. If it is missing, there is no Settings entry, no `plugins.*` call, no plugin surface, and the default theme. Hosted web has no Plugin Center. The client also suppresses plugins while the cloud canvas is open.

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
  The chip yields space to the session tabs, including at the 320 px dock minimum. A missing value leaves no gap. If a popover is already open when the value disappears, the chip shows a dash until the reader closes it.
- **Popover:** top layer, so the panel cannot clip it. Escape closes it and focus returns to the chip. No header icon is needed.

### 4.3 Canvas

The canvas reserves space for its existing controls.

| Position | Occupied by |
|---|---|
| Top left, center, right | History; view switch, organize bar and pipeline result; collaboration strip |
| Bottom center, bottom right | Toolbar; zoom controls with the minimap above |
| **Bottom left** | Free while the canvas is at least 951 px wide. Below that the toolbar moves here |

- `canvas.hudChip` sits at the **bottom left**, at most 160 px wide, in the existing island style, and shows the open session's value.
- It hides when the canvas is narrower than 951 px, when a floating dock sets `data-canvas-room`, or when it would touch another `[data-canvas-obstacle]` such as the onboarding card.
- Measure the proposed chip rectangle against sibling obstacles across the nearest `[data-canvas-surface]`, excluding the chip itself and selected content. Allow an 8 px gap. Keep its `data-canvas-obstacle="bottom"` element mounted at zero size while hidden. A floating toolbar already open observes only obstacles that existed when it opened. Remeasure when obstacles or the workspace move.
- `CanvasView` accepts one optional `hudSlot` prop and knows nothing about plugins.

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

**Reliable dragging.** The right dock and the sidebar share `useEdgeResize`.

- Pointer capture keeps the drag active outside the window or over media. Only the initiating pointer can move or end it.
- Reverse drag and arrow directions for the left edge. Keep the right dock’s split-pane drag division. Width stays inside the component until the pointer lifts, then saves once.
- A project switch or closing the panel drops the drag.
- Window blur, a cancelled pointer, or a move with no button pressed also ends it. The last width is saved.

**Persistence.** `localStorage` key `vis.pluginSidebar` holds only `open` and `width`. It is one value for all projects, because plugins are global. It holds no plugin content. Invalid values fall back to open at 280 px.

**Other views.** The writing overlay keeps the underlying canvas budget unchanged. It makes the app header inert. The writing toolbar accepts an optional generic `sideControl` from the host, so the web app can supply the same sidebar toggle there and return focus to it. The timeline, media preview and other modal editors cover the sidebar and suspend plugin popovers. Escape dismisses an open popover before the canvas handles it. Space inside a popover cannot open a canvas preview. The hosted browser app and cloud canvas have no sidebar.

**Rejected movements.** Dragging to the right edge would affect the dock, the Team panel, the floating-dock inset and the split threshold. Free floating would cover nodes and compete with every canvas obstacle.

### 4.5 Settings > Plugins

The two-level Plugin Center occupies the existing Settings content pane. Its installed catalog and detail page share selection and revision state. All buttons are non-submitting. Search and other inputs cannot submit the surrounding form. Copy lives in both languages in `messages.ts`.

**Installed catalog.** Show one card per plugin, including a plugin that offers several themes or views. Search locally and filter by All, Themes or Views. Each card identifies source, version and contribution types, previews theme swatches, summarizes active placements and offers a quick toggle. Import folder and Reload remain in the header. A future marketplace can sit beside the installed catalog. There is no inactive tab or link for it today.

**Plugin detail.** Open a subpage in place, with a back link to Plugins. Show name, ID, version, source and description with an enable or disable control. Only local plugins offer Remove. The configuration panel lists each theme’s palette, the 16-check result and a way to choose the theme or restore the default. Show only the destinations each view declares. Render declared settings as host controls and save edits immediately. The side panel shows runtime status, diagnostics, permissions and the source. Identify bundled plugins and show a relative folder for local ones. Never convey publisher verification.

**Choice.** A quick enable can place an unambiguous contribution. Offer the detail page when the author needs to choose a contribution or destination. Before replacing a single-view placement, name the displaced view. A checkbox changes only its surface and preserves all others. Refuse a fifth sidebar panel in both client and daemon. Disabling clears only this plugin's placements. Author approval of a changed plugin is explicit.

**Diagnostics.** Show a broken plugin as its own card with a diagnostic detail. A local invalid manifest can still be removed if the daemon could safely identify its folder and digest. An unsafe file, untrusted name or changed destination cannot be removed using stale or unverified information. Show the first failed contrast pair. For enabled views, Runtime status shows the open session’s figures and explains missing or partial usage, uncertain timing, short turns and missing live text.

## 5. Capability 1: custom themes

### 5.1 Manifest entry

```json
{
  "id": "deep-sea",
  "name": { "en": "Deep Sea", "zh-CN": "深海" },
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

| Color | Derived from | Default appearance |
|---|---|---|
| Accent fill, focus, selected node border | `accent`; the soft accent is `accent` at 18% | Tokens |
| Canvas dot | `surface-card` | `#242424` |
| Thumb and island gradients | Modal and HUD surfaces, 2 to 3% lift | Fixed grays |
| Scene minor grid, opaque | `surface-canvas` with 12.7% white | `#303030` in `scene.css` |
| Problem background on a card | `danger` at 12% over `surface-card` | Fixed tint in `canvas.css` |
| Prompt input remove button | `surface-modal` with 7% white | `#404040` in `canvas.css` |
| Minimap outline | `accent-text` | `#a5a8ff` in `canvas.css` |

The last four use named tokens. `SceneViewport.tsx` reads the grid token and redraws when the root style or forced-colors mode changes. The grid stays opaque because Three.js ignores alpha.

**Protected**

- Media: alpha checkerboard, `on-media`, `scrim`, media backing, minimap mask and media fills.
- Meaning: `sovereign`, `person-*`, and all eight canvas frame colors. The base stylesheet fixes `gray`, `green`, `amber` and `red` at their original values so theme changes cannot alter them.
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

The counterexample is Deep Sea with surfaces `#303030` to `#343434`, `edge` `#909090` and `input-edge` `#303030`. The regression test requires all four failures in bold.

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

At dispatch, `SessionService` asks an injected `isSpeedMonitorActive()` callback whether to pass a monotonic clock to the adapter. Studiod checks for any granted, placed view using `metrics.outputSpeed`. Placing the first view enables measurement from the next dispatch. Removing the last placement closes current monitors. The workbench core has no plugin dependency.

- **Start** for Codex and ACP at prompt send, excluding process startup, session loading and history replay. Claude passes prompt and resume options to the SDK before initialization. For Claude, the display labels the interval **SDK elapsed time**, including startup, less measured pauses. The adapter supplies timing only with complete usage and a positive output count. Stop at the result before cleanup.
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

- **Live** covers the last 3 seconds of the current segment. It counts text after the first piece and divides by the time since it. It needs at least 3 pieces and 500 ms. Each Han, hiragana, katakana or Hangul code point counts as one estimated token. Each other code point counts as a quarter. The clock preserves fractions across pieces and stores only timestamps and counts. This estimate is independent of the Agent’s tokenizer.
- **Expiry:** after 2 seconds without text the number disappears. A tool or approval hides it at once.
- **Average** needs a completed turn, an output count the agent actually sent that is above zero, no `partial` mark, and `activeMs` of at least 500. The Output speed chips use live speed while a turn runs and the average when idle. If live speed is switched off, the chips stay hidden during the turn. The rows keep the last turn’s average, output tokens and active time separate from current live speed and first output.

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

- The gateway validates `events.turnSpeed` and routes it only to subscribed UI clients in the project, before the transcript fallback. `TransientEvent` stays unchanged. Live values bypass activity recording, persistence and draft merging.
- The daemon sends at most one positive update per second per turn. A segment boundary or turn end cancels any queued positive update and clears a visible rate immediately with one null.
- The client validates incoming values against the shared protocol and ignores unknown sessions. A new snapshot prunes removed sessions and their timers. The cache retains up to 32 completed sessions, protecting displayed sessions from eviction and tracking active turns separately. It clears the store on project change, disconnect or disable, and drops a stale live value after 2.5 seconds even if the clearing event never arrives.
- The daemon validates terminal `timing` independently of strict `TurnUsage`. A monitored terminal `turn.stateChanged` can also carry `sessionId`. The client deduplicates by `seq`.
- The project’s SQLite event log keeps `usage` and `timing`. Displayed rates are temporary. Telemetry does not change.

## 7. Implementation

### 7.1 Implemented slices

No new workspace package, dependency, migration or boundary rule is required.

| Slice | Implementation |
|---|---|
| **1. Loader and Plugin Center** | `packages/protocol/src/plugins.ts` defines the manifest, state and RPC shapes. The daemon handles validation, recovery and consent in `plugin-files.ts` and `plugin-loader.ts`. The web app shares `plugin-catalog.ts` across Settings and the workspace. `Plugins.tsx` renders the catalog and detail page. |
| **2. Dark themes** | `packages/ui-kit/src/theme-contract.ts` holds pure color math and pristine defaults verified against `theme.css`. The web app applies the palette through `plugin-theme.ts`. Canvas and scene controls use derived tokens. |
| **3. Output speed and chat** | `packages/protocol/src/usage.ts` and `events.ts` define timing and the speed channel. The daemon connects the adapters and the clock in `packages/workbench/core` to subscribed clients. The web app’s `space.ts`, `plugin-speed-store.ts` and `plugin-views.tsx` supply the `SessionPanel` monitor. `packages/workbench/ui` provides `MonitorChip` and `MonitorPopover`. |
| **4. Canvas and sidebar** | `packages/canvas/ui` provides `CanvasHud` through the canvas slot. The web app owns `PluginSidebar.tsx`, `dock-layout.ts` and `useEdgeResize.ts`. `packages/writing/ui` accepts the generic `sideControl` through `types.ts` and `WritingEditor.tsx`. |

The web app owns the placement logic and wraps each display in `SlotErrorBoundary`. The daemon build copies `src/plugins` to `dist/plugins` outside the desktop ASAR archive.

[Browser coverage](../../apps/web/e2e/plugin-displays.e2e.ts) exercises the displays and their settings with an isolated daemon and fake Agents. Checking real ACP chunk sizes or calibrating estimates against real Agent runs requires separate maintainer approval.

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

- **Author:** use **Reset to default theme** or **Disable** on the plugin’s detail page. Files stay in place.
- **Operator:** `VIS_PLUGINS=off`, read in `studiod/src/main.ts` before the daemon initializes. Both roots are skipped, `plugins.*` is refused, and availability is not sent. A running daemon keeps its earlier setting, so **restart the daemon**.
- **Release:** revert the slices in reverse order. The settings row, folders, sidebar preference and optional fields need no cleanup.

## 9. Locked owner decisions

| # | Decision | Recorded in |
|---|---|---|
| 1 | **Phase 1 is declarative only.** Plugin code waits for an isolated Phase 2 runtime | §2.7, §3 |
| 2 | **Both reference plugins ship with the app, off by default** | §2.2, §2.5 |
| 3 | **ACP agents show live speed and first output in Phase 1**, alongside Codex | §6 |
| 4 | **Display surfaces are designed together:** chat, canvas, a dedicated plugin sidebar that resizes by dragging and collapses, and popover or modal overlays | §4 |

**How decision 4 was applied:** dragging changes the sidebar's width only, and the sidebar stays on the left. Moving it to another side or floating it was evaluated and rejected in §4.4. The modal stays reserved.
