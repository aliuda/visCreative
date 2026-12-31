# Write a local plugin

A plugin is one UTF-8 file named `plugin.json`. The app reads its data and renders the controls. Version 1 can never run code, load a script, contact a service or accept CSS. Plugins apply across local projects. Hosted web and the cloud canvas have no plugin controls.

## Try the included plugins

Open **Settings → Plugins**. Both included plugins start off. Search the installed cards or filter by **Themes** or **Views**. Open a card to see its settings, permissions, source and diagnostics. A broken plugin has its own **Needs attention** entry.

- **Deep Sea** applies a dark blue palette. **Reset to default theme** restores the original colors. System forced colors temporarily override either choice.
- **Output speed** follows the open session. Choose **Chat**, **Canvas** or **Sidebar**, in any combination, before sending a message. Changes save immediately. Selecting a new chat or canvas display replaces the one named beside that checkbox.

Click the number in the chat heading or at the bottom left of the canvas for details. These displays make way for other controls when space is tight. Drag the left sidebar’s edge to resize it. The header button reopens a collapsed sidebar or shows the panels in a popover in narrow windows.

Codex and ACP can show an estimate marked **≈** when at least three pieces of text arrive over half a second or more. Tool calls and approval waits clear it. The last turn’s average divides reported output tokens by active seconds, excluding measured waits. It requires complete usage and at least half a second of reliable active time. Claude reports no live speed or first output, and its elapsed time includes SDK startup. Check **Runtime status** on the plugin’s detail page for missing figures.

## Try a theme

Create a folder named `example.harbor` and save this as its `plugin.json`.

```json
{
  "apiVersion": "vis.plugin/1",
  "id": "example.harbor",
  "version": "1.0.0",
  "name": { "en": "Harbor" },
  "capabilities": ["theme"],
  "contributes": {
    "themes": [{
      "id": "blue",
      "name": { "en": "Harbor blue" },
      "base": "dark",
      "colors": { "text": "#edf5ff" }
    }]
  }
}
```

1. Open **Settings → Plugins → Import folder** and pick `example.harbor`. Review the name, version and requested capabilities. The publisher prefix is a label anyone can choose.
2. Install the preview. Only the reviewed manifest is copied. If the original changes, preview it again to install the new bytes.
3. Open the **Harbor** card and choose **Harbor blue** to grant access and apply the theme. If a palette fails one of the 16 contrast and brightness checks, the detail page names the first pair to check.

To install by hand, put the folder under `<dataDir>/plugins/` and choose **Reload**. Editing an installed file suspends the plugin on the next scan. Review the capabilities before choosing **Use this version**. Restoring the original bytes also restores the grant. Disable a plugin to clear its placements and keep its settings. Removing a local plugin revokes its grant and moves the folder to `<dataDir>/plugins-recovery/`.

## Write a view

Copy the [Output speed manifest](../services/studiod/src/plugins/vis.output-speed/plugin.json) into a folder such as `example.speed` and change the top-level `id` to match. Rename the plugin and view so you can tell them apart from the included plugin. Keep only the [surfaces](rfc/0067-custom-plugins.md#41-catalog) and [metrics](rfc/0067-custom-plugins.md#64-metrics) you want. For example, a sidebar-only view needs just `"sidebar.panel": { "rows": ["speed.live", "speed.average"] }` inside `surfaces`. Import it and choose **Sidebar** on its detail page.

## Declare a setting

An optional `settings` array beside `capabilities` describes up to 16 controls. The host saves each change immediately. Settings cannot run code or grant access. They affect only behavior the app supports.

```json
{
  "settings": [
    { "key": "show-live", "type": "boolean", "label": { "en": "Show live speed" }, "default": true },
    {
      "key": "format", "type": "select", "label": { "en": "Display" }, "default": "full",
      "options": [
        { "value": "full", "label": { "en": "Full" } },
        { "value": "short", "label": { "en": "Short" } }
      ]
    }
  ]
}
```

Use distinct keys of 1–48 lowercase letters, digits or hyphens. Labels follow the name rules. Each field can include a localized `description`. A select needs 1–16 distinct option values of up to 64 characters and a default from that list. A checkbox needs a Boolean default. Removing the plugin clears its saved settings.

The host recognizes four Boolean keys for speed views. Set `show-live`, `show-average` or `show-first-output` to false to hide that figure. Turning off `show-tokens-time` hides both output tokens and active time. These choices apply to every view in the plugin. Other fields, including the example `format` select, save a preference without changing how the host renders a view.

## Fix a refused manifest

- Match the folder name exactly. Use two to four lowercase segments separated by dots, up to 96 characters in total. Use letters, digits and interior hyphens. Avoid `vis.` and Windows device names such as `con.theme`.
- Use plain text with an English name. You may add a `zh-CN` translation. Keep names within 60 characters and descriptions within 240.
- Use at most 64 KiB and eight levels of JSON. Remove repeated keys and unknown fields. Use a regular file and real folders without links.
- List exactly the capabilities you use. A plugin may include up to eight themes and four views with distinct IDs. Theme colors must be six-digit hex values such as `#edf5ff`. Omitted colors use the built-in defaults.
- A view requires `metrics.outputSpeed` and at least one chip or panel. Pair a chat popover with the chat chip and an overlay popover with the canvas chip. The author chooses each location. A fifth sidebar panel or a modal is refused.

See the [view example](rfc/0067-custom-plugins.md#21-manifest), [color keys](rfc/0067-custom-plugins.md#52-color-surface) and [contrast checks](rfc/0067-custom-plugins.md#53-gate). To disable the feature for the whole app, restart the daemon with `VIS_PLUGINS=off`.
