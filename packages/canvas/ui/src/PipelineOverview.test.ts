import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocaleProvider, type Locale } from '@vis/ui-kit'
import { describe, expect, it } from 'vitest'
import type { NodeView } from '@vis/protocol'
import { PipelineOverview, type PipelineOverviewProps, type PipelinePreview } from './PipelineOverview'

const node = (nodeId: string, kind: NodeView['kind'], title: string, assetVersionId?: string): NodeView => ({
  nodeId, kind, title, x: 0, y: 0, w: 320, h: 180, z: 1, layoutRevision: 1,
  slots: assetVersionId ? [{ slotId: `${nodeId}-main`, slotKey: 'main', revision: 1, content: { type: 'asset', assetVersionId, mime: 'image/png' } }] as NodeView['slots'] : [],
})
const nodes = new Map([
  node('note', 'text', 'Loose note'), node('outline', 'text', 'Outline'), node('script', 'script', 'Episode'),
  node('hero', 'image', 'Hero cover', 'hero-v1'), node('raw', 'image', 'Raw still', 'raw-v1'), node('style', 'image', 'Palette', 'style-v1'),
].map(item => [item.nodeId, item]))
const rect = { x: 0, y: 0, w: 100, h: 100 }
const zone = (key: PipelinePreview['zones'][number]['key'], nodeIds: string[], rows = [{ key: 'all', nodeIds }]) => ({ key, rect, frameId: null, nodeIds, rows })
const zones = [
  zone('unlinked', ['note']), zone('docs', ['outline']), zone('script', ['script']), zone('characters', ['hero']),
  zone('other_assets', ['style', 'raw'], [{ key: 'entity:style', nodeIds: ['style'] }, { key: 'unclassified', nodeIds: ['raw'] }]),
]
const ops = ['note', 'outline', 'hero'].map(nodeId => ({ op: 'node.layout' as const, nodeId, x: 1, y: 1 }))
const preview = (over: Partial<PipelinePreview['plan']> = {}): PipelinePreview => {
  const plan = { zones, pinnedFrames: [{ nodeId: 'frame', frameId: null, memberCount: 2 }, { nodeId: 'inner', frameId: 'frame', memberCount: 0 }],
    unclassifiedMediaNodeIds: ['raw'], inferredNodeIds: [], brokenRefs: 2, bounds: rect, ops, groups: [], removedFrames: [], untouched: [], ...over }
  return { ...plan, plan, facts: { version: 1, entities: [] }, planDigest: 'digest', reviewToken: 'token', eventSeq: 9, snapshotVersion: 1 } as PipelinePreview
}
const render = (locale: Locale, props: Partial<PipelineOverviewProps> = {}) => renderToStaticMarkup(createElement(LocaleProvider, {
  locale, setLocale() {}, children: createElement(PipelineOverview, {
    state: { status: 'ready', preview: preview() }, stale: false, busy: false, error: null, notice: null, nodes, hiddenWorking: 1,
    thumbnailUrl: id => `/thumb/${id}`, posterUrl: id => `/poster/${id}`, layouts: { category: { count: 2, disabled: false }, groups: true },
    moreOpen: false, style: {}, onMoreOpen() {}, onApply() {}, onRefresh() {}, onClose() {}, onFrameByCategory() {}, onFrameGroups() {},
    onSuggestSettings: async () => ({ status: 'no-session' as const }), ...props,
  }),
}))

describe('Pipeline overview', () => {
  it('lists only the planned zones with counts, a one-line summary and the settings suggestion, without legacy knobs', () => {
    const zh = render('zh-CN')
    expect(zh).toContain('aria-label="整理画布"')
    expect(zh).not.toContain('整理整个画布')
    for (const label of ['未关联，1 个节点', '资料与总结，1 个节点', '分镜脚本，1 个节点', '人物类资产，1 个节点', '其他资产，2 个节点']) expect(zh).toContain(label)
    expect(zh).not.toContain('道具与场景资产')
    expect(zh).not.toContain('视频，')
    expect(zh).toContain('不会删除任何节点')
    expect(zh).toContain('其中未归类资产 1 个 · 风格、共享或已标类别 1 个')
    expect(zh).toContain('移动 3 个节点 · 保留 1 个已有框原位不动 · 1 个隐藏的工作文档保持原位 · 2 处关联已失效')
    expect(zh).toContain('有 1 个素材还没有归入设定')
    expect(zh).toContain('请 Agent 建议设定')
    expect(zh).toContain('/thumb/hero-v1')
    expect(zh).not.toMatch(/type="radio"|type="checkbox"|<select/)
    expect(zh).toMatch(/<button class="is-primary"[^>]*>确认整理<\/button>/)
    expect(zh).not.toMatch(/<button class="is-primary"[^>]*disabled/)
    const en = render('en')
    for (const label of ['Unlinked, 1 node', 'Docs &amp; Summary, 1 node', 'Script &amp; Previz, 1 node', 'Character Assets, 1 node', 'Other Assets, 2 nodes']) expect(en).toContain(label)
    expect(en).toContain('Move 3 nodes · 1 existing frame stays in place · 1 hidden working document stays in place · 2 broken links')
    expect(en).toContain('Suggest settings')
  })

  it('explains why Organize is unavailable: loading, stale and already organized', () => {
    const disabled = /<button class="is-primary" aria-describedby="vis-pipeline-reason" disabled="">/
    const loading = render('en', { state: { status: 'loading' } })
    expect(loading).toMatch(disabled)
    expect(loading).toContain('Wait for the preview before organizing')
    const stale = render('zh-CN', { stale: true })
    expect(stale).toMatch(disabled)
    expect(stale).toContain('画布或设定已更新')
    expect(stale).toContain('刷新预览')
    const done = render('en', { state: { status: 'ready', preview: preview({ ops: [], unclassifiedMediaNodeIds: [] }) } })
    expect(done).toMatch(disabled)
    expect(done).toContain('The canvas is already organized by stage. Nothing needs to move.')
    expect(done).not.toContain('Suggest settings')
  })

  it('falls back to opening the Library without an Agent, and offers only explicit layouts where no stage plan exists', () => {
    const library = render('en', { onSuggestSettings: undefined, onOpenLibrary() {} })
    expect(library).toContain('Open Library')
    expect(library).not.toContain('Suggest settings')
    const hosted = render('en', { state: { status: 'unavailable' } })
    expect(hosted).toContain('Frame by category')
    expect(hosted).toContain('Frame groups…')
    expect(hosted).not.toContain('>Organize<')
  })
})
