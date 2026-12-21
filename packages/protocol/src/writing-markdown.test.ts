import { describe, expect, it } from 'vitest'
import { chaptersToMarkdown, chaptersToPlainText, markdownToPlainText, parseInline, parseMarkdown } from './writing-markdown'

describe('writing markdown subset', () => {
  it('parses the blocks the editor produces', () => {
    const blocks = parseMarkdown('# 标题\n\n第一段\n续行\n\n> 引文\n\n* * *\n\n- 甲\n- [x] 乙\n\n3. 三\n4. 四\n\n```\ncode *x*\n```')
    expect(blocks.map(block => block.type)).toEqual(['heading', 'paragraph', 'quote', 'sceneBreak', 'list', 'list', 'code'])
    expect(blocks[1]).toEqual({ type: 'paragraph', inline: [{ type: 'text', text: '第一段' }, { type: 'br' }, { type: 'text', text: '续行' }] })
    expect(blocks[4]).toMatchObject({ ordered: false, items: [{ checked: null }, { checked: true }] })
    expect(blocks[5]).toMatchObject({ ordered: true, start: 3 })
    expect(blocks[6]).toEqual({ type: 'code', text: 'code *x*' })
  })

  it('nests list items and quotes', () => {
    const [list] = parseMarkdown('- one\n  - inner\n- two')
    expect(list).toMatchObject({ type: 'list', items: [{ blocks: [{ type: 'paragraph' }, { type: 'list' }] }, {}] })
    const [quote] = parseMarkdown('> a\n> > b')
    expect(quote).toMatchObject({ type: 'quote', blocks: [{ type: 'paragraph' }, { type: 'quote' }] })
  })

  it('handles emphasis beside CJK punctuation and keeps underscores literal', () => {
    expect(parseInline('**「引用」**后面')).toEqual([{ type: 'strong', children: [{ type: 'text', text: '「引用」' }] }, { type: 'text', text: '后面' }])
    expect(parseInline('他说*轻声*道')).toEqual([{ type: 'text', text: '他说' }, { type: 'em', children: [{ type: 'text', text: '轻声' }] }, { type: 'text', text: '道' }])
    expect(parseInline('***both***')).toEqual([{ type: 'em', children: [{ type: 'strong', children: [{ type: 'text', text: 'both' }] }] }])
    expect(parseInline('a_b_c and 2 * 3 * 4')).toEqual([{ type: 'text', text: 'a_b_c and 2 * 3 * 4' }])
    expect(parseInline(String.raw`\*not\*`)).toEqual([{ type: 'text', text: '*not*' }])
    expect(parseInline('`a*b*` [链接](https://example.com)')).toEqual([
      { type: 'code', text: 'a*b*' }, { type: 'text', text: ' ' }, { type: 'link', children: [{ type: 'text', text: '链接' }], url: 'https://example.com' },
    ])
    expect(parseInline('<b>raw</b>')).toEqual([{ type: 'text', text: '<b>raw</b>' }])
  })

  it('makes plain text with the paragraph options the author chose', () => {
    const body = '第一段**粗**\n\n第二段\n\n* * *\n\n- 甲\n1. 乙'
    expect(markdownToPlainText(body)).toBe('第一段粗\n\n第二段\n\n* * *\n\n• 甲\n\n1. 乙')
    expect(markdownToPlainText('甲\n\n乙', { separator: 'single', indent: 'two-ideographic-spaces' })).toBe('　　甲\n　　乙')
  })

  it('assembles chapters in order with titles as headings', () => {
    const chapters = [{ title: '第一章', body: '甲\r\n' }, { title: '第二章', body: '' }]
    expect(chaptersToMarkdown(chapters)).toBe('# 第一章\n\n甲\n\n# 第二章\n')
    expect(chaptersToMarkdown(chapters, { headingLevel: 2, includeTitles: false })).toBe('甲\n')
    expect(chaptersToPlainText(chapters, { separator: 'single' })).toBe('第一章\n甲\n第二章\n')
  })
})
