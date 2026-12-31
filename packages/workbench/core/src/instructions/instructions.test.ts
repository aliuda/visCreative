import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { BakuScene, generation, GuideTopic, METHODS } from '@vis/protocol'
import { handOverNote } from './hand-over'
import { accessText, agentInstructions, AUTHOR_RULES, CHILD_AGENT_CONFIG_INSTRUCTIONS, CORE_INSTRUCTIONS, getGuide, GUIDES, listGuides, turnPrompt } from './index'
import type { DispatchInput } from '../runtime-port'
import { freshConversation } from './memory'

const input: DispatchInput = {
  sessionId: 'session', turnId: 'turn', text: '  User text\nwith original spacing.  ', inputSnapshotId: 'snapshot',
  refs: [], resumeId: null, sessionTitle: 'Session', titleSource: 'default',
}

function hasEnglishGuideProse(guide: { topic: string; body: string }): boolean {
  const prose = guide.topic === 'generation' ? guide.body.replace(/`@?(?:视频|图片|音频)\d+`/g, '') : guide.body
  return !/\p{Script=Han}/u.test(prose)
}

it('adds one short alignment cue without expanding the guide index', () => {
  // Freeze the trimmed RFC 0026 fragment before the open-brief cue so the delta includes its separator.
  const previousAuthorRulesLength = 1450
  expect(AUTHOR_RULES.length - previousAuthorRulesLength).toBeLessThanOrEqual(220)
  expect(AUTHOR_RULES.match(/For an open brief[^.]+\./g)).toEqual([expect.stringContaining('confirm only unsettled, undelegated choices')])
  expect(GUIDES).toHaveLength(12)
})

it('keeps the core within the 1200-word budget and ends with the generated guide index', () => {
  expect(CORE_INSTRUCTIONS.split(/\s+/).length).toBeLessThanOrEqual(1200)
  // RFC 0057 Phase 3: a saved delegation habit counts as the author's stated wish for a child's model, in the root rule
  expect(CHILD_AGENT_CONFIG_INSTRUCTIONS).toContain('a saved delegation working habit says so')
  expect(CORE_INSTRUCTIONS).toContain('memory: ')
  expect(CORE_INSTRUCTIONS.endsWith(GUIDES.map(({ topic, when }) => `- ${topic}: ${when}`).join('\n'))).toBe(true)
  expect(CORE_INSTRUCTIONS).toContain('guide tool before the first write of that kind in a session')
  // Shared by Codex and DeepSeek, so nothing agent-specific belongs here.
  expect(CORE_INSTRUCTIONS).not.toMatch(/DeepSeek|dsh|Codex/)
})

it('serves all registered complete guides without loading specialist bodies into the core', () => {
  expect(GUIDES.map(guide => guide.topic)).toEqual(GuideTopic.options)
  for (const guide of GUIDES) {
    expect(guide.title.trim()).not.toBe('')
    expect(guide.when.trim()).not.toBe('')
    expect(guide.body.trim()).not.toBe('')
    expect(getGuide(guide.topic)).toEqual({ topics: listGuides(), guide: { topic: guide.topic, title: guide.title, body: guide.body } })
    expect(CORE_INSTRUCTIONS).not.toContain(guide.body)
  }
  expect(getGuide()).toEqual({ topics: listGuides() })
  expect(CORE_INSTRUCTIONS).not.toMatch(/\p{Script=Han}/u)
  expect(GUIDES.every(hasEnglishGuideProse)).toBe(true)
})

it('permits only literal vendor reference identifiers in the generation guide and rejects other Han prose', () => {
  const body = 'Use `视频1`, `图片12`, `音频2`, `@视频3`, `@图片1` and `@音频1` as literal identifiers.'
  expect(hasEnglishGuideProse({ topic: 'generation', body })).toBe(true)
  expect(hasEnglishGuideProse({ topic: 'generation', body: `${body} 其他文字` })).toBe(false)
  for (const token of ['`视频`', '`图片n`', '`@音频`', '`@@图片1`', '视频1']) expect(hasEnglishGuideProse({ topic: 'generation', body: token })).toBe(false)
  for (const guide of GUIDES.filter(guide => guide.topic !== 'generation')) expect(hasEnglishGuideProse({ topic: guide.topic, body })).toBe(false)
})

