import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LocaleProvider, type Locale } from '@vis/ui-kit'
import { CanvasView, selectCanvasNode, type CanvasViewProps } from './CanvasView'
import { OrganizationPreview } from './OrganizationPreview'
import { OrganizeGroupEditor } from './OrganizeGroupEditor'
import type { NodeView } from '@vis/protocol'
import { numberedReferences } from './prompt-references'

const render = (locale: Locale) => renderToStaticMarkup(createElement(LocaleProvider, {
  locale, setLocale() {}, children: createElement(CanvasView, { nodes: [], assetUrl: (id: string) => id } as unknown as CanvasViewProps),
}))

describe('Canvas UI language', () => {
  it('English toolbar, category suggestions, and empty-canvas hints contain no Chinese', () => {
    const html = render('en')
    expect(html).toContain('aria-label="Generate image"')
    expect(html).toContain('aria-label="Canvas shortcuts"')
    expect(html).toContain('value="Characters"')
    expect(html).not.toMatch(/[\u3400-\u9fff]/)
  })

  it('Chinese toolbar, category suggestions, and menu copy remain unchanged', () => {
    const html = render('zh-CN')
    expect(html).toContain('aria-label="生图"')
    expect(html).toContain('aria-label="画布快捷键"')
    expect(html).toContain('value="人物"')
    expect(html).toContain('整理全部产物；保留内容、连线和已有框大小，可一次撤销。')
  })
})

it.each([['en', 'Import manuscript', 'Text'], ['zh-CN', '导入文稿', '文本']] as const)('draws a different icon on every %s creation toolbar button', (locale, importLabel, textLabel) => {
  const html = renderToStaticMarkup(createElement(LocaleProvider, {
    locale, setLocale() {}, children: createElement(CanvasView, {
      nodes: [], assetUrl: (id: string) => id, library: { label: 'Library', open: false, toggle() {} }, onOrganize: async () => {},
    } as unknown as CanvasViewProps),
  }))
  const toolbar = html.slice(html.indexOf('data-canvas-obstacle="bottom"')).split('class="vis-toolbar-more"')[0]!
  const icons = [...toolbar.matchAll(/<button[^>]*aria-label="([^"]+)"[^>]*><svg[^>]*>(.*?)<\/svg><\/button>/g)].map(([, label, icon]) => ({ label, icon }))
  // 11 creation and view tools, upload and the library
  expect(icons).toHaveLength(13)
  expect(icons.map(tool => tool.label)).toEqual(expect.arrayContaining([importLabel, textLabel]))
  const shared = icons.filter(tool => icons.some(other => other !== tool && other.icon === tool.icon)).map(tool => tool.label)
  expect(shared).toEqual([])
})


it('The English organization preview preserves original titles of reused frames', () => {
  const frame: NodeView = { nodeId: 'frame', kind: 'frame', x: 0, y: 0, w: 400, h: 400, z: 0, layoutRevision: 0, slots: [], frame: { title: '未分类', color: 'gray' } }
  const html = renderToStaticMarkup(createElement(LocaleProvider, {
    locale: 'en', setLocale() {}, children: createElement(OrganizationPreview, {
      nodes: [frame], ops: [], groups: [{ frameId: 'frame', title: 'Uncategorized', nodeIds: [], x: 0, y: 0, w: 400, h: 400 }],
    }),
  }))
  expect(html).toContain('>未分类</text>')
  expect(html).toContain('Uncategorized 0 nodes')
})

