import { describe, expect, it } from 'vitest'
import {
  listCapabilities, MCP_SEARCH_LIMITS, mcpCatalog, parseVisDescribeParams, searchMcpTools, specialistCanvasOps,
  type McpSearchResult, type MethodName,
} from './index'
import { MCP_SEARCH_TERMS } from './mcp-search-terms'

const projectCatalog = mcpCatalog(listCapabilities('agent', 'project'))
const workCatalog = mcpCatalog(listCapabilities('agent', 'work'))
const agentMethods = listCapabilities('agent').map(entry => entry.method as MethodName).filter(method => !method.startsWith('capabilities.'))
const projectOnly = /^(providers\.list|font\.list|providers_list|font_list)$|^(timeline|scene|script|previz)[._]/
const namesOf = (result: McpSearchResult) => result.matches.map(match => match.name)

/** Creator intents used to tune the synonym dictionary, with the tool or canvas operation each one is after. */
const TUNING: [query: string, expected: string][] = [
  ['帮我生成一张赛博朋克风格的图片', 'generation.submit'],
  ['把这张图做成一段视频', 'generation.submit'],
  ['现在生成进度怎么样了', 'generation.get'],
  ['那个结果未知的任务重新查一下', 'generation.recheck'],
  ['别生成了，取消这个任务', 'generation.cancel'],
  ['用同样参数再来一张', 'generation.regenerate'],
  ['有哪些可用模型，支持什么分辨率', 'providers.list'],
  ['帮我删掉图片，走删除审批', 'text.requestDelete'],
  ['从视频里抽几张关键帧', 'asset.extractFrames'],
  ['把视频裁剪到前十秒', 'media.process'],
  ['导出成片为视频文件', 'media.process'],
  ['在时间线里加字幕和转场', 'timeline.patch'],
  ['修改分镜里某个镜头的台词', 'script.patch'],
  ['搭建一个3D场景摆放道具', 'scene.set'],
  ['记住我们的决定，以后都这样', 'memory.propose'],
  ['记忆提案审核了没有', 'memory.proposalList'],
  ['这个项目之前定过什么设定规则', 'memory.query'],
  ['导入本地文件到素材库', 'asset.importFile'],
  ['系列里共享的角色有哪些', 'series.entityList'],
  ['以后汇报都用中文，帮我存成工作习惯', 'habit.proposeDraft'],
  ['给子任务切换模型和思考强度', 'work.setAgentConfig'],
  ['画布太乱了帮我整理一下', 'canvas.organize.propose'],
  ['润色一下第三章的文字', 'text.propose'],
  ['把分镜全部批量生成出来', 'script.batch.start'],
  ['这个节点的历史版本在哪里', 'slot.history'],
  ['text_request_delete', 'text.requestDelete'],
  ['series_list', 'series.entityList'],
  ['gen_recheck', 'generation.recheck'],
  ['memory_proposals', 'memory.proposalList'],
  ['asset_frames', 'asset.extractFrames'],
  ['timeline.patch', 'timeline.patch'],
  ['scene.set', 'scene.set'],
  ['script.patch', 'script.patch'],
  ['habit_proposeDraft', 'habit.proposeDraft'],
  ['work_set_agent_config', 'work.setAgentConfig'],
  ['how do I call mcp__vis__media_get', 'media.get'],
  ['generate an image of a rooftop garden', 'generation.submit'],
  ['check on the job I submitted, is it finished', 'generation.get'],
  ['the result is unknown, poll it again without paying twice', 'generation.recheck'],
  ['stop the video generation I queued', 'generation.cancel'],
  ['reroll with the same settings and references', 'generation.regenerate'],
  ['which models and aspect ratios are available', 'providers.list'],
  ['trim the first two seconds off a clip', 'media.process'],
  ['extract still frames from the video', 'asset.extractFrames'],
  ['add a crossfade transition between two clips', 'timeline.patch'],
  ['preview what the composite looks like at five seconds', 'timeline.inspect'],
  ['find the beats in this song', 'media.analyze'],
  ['edit the dialogue of one storyboard shot', 'script.patch'],
  ['delegate this task to a child agent', 'work.dispatch'],
  ['approve the finished work from my child', 'work.review'],
  ['tell my parent that I am blocked', 'work.report'],
  ['remember that the protagonist is left handed', 'memory.propose'],
  ['save my method as a reusable skill', 'skill.proposeDraft'],
  ['rename this chat session', 'session.setTitle'],
  ['restore an older version of this slot', 'slot.history'],
  ['browse the images in the asset library', 'asset.list'],
  ['tag and categorize these uploads', 'asset.label'],
  ['reuse a character from the series in this project', 'entity.link'],
  ['rewrite a paragraph in my manuscript', 'text.propose'],
]