it('limits unavailable-default advice to unresolved models and preserves the notice join', () => {
  const guide = getGuide('generation').guide!.body
  expect(guide).toContain('includeNotices: true, includeNoticeGuidance: true')
  expect(guide).toContain('Use the default model only for its own provider')
  expect(guide).toContain('saved params apply only to generate')
  expect(guide).toMatch(/Only if still unresolved .*unavailableDefaults/)
  expect(guide).toContain('discard a resolved target because an unrelated default is unavailable')
  expect(guide).toContain('by type, kind and model ID together')
})

it('teaches labeling and setting proposals through the library guide', () => {
  const body = getGuide('library').guide!.body
  for (const fact of ['asset.label in batches of at most 50', 'skippedFields', 'never claim to have listened', 'entity.propose', 'castIds and one styleId', 'Only the user deletes a setting']) expect(body).toContain(fact)
})

it('teaches creating a storyboard as a script node with an example the contract accepts', () => {
  const body = getGuide('script').guide!.body
  expect(body).toContain('Do not save it as a text node, even with a storyboard category, unless the author asks for plain text or another form')
  const ops = JSON.parse(body.split('\n').find(line => line.startsWith('[{'))!)
  expect(METHODS['canvas.apply'].params.parse({ requestId: 'example', ops }).ops).toMatchObject([
    { op: 'node.create', kind: 'script', tempId: 'board' },
    { op: 'script.replace', slotId: 'board:main', expectedRevision: 1, doc: { shots: [{ durationSec: 5 }] } },
  ])
})

it('prefers delivering assembled edits as editable timeline nodes so authors can inspect and adjust cuts', () => {
  expect(CORE_INSTRUCTIONS).toContain('prefer delivering a native, editable timeline node')
  expect(CORE_INSTRUCTIONS).toContain('clearly understand the cut and adjust shots, pacing and tracks directly')
  const timelineGuide = getGuide('timeline').guide!.body
  expect(timelineGuide).toContain("prefer delivering a native kind: 'timeline' node")
  expect(timelineGuide).toContain('understand the current edit')
  expect(timelineGuide).toContain('place them on the timeline')
  const mediaGuide = getGuide('media').guide!.body
  expect(mediaGuide).toContain('prefer the timeline guide to deliver an editable timeline node')
})

it('teaches exact organize proposal mode limits in core instructions and the canvas guide', () => {
  expect(CORE_INSTRUCTIONS).toContain('groups creates titled frames in the order you specify')
  expect(CORE_INSTRUCTIONS).toContain('inPlace keeps spatial order without creating frames or headings')
  const body = getGuide('canvas').guide!.body
  for (const fact of [
    'groups takes ordered named groups', 'without rewriting node.category',
    'reason is display-only', 'ignores nodeIds order', 'creates no frames or section headings',
    'set node.setMeta.category first', 'Never promise semantic grouping or section titles',
  ]) expect(body).toContain(fact)
})

it('teaches scene authoring, free local checks and proposals for protected content', () => {
  const body = getGuide('scene').guide!.body
  for (const fact of [
    'metres', 'Y is up', 'quaternions [x, y, z, w]', "type: 'group'", 'Human joint ids:', 'Human preset pose names:',
    'durationS', 'cameraKeys', 'strictly increasing', 'easeInOut', 'Visibility is stepped',
    "provider: 'render', model: 'scene'", "kind: 'image'", 'params.timeS', "kind: 'video'", 'first input',
    'Never suggest paid providers', 'call scene.propose', 'a proposal is waiting in the scene editor', 'Do not retry the write',
    'panel.blockout and sceneRef stay user-only',
  ]) expect(body).toContain(fact)
})

it('keeps the built-in Baku guide and importable skill examples valid', () => {
  const body = getGuide('baku-3d').guide!.body
  const skill = readFileSync(new URL('../../../../../skills/baku-3d/SKILL.md', import.meta.url), 'utf8')
  expect(skill).toMatch(/^---\nname: baku-3d\ndescription: .+\n---/)
  for (const text of [body, skill]) {
    for (const fact of ['generation.submit', 'film_transparent', 'CPU', 'metal', '32–48', '12–24', 'VP9 Alpha']) expect(text).toContain(fact)
  }
  BakuScene.parse(JSON.parse(body.split('\n').find(line => line.startsWith('{'))!))
  const examples = [...skill.matchAll(/```json\n([^\x60]+)```/g)].map(match => JSON.parse(match[1]!))
  BakuScene.parse(examples[0])
  generation.submit.params.parse(examples[1])
})