it.each([
  ['en', 'Open canvas 2 nodes', 'Characters 1 node · Open canvas 1 node'],
  ['zh-CN', '画布空白区 2 个', '人物 1 个 · 画布空白区 1 个'],
] as const)('The %s organization preview labels open-canvas in-place groups and includes node tooltips', (locale, openLabel, mixedLabel) => {
  const nodes: NodeView[] = [
    { nodeId: 'n1', kind: 'image', title: 'Hero ref', category: 'Characters', x: 0, y: 0, w: 320, h: 320, z: 0, layoutRevision: 0, slots: [] },
    { nodeId: 'n2', kind: 'text', title: null, x: 400, y: 0, w: 320, h: 200, z: 1, layoutRevision: 0, slots: [] },
  ]
  const openHtml = renderToStaticMarkup(createElement(LocaleProvider, {
    locale, setLocale() {}, children: createElement(OrganizationPreview, {
      nodes, ops: [], groups: [{ frameId: null, title: '', nodeIds: ['n1', 'n2'], x: 0, y: 0, w: 720, h: 320 }],
    }),
  }))
  expect(openHtml).toContain(`<p>${openLabel}</p>`)
  expect(openHtml).toContain('<title>Hero ref · Characters</title>')
  expect(openHtml).toContain('<title>n2</title>')

  const mixedHtml = renderToStaticMarkup(createElement(LocaleProvider, {
    locale, setLocale() {}, children: createElement(OrganizationPreview, {
      nodes, ops: [], groups: [
        { frameId: 'f1', title: locale === 'en' ? 'Characters' : '人物', nodeIds: ['n1'], x: 0, y: 0, w: 400, h: 400 },
        { frameId: null, title: '', nodeIds: ['n2'], x: 500, y: 0, w: 320, h: 200 },
      ],
    }),
  }))
  expect(mixedHtml).toContain(`<p>${mixedLabel}</p>`)
  expect(mixedHtml).toContain('vis-preview-node is-image')
  expect(mixedHtml).toContain('vis-preview-node is-text')
  expect(mixedHtml).toContain('vis-preview-groups')
  expect(mixedHtml).toContain('Hero ref')
})

it.each(['en', 'zh-CN'] as const)('renders OrganizeGroupEditor controls, validation and outside-scope picker in %s', locale => {
  const nodes: NodeView[] = [
    { nodeId: 'n1', kind: 'image', title: 'Hero ref', x: 0, y: 0, w: 320, h: 320, z: 0, layoutRevision: 0, slots: [] },
    { nodeId: 'n2', kind: 'video', title: 'Shot 1', x: 400, y: 0, w: 320, h: 320, z: 1, layoutRevision: 0, slots: [] },
    { nodeId: 'n3', kind: 'text', title: 'Notes', x: 800, y: 0, w: 320, h: 200, z: 2, layoutRevision: 0, slots: [] },
  ]
  const html = renderToStaticMarkup(createElement(LocaleProvider, {
    locale, setLocale() {}, children: createElement(OrganizeGroupEditor, {
      nodes,
      disabled: false,
      groups: [
        { id: 'g1', title: 'Opening', nodeIds: ['n1'] },
        { id: 'g2', title: '', nodeIds: ['n2'] },
      ],
      onChange() {},
    }),
  }))
  expect(html).toContain('Hero ref')
  expect(html).toContain('Shot 1')
  expect(html).toContain('Notes')
  expect(html).toContain('role="alert"')
  expect(html).toContain('aria-invalid="true"')
  if (locale === 'en') expect(html).not.toMatch(/[\u3400-\u9fff]/)
})


it.each(['image', 'video', 'script'] as const)('keeps hidden attached media in the selected %s node snapshot', kind => {
  const media = (nodeId: string, kind: 'image' | 'video'): NodeView => ({
    nodeId, kind, purpose: 'working', x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 0,
    slots: [{ slotId: nodeId, slotKey: 'main', revision: 1, contentType: kind, content: { type: 'asset', assetVersionId: nodeId, mime: `${kind}/test` } }],
  })
  const target: NodeView = { ...media('target', 'image'), kind, purpose: 'artifact', slots: [], inputs: ['image', 'video'] }
  const allNodes = [media('image', 'image'), media('video', 'video'), target]
  const state = {
    nodeViews: new Map(allNodes.map(node => [node.nodeId, node])), nodes: [target], allNodes,
    selectedId: 'target', titleNumbers: new Map(), frameRunning: new Map(),
  } as unknown as Parameters<typeof selectCanvasNode>[0]
  const snapshot = selectCanvasNode(state, undefined, 'target')!
  expect(snapshot.nodes).toEqual([target])
  expect(numberedReferences(target.inputs!, snapshot.allNodes).map(reference => [reference.node?.kind, reference.number])).toEqual([
    ['image', 1], ['video', 1],
  ])
  const unselected = selectCanvasNode({ ...state, selectedId: null }, undefined, 'target')!
  if (kind !== 'script') expect(unselected.allNodes).toEqual([])
})