describe('MCP intent search', () => {
  it('has terms for every agent method and specialist canvas operation, and for nothing else', () => {
    expect(Object.keys(MCP_SEARCH_TERMS).sort()).toEqual([...agentMethods, ...specialistCanvasOps('project', 'c2')].sort())
  })

  it('finds at least 95% of the creator intents in the top five, within the size limit', () => {
    const han = /\p{Script=Han}/u
    expect(TUNING.filter(([query]) => han.test(query)).length).toBeGreaterThanOrEqual(20)
    expect(TUNING.filter(([query]) => !han.test(query)).length).toBeGreaterThanOrEqual(20)

    const missed: string[] = []
    for (const [query, expected] of TUNING) {
      const result = searchMcpTools(projectCatalog, query)
      expect(result.matches.length, query).toBeLessThanOrEqual(MCP_SEARCH_LIMITS.matches)
      expect(JSON.stringify(result).length, query).toBeLessThanOrEqual(MCP_SEARCH_LIMITS.chars)
      if (!namesOf(result).includes(expected)) missed.push(`${query} -> ${expected}, got ${namesOf(result).join(' ')}`)
    }
    console.log(`intent search top-5 recall: ${TUNING.length - missed.length}/${TUNING.length}`)
    expect(1 - missed.length / TUNING.length, missed.join('\n')).toBeGreaterThanOrEqual(0.95)
  })

  it.each(['text_request_delete', 'series_list', 'gen_recheck', 'memory_proposals', 'asset_frames', 'timeline.patch', 'scene.set', 'script.patch', 'habit_proposeDraft', 'work_set_agent_config'])('ranks the written name %s first', name => {
    const first = searchMcpTools(projectCatalog, name).matches[0]!
    expect([first.name, first.tool]).toContain(name)
  })

  it('answers the same way every time and breaks ties by name', () => {
    for (const [query] of TUNING) expect(JSON.stringify(searchMcpTools(projectCatalog, query))).toBe(JSON.stringify(searchMcpTools(projectCatalog, query)))
    // Nothing but the word tells these five apart, so they come in name order
    expect(namesOf(searchMcpTools(projectCatalog, 'snapshot'))).toEqual(['timeline.snapshotCreate', 'timeline.snapshotDelete', 'timeline.snapshotGet', 'timeline.snapshotList', 'timeline.snapshotRename'])
  })

  it('attaches at most three schemas in rank order and leaves listed tools out', () => {
    for (const [query] of TUNING) {
      const result = searchMcpTools(projectCatalog, query)
      const included = result.matches.filter(match => match.schema === 'included')
      expect(included.length, query).toBeLessThanOrEqual(MCP_SEARCH_LIMITS.schemas)
      expect([...Object.keys(result.tools ?? {}), ...Object.keys(result.canvasOps ?? {})].sort(), query).toEqual(included.map(match => match.name).sort())
      expect(Object.keys(result.tools ?? {}), query).not.toContain('canvas.apply')
    }
    const op = searchMcpTools(projectCatalog, 'node.setInputs')
    expect(op.matches[0]).toMatchObject({ name: 'node.setInputs', tool: 'canvas_apply', schema: 'included' })
    expect(op.canvasOps).toHaveProperty(['node.setInputs'])
  })

  it('passes over a schema that does not fit and still attaches a later one', () => {
    const result = searchMcpTools(projectCatalog, 'timeline.validate timeline.set slot.clear')
    const states = result.matches.filter(match => match.name !== 'canvas.apply').map(match => match.schema)
    expect(states.indexOf('omitted')).toBeGreaterThanOrEqual(0)
    expect(states.lastIndexOf('included')).toBeGreaterThan(states.indexOf('omitted'))
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(MCP_SEARCH_LIMITS.chars)
  })

  it('narrows to an area', () => {
    const result = searchMcpTools(projectCatalog, 'delete it', { domain: 'timeline' })
    expect(namesOf(result)).toContain('timeline.snapshotDelete')
    for (const name of namesOf(result)) expect(name).toMatch(/^(timeline\.|font\.list|asset\.importFile|media\.(process|get))/)
  })

  it('returns the area index when nothing matches', () => {
    for (const catalog of [projectCatalog, workCatalog]) {
      const result = searchMcpTools(catalog, 'qqzzxx 魑魅魍魉')
      expect(result.matches).toEqual([])
      expect(result).not.toHaveProperty('tools')
      expect(Object.keys(result.domains!)).toContain('memory')
    }
  })

  it('shows a work nothing of a project, whatever it asks for', () => {
    const queries = [...TUNING.map(([query]) => query), 'timeline', '时间线', 'storyboard script', '分镜', 'scene.set', 'font_list', 'providers_list', 'qqzzxx']
    for (const query of queries) {
      const result = searchMcpTools(workCatalog, query)
      for (const match of result.matches) {
        expect(workCatalog.allowed.has(match.name), `${query}: ${match.name}`).toBe(true)
        expect(match.name).not.toMatch(projectOnly)
      }
      for (const name of Object.keys(result.tools ?? {})) expect(name).not.toMatch(projectOnly)
      expect(result).not.toHaveProperty('canvasOps')
      for (const name of Object.values(result.domains ?? {}).flat()) {
        expect(name).not.toMatch(projectOnly)
        expect(name).not.toMatch(/^canvas\.apply /)
      }
    }
    expect(searchMcpTools(workCatalog, 'add a transition', { domain: 'timeline' }).matches).toEqual([])
  })

  it('takes a query only in c2, alone or with a domain', () => {
    expect(parseVisDescribeParams({ query: '  抽帧 ', domain: 'media' }, 'c2')).toEqual({ success: true, data: { query: '抽帧', domain: 'media' } })
    for (const args of [{ query: 'a' }, { query: ' a ' }, { query: 'x'.repeat(201) }, { query: 'trim', methods: ['media.get'] }, { query: 3 }]) {
      expect(parseVisDescribeParams(args, 'c2').success, JSON.stringify(args)).toBe(false)
    }
    for (const mode of ['progressive', 'c1-terse', 'wide'] as const) expect(parseVisDescribeParams({ query: 'trim' }, mode).success).toBe(false)
    expect(parseVisDescribeParams({ query: 'trim', toolSummary: 'Find a tool' }, 'c2')).toEqual({ success: true, data: { query: 'trim' } })
  })
})
