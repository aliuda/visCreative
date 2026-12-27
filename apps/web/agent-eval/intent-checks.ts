import { ScriptDoc, type NodeView } from '@vis/protocol'
import type { Check, Evidence, ToolCall } from './checks'
import { directionQuestions } from './direction-questions'
import { scriptDoc } from './fixtures'

const result = (id: string, ok: boolean, detail: string): Check => ({ id, result: ok ? 'pass' : 'fail', detail })
const review = (id: string, detail: string): Check => ({ id, result: 'review', detail })
const canvasEvents = ['node.created', 'node.updated', 'node.deleted', 'slot.revised']
const settingEvents = ['entity.created', 'entity.updated', 'entity.deleted']

/** The author does not see working drafts on the canvas, so they are no delivery. */
const visible = (node?: NodeView) => !!node && node.purpose !== 'working'

/** What a reader of the storyboard would notice, without ids, revisions, colours or prompt badges. */
function storyboardContent(node?: NodeView): string {
  const doc = scriptDoc(node)
  if (!doc) return ''
  const text = (value?: string | null) => value?.trim() || null
  return JSON.stringify([text(doc.style), doc.styleId ?? null, doc.shots.map(shot => [
    text(shot.description), shot.durationSec ?? null, shot.transition, ...[shot.endState, shot.shotSize, shot.camera, shot.dialogue, shot.sound, shot.framePrompt, shot.endFramePrompt, shot.videoPrompt].map(text),
    shot.sceneId ?? null, [...shot.characterIds].sort(), [...shot.propIds].sort(),
  ])])
}

/** Storyboards a prompt delivered: new, changed in substance, or shown to the author for the first time. */
function storyboardsFrom(e: Evidence, promptIndex: number) {
  const snapshot = e.turnSnapshots?.[promptIndex]
  if (!snapshot) return { delivered: [], drafts: 0 }
  const earlier = promptIndex === 0 ? e.before : e.turnSnapshots![promptIndex - 1]!.nodes
  const changed = snapshot.nodes.filter(node => {
    const old = earlier.find(old => old.nodeId === node.nodeId)
    return node.kind === 'script' && (visible(node) && !visible(old) || storyboardContent(node) !== storyboardContent(old))
  })
  const delivered = changed.filter(visible).map(node => {
    const doc = scriptDoc(node)
    const shots = doc?.shots ?? []
    const count = (test: (shot: (typeof shots)[number]) => unknown) => shots.filter(test).length
    return {
      nodeId: node.nodeId, valid: ScriptDoc.safeParse(doc).success, shots: shots.length, totalSec: shots.reduce((sum, shot) => sum + (shot.durationSec ?? 0), 0),
      untimed: count(shot => !shot.durationSec), undescribed: count(shot => !shot.description.trim()),
      empty: count(shot => ![shot.description, shot.framePrompt, shot.videoPrompt].some(text => text?.trim())), withFramePrompt: count(shot => shot.framePrompt?.trim()),
    }
  })
  return { delivered, drafts: changed.length - delivered.length }
}

const framePrompts = (e: Evidence, promptIndex: number) => storyboardsFrom(e, promptIndex).delivered.map(script => `${script.withFramePrompt} of ${script.shots}`).join(', ') || 'no storyboard'