it('teaches deterministic anime.js and plain JavaScript without installing author libraries', () => {
  const body = getGuide('code-render').guide!.body
  for (const fact of [
    'Plain JavaScript', 'equal option', '/lib/anime.js', 'useDefaultMainLoop = false',
    'autoplay: false', 'x: [0, 260]', "timeUnit = 'ms'", 'timeline.seek(t * 1000, true)',
    'only when the author explicitly says it is available', 'Never fetch, install or copy',
    'never write into render-libs', 'render.lib_missing',
  ]) expect(body).toContain(fact)
})

describe('author-facing wording', () => {
  it('keeps the open-choice and plain-language rules in one fragment that the core includes once', () => {
    for (const rule of ['Taste belongs to the author', 'offer two or three distinct directions with brief reasons', 'unless the author has already chosen or asked you to decide', 'Talk to the author in plain language']) expect(AUTHOR_RULES).toContain(rule)
    expect(CORE_INSTRUCTIONS.split(AUTHOR_RULES)).toHaveLength(2)
  })

  it('waits after asking for a choice, delivers settled requests, and keeps work concrete and chat consistent', () => {
    for (const rule of [
      'When asking the author to choose, present options and stop before making or rendering one',
      'If they have chosen or delegated the choice, deliver the requested form directly',
      'choose specific visible or audible details, such as light, texture, gesture or sound, instead of stacking generic quality tags',
      'Keep any look or wording the author asks for',
      'When a reply repeats a deliverable, match the saved version\'s timing and key details',
    ]) expect(AUTHOR_RULES.split(rule)).toHaveLength(2)
    // An absent author cannot choose, so a hand-over has to outrank the wait both in the instructions and in the turn.
    expect(agentInstructions({ environment: { access: 'full', isolation: 'none' } })).toContain('comes before anything in these instructions or the guides about asking, offering options')
    expect(handOverNote({ role: 'lead', limits: { image: 1, video: 1, audio: 0 } })).toContain('tells you to ask, to offer options and wait')
  })

  it('asks for storyboards as native script nodes in the shared rules and the guide index, and leaves other forms open', () => {
    expect(AUTHOR_RULES.split('Save a requested storyboard or shot table as a native, editable script node, not a Markdown table in a text node, unless they ask for plain text or another form')).toHaveLength(2)
    expect(CORE_INSTRUCTIONS).toContain('- script: Read when writing a storyboard or shot table')
  })

  it('keeps plain replies in the shared instructions, not only the writing guide', () => {
    expect(CORE_INSTRUCTIONS).toContain('Replies do not mention method or tool names, error codes, guide names or local file paths')
  })
})

describe('environment facts', () => {
  it('embeds the shared access line between the core and the workspace', () => {
    for (const access of ['expanded', 'readOnly', 'full'] as const) {
      for (const isolation of ['sandbox', 'none'] as const) {
        const environment = { access, isolation }
        expect(agentInstructions({ environment })).toBe(`${CORE_INSTRUCTIONS}\n\n${accessText(environment)}`)
        expect(agentInstructions({ environment, work: { workItemId: 'w', parentId: null, hasChildren: false } })).toContain(`\n\n${accessText(environment)}\n\n<workspace>`)
      }
    }
    expect(accessText()).toBe('')
  })

  it('enables general abilities within the outer sandbox and explains import and approval boundaries', () => {
    const text = agentInstructions({ environment: { access: 'expanded', isolation: 'sandbox' } }).slice(CORE_INSTRUCTIONS.length)
    for (const fact of ['run commands, edit files and use the network', 'read nonsensitive files outside it', 'blocks provider keys, app tokens, databases and writes outside the work directory', 'approvals cannot lift it', 'only after asset_import_file']) expect(text).toContain(fact)
  })

  it('describes Windows capabilities and the absence of isolation without removing approvals', () => {
    const text = agentInstructions({ environment: { access: 'expanded', isolation: 'none' } }).slice(CORE_INSTRUCTIONS.length)
    for (const fact of ['run commands, edit files and use the network', 'Windows has no isolation sandbox', 'tool approvals still apply', 'Do not read provider keys, app tokens or databases', 'only after asset_import_file']) expect(text).toContain(fact)
    expect(text).not.toContain('outer sandbox blocks')
  })

  it.each(['sandbox', 'none'] as const)('makes read-only fallback unambiguous with %s isolation state', isolation => {
    const text = agentInstructions({ environment: { access: 'readOnly', isolation } }).slice(CORE_INSTRUCTIONS.length)
    expect(text).toContain('cannot run shell commands or modify files; deliver everything to the canvas')
    expect(text).not.toContain('You may run commands')
    expect(text).not.toContain('only after asset_import_file')
  })
})

