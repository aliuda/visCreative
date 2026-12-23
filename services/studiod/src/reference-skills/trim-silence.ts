import type { ReferenceSkillSource } from './types'

export const trimSilence: ReferenceSkillSource = {
  referenceId: 'trim-silence',
  name: 'trim-silence',
  description: 'Remove silent pauses from timeline clips with configurable padding while keeping linked captions aligned and inspecting the resulting audio mix.',
  body: `# Trim Silence

Detect silent intervals on spoken or foreground clips, remove them with configurable padding, and keep linked captions aligned.

## Workflow

1. **Read the current timeline first.** Call \`canvas_get\` on the timeline node to read the current slot \`revision\`, clip boundaries, \`inMs\`, \`speed\`, pinned \`assetVersionId\` values, and any text tracks.

\`\`\`json canvas.get
{
  "nodeIds": ["node_timeline"]
}
\`\`\`

2. **Detect silence on the clip's source.** Call \`media_analyze\` with \`operation: "audio.silence"\` using the clip's \`nodeId\`, \`slotId\`, and pinned \`assetVersionId\`.

\`\`\`json media.analyze
{
  "nodeId": "node_voice",
  "slotId": "slot_voice",
  "assetVersionId": "ver_voice",
  "operation": "audio.silence",
  "params": { "minSilenceMs": 500, "thresholdDb": -35 }
}
\`\`\`

3. **Map silence intervals to timeline time and apply padding.** Intervals returned by \`media_analyze\` are in source milliseconds. Map each interval inside the clip's \`[inMs, outMs]\` range to timeline milliseconds through \`inMs\` and \`speed\`:

   \`timelineMs = clip.startMs + (sourceMs - clip.inMs) / (clip.speed ?? 1)\`

   Keep breathing room on both sides of each cut—a common starting point is **120 ms** padding on each side (\`cutStartMs = silenceStartMs + 120\`, \`cutEndMs = silenceEndMs - 120\`, skipping intervals where \`cutEndMs <= cutStartMs\`).

4. **Offer pacing choices to the author.** Pause removal affects rhythm and tone. Offer clear choices before editing:
   - **Standard padding (120 ms each side):** removes long dead air while preserving natural breath and word tails.
   - **Tighter or looser padding** (for example 60 ms for brisk cadence, or 250 ms for a calmer conversational feel).
   - **Selective removal:** keep specific deliberate pauses that the author wants to preserve.

5. **Split and delete silent segments with \`linkCaptions: true\`.** Order splits from later to earlier (or chain \`newClipId\` values cleanly) so each \`clip.split\` and \`clip.delete\` targets the intended segment. Set \`linkCaptions: true\` so captions attached to spoken segments shift with them. Dry-run first with \`timeline_validate\`.

\`\`\`json timeline.validate
{
  "slotId": "slot_timeline",
  "expectedRevision": 2,
  "linkCaptions": true,
  "ops": [
    { "kind": "clip.split", "clipId": "clip_1", "atMs": 2880, "newClipId": "clip_tail" },
    { "kind": "clip.split", "clipId": "clip_1", "atMs": 1120, "newClipId": "clip_silence" },
    { "kind": "clip.delete", "clipId": "clip_silence" }
  ]
}
\`\`\`

6. **Respect \`reviewRequired\`.**
   - If \`timeline_validate\` returns \`reviewRequired\`, do **not** call \`canvas_apply\`. Call \`timeline_propose\` with \`baseRevision\` set to the slot's current revision, a clear \`summary\`, and the same \`ops\` and \`linkCaptions: true\`.

\`\`\`json timeline.propose
{
  "requestId": "trim-silence-propose-1",
  "slotId": "slot_timeline",
  "baseRevision": 2,
  "summary": "Remove silent pause with 120 ms padding on each side",
  "linkCaptions": true,
  "ops": [
    { "kind": "clip.split", "clipId": "clip_1", "atMs": 2880, "newClipId": "clip_tail" },
    { "kind": "clip.split", "clipId": "clip_1", "atMs": 1120, "newClipId": "clip_silence" },
    { "kind": "clip.delete", "clipId": "clip_silence" }
  ]
}
\`\`\`

   - When \`reviewRequired\` is absent and \`writable\` is \`true\`, write through \`canvas_apply\` using the \`timeline.patch\` op with \`linkCaptions: true\`.

\`\`\`json canvas.apply
{
  "requestId": "trim-silence-apply-1",
  "ops": [
    {
      "op": "timeline.patch",
      "slotId": "slot_timeline",
      "expectedRevision": 2,
      "linkCaptions": true,
      "ops": [
        { "kind": "clip.split", "clipId": "clip_1", "atMs": 2880, "newClipId": "clip_tail" },
        { "kind": "clip.split", "clipId": "clip_1", "atMs": 1120, "newClipId": "clip_silence" },
        { "kind": "clip.delete", "clipId": "clip_silence" }
      ]
    }
  ]
}
\`\`\`

7. **Inspect the final audio mix.** Call \`timeline_inspect\` with \`mode: "audio"\` to verify that long silences were removed and no clipping or unintended gaps remain.

\`\`\`json timeline.inspect
{
  "nodeId": "node_timeline",
  "slotId": "slot_timeline",
  "mode": "audio",
  "silence": { "minSilenceMs": 400, "thresholdDb": -35 },
  "waitMs": 20000
}
\`\`\`
`,
}
