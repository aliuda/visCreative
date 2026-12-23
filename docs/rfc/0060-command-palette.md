# RFC 0060: Command palette and canvas zoom keys

Status: implemented (2026-12-22). Extends the shortcut list of [RFC 0016](0016-canvas-organization.md) and the undo controls of [RFC 0020](0020-ui-polish-batch2.md).

## Problem

The canvas, the timeline and the writing page each have their own toolbar and keys. An author who knows the name of an action still has to know where its button is, and the canvas had no keys for zooming.

## What it is

`⌘K` on macOS and `Ctrl+K` elsewhere open one search field over whatever view the author is in. It lists that view's actions, then recently used ones, then the app's own. Every action is found by its name in English and in Chinese, whichever language the interface uses, and by a few synonyms.

The palette adds no new way to edit. Each command calls the function its button or key already calls, with the same conditions: a read-only role is not offered canvas undo, and a timeline in a save conflict takes no edits. Undo in the timeline steps the timeline's own history, never the canvas history. No command shows a provider key or any other secret; Settings only opens the settings.

## Registry

`packages/ui-kit/src/commands.ts` depends on no feature package. A `Command` has an `id`, a `scope` (`global`, `canvas`, `timeline` or `writing`), a `label`, `keywords`, an optional `shortcut` for display, an optional `enabled()` and `run()`.

- `register` throws on a duplicate id and then registers none of the batch. `list(scope)` returns that scope, then global.
- Components register through `useCommands` while they are mounted. Commands always run the closures of the latest render.
- The palette opens in the first of timeline, writing and canvas that has commands registered, and in global otherwise. A hidden or covered canvas registers none.
- `CommandPaletteProvider` holds the registry, the palette and the shortcut. Inside another provider it only passes through: a cloud project uses the app's palette, and on the website it brings its own.
- `enabled()` is read when the palette opens and again right before running. The full list leaves out what cannot run; a search still shows it, dimmed.

Matching is a substring of the label or keywords, then letters in order within one phrase. There is no fuzzy-search dependency. The last five commands are remembered in the browser under `vis.palette.recent`, by id only.

## Keys

Highest first:

| Level | Owner | Rule |
|---|---|---|
| 1 | Input method composition | Nothing else acts |
| 2 | Open palette | Keeps every key. The timeline's and the overlay layer's window listeners also return early |
| 3 | Other modal dialogs | The palette shortcut does nothing. The previz and scene editors count as such |
| 4 | Text fields and CodeMirror | Keep their keys, including `Ctrl+K` on macOS, which deletes to the end of the line. The palette shortcut still opens |
| 5 | Full-screen editor (timeline, writing) | Its own shortcuts; `Mod 0` in the timeline stays Fit |
| 6 | Canvas | `Mod +`, `Mod -`, `Mod 0` (100%), `Shift 1` (fit all), `Shift 2` (fit selection), only while the canvas is on screen |
| 7 | Global | `Mod K`, `Mod ,`, `Mod ⇧ O`, `Mod ⇧ B`, `Mod \`. `Mod ⇧ B` does nothing while an editor covers the board |

The shortcut listens on `window` in the capture phase, because the writing page stops its key events. The provider adds that listener once, before any editor or panel adds its own, so an open palette also outranks panels that capture Escape.

A full-screen editor is `aria-modal`, like a dialog. The writing page beside the Agent sessions is not, and carries `data-covers-app` instead: the app's commands count as covered, except those of the dock ([RFC 0031](0031-manuscript.md#agent-sessions-beside-the-page-2026-12-23)). The part that registers commands carries `data-command-scope`; an `aria-modal` element without that mark blocks the palette. A dialog inside such an editor has no mark, so it blocks as well.

Choosing a command closes the dialog, gives the focus back, checks `enabled()` again and then runs. An action that opens a dialog or a file picker therefore starts from where the author was. A canvas prompt saves on blur and draws its text again, which drops the selection, so the palette also puts the caret back at its old offset. While that save runs the prompt is read only and cannot take the focus; the palette then waits up to five seconds for it, unless the author clicks or focuses something else first.

## Not included

- A shared stack of key scopes. "Is a modal open?" is still written separately in the dock and in Home.
- Clip menus, media bin and inspector controls of the timeline. Its toolbar and header are covered.
- Commands inside the previz and scene editors, or on single nodes.
- Custom shortcuts.