describe('workspace and turn facts', () => {
  it('teaches children to report and parents to answer an unreported notice without replyTo', () => {
    const environment = { access: 'expanded', isolation: 'none' } as const
    const child = agentInstructions({ environment, work: { workItemId: 'child', parentId: 'parent', hasChildren: false } })
    expect(child).toContain('without work_report notifies the parent')
    expect(child).toContain('asking a question in prose alone does not report it')
    const parent = agentInstructions({ environment, work: { workItemId: 'parent', parentId: null, hasChildren: true } })
    expect(parent).toContain('work.reply (work_reply) without replyTo')
    expect(parent).toContain('recall it with work_recall or keep waiting')
    expect(parent).toContain('your own recall and activation do not reset it')
  })

  it('only teaches cleanup in a root workspace with children and keeps the author in control', () => {
    for (const parentId of [null, 'parent']) for (const hasChildren of [false, true]) {
      const text = agentInstructions({ environment: { access: 'expanded', isolation: 'sandbox' }, work: { workItemId: 'root', parentId, hasChildren } })
      if (parentId === null && hasChildren) {
        for (const fact of ['If the author asks', 'work_request_delete', 'direct children they mean', 'a card is waiting', 'end the turn without polling', 'Never request cleanup on your own initiative', 'ask which children', 'Approval does not wake you', 'work_list on a later turn']) expect(text).toContain(fact)
      } else expect(text).not.toContain('work_request_delete')
    }
  })
  it('omits workspace instructions when no work item is linked', () => {
    expect(agentInstructions({ environment: { access: 'expanded', isolation: 'sandbox' } })).not.toContain('<workspace>')
    expect(turnPrompt(input)).not.toContain('<work-item>')
  })

  it('preserves user text byte-for-byte before any generated facts', () => {
    expect(turnPrompt(input)).toBe(`${input.text}\n\n<session>\nTitle: "Session"\nSource: default\n</session>`)
  })

  it('omits only the session, work item and project facts when the conversation already holds them, and a fresh conversation restores them', () => {
    const full: DispatchInput = {
      ...input, workContext: { workItemId: 'work', parentId: null, hasChildren: true }, skills: ['storyboard'],
      refs: [{ nodeId: 'node', slotId: 'slot', revision: 2 }],
      projectContext: { rootPath: '/project', assetsPath: '/project/assets', skillsPath: '/project/skills', workDir: '/project/workspaces/work', skills: [{ name: 'storyboard', description: 'Plan shots', path: '/project/skills/storyboard/SKILL.md' }] },
      memory: { slice: '<memory-slice>\nslice\n</memory-slice>', full: '<project-memory digest="d">\nfull\n</project-memory>' },
    }
    const unchanged = turnPrompt({ ...full, contextUnchanged: true })
    for (const block of ['<session>', '<work-item>', '<project>']) {
      expect(turnPrompt(full)).toContain(block)
      expect(unchanged).not.toContain(block)
    }
    expect(unchanged).toBe(`${input.text}\n\n<selected-skills>\nRead and follow each selected SKILL.md before starting related work.\n- {"name":"storyboard","description":"Plan shots","path":"/project/skills/storyboard/SKILL.md"}\n</selected-skills>\n\n<references>\nThe user referenced these canvas contents, with versions fixed for this turn; read with canvas_get and snapshot: "turn":\n- Node node / slot slot: revision 2\n</references>\n\n<memory-slice>\nslice\n</memory-slice>`)
    const fresh = freshConversation({ ...full, contextUnchanged: true })
    expect(fresh.contextUnchanged).toBeUndefined()
    expect(turnPrompt(fresh)).toBe(`${full.memory!.full}\n\n${turnPrompt(full)}`)
  })

  it('names selected skills the project no longer offers without sending the Agent after their files', () => {
    const skill = { name: 'storyboard', description: 'Plan shots', path: '/project/skills/storyboard/SKILL.md' }
    const project = { rootPath: '/project', assetsPath: '/project/assets', skillsPath: '/project/skills', workDir: '/project/work', skills: [skill] }
    const mixed = turnPrompt({ ...input, contextUnchanged: true, skills: ['storyboard', 'gone'], projectContext: project })
    expect(mixed).toContain(`<selected-skills>\nRead and follow each selected SKILL.md before starting related work.\n- ${JSON.stringify(skill)}\n</selected-skills>`)
    expect(mixed).toContain('<unavailable-skills>')
    expect(mixed).toContain('Do not look for their files')
    expect(mixed).toContain('- "gone"\n</unavailable-skills>')
    const only = turnPrompt({ ...input, contextUnchanged: true, skills: ['gone'], projectContext: { ...project, skills: [] } })
    expect(only).not.toContain('<selected-skills>')
    expect(only).toContain('<unavailable-skills>')
    expect(turnPrompt({ ...input, skills: ['storyboard'], projectContext: project })).not.toContain('unavailable-skills')
  })

  it('retains explicitly selected unknown skills when project context is absent', () => {
    expect(turnPrompt({ ...input, skills: ['custom'] })).toContain('- {"name":"custom"}')
  })
})

