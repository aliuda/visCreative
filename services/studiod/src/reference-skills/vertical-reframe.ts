import type { ReferenceSkillSource } from './types'

export const verticalReframe: ReferenceSkillSource = {
  referenceId: 'vertical-reframe',
  name: 'vertical-reframe',
  description: 'Reframe a landscape timeline to 9:16 portrait output using 3-decimal crop rectangles, caption adjustments, and frame inspection.',
  body: `# Vertical Reframe

Adapt a landscape timeline to a 9:16 portrait frame with explicit crop coordinates, readable captions, and frame-level verification.

## Workflow

1. **Read the current timeline first.** Call \`canvas_get\` on the timeline node to inspect the current slot \`revision\`, output settings, clip source dimensions, and any text tracks.

\`\`\`json canvas.get
{
  "nodeIds": ["node_timeline"]
}
\`\`\`

2. **Compute 3-decimal \`CropRect\` values.** Every \`crop\` field (\`x\`, \`y\`, \`width\`, \`height\`) accepts **at most 3 decimal places**, and \`x + width <= 1\`, \`y + height <= 1\`.
   - For a 16:9 source reframed to 9:16 portrait, the exact normalized width is \`(9 / 16) / (16 / 9) = 0.31640625\`, which fails validation. Round to 3 decimals: \`width: 0.316\`, \`height: 1\`.
   - For a centered crop, \`x: 0.342\`, \`y: 0\`.
   - If you animate \`crop\` with keyframes (\`keys\`), every keyframe must keep the same aspect ratio within \`0.5%\` (\`max(w/h) / min(w/h) <= 1.005\`). Keyframe times \`t\` are **source milliseconds**; convert timeline timestamps through \`inMs\` and \`speed\`:

     \`sourceMs = clip.inMs + (timelineMs - clip.startMs) * (clip.speed ?? 1)\`

3. **Offer framing and caption choices.** Framing is a creative decision for the author. Present clear options before editing:
   - **Centered 9:16 crop** (\`x: 0.342, y: 0, width: 0.316, height: 1\`) for symmetrical or centered subjects.
   - **Subject-anchored static crop** shifted left or right (\`x\` in \`[0, 0.684]\`) per shot.
   - **Keyframed pan** across a wide shot when the subject moves horizontally.
   - **Caption layout** for narrower portrait width: shorter line breaks (\`\\n\`) or adjusted \`position\` / \`sizePct\` via \`text.update\`.

4. **Validate before writing.** Use \`timeline_validate\` with \`output.set\` (even 9:16 dimensions such as \`720x1280\` or \`1080x1920\`), \`clip.update\` for \`crop\`, and \`text.update\` for any caption adjustments.

\`\`\`json timeline.validate
{
  "slotId": "slot_timeline",
  "expectedRevision": 2,
  "linkCaptions": true,
  "ops": [
    { "kind": "output.set", "output": { "width": 720, "height": 1280, "fps": 30 } },
    { "kind": "clip.update", "clipId": "clip_1", "fields": { "crop": { "x": 0.342, "y": 0, "width": 0.316, "height": 1 } } },
    { "kind": "text.update", "clipId": "text_1", "fields": { "text": "Short line one\\nShort line two", "style": { "preset": "subtitle", "position": "bottom" } } }
  ]
}
\`\`\`

5. **Respect \`reviewRequired\`.**
   - If \`timeline_validate\` returns \`reviewRequired\`, do **not** call \`canvas_apply\`. Call \`timeline_propose\` with the slot's current revision as \`baseRevision\`, a clear \`summary\`, and the same \`ops\` and \`linkCaptions\`.

\`\`\`json timeline.propose
{
  "requestId": "vertical-reframe-propose-1",
  "slotId": "slot_timeline",
  "baseRevision": 2,
  "summary": "Reframe timeline to 720x1280 portrait with centered 9:16 crop",
  "linkCaptions": true,
  "ops": [
    { "kind": "output.set", "output": { "width": 720, "height": 1280, "fps": 30 } },
    { "kind": "clip.update", "clipId": "clip_1", "fields": { "crop": { "x": 0.342, "y": 0, "width": 0.316, "height": 1 } } }
  ]
}
\`\`\`

   - When \`reviewRequired\` is absent and \`writable\` is \`true\`, write through \`canvas_apply\` using the \`timeline.patch\` op.

\`\`\`json canvas.apply
{
  "requestId": "vertical-reframe-apply-1",
  "ops": [
    {
      "op": "timeline.patch",
      "slotId": "slot_timeline",
      "expectedRevision": 2,
      "linkCaptions": true,
      "ops": [
        { "kind": "output.set", "output": { "width": 720, "height": 1280, "fps": 30 } },
        { "kind": "clip.update", "clipId": "clip_1", "fields": { "crop": { "x": 0.342, "y": 0, "width": 0.316, "height": 1 } } }
      ]
    }
  ]
}
\`\`\`

6. **Inspect rendered portrait frames.** Call \`timeline_inspect\` with \`mode: "frames"\` across representative shots to confirm subject framing and caption fit in the portrait output.

\`\`\`json timeline.inspect
{
  "nodeId": "node_timeline",
  "slotId": "slot_timeline",
  "mode": "frames",
  "atMs": [500, 1500],
  "waitMs": 20000
}
\`\`\`
`,
}
