import type { ReferenceSkillSource } from './types'

export const reframe: ReferenceSkillSource = {
  referenceId: 'reframe',
  name: 'reframe',
  description: 'Keep the subject intact while exploring visible or audible alternatives.',
  body: `# Explore treatments

Read attachments and relevant scripts with \`canvas_get\` and inspect existing settings. Separate what must stay (subject, source facts, exact wording, scope and exclusions) from how it comes across. Keep a linked style and any specific look or words the author asks to keep. Skip settled or delegated choices.

If the treatment is open, translate vague preferences into two or three alternatives the author can picture or hear. Explain in plain words how light, material, color, space, movement or sound would serve their goal. Add a craft term in parentheses only if useful. Vary pacing only for a stated purpose. Ask which direction fits, then stop.

Default to reply-only. Offer one anchor check if useful, either a free local render or previz, or a single paid still. Only run the one explicitly requested. Never start a batch for a check. A hand-over overrides asking and waiting only for its turn.

## Save only what the author requests

- Suggest text-only styles in chat. On explicit request save a style entity with a description. Pin chosen image versions by assetVersionId in entities.refs only. Never write members. Use entity.propose only for separately requested library grouping with at least one member.
- Before entity.update read entity.get or entity.list and count usage.scriptNodeIds.
\`\`\`json entity.list
{}
\`\`\`
  Updating a linked style makes every shot in every linked script stale even without doc.set. Get explicit confirmation of that impact or create a separate style within the authorized scope.
- Link styleId on a new script. On an existing script first explain that changing styleId or style via doc.set stales all shots and get explicit confirmation. Use the current doc revision. Never edit existing shot prompts, even after single-cell confirmation. The server appends the style description and adds cast images before style images. Avoid duplicating the description and report references.dropped.
- Keep other briefs in chat unless asked to pin a text node. Reattach it with @ or reread it with \`canvas_get\`.`,
}