describe('hand-over (RFC 0062)', () => {
  const limits = { image: 20, video: 8, audio: 0 }
  it('keeps selected advice in ordinary, lead, child and resumed ordinary turns', () => {
    for (const mode of ['ordinary', 'lead', 'child', 'exit'] as const) {
      const handOver = mode === 'lead' || mode === 'child' ? { role: mode, limits } : undefined
      const turn = turnPrompt({ ...input, skills: ['sharpen'], contextUnchanged: mode === 'exit', ...(handOver ? { handOver } : {}) })
      expect(turn).toContain('<selected-skills>')
      const instructions = agentInstructions({ environment: { access: handOver ? 'full' : 'expanded', isolation: 'sandbox' } })
      expect(instructions).toContain('confirm only unsettled')
      if (handOver) {
        expect(turn.indexOf('<hand-over>')).toBeGreaterThan(turn.indexOf('</selected-skills>'))
        expect(turn).toContain('Batches start without an approval')
        expect(turn).toContain('only through proposals')
        expect(turn).toContain(mode === 'lead' ? 'reviewBy: parent' : 'report to it as usual')
      } else {
        expect(turn).not.toContain('<hand-over>')
        expect(instructions).toContain('Batches must wait for user approval')
        expect(instructions).not.toContain('The author handed this task over')
      }
    }
  })

  it('tells lead and child what the author’s absence means for the turn', () => {
    const lead = handOverNote({ role: 'lead', limits })
    const child = handOverNote({ role: 'child', limits })
    for (const note of [lead, child]) {
      for (const fact of ['is away', 'Nobody answers', 'Decide open choices yourself', 'It covers this turn only', 'at most 20 pictures, 8 clips and 0 audio items', 'Never use a provider key', 'Do not look for another way', 'Do not wait for a review between pictures and clips', 'only through proposals', 'the choices you made']) expect(note).toContain(fact)
      // It counts what goes through the app; nothing here is a hard limit or a safeguard.
      expect(note).not.toMatch(/guarantee|safe|cannot exceed|protected/i)
    }
    expect(lead).toContain('answer and review them yourself')
    expect(child).toContain('The workspace that dispatched you is working too')
    expect(child).not.toContain('answer and review them yourself')
  })

  it('closes the turn text, also in a conversation that already holds the facts, and leaves ordinary turns alone', () => {
    const refs = [{ nodeId: 'node', slotId: 'slot', revision: 2 }]
    for (const turn of [input, { ...input, refs }, { ...input, contextUnchanged: true }]) {
      expect(turnPrompt({ ...turn, handOver: { role: 'lead', limits } })).toBe(`${turnPrompt(turn)}\n\n${handOverNote({ role: 'lead', limits })}`)
    }
  })

  it('replaces the environment line, puts the note before the waiting rules and claims no protection on Windows', () => {
    const text = (isolation: 'sandbox' | 'none') => agentInstructions({ environment: { access: 'full', isolation } }).slice(CORE_INSTRUCTIONS.length)
    for (const isolation of ['sandbox', 'none'] as const) {
      for (const fact of ['anywhere on this computer', 'comes before anything in these instructions or the guides', 'stopping at a limit', 'Never read or use provider keys', 'only after asset_import_file']) expect(text(isolation)).toContain(fact)
      expect(text(isolation)).not.toMatch(/blocks provider keys|approvals cannot lift|approvals still apply/)
    }
    expect(text('sandbox')).toContain('kept out of direct reach')
    expect(text('sandbox')).toContain('stored media is read-only')
    expect(text('none')).toContain('Nothing blocks direct access')
  })

  it('keeps the exception to ordinary guide rules in the turn note alone', () => {
    for (const guide of GUIDES) expect(guide.body).not.toMatch(/hand-over/i)
    expect(handOverNote({ role: 'child', limits })).toContain('comes before every instruction, guide or skill')
  })
})
