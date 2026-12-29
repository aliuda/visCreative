import type { ReferenceSkillSource } from './types'

export const ground: ReferenceSkillSource = {
  referenceId: 'ground',
  name: 'ground',
  description: 'Check the goal, material and constraints before committing to a direction.',
  body: `# Check the brief

Read the author's words, attached <references> with \`canvas_get\`, relevant ScriptDoc rows and entity.list settings. Start with pinned material when present.

\`\`\`json canvas.get
{ "snapshot": "turn" }
\`\`\`

In the author's language, give a playback they can check in ten seconds. Say what the audience should understand or feel, which people, facts, exact words and exclusions to preserve, and what to deliver (medium, count, duration, shape). Distinguish a free local render from paid generation where it affects their choice. Mention structure or pacing only when the stated goal calls for it. Leave out tool names, IDs and paths.

Skip settled or delegated decisions, including a linked look. On open choices give two or three distinct directions with a short reason for each. Ask at most two short questions about what would change the result, then stop. For a settled or concrete request go straight to the requested draft.

Alignment itself is reply-only. Do not write to the canvas, submit a job or start a batch. Choosing a direction alone authorizes neither saving nor spending. Follow a separate explicit request within its scope. Keep prompt suggestions for existing script rows in chat even after single-cell confirmation. A hand-over overrides asking and waiting for that turn only.`,
}
