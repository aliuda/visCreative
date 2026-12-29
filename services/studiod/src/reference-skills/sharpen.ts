import type { ReferenceSkillSource } from './types'

export const sharpen: ReferenceSkillSource = {
  referenceId: 'sharpen',
  name: 'sharpen',
  description: 'Refine a prompt for the selected model while preserving the brief and existing work.',
  body: `# Refine a prompt

Give the requested draft directly in chat. Skip settled choices and inherit linked styles. Preserve the subject, facts, exact copy, requested wording and look, exclusions, count, duration and aspect ratio. When asked to improve vague language, use specific action, light, texture, composition, lettering or sound the audience can perceive. Derive pacing only from the stated goal.

## Check the actual target

Use the guide tool for generation. Whenever settings or target change, reread the primary output node (outputIndex 0) with \`canvas_get\` and call providers_list.

\`\`\`json providers.list
{ "includeNotices": true, "includeNoticeGuidance": true }
\`\`\`

Resolve provider and model independently from the explicit request, then node.generation, then defaults[kind]. Use its model only for a matching provider. Explicit params win, saved params apply only to generate. Only for an unresolved target (including unavailableDefaults or a provider-only non-default node), say what is missing and ask or give a generic draft for the medium. Never guess omitted adapter defaults. A broken default does not invalidate an explicit or saved target.

Check provider ID, type, kind and model ID. Match knownModels notices on type, kind and ID together. Explain any limitations, retirement and configured replacements without switching models or parameters. Open providers[].models[].docs once per type, kind and model ID per session as the guide directs. If absent or unreachable, say so and use general craft for the medium. Never infer syntax from family names or copy vendor prose.

Match {{ref:<nodeId>}} and {{asset:<id>}} to real inputs in order. Respect the integer referenceInputs.image and timed video/audio limits, total and hosting requirements. Explain excess inputs. Avoid duplicating the linked style description. Cast images precede automatic style images. Report references.dropped when available.

## Protect the author's work

Advice is reply-only. Never submit jobs or batches for it. Existing ScriptDoc rows stay in chat even after single-cell confirmation. promptState covers the entire shot, so one change can relabel an untouched author prompt. A hand-over skips asking and waiting for that turn only and preserves this protection.

Write prompts only for explicitly requested brand-new agent-owned shots without author-edited siblings. For script.patch use the applicable row or doc rev. Never tweak shots via script.replace, which checks the whole slot expectedRevision like slot.setText and slot.setAsset. Use text.propose with baseRevision only for manuscript prose.`,
}
