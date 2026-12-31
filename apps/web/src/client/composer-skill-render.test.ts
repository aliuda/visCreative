import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

let browser: Browser
let page: Page
let bundle: string
let styles: string

const editor = () => page.getByRole('textbox', { name: 'Message the Agent', exact: true })
const skillChips = () => page.locator('.vis-composer-editor .vis-skill-chip')

describe.skipIf(!existsSync(chromePath()))('Composer inline skill capsules', () => {
  beforeAll(async () => {
    const themeCss = readFileSync(resolve(import.meta.dirname, '../../../../packages/ui-kit/src/theme.css'), 'utf8')
    const sessionCss = readFileSync(resolve(import.meta.dirname, '../../../../packages/workbench/ui/src/session.css'), 'utf8')
    styles = `${themeCss}\n${sessionCss}\n#root { width: 380px; height: 760px; display: flex; flex-direction: column; justify-content: flex-end; background: var(--vis-panel); }`
    const result = await build({
      stdin: { contents: `
        import { createElement, useRef, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { LocaleProvider } from '@vis/ui-kit'
        import { Composer } from '../../../../packages/workbench/ui/src/SessionPanel'
        const noop = () => {}
        const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
        const allSkills = [
          { name: 'ground', description: 'Keep shots grounded', path: '/project/skills/ground/SKILL.md' },
          { name: 'story', description: 'Outline three beats', path: '/project/skills/story/SKILL.md' },
        ]
        window.sent = []
        function Harness() {
          const inputRef = useRef(null)
          const [text, setText] = useState('')
          const [sending, setSending] = useState(false)
          const [selectedSkills, setSelectedSkills] = useState(window.initialSkills ?? [])
          const attachments = Array.from({ length: window.attachmentCount ?? 0 }, (_, i) => ({
            id: 'att-' + i,
            status: 'ready',
            fileName: 'shot-' + i + '.png',
            asset: { assetVersionId: 'ver-' + i, assetId: 'asset-' + i, version: 1, kind: 'image', mime: 'image/png', url: '', displayName: 'shot-' + i + '.png' },
          }))
          window.selectedNames = () => selectedSkills.map(item => item.name)
          return createElement(Composer, {
            inputRef, text, onTextChange: setText, sending, onSendingChange: setSending,
            sessions: [{ sessionId: 'session', agentKind: 'example', activeTurnId: null }], openSessionId: 'session',
            attachments, skills: allSkills, selectedSkills, refs: [], mentionNodes: [], pendingAgentConfig: false,
            resolveRef: nodeId => ({ kind: 'image', src: pixel, label: nodeId }), assetUrl: () => pixel, posterUrl: () => pixel,
            onAddSkill: skill => setSelectedSkills(list => list.some(item => item.name === skill.name) ? list : [...list, skill]),
            onRemoveSkill: name => setSelectedSkills(list => list.filter(item => item.name !== name)),
            onRemoveAttachment: noop, onImportFiles: noop,
            onSend: async body => { window.sent.push({ body, skills: selectedSkills.map(item => item.name) }); setSelectedSkills([]) },
            onResumeQueue: async () => {}, onStop: noop,
          })
        }
        window.mountHarness = () => {
          window.sent = []
          createRoot(document.getElementById('root')).render(createElement(LocaleProvider, { locale: 'en', setLocale: noop }, createElement(Harness)))
        }
      `, resolveDir: import.meta.dirname, loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
      plugins: [{ name: 'test-component-access', setup(builder) {
        builder.onLoad({ filter: /[/\\]SessionPanel\.tsx$/ }, args => ({ contents: readFileSync(args.path, 'utf8').replace('function Composer(', 'export function Composer('), loader: 'tsx' }))
      } }],
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 420, height: 800 } })
    await page.setContent(`<style>${styles}</style><div id="root"></div>`)
    await page.addScriptTag({ content: bundle })
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)

  it('keeps skill capsules inline at their original position even with 24 image attachments', async () => {
    await page.evaluate(() => {
      ;(window as any).attachmentCount = 24
      ;(window as any).mountHarness()
    })
    await editor().waitFor()
    await editor().click()
    await page.keyboard.type('Check /gro')
    await page.getByRole('listbox', { name: 'Skill', exact: true }).waitFor()
    await page.keyboard.press('Enter')
    await page.keyboard.type(' then /sto')
    await page.getByRole('listbox', { name: 'Skill', exact: true }).waitFor()
    await page.keyboard.press('Enter')
    await page.keyboard.type(' done')

    expect(await skillChips().allTextContents()).toEqual(['ground', 'story'])
    const layout = await page.evaluate(() => {
      const card = document.querySelector<HTMLElement>('.vis-composer-card')!
      const refs = document.querySelector<HTMLElement>('.vis-composer .vis-refs')!
      const ed = document.querySelector<HTMLElement>('.vis-composer-editor')!
      const chips = [...ed.querySelectorAll<HTMLElement>('.vis-skill-chip')]
      const firstRemove = chips[0]!.querySelector<HTMLElement>('button.vis-skill-chip-remove')!
      const cardRect = card.getBoundingClientRect()
      const refsRect = refs.getBoundingClientRect()
      const chip0Rect = chips[0]!.getBoundingClientRect()
      const chip1Rect = chips[1]!.getBoundingClientRect()
      const removeRect = firstRemove.getBoundingClientRect()
      const nodes = [...ed.childNodes].map(n => n.nodeType === Node.TEXT_NODE ? `text:${n.textContent}` : `chip:${(n as HTMLElement).dataset.skillName}`)
      return {
        refsScrolls: refs.scrollHeight > refs.clientHeight,
        inEditorNotRefs: ed.contains(chips[0]!) && !refs.contains(chips[0]!),
        belowRefs: chip0Rect.top >= refsRect.bottom,
        sameInlineRow: Math.abs(chip0Rect.top - chip1Rect.top) < 4,
        removeAtTopRight: removeRect.right >= chip0Rect.right - 2 && removeRect.top <= chip0Rect.top + 2,
        removeInsideCard: removeRect.top >= cardRect.top && removeRect.right <= cardRect.right,
        nodes,
      }
    })
    expect(layout).toEqual({
      refsScrolls: true,
      inEditorNotRefs: true,
      belowRefs: true,
      sameInlineRow: true,
      removeAtTopRight: true,
      removeInsideCard: true,
      nodes: ['text:Check ', 'chip:ground', 'text: then ', 'chip:story', 'text: done'],
    })

    await page.keyboard.press('Enter')
    await expect.poll(() => page.evaluate(() => (window as any).sent)).toEqual([
      { body: 'Check /ground then /story done', skills: ['ground', 'story'] },
    ])
    expect(await skillChips().count()).toBe(0)
  })

  it('supports top-right x click and keyboard Backspace / Delete on inline skill capsules', async () => {
    await page.evaluate(() => { ;(window as any).mountHarness() })
    await editor().waitFor()
    await editor().click()

    // Insert leading capsule and type right after it on the same line
    await page.keyboard.type('/gro')
    await page.getByRole('listbox', { name: 'Skill', exact: true }).waitFor()
    await page.keyboard.press('Enter')
    await page.keyboard.type('hello')
    const sameLine = await page.evaluate(() => {
      const ed = document.querySelector<HTMLElement>('.vis-composer-editor')!
      const chip = ed.querySelector<HTMLElement>('.vis-skill-chip')!
      const textNode = [...ed.childNodes].find(n => n.nodeType === Node.TEXT_NODE)!
      const range = document.createRange()
      range.selectNodeContents(textNode)
      return Math.abs(chip.getBoundingClientRect().top - range.getBoundingClientRect().top) < 8
    })
    expect(sameLine).toBe(true)

    // Click top-right x button to remove it
    await page.getByRole('button', { name: 'Remove Skill ground', exact: true }).click()
    await expect.poll(() => skillChips().count()).toBe(0)
    expect(await editor().textContent()).toBe('hello')

    // Insert at end and delete via Backspace immediately after capsule
    await page.keyboard.press('End')
    await page.keyboard.type(' /sto')
    await page.getByRole('listbox', { name: 'Skill', exact: true }).waitFor()
    await page.keyboard.press('Enter')
    expect(await page.evaluate(() => (window as any).selectedNames())).toEqual(['story'])
    await page.keyboard.press('Backspace')
    await expect.poll(() => page.evaluate(() => (window as any).selectedNames())).toEqual([])

    // Insert via Skill button, click capsule, and delete via Delete key
    await page.getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByRole('listbox', { name: 'Skill', exact: true }).getByRole('option', { name: /ground/ }).click()
    expect(await skillChips().count()).toBe(1)
    await skillChips().first().click()
    await page.keyboard.press('Delete')
    await expect.poll(() => skillChips().count()).toBe(0)
    expect(await editor().evaluate(el => el === document.activeElement)).toBe(true)
  })
})
