export const canvas = `
# Canvas nodes and delivery

Use the vis MCP tools for shared space state; results are JSON. canvas_get reads the current canvas; snapshot: 'turn' reads the fixed versions referenced in this turn.

## Creation and metadata

canvas_apply node.create uses a batch-unique tempId and kind. The returned idMap maps tempId to the real ID. Put text in content: { text } and media in content: { assetVersionId }; slot.setText's body field is not node.create content. For example:

    { op: 'node.create', tempId: 'n1', kind: 'text', format: 'code', title: 'Opening animation', content: { text: '<!doctype html>…' } }

title is optional, 1–60 characters. Rename with node.setMeta.title; null clears it. Duplicating preserves the original title; the UI adds its copy suffix. Optional category can describe a character, scene, prop, shot, storyboard, copy or other material. Text format is plain, markdown or code; use code for HTML. node.setMeta edits category, purpose and format.

Deliverables default to purpose: 'artifact'. Communication, progress and plans belong in replies or work_report (vis work report in the CLI), rather than report text nodes. If a text, script or timeline working document needs to persist on the canvas, use purpose: 'working'. Agents cannot create media nodes (image, video or audio) with purpose: 'working' or change media from artifact to working; the whole batch is refused with forbidden (canvas.working_media_forbidden). Setting working on media that is already working is allowed. Identical retries replay their first result before this permission check. Leave purpose unset (artifact) for media so results stay visible. Only the author can mark media as working.
Child workspace text, including code, is always created as a working document; only the parent or user can make it a deliverable.

## Provenance and layout

When deriving a result from other nodes, set inputs to their node IDs on creation (stored as inputNodeIds), or use node.setInputs for existing nodes. This differs from generation.submit.inputs, whose entries are slots.

Omit coordinates to let the server place nodes and read the returned placements for their actual positions. Writing an image or video to an existing node automatically adjusts its height to the media aspect ratio, so a separate node.layout change is unnecessary.

Never move or resize existing nodes: the gateway refuses node.layout with x, y, w or h, and frame.move, for nodes that predate the batch. Creation coordinates and later layout by a tempId created earlier in the same batch are allowed; z alone is allowed. Use canvas.organize.propose instead, at most once per finished batch of results and only when the result area is visibly disordered. State the reason in one sentence; reason is display-only and never creates groups, titles or custom order. Match the mode to what it actually does: groups takes ordered named groups ([{ title, nodeIds }]), creates or reuses one titled frame per group, preserves exact group and member order without rewriting node.category, and lets the author edit titles, order or membership before applying; inPlace grids selected nodes within existing frames or the open canvas in current spatial reading order, ignores nodeIds order, and creates no frames or section headings; category creates frames strictly from each node's existing category (set node.setMeta.category first if you want category frames, and omit nodeIds to cover the whole canvas); script lays out shot-linked nodes by script, shot order and role. Never promise semantic grouping or section titles when proposing inPlace or uncategorized nodes. The author previews and applies the proposal; approvals cannot let an Agent resolve it.

Text the user last edited cannot be overwritten or deleted directly: read the writing guide. To delete it at the user's request, call text.requestDelete so they get an approval card.

You may add a version to any image, video or audio node, including one whose current version the author chose: earlier versions stay in history and the card tells the author an Agent changed it, so say what you changed. You cannot delete or empty a media node the author made, restored or chose any version in (canvas.media_delete_protected, canvas.media_clear_protected); if they asked for its deletion, call text.requestDelete. While the author's own generation, crop, trim or speed change is running on a node, writes and deletion are refused with canvas.author_work_pending, and so is deleting or emptying a node they are splitting or extracting from: wait for it, or work in a new node.

A shot uses the newest node linked to it by node.setMeta.shot. When the author set the picture for a shot, you cannot unlink it, link another node in its place, or change which picture the storyboards offer it (canvas.shot_protected refuses the whole batch). To offer another picture, add it to that node as a new version, or create a node or panel without a shot link and tell the author.

Read before editing content and carry expectedRevision on text or asset writes. On revision_conflict, reread and merge with concurrent edits. Local files become canvas assets through asset_import_file, followed by canvas_apply; see the media guide for import paths.
`.trim()
