import { AgentIcon, AgentsContext } from '@vis/workbench-ui'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

const generic = 'd="M5 7h14v13H5ZM9 11h.01M15 11h.01M9 16h6M12 7V3"'
const official = ['codex', 'claude', 'deepseek', 'minimax-code', 'codebuddy', 'agy']
const withAgents = (...children: ReactNode[]) => renderToStaticMarkup(createElement(AgentsContext.Provider, { value: [{ kind: 'example', label: 'Example', icon: ['M1 1h2', 'M3 3h4'] }] as never }, ...children))
const icon = (kind: string) => createElement(AgentIcon, { kind: kind as never })

describe('AgentIcon', () => {
  it('renders the official mark for every production agent', () => {
    for (const kind of official) {
      const html = withAgents(icon(kind))
      expect(html).toContain(`class="vis-agent-icon is-${kind}"`)
      expect(html).toContain('viewBox="0 0 24 24" width="18" height="18"')
      expect(html).toContain('aria-hidden="true"')
      expect(html).not.toContain(generic)
      expect(html).not.toContain('stroke="currentColor"')
    }
  })

  it('lets the monochrome Codex mark follow the theme text color', () => {
    const html = withAgents(icon('codex'))
    expect(html).toMatch(/<svg[^>]* fill="currentColor"/)
    expect(html).not.toMatch(/<path[^>]* fill="#/)
  })

  it.each(['minimax-code', 'codebuddy', 'agy'])('scopes %s ids per instance and keeps references matched', kind => {
    const html = withAgents(icon(kind), icon(kind))
    const [first, second] = html.split('</svg>').slice(0, 2).map(svg => ({
      ids: [...svg.matchAll(/ id="([^"]+)"/g)].map(match => match[1]!),
      refs: [...svg.matchAll(/url\(#([^)]+)\)/g)].map(match => match[1]!),
    }))
    for (const svg of [first!, second!]) {
      expect(svg.ids.length).toBeGreaterThan(0)
      expect(new Set(svg.ids).size).toBe(svg.ids.length)
      expect(new Set(svg.refs)).toEqual(new Set(svg.ids))
    }
    expect(first!.ids.filter(id => second!.ids.includes(id))).toEqual([])
  })

  it('draws custom descriptor paths and falls back for unknown kinds', () => {
    const custom = withAgents(icon('example'))
    expect(custom).toContain('d="M1 1h2"')
    expect(custom).toContain('d="M3 3h4"')
    expect(custom).not.toContain(generic)
    const unknown = withAgents(icon('removed-adapter'))
    expect(unknown).toContain('class="vis-agent-icon is-removed-adapter"')
    expect(unknown).toContain(generic)
  })
})
