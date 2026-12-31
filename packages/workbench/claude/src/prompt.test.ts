import { describe, expect, it } from 'vitest'
import { AGENT_MCP_TOOL_NAMES, estimateTokens } from '@vis/protocol'
import { agentInstructions, AUTHOR_RULES, CHILD_AGENT_CONFIG_INSTRUCTIONS, GUIDES, turnPrompt, type AgentEnvironment, type DispatchInput } from '@vis/workbench-core'
import { buildPrompt, systemAppend } from './prompt'

const input: DispatchInput = {
  sessionId: 'session', turnId: 'turn', text: '绘制雨夜街道', inputSnapshotId: 'snapshot',
  refs: [], resumeId: null, sessionTitle: 'Claude 1', titleSource: 'default',
}

const works: { name: string; work: DispatchInput['workContext'] }[] = [
  { name: 'no work item', work: undefined },
  { name: 'root without children', work: { workItemId: 'root', parentId: null, hasChildren: false } },
  { name: 'root with children', work: { workItemId: 'root', parentId: null, hasChildren: true } },
  { name: 'child', work: { workItemId: 'child', parentId: 'root', hasChildren: false } },
]

const environments: { name: string; expanded: boolean; isolated: boolean; handedOver: boolean; environment: AgentEnvironment }[] = [
  { name: 'read-only', expanded: false, isolated: false, handedOver: false, environment: { access: 'readOnly', isolation: 'none' } },
  { name: 'expanded without isolation', expanded: true, isolated: false, handedOver: false, environment: { access: 'expanded', isolation: 'none' } },
  { name: 'expanded in the sandbox', expanded: true, isolated: true, handedOver: false, environment: { access: 'expanded', isolation: 'sandbox' } },
  { name: 'hand-over without isolation', expanded: true, isolated: false, handedOver: true, environment: { access: 'full', isolation: 'none' } },
  { name: 'hand-over in the sandbox', expanded: true, isolated: true, handedOver: true, environment: { access: 'full', isolation: 'sandbox' } },
]

const cases = works.flatMap(({ name, work }) => environments.map(env => ({
  ...env, name: `${name}, ${env.name}`, work,
  shared: agentInstructions({ environment: env.environment, work }),
  instructions: systemAppend(work, env.expanded, env.isolated, env.handedOver),
})))

describe('System append', () => {
  it.each(cases)('is the shared instructions followed by a short Claude suffix: $name', ({ shared, instructions }) => {
    expect(instructions.startsWith(`${shared}\n\n`)).toBe(true)
    expect(instructions.slice(shared.length + 2).length).toBeLessThanOrEqual(500)
    expect(instructions.split(AUTHOR_RULES)).toHaveLength(2)
  })

  it.each(cases)('stays within its size budget: $name', ({ work, instructions }) => {
    expect(instructions.length).toBeLessThanOrEqual(work ? 10_000 : 7_300)
    expect(estimateTokens(instructions)).toBeLessThanOrEqual(work ? 3_350 : 2_450)
  })

  it.each(cases)('is written in English: $name', ({ instructions }) => {
    expect(instructions).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it.each(cases)('indexes the guides and carries the rules this session needs: $name', ({ work, instructions }) => {
    for (const { topic, when } of GUIDES) expect(instructions).toContain(`- ${topic}: ${when}`)
    expect(instructions).toContain('session_set_title')
    expect(instructions.includes('turn_unreported')).toBe(work?.hasChildren === true)
    expect(instructions.includes('work_request_delete')).toBe(work?.parentId === null && work.hasChildren)
    // Only a root workspace dispatches, so only it learns how to configure children
    expect(instructions.includes(CHILD_AGENT_CONFIG_INSTRUCTIONS)).toBe(work?.parentId === null)
  })

  it.each(cases)('describes the native tools and approvals of its environment: $name', ({ expanded, isolated, handedOver, instructions }) => {
    expect(instructions.includes('Only Read, Glob, Grep and the vis tools are available.')).toBe(!expanded && !handedOver)
    expect(instructions.includes("Every Bash command, and every read outside the workspace or project, waits for the author's approval here")).toBe(expanded && !isolated && !handedOver)
    // RFC 0062: nobody answers during a hand-over, so its note has to outrank asking
    expect(instructions.includes('Ask questions in your reply')).toBe(!handedOver)
    expect(instructions.includes('comes before anything in these instructions or the guides about asking, offering options')).toBe(handedOver)
    expect(instructions).toContain('AskUserQuestion is unavailable.')
  })

  it('defaults to the restricted environment', () => {
    expect(systemAppend()).toBe(systemAppend(undefined, false, false, false))
  })

  it('every named vis MCP tool is registered for agents', () => {
    const registered = new Set(AGENT_MCP_TOOL_NAMES.map(name => `mcp__vis__${name}`))
    const named = new Set(cases.flatMap(({ instructions }) => [...instructions.matchAll(/mcp__vis__[A-Za-z0-9_]+/g)].map(match => match[0])))
    expect(named).toContain('mcp__vis__canvas_get')
    expect(named).toContain('mcp__vis__vis_call')
    for (const name of named) expect(registered.has(name), name).toBe(true)
  })
})

describe('Turn input', () => {
  const skill = { name: 'storyboard', description: 'Plan shots', path: '/project/skills/storyboard/SKILL.md' }
  const full: DispatchInput = {
    ...input, skills: [skill.name], workContext: { workItemId: 'work_1', parentId: null, hasChildren: true },
    refs: [{ nodeId: 'node', slotId: 'slot', revision: 2 }, { nodeId: 'target', slotId: 'main', revision: null }],
    projectContext: { rootPath: '/project', assetsPath: '/project/assets', skillsPath: '/project/skills', workDir: '/project/work', skills: [skill] },
    memory: { block: '<project-memory digest="d">\nfull\n</project-memory>', slice: '<memory-slice>\nslice\n</memory-slice>', full: '<project-memory digest="d">\nfull\n</project-memory>' },
    handOver: { role: 'lead', limits: { image: 3, video: 2, audio: 1 } },
  }

  it.each([
    { name: 'plain text', turn: input },
    { name: 'a fresh conversation with everything', turn: full },
    { name: 'a conversation that holds the facts', turn: { ...full, contextUnchanged: true } },
    { name: 'memory only', turn: { ...input, memory: full.memory! } },
    { name: 'skills only', turn: { ...input, skills: full.skills! } },
    { name: 'references only', turn: { ...input, refs: full.refs } },
    { name: 'hand-over only', turn: { ...input, handOver: full.handOver! } },
  ])('is the shared turn prompt: $name', ({ turn }) => {
    expect(buildPrompt(turn)).toBe(turnPrompt(turn))
  })

  it('preserves user text byte-for-byte between memory and the generated facts', () => {
    const text = '  \n\tUser text  \r\nwith original spacing, $& and `ticks`.\n\n  '
    for (const contextUnchanged of [false, true]) {
      const prompt = buildPrompt({ ...full, text, contextUnchanged })
      const before = `${full.memory!.block}\n\n`
      expect(prompt.startsWith(`${before}${text}\n\n${contextUnchanged ? '<selected-skills>' : '<session>'}\n`)).toBe(true)
      const offset = Buffer.byteLength(before)
      expect(Buffer.from(prompt).subarray(offset, offset + Buffer.byteLength(text))).toEqual(Buffer.from(text))
      for (const part of ['<selected-skills>', '<references>', full.memory!.slice!, '<hand-over>']) expect(prompt).toContain(part)
      for (const part of ['<session>', '<work-item>', '<project>']) expect(prompt.includes(part)).toBe(!contextUnchanged)
    }
  })
})
