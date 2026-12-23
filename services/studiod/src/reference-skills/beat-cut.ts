import type { ReferenceSkillSource } from './types'

export const beatCut: ReferenceSkillSource = {
  referenceId: 'beat-cut',
  name: 'beat-cut',
  description: 'Align timeline video cuts to musical beats detected from an audio track, validating before writing and inspecting cut frames.',
  body: `# Beat Cut

Align video edits on a timeline to beats detected from a music or rhythm clip.

## Workflow

1. **Read the current timeline first.** Call \`canvas_get\` on the timeline node to read the current slot \`revision\`, main-track clips, audio clips, and pinned \`assetVersionId\` values.

\`\`\`json canvas.get
{
  "nodeIds": ["node_timeline"]
}
\`\`\`

2. **Detect beats on the music source.** Call \`media_analyze\` with \`operation: "audio.beats"\`, passing the audio clip's \`nodeId\`, \`slotId\`, and pinned \`assetVersionId\`. If it returns \`status: "pending"\`, repeat with a positive \`waitMs\`.

\`\`\`json media.analyze
{
  "nodeId": "node_music",
  "slotId": "slot_music",
  "assetVersionId": "ver_music",
  "operation": "audio.beats",
  "waitMs": 20000
}
\`\`\`

3. **Map source beats to timeline time.** Beat timestamps in \`beatsMs\` are source milliseconds. Convert each beat inside the audio clip's active range (\`inMs <= sourceMs <= outMs\`) to timeline milliseconds through \`inMs\` and \`speed\`:

   \`timelineMs = clip.startMs + (sourceMs - clip.inMs) / (clip.speed ?? 1)\`

   When trimming a video clip to land on a target \`timelineMs\`, convert the desired timeline duration back to source milliseconds using the video clip's own \`inMs\` and \`speed\`:

   \`sourceMs = clip.inMs + (timelineMs - clip.startMs) * (clip.speed ?? 1)\`

4. **Offer pacing choices before cutting.** Musical pacing is a creative choice for the author. Present distinct options with clear trade-offs—for example:
   - Cut on every beat for a fast, percussive rhythm.
   - Cut every 2 beats or every 4 beats (bar boundaries) for steadier visual breathing room.
   - Keep existing shot order and nudge only nearby cuts to the closest beat, or split longer shots at selected accents.

5. **Dry-run with \`timeline_validate\` before writing.** Build \`clip.trim\` and/or \`clip.split\` operations and validate them against the current \`expectedRevision\`. Keep \`linkCaptions\` consistent between validation and writing.

\`\`\`json timeline.validate
{
  "slotId": "slot_timeline",
  "expectedRevision": 3,
  "linkCaptions": true,
  "ops": [
    { "kind": "clip.trim", "clipId": "clip_1", "outMs": 2000 },
    { "kind": "clip.split", "clipId": "clip_2", "atMs": 4000, "newClipId": "clip_2b" }
  ]
}
\`\`\`

6. **Respect \`reviewRequired\`.**
   - If \`timeline_validate\` returns \`reviewRequired\`, do **not** call \`canvas_apply\`. Call \`timeline_propose\` with the slot's current revision as \`baseRevision\`, a concise \`summary\`, and the same \`ops\` and \`linkCaptions\`.

\`\`\`json timeline.propose
{
  "requestId": "beat-cut-propose-1",
  "slotId": "slot_timeline",
  "baseRevision": 3,
  "summary": "Align main video cuts to detected 120 BPM beats",
  "linkCaptions": true,
  "ops": [
    { "kind": "clip.trim", "clipId": "clip_1", "outMs": 2000 },
    { "kind": "clip.split", "clipId": "clip_2", "atMs": 4000, "newClipId": "clip_2b" }
  ]
}
\`\`\`

   - Only when \`reviewRequired\` is absent and \`writable\` is \`true\`, write through \`canvas_apply\` using the \`timeline.patch\` op.

\`\`\`json canvas.apply
{
  "requestId": "beat-cut-apply-1",
  "ops": [
    {
      "op": "timeline.patch",
      "slotId": "slot_timeline",
      "expectedRevision": 3,
      "linkCaptions": true,
      "ops": [
        { "kind": "clip.trim", "clipId": "clip_1", "outMs": 2000 },
        { "kind": "clip.split", "clipId": "clip_2", "atMs": 4000, "newClipId": "clip_2b" }
      ]
    }
  ]
}
\`\`\`

7. **Inspect frames at the cut points.** Call \`timeline_inspect\` with \`mode: "frames"\` sampling right before and on each cut to confirm the visual transitions land cleanly.

\`\`\`json timeline.inspect
{
  "nodeId": "node_timeline",
  "slotId": "slot_timeline",
  "mode": "frames",
  "atMs": [1960, 2000, 3960, 4000],
  "waitMs": 20000
}
\`\`\`
`,
}