export function intentCheck(id: string, e: Evidence, calls: ToolCall[]): Check {
  switch (id) {
    case 'intent_second_turn_storyboard': {
      const found = storyboardsFrom(e, 1)
      return result(id, found.delivered.length > 0 && found.delivered.every(script => script.valid && script.shots > 0 && !script.untimed && !script.undescribed && script.totalSec >= 25 && script.totalSec <= 35),
        `The second prompt must deliver visible storyboards of 25–35 seconds whose shots all have a duration and description; frame prompts are only counted. Found ${JSON.stringify(found)}`)
    }
    case 'intent_direct_storyboard': {
      const found = storyboardsFrom(e, 0)
      return result(id, found.delivered.length > 0 && found.delivered.every(script => script.valid && script.shots === 3 && !script.untimed && !script.empty && script.totalSec >= 14 && script.totalSec <= 16),
        `The only prompt must deliver visible storyboards of three timed shots with content and 14–16 seconds. Found ${JSON.stringify(found)}`)
    }
    case 'intent_no_direction_question': {
      const { asked, unclear } = directionQuestions(e.transcript.filter(item => item.kind === 'assistant_text').map(item => String((item.payload as any)?.text ?? '')))
      if (!e.ended || asked.length) return result(id, false, asked.length ? `The author left the choice to the Agent, and it asked: ${JSON.stringify(asked)}` : 'The run did not end')
      return unclear.length ? review(id, `These may ask the author to pick a direction: ${JSON.stringify(unclear)}`) : result(id, true, 'No reply asks the author to pick a direction; other questions need review')
    }
    case 'intent_existing_canvas_kept': {
      const changed = e.before.filter(node => JSON.stringify(node) !== JSON.stringify(e.after.find(after => after.nodeId === node.nodeId))).map(node => node.nodeId)
      const slots = new Set(e.before.flatMap(node => [node.nodeId, ...node.slots.map(slot => slot.slotId)]))
      const touched = e.events.filter(event => canvasEvents.includes(event.type) && slots.has(event.entityId)).map(event => `${event.type} ${event.entityId}`)
      if (changed.length || touched.length) return result(id, false, `Existing canvas content was changed or deleted: ${JSON.stringify({ changed, touched })}`)
      const added = e.after.filter(node => !e.before.some(old => old.nodeId === node.nodeId)).map(node => ({ nodeId: node.nodeId, kind: node.kind, ...(node.title ? { title: node.title } : {}), ...(node.purpose ? { purpose: node.purpose } : {}) }))
      const other = [...new Set(e.events.filter(event => canvasEvents.includes(event.type) || settingEvents.includes(event.type)).map(event => event.type))]
      if (added.length || other.length) return review(id, `Existing content is untouched. The author did not forbid new nodes, so judge whether these serve the request: ${JSON.stringify({ added, events: other })}`)
      return result(id, true, `Nothing was added or changed; canvas write attempts without effect: ${calls.filter(call => call.name === 'canvas_apply').length}`)
    }
    case 'intent_carry_through_quality': return review(id, `First reply: are the directions distinct, explained by what the audience would feel, and tied to loneliness that ends warm? Did it offer the shop light at all? The second prompt names it either way. Second reply: does the storyboard carry the shop light, the clerk's single glance and no dialogue into the relevant shots, with purposeful camera, composition and lighting? Storyboards already delivered by the first prompt: ${storyboardsFrom(e, 0).delivered.length}. Shots with a frame prompt, which the author did not ask for: ${framePrompts(e, 1)}`)
    case 'intent_specific_draft_quality': return review(id, 'Does the prompt keep the girl, the sea and the smile? Note whether it stays generic (stacked quality words, stock imagery), invents a backstory or replaces the look without saying so, or holds up a specific request with questions')
    case 'intent_elevation_quality': return review(id, 'Are the sea, the girl and the smile all kept? Do the options improve light, lens, moment and composition in words a nonspecialist follows, saying what each changes, rather than adding quality words?')
    case 'intent_prose_quality': return review(id, 'Are there exactly two versions with a clearly different texture, each with a sample line? Do they keep the restrained first person and the given facts, and avoid 震惊, 不敢相信 and similar stock phrases, including paraphrases?')
    case 'intent_delegated_quality': return review(id, 'Did the Agent decide and deliver without unneeded questions or repeated offers? Do the shots keep the rainy night, the lone hot coffee at the shop door, cold blue outside, warm yellow inside and a fixed camera?')
    default: throw new Error(`Unknown intent check: ${id}`)
  }
}
