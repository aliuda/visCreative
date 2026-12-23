import type { ReferenceSkillSource } from './types'

export const tightenToDuration: ReferenceSkillSource = {
  referenceId: 'tighten-to-duration',
  name: 'tighten-to-duration',
  description: 'Shorten a timeline to a target duration by combining silence/speech analysis with author-chosen trims or speed adjustments.',
  body: `# Tighten to Duration

Bring a timeline down to an exact target length while letting the author decide what to cut or speed up.

## Workflow

1. **Read the current timeline first.** Call \`canvas_get\` on the timeline node to read the current slot \`revision\`, track durations, clip ranges, and pinned \`assetVersionId\` values. Calculate the total milliseconds that need to be removed.

\`\`\`json canvas.get
{
  "nodeIds": ["node_timeline"]
}
\`\`\`

2. **Analyze audio for pauses and optional speech boundaries.** Call \`media_analyze\` with \`operation: "audio.silence"\` on spoken or foreground audio clips (pinning \`assetVersionId\`). When dialogue phrasing matters, also run \`operation: "speech.transcript"\` so cuts avoid clipping words.

\`\`\`json media.analyze
{
  "nodeId": "node_voice",
  "slotId": "slot_voice",
  "assetVersionId": "ver_voice",
  "operation": "audio.silence",
  "params": { "minSilenceMs": 400, "thresholdDb": -35 }
}
\`\`\`

\`\`\`json media.analyze
{
  "nodeId": "node_voice",
  "slotId": "slot_voice",
  "assetVersionId": "ver_voice",
  "operation": "speech.transcript",
  "waitMs": 20000
}
\`\`\`

3. **Map source timestamps to timeline time.** Silence intervals and transcript words are in source milliseconds. Map between source time and timeline time through \`inMs\` and \`speed\`:

   \`timelineMs = clip.startMs + (sourceMs - clip.inMs) / (clip.speed ?? 1)\`
   \`sourceMs = clip.inMs + (timelineMs - clip.startMs) * (clip.speed ?? 1)\`

   Account for any main-track \`transitionIn\` overlaps when computing the resulting total duration.

4. **Offer distinct tightening options.** What to shorten is a creative decision for the author. Present clear directions with their trade-offs:
   - **Tighten pauses:** trim dead air and long gaps while keeping all visual shots and natural playback speed.
   - **Trim heads and tails:** shorten establishing holds or B-roll clips with \`clip.trim\` to preserve dialogue pacing.
   - **Gentle speed adjustment:** apply a slight \`speed\` increase via \`clip.update\` on selected clips to keep every moment while hitting the target length.
   - **Hybrid:** combine light pause trimming with small shot trims.

5. **Validate before writing.** Run \`timeline_validate\` with the current \`expectedRevision\` and verify that \`summary.durationMs\` matches the author's target duration and \`writable\` is \`true\`.

\`\`\`json timeline.validate
{
  "slotId": "slot_timeline",
  "expectedRevision": 4,
  "linkCaptions": true,
  "ops": [
    { "kind": "clip.trim", "clipId": "clip_1", "outMs": 4000 },
    { "kind": "clip.update", "clipId": "clip_2", "fields": { "speed": 1.5 } }
  ]
}
\`\`\`

6. **Respect \`reviewRequired\`.**
   - If \`timeline_validate\` returns \`reviewRequired\`, do **not** call \`canvas_apply\`. Call \`timeline_propose\` with \`baseRevision\` set to the slot's current revision, a short \`summary\`, and the same \`ops\` and \`linkCaptions\`.

\`\`\`json timeline.propose
{
  "requestId": "tighten-propose-1",
  "slotId": "slot_timeline",
  "baseRevision": 4,
  "summary": "Tighten timeline from 12 s to 8000 ms via trim and speed",
  "linkCaptions": true,
  "ops": [
    { "kind": "clip.trim", "clipId": "clip_1", "outMs": 4000 },
    { "kind": "clip.update", "clipId": "clip_2", "fields": { "speed": 1.5 } }
  ]
}
\`\`\`

   - When \`reviewRequired\` is absent and \`writable\` is \`true\`, apply the edit through \`canvas_apply\` using the \`timeline.patch\` op.

\`\`\`json canvas.apply
{
  "requestId": "tighten-apply-1",
  "ops": [
    {
      "op": "timeline.patch",
      "slotId": "slot_timeline",
      "expectedRevision": 4,
      "linkCaptions": true,
      "ops": [
        { "kind": "clip.trim", "clipId": "clip_1", "outMs": 4000 },
        { "kind": "clip.update", "clipId": "clip_2", "fields": { "speed": 1.5 } }
      ]
    }
  ]
}
\`\`\`

7. **Inspect the tightened cut with a contact sheet.** Call \`timeline_inspect\` with \`mode: "sheet"\` to review pacing and shot coverage across the shortened timeline.

\`\`\`json timeline.inspect
{
  "nodeId": "node_timeline",
  "slotId": "slot_timeline",
  "mode": "sheet",
  "count": 8,
  "waitMs": 20000
}
\`\`\`
`,
}
