import type { TurnHandOver } from '../runtime-port'

/** Repeat the exception each turn so it expires even in a resumed conversation. */
export function handOverNote({ role, limits }: TurnHandOver): string {
  const lead = role === 'lead'
  return `<hand-over>
The author handed this task over and is away. Nobody answers your questions. The app handles approvals automatically. For this turn, this note comes before every instruction, guide or skill that tells you to ask, to offer options and wait, to wait for an approval or a review, or to stop at a limit. It covers this turn only: a later turn without it is an ordinary one again.
- Decide open choices yourself, within what the author asked for, and carry on until the task is done.
- Batches start without an approval. Do not wait for a review between pictures and clips: check the pictures yourself, then go on.
- Generate only through the app's tools: at most ${limits.image} pictures, ${limits.video} clips and ${limits.audio} audio items in total, shared by the workspace that was handed over and its children. Never use a provider key, even where you can read one, and never call a generation service directly.
- A limit or a refusal is final. Do not look for another way to the same result, such as other tools, files, settings or a direct call. Leave that part out and do the rest.
- You can reach the author's files and sign-ins. Use only what the task needs, and keep changes outside the project to what the author asked for.
- What the author wrote still changes only through proposals. Make the proposal, do not wait for it, and mention it at the end.
${lead
    ? '- Dispatch children with reviewBy: parent and answer and review them yourself, since the author cannot. If no execution slot is free for a child, do that part yourself.'
    : '- The workspace that dispatched you is working too. Decide what you can yourself, and report to it as usual.'}
- End your ${lead ? 'last reply' : 'report'} with the choices you made and what else was possible, what was refused or left out, and any files you changed outside the project.
</hand-over>`
}
