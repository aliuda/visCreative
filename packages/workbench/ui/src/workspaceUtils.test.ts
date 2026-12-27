import { describe, expect, it } from 'vitest'
import { workspaceSlug } from './WorkspaceDialog'
import { compactCommand, mentionQuery, plainTextSummary, shortenDirectory, slashSkillQuery, workMessageText } from './workspaceUtils'

describe('Workspace display and Skill references', () => {
  it('Node summaries strip Markdown markers while retaining link text, code, and ordinary punctuation', () => {
    expect(plainTextSummary('# 标题\n**重点** 和 *强调*\n- [x] 第一镜\n2. [参考](https://example.com)')).toBe('标题\n重点 和 强调\n第一镜\n参考')
    expect(plainTextSummary('```ts\nconst file_name = "C#"\n```')).toBe('const file_name = "C#"')
    expect(plainTextSummary('> __旁白__ ~~删除~~ `代码`')).toBe('旁白 删除 代码')
    expect(plainTextSummary('```js\nconst area = width * height * scale\n```')).toBe('const area = width * height * scale')
    expect(plainTextSummary('2 * 3 * 4 和 `*字面内容*`')).toBe('2 * 3 * 4 和 *字面内容*')
  })
  it('Directories retain their beginning and end; short directories display in full', () => {
    expect(shortenDirectory('/tmp/project')).toBe('/tmp/project')
    const path = '/Users/creative/very-long-project/workspaces/storyboard-2026'
    expect(shortenDirectory(path)).toBe(`${path.slice(0, 18)}…${path.slice(-23)}`)
  })
  it('New-directory previews follow the backend Unicode slug rules', () => {
    expect(workspaceSlug(' ..测试 Story / 01.. ')).toBe('测试-story-01')
    expect(workspaceSlug('...')).toBe('')
  })
  it('Recognize slash only at a word boundary before the cursor without mistaking file paths', () => {
    expect(slashSkillQuery('/story', 6)).toEqual({ query: 'story', start: 0, end: 6 })
    expect(slashSkillQuery('使用 /港风 后续', 6)).toEqual({ query: '港风', start: 3, end: 6 })
    expect(slashSkillQuery('/story text', 11)).toBeNull()
    expect(slashSkillQuery('/tmp/skills', 11)).toBeNull()
    expect(slashSkillQuery('https://example.com', 19)).toBeNull()
    expect(mentionQuery('@', 1)).toEqual({ query: '', start: 0, end: 1 })
    expect(mentionQuery('看看 @主角', 6)).toEqual({ query: '主角', start: 3, end: 6 })
    expect(mentionQuery('@主角 后面', 6)).toBeNull()
    expect(mentionQuery('a@b.com', 7)).toBeNull()
  })
  it('Recognize @ in unspaced CJK writing, after punctuation and as the full-width at sign, but not inside email addresses', () => {
    expect(mentionQuery('参照@', 3)).toEqual({ query: '', start: 2, end: 3 })
    expect(mentionQuery('参照@主角', 5)).toEqual({ query: '主角', start: 2, end: 5 })
    expect(mentionQuery('参照＠主角', 5)).toEqual({ query: '主角', start: 2, end: 5 })
    expect(mentionQuery('use,@img', 8)).toEqual({ query: 'img', start: 4, end: 8 })
    expect(mentionQuery('参照，@', 4)).toEqual({ query: '', start: 3, end: 4 })
    expect(mentionQuery('(@', 2)).toEqual({ query: '', start: 1, end: 2 })
    expect(mentionQuery('use@', 4)).toBeNull()
    expect(mentionQuery('me@example.com', 14)).toBeNull()
    expect(mentionQuery('room 9@', 7)).toBeNull()
    // The caret position decides: text after the caret is not part of the query
    expect(mentionQuery('参照@主角的样子', 5)).toEqual({ query: '主角', start: 2, end: 5 })
    expect(mentionQuery('josé@', 5)).toBeNull()
    expect(mentionQuery('first_@', 7)).toBeNull()
    expect(mentionQuery('参照１@', 4)).toBeNull()
    expect(mentionQuery('カメラ@', 4)).toEqual({ query: '', start: 3, end: 4 })
  })
})

describe('workMessageText', () => {
  it('hides delivery IDs from every header in a batch and keeps the source and body', () => {
    const header = (id: string) => `[工作消息 · brief · 来自 系统 · wmsg_${id} · 批次 dlv_1]`
    expect(workMessageText(`${header('a')}\n写第一段\n\n${header('b')}\n写第二段`)).toBe('[工作消息 · brief · 来自 系统]\n写第一段\n\n[工作消息 · brief · 来自 系统]\n写第二段')
  })
})

describe('compactCommand', () => {
  it('runs only as the whole message and flags extra text', () => {
    expect(['/compact', '  /compact \n'].map(compactCommand)).toEqual(['run', 'run'])
    expect(['/compact keep the shot list', '/compact\nand go on'].map(compactCommand)).toEqual(['arguments', 'arguments'])
    expect(['', 'compact', '/compactor', '/comp', 'please /compact', '/Compact'].map(compactCommand)).toEqual([null, null, null, null, null, null])
  })
})
