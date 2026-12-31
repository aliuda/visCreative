# Write a local plugin

A plugin is one UTF-8 file named `plugin.json`. The app reads its data and renders the controls. Version 1 can never run code, load a script, contact a service or accept CSS.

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
3. Search by name or filter the installed cards by **Themes** or **Views**. Open a card to see its source, permissions, settings and diagnostics. Choose a theme or tick a view's destination to grant access. Themes apply immediately. Try the included **Deep Sea** theme without importing anything. A refused theme names the first pair to check. Forced colors temporarily override your choice. View placements are saved for the upcoming metric displays.

To install by hand, put the folder under `<dataDir>/plugins/` and choose **Reload**. Editing an installed file suspends the plugin on the next scan. Review the capabilities before choosing **Use this version**. Restoring the original bytes also restores the grant. Disable a plugin to clear its placements and keep its settings. Removing a local plugin revokes its grant and moves the folder to `<dataDir>/plugins-recovery/`.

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

## Fix a refused manifest

- Match the folder name exactly. Use two to four lowercase segments separated by dots, up to 96 characters in total. Use letters, digits and interior hyphens. Avoid `vis.` and Windows device names such as `con.theme`.
- Use plain text with an English name. You may add a `zh-CN` translation. Keep names within 60 characters and descriptions within 240.
- Use at most 64 KiB and eight levels of JSON. Remove repeated keys and unknown fields. Use a regular file and real folders without links.
- List exactly the capabilities you use. A plugin may include up to eight themes and four views with distinct IDs. Theme colors must be six-digit hex values such as `#edf5ff`. Omitted colors use the built-in defaults.
- A view requires `metrics.outputSpeed` and at least one chip or panel. Pair a chat popover with the chat chip and an overlay popover with the canvas chip. The author chooses each location. A fifth sidebar panel or a modal is refused.

See the [view example](rfc/0067-custom-plugins.md#21-manifest), [color keys](rfc/0067-custom-plugins.md#52-color-surface) and [contrast checks](rfc/0067-custom-plugins.md#53-gate). To disable the feature for the whole app, restart the daemon with `VIS_PLUGINS=off`.
