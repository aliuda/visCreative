/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// Settings > My skills with a scripted daemon whose answers can be held back, lost or reordered.
let browser: Browser
let page: Page
let js: string
let css: string

describe.skipIf(!existsSync(chromePath()))('My skills', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import { useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import './app.css'
        import { ProviderSettings } from './ProviderSettings'
        const version = 'a'.repeat(64)
        const key = name => name.normalize('NFC').toLowerCase()
        const references = ['beat-cut', 'tighten-to-duration', 'vertical-reframe', 'trim-silence', 'ground', 'reframe', 'sharpen'].map(name => ({ referenceId: name, name, description: 'About ' + name, body: '# ' + name + '\\n' + 'Line\\n'.repeat(60) }))
        const w = window
        w.db = { skills: [], drafts: [], installs: {}, seq: 0 }
        w.calls = []
        w.gates = {}   // method -> promises its next answers wait for
        w.fail = {}    // method -> errors for its next calls
        const listeners = new Set()
        w.notify = () => { for (const listener of listeners) listener() }
        w.error = (code, reason, message = reason) => Object.assign(new Error(message), { code, data: { code, reason } })
        const save = (name, body, extra = {}) => { const skill = { skillId: 'skill-' + ++w.db.seq, revision: 1, version, contentHash: version, name, description: 'About ' + name, createdAt: 1, updatedAt: 1, addToNewProjects: false, global: false, body, ...extra }; w.db.skills = [...w.db.skills, skill]; return skill }
        w.save = save
        const answer = (method, params) => {
          if (method === 'skill.libraryList') return { skills: w.db.skills.map(({ body, ...skill }) => skill), drafts: w.db.drafts, references: references.map(item => { const own = w.db.skills.find(skill => key(skill.name) === key(item.name)); return own ? { ...item, shadowedBy: own.skillId } : item }) }
          if (method === 'skill.list') return { skillsPath: '/p/skills', skills: [], problems: [], globals: w.db.skills.filter(skill => skill.global).map(skill => ({ skillId: skill.skillId, version, name: skill.name, description: skill.description, state: 'active' })) }
          if (method === 'skill.installReference') {
            if (w.db.installs[params.requestId]) return w.db.installs[params.requestId]
            if (w.db.skills.some(skill => key(skill.name) === key(params.referenceId))) throw w.error('invalid_params', 'skill.library_name_conflict')
            const source = references.find(item => item.referenceId === params.referenceId)
            return w.db.installs[params.requestId] = save(source.name, source.body)
          }
          const skill = w.db.skills.find(item => item.skillId === params.skillId)
          if (['skill.libraryGet', 'skill.librarySave', 'skill.setGlobal', 'skill.libraryDelete'].includes(method) && !params.draftId && !skill) throw w.error('not_found', 'skill.library_not_found')
          if (method === 'skill.libraryGet') return skill
          if (skill && params.expectedRevision !== undefined && params.expectedRevision !== skill.revision) throw w.error('revision_conflict', 'skill.library_revision_conflict')
          if (method === 'skill.librarySave') {
            const { name, description, body } = params
            if (params.draftId) { w.db.drafts = w.db.drafts.filter(draft => draft.draftId !== params.draftId); return save(name, body) }
            Object.assign(skill, { name, description, body, revision: skill.revision + 1 })
            return skill
          }
          if (method === 'skill.setGlobal') { Object.assign(skill, { global: params.enabled, revision: skill.revision + 1 }); return skill }
          if (method === 'skill.libraryDelete') { w.db.skills = w.db.skills.filter(item => item !== skill); return { ok: true } }
          if (method === 'proxy.get') return { global: { mode: 'inherit', hasSecret: false }, hosting: { mode: 'inherit', hasSecret: false }, providers: {} }
          if (method === 'habit.list') return { habits: [], drafts: [], budget: { tokens: 0, limit: 100 } }
          return {}
        }
        const rpc = { onProvidersChanged: () => () => {}, onHabitsChanged: () => () => {}, onSkillsChanged: listener => { listeners.add(listener); return () => listeners.delete(listener) }, async call(method, params = {}) {
          w.calls.push([method, params])
          const failure = w.fail[method]?.shift()
          if (failure?.before) throw failure.before
          const result = structuredClone(answer(method, params))
          const gate = w.gates[method]?.shift()
          if (gate) await gate
          if (failure?.after) throw failure.after
          return result
        } }
        const catalog = { agentIsolation: 'sandbox', providerTypes: [], defaults: {}, limits: { maxConcurrent: 2, dailyImage: 5, dailyVideo: 2, dailyAudio: 5 }, providers: [] }
        const root = createRoot(document.getElementById('root'))
        function Host({ props }) {
          const [open, setOpen] = useState(props)
          w.reopen = next => flushSync(() => setOpen(next))
          return open ? <ProviderSettings catalog={catalog} rpc={rpc} providerCatalog={{ list: async () => catalog, update: async () => catalog }} localePreference={null} onLocaleChange={async () => {}} onClose={() => setOpen(null)} onUpdated={() => {}} spaceId="project" initialSection="mySkills" {...open} /> : null
        }
        w.show = (props = {}) => flushSync(() => root.render(<LocaleProvider locale="en" setLocale={() => {}}><Host props={props} /></LocaleProvider>))
      ` }, bundle: true, write: false, outdir: '/tmp/vis-my-skills-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 30_000)
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1200, height: 700 }, reducedMotion: 'reduce' })
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
    page.setDefaultTimeout(5000)
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)

  const library = () => page.getByRole('region', { name: 'My skills', exact: true })
  const button = (name: string) => library().getByRole('button', { name, exact: true })
  const nav = (name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true })
  const copy = (title = 'Cut on the beat') => button(`Copy ${title} to My skills`)
  const own = (title = 'Cut on the beat') => button(`Open my ${title}`)
  const example = (id = 'beat-cut') => library().locator(`[data-example="${id}"]`)
  const notice = () => library().locator('.my-skills-notice [role="status"]')
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent)
  const run = <T,>(body: (w: any) => T) => page.evaluate(`(${body})(window)`) as Promise<T>
  const sent = (method: string) => page.evaluate(name => (window as any).calls.filter(([method]: [string]) => method === name).map(([, params]: [string, any]) => params), method) as Promise<any[]>
  const show = async (setup?: (w: any) => void, props = {}) => {
    if (setup) await run(setup)
    await page.evaluate(value => (window as any).show(value), props)
    await library().getByRole('heading').first().waitFor()
  }
  const openExamples = async () => { await library().getByText('Example skills (7)', { exact: true }).click(); await example().waitFor() }

  it('copies an example in place: the list, preview and position stay, the button becomes "open", and View leads to the saved row', async () => {
    await show(w => { for (let i = 0; i < 3; i++) w.save(`mine-${i}`, 'x') })
    await openExamples()
    const id = 'trim-silence'
    await button('Preview Trim silence').click()
    await example(id).scrollIntoViewIfNeeded()
    const before = (await example(id).boundingBox())!.y
    // The page announces into a region that was there before the text
    expect(await notice().count()).toBe(1)
    expect(await notice().textContent()).toBe('')
    await copy('Trim silence').click()
    await expect.poll(() => notice().textContent()).toBe('Copied “Trim silence” to My skills. Change it to suit the way you work.')
    expect(await library().getByLabel('Skill body').count()).toBe(0)
    expect(await example(id).getByText('In My skills', { exact: true }).count()).toBe(1)
    expect(await copy('Trim silence').count()).toBe(0)
    expect(await library().getByRole('region', { name: 'Text of Trim silence' }).isVisible()).toBe(true)
    await expect.poll(focused).toBe('Open my Trim silence')
    expect(Math.abs((await example(id).boundingBox())!.y - before)).toBeLessThanOrEqual(1)
    const install = await sent('skill.installReference')
    expect(install).toHaveLength(1)
    // Several controls, each with its own name, and none of them covers the row in focus
    const bar = (await library().locator('.my-skills-notice').boundingBox())!
    await button('View Trim silence').click()
    await expect.poll(focused).toBe('Edit trim-silence')
    const row = (await button('Edit trim-silence').boundingBox())!
    expect(row.y + row.height).toBeLessThanOrEqual(bar.y)
    await page.waitForTimeout(100)
    expect(await notice().textContent()).toContain('Copied')
    await button('Dismiss notice').click()
    await expect.poll(() => notice().textContent()).toBe('')
    expect(await focused()).toBe('My skills')
  })

  it('sends one request however fast the button is pressed', async () => {
    await show(w => { w.gates['skill.installReference'] = [new Promise(resolve => { w.release = resolve })] })
    await openExamples()
    await copy().evaluate((element: HTMLButtonElement) => { element.click(); element.click(); element.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await run(w => { w.release() })
    await own().waitFor()
    expect(await sent('skill.installReference')).toHaveLength(1)
    expect(await run(w => w.db.skills.length)).toBe(1)
  })

  it.each(['own', 'other'] as const)('shows the copy when a change notice started another read, with its %s read answering first', async early => {
    await show()
    await openExamples()
    await run(w => {
      w.gates['skill.libraryList'] = [new Promise(resolve => { w.noticed = resolve }), new Promise(resolve => { w.asked = resolve })]
      w.gates['skill.installReference'] = [new Promise(resolve => { w.installed = resolve })]
    })
    await copy().click()
    // The daemon announces the change before it answers the request that made it
    await run(w => { w.notify(); w.installed() })
    await expect.poll(async () => (await sent('skill.libraryList')).length).toBe(3)
    await page.evaluate(first => (window as any)[first](), early === 'own' ? 'asked' : 'noticed')
    await own().waitFor()
    await page.evaluate(second => (window as any)[second](), early === 'own' ? 'noticed' : 'asked')
    await expect.poll(() => notice().textContent()).toContain('Copied')
    await expect.poll(focused).toBe('Open my Cut on the beat')
    expect(await own().count()).toBe(1)
  })

  it('tells a copy that exists from a list that could not refresh', async () => {
    await show()
    await openExamples()
    await run(w => { w.fail['skill.libraryList'] = [{ before: w.error('unavailable', 'x', 'No connection') }] })
    await copy().click()
    await expect.poll(() => notice().textContent()).toBe('Copied to My skills, but the list did not refresh.')
    expect(await run(w => w.db.skills.length)).toBe(1)
    await library().getByRole('alert').getByRole('button', { name: 'Try again' }).click()
    await own().waitFor()
    expect(await library().getByRole('alert').count()).toBe(0)
    // The list did refresh now, so the page stops saying it did not
    expect(await notice().textContent()).toBe('')
  })

  it.each(['request', 'response'] as const)('makes one copy when the %s was lost, and claims nothing it does not know', async lost => {
    await show()
    await openExamples()
    await page.evaluate(which => { const w = window as any; w.fail['skill.installReference'] = [{ [which === 'request' ? 'before' : 'after']: w.error('unavailable', undefined, 'Connection lost') }] }, lost)
    await copy().click()
    await library().getByRole('alert').getByText('Connection lost').waitFor()
    expect(await notice().textContent()).toBe('')
    if (lost === 'request') {
      await copy().click()
      await expect.poll(() => notice().textContent()).toContain('Copied')
      const requests = await sent('skill.installReference')
      expect(requests[1]).toEqual(requests[0])
    } else {
      // Reconnecting shows a skill of that name. It may be this copy or somebody else's.
      await run(w => { w.notify() })
      await expect.poll(() => notice().textContent()).toBe('My skills already has “beat-cut”. Nothing was changed.')
      expect(await library().getByRole('alert').count()).toBe(0)
    }
    expect(await run(w => w.db.skills.length)).toBe(1)
  })

  it('a skill of that name made elsewhere is kept and shown, and View after its deletion goes nowhere', async () => {
    await show()
    await openExamples()
    await run(w => { w.save('Beat-Cut', 'theirs') })
    await copy().click()
    await expect.poll(() => notice().textContent()).toBe('My skills already has “Cut on the beat”. Nothing was changed.')
    await button('View Cut on the beat').click()
    await expect.poll(focused).toBe('Edit Beat-Cut')
    await run(w => { w.db.skills = []; w.notify() })
    await copy().waitFor()
    // Nothing is left to view, so nothing offers it
    expect(await button('View Cut on the beat').count()).toBe(0)
    expect(await notice().textContent()).toBe('')
  })

  it('an answer from before the copy was deleted announces nothing, and offers no way to it', async () => {
    await show()
    await openExamples()
    await run(w => { w.gates['skill.libraryList'] = [new Promise(resolve => { w.release = resolve })] })
    await copy().click()
    await expect.poll(async () => (await sent('skill.libraryList')).length).toBe(2)
    // Deleted in another window; the read this starts answers first
    await run(w => { w.db.skills = []; w.notify() })
    await expect.poll(async () => (await sent('skill.libraryList')).length).toBe(3)
    await run(w => { w.release() })
    await expect.poll(() => copy().isEnabled()).toBe(true)
    expect(await button('View Cut on the beat').count()).toBe(0)
    expect(await own().count()).toBe(0)
    expect(await notice().textContent()).not.toContain('Copied')
  })

  it('a copy that finishes on a later visit is listed without being announced', async () => {
    await show()
    await openExamples()
    await run(w => { w.gates['skill.installReference'] = [new Promise(resolve => { w.release = resolve })] })
    await copy().click()
    await nav('Network proxy').click()
    await nav('My skills').click()
    // The daemon has saved it; only its answer is still on the way
    await own().waitFor()
    await run(w => { w.release() })
    await expect.poll(() => own().isEnabled()).toBe(true)
    expect(await notice().textContent()).toBe('')
    expect(await focused()).not.toBe('Open my Cut on the beat')
  })

  it('leaves the author where they went when an install finishes after they left', async () => {
    await show()
    await openExamples()
    await run(w => { w.gates['skill.installReference'] = [new Promise(resolve => { w.release = resolve })] })
    await copy().click()
    await nav('Network proxy').click()
    await nav('Network proxy').focus()
    await run(w => { w.release() })
    await page.waitForTimeout(100)
    expect(await focused()).toBe('Network proxy')
    await nav('My skills').click()
    await own().waitFor()
    expect(await notice().textContent()).toBe('')
  })

  it('a copy that fails after the author left says nothing on the next visit, and the next try is the same request', async () => {
    await show()
    await openExamples()
    await run(w => {
      w.gates['skill.installReference'] = [new Promise(resolve => { w.release = resolve })]
      w.fail['skill.installReference'] = [{ after: w.error('unavailable', undefined, 'Connection lost') }]
    })
    await copy().click()
    await nav('Network proxy').click()
    await nav('My skills').click()
    await own().waitFor()
    await run(w => { w.release() })
    await expect.poll(() => own().isEnabled()).toBe(true)
    expect(await library().getByRole('alert').count()).toBe(0)
    await run(w => { w.notify() })
    await expect.poll(async () => (await sent('skill.libraryList')).length).toBe(3)
    await page.waitForTimeout(50)
    expect(await notice().textContent()).toBe('')
    // Lost before it arrived: the request keeps its ID for the visit that repeats it
    await run(w => { w.db.skills = []; w.notify() })
    await copy('Trim silence').waitFor()
    await run(w => { w.fail['skill.installReference'] = [{ before: w.error('unavailable', undefined, 'Connection lost') }] })
    await copy('Trim silence').click()
    await library().getByRole('alert').getByText('Connection lost').waitFor()
    await nav('Network proxy').click()
    await nav('My skills').click()
    await copy('Trim silence').click()
    await own('Trim silence').waitFor()
    const requests = (await sent('skill.installReference')).filter(request => request.referenceId === 'trim-silence')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
  })

  it('the editor promises and acknowledges what the opened version is, whatever the list still shows', async () => {
    await show(w => { w.save('mine', 'Body') })
    await button('Edit mine').waitFor()
    const hint = library().getByText('This skill is Global, so projects using it switch', { exact: false })
    await run(w => {
      Object.assign(w.db.skills[0], { global: true, revision: 2 })
      w.gates['skill.libraryList'] = [new Promise(() => {})]
      w.notify()
    })
    await button('Edit mine').click()
    await library().getByLabel('Skill body').fill('Edited')
    expect(await hint.count()).toBe(1)
    await button('Save to my skills').click()
    await expect.poll(async () => (await sent('skill.librarySave')).at(-1)).toMatchObject({ expectedRevision: 2, body: 'Edited', globalAware: true })
    // Turned off elsewhere: the save conflicts, and the version read next is ordinary again
    await run(w => { Object.assign(w.db.skills[0], { global: false, revision: 9 }) })
    await library().getByLabel('Skill body').fill('Edited again')
    await button('Save to my skills').click()
    page.once('dialog', question => { void question.accept() })
    await button('Reopen latest version').click()
    await expect.poll(() => hint.count()).toBe(0)
    await library().getByLabel('Skill body').fill('Third')
    await button('Save to my skills').click()
    await expect.poll(async () => (await sent('skill.librarySave')).at(-1)).toMatchObject({ expectedRevision: 9, body: 'Third' })
    expect((await sent('skill.librarySave')).at(-1)).not.toHaveProperty('globalAware')
  })

  it('a notice ends when the list is left for the editor', async () => {
    await show()
    await openExamples()
    await copy().click()
    await expect.poll(() => notice().textContent()).toContain('Copied')
    await own().click()
    await library().getByLabel('Skill body').waitFor()
    await button('Back to My skills').click()
    await button('Edit beat-cut').waitFor()
    expect(await notice().textContent()).toBe('')
    await expect.poll(focused).toBe('Edit beat-cut')
  })

  it('the editor has one way back on the left and its actions on the right, and no refresh', async () => {
    await show(w => { w.save('mine', 'Body') })
    await button('Edit mine').click()
    const back = (await button('Back to My skills').boundingBox())!
    const title = (await library().getByRole('heading', { name: 'Edit skill' }).boundingBox())!
    const save = (await button('Save to my skills').boundingBox())!
    const pane = (await library().boundingBox())!
    expect(back.x).toBeLessThan(pane.x + 20)
    expect(title.x).toBeLessThan(pane.x + 20)
    expect(title.y).toBeGreaterThan(back.y)
    expect(Math.round(save.x + save.width)).toBe(Math.round(pane.x + pane.width))
    expect(Math.abs(save.y + save.height / 2 - title.y - title.height / 2)).toBeLessThan(8)
    expect(await button('Refresh').count()).toBe(0)
    expect(await library().getByText('Define your own way of working', { exact: false }).count()).toBe(0)
  })

  it('opens a draft asked for from outside once: Back, edits and later reads do not bring it back', async () => {
    const draft = { draftId: 'draft-1', revision: 1, name: 'proposed', description: 'd', body: 'b', createdAt: 1, spaceId: 'project', sessionId: 's' }
    await page.evaluate(value => { (window as any).db.drafts = [value] }, draft)
    await show(undefined, { draftId: 'draft-1' })
    await expect.poll(() => library().getByLabel('Name', { exact: true }).inputValue()).toBe('proposed')
    await button('Back to My skills').click()
    await button('Edit draft proposed').waitFor()
    for (let i = 0; i < 2; i++) { await run(w => { w.notify() }); await page.waitForTimeout(50) }
    await button('Refresh').click()
    await nav('General').click()
    await nav('My skills').click()
    await button('Edit draft proposed').waitFor()
    expect(await library().getByLabel('Name', { exact: true }).count()).toBe(0)
  })

  it('says so when the draft asked for was decided meanwhile', async () => {
    await show(undefined, { draftId: 'gone' })
    await expect.poll(() => notice().textContent()).toBe('This draft has already been decided.')
  })

  it('a save over a newer version keeps the text, and the newest version replaces it only after a yes', async () => {
    await show(w => { w.save('mine', 'Body') })
    await button('Edit mine').click()
    const body = library().getByLabel('Skill body')
    await body.fill('What I typed')
    await run(w => { const skill = w.db.skills[0]; skill.body = 'Changed elsewhere'; skill.revision++; w.notify() })
    await button('Save to my skills').click()
    await library().getByRole('alert').getByText('This skill was changed elsewhere. Check the latest version first. What you typed is still here.').waitFor()
    expect(await body.inputValue()).toBe('What I typed')
    // A read in the background keeps the way out in view
    await run(w => { w.notify() })
    await page.waitForTimeout(50)
    page.once('dialog', question => void question.dismiss())
    await button('Reopen latest version').click()
    expect(await body.inputValue()).toBe('What I typed')
    // Reading it can fail too, and must not cost the text either
    await run(w => { w.fail['skill.libraryGet'] = [{ before: w.error('revision_conflict', 'skill.library_revision_conflict') }] })
    page.once('dialog', question => void question.accept())
    await button('Reopen latest version').click()
    await expect.poll(async () => (await sent('skill.libraryGet')).length).toBe(2)
    await expect.poll(() => button('Reopen latest version').isEnabled()).toBe(true)
    expect(await body.inputValue()).toBe('What I typed')
    const download = page.waitForEvent('download')
    await button('Export this text').click()
    expect((await download).suggestedFilename()).toBe('SKILL.md')
    page.once('dialog', question => void question.accept())
    await button('Reopen latest version').click()
    await expect.poll(() => body.inputValue()).toBe('Changed elsewhere')
    expect(await library().getByRole('alert').count()).toBe(0)
    await body.fill('On top of it')
    await button('Save to my skills').click()
    await library().getByText('Saved to My skills.', { exact: true }).waitFor()
  })

  it('a save stays saved when only the list behind it could not refresh', async () => {
    await show(w => { w.save('mine', 'Body') })
    await button('Edit mine').click()
    await library().getByLabel('Skill body').fill('Next')
    await run(w => { w.fail['skill.libraryList'] = [{ before: w.error('unavailable', 'x', 'No connection') }] })
    await button('Save to my skills').click()
    await library().getByText('Saved to My skills.', { exact: true }).waitFor()
    expect(await library().getByRole('alert').count()).toBe(0)
    await button('Back to My skills').click()
    await library().getByRole('alert').getByText('Could not read My skills: No connection').waitFor()
  })

  it('shows the library when only the project cannot be read, and works without a project', async () => {
    await show(w => { w.save('mine', 'Body', { global: true }); w.fail['skill.list'] = [{ before: w.error('unavailable', 'x', 'Folder is gone') }] })
    await button('Edit mine').waitFor()
    await library().getByRole('alert').getByText('Could not read this project’s skills: Folder is gone').waitFor()
    await page.evaluate(() => (window as any).reopen(null))
    await page.evaluate(() => { const w = window as any; w.calls.length = 0; w.reopen({ spaceId: undefined }) })
    await button('Edit mine').waitFor()
    expect(await sent('skill.list')).toEqual([])
    expect(await library().getByRole('switch', { name: 'Global: mine' }).isChecked()).toBe(true)
    // Nothing here speaks for a project that is not open
    expect(await library().getByText('Available in this project').count()).toBe(0)
    expect(await button('Create a copy of mine in this project').count()).toBe(0)
  })

  it('leaves out empty groups and zero counts, and offers the next step instead', async () => {
    await show()
    await library().getByText('No saved skills yet.', { exact: false }).waitFor()
    expect(await library().innerText()).not.toMatch(/\(0\)/)
    expect(await library().getByText('Copies in this project').count()).toBe(0)
    await button('See examples').click()
    await example().waitFor()
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('SUMMARY')
    // An older daemon knows no Global skills, so there is no switch that would promise them
    await run(w => { const skill = w.save('old', 'x'); delete skill.global; w.notify() })
    await button('Edit old').waitFor()
    expect(await library().getByRole('switch').count()).toBe(0)
  })

  it.each([320, 375, 641])('keeps rows, notice and editor inside a %s px window', async width => {
    await page.setViewportSize({ width, height: 640 })
    await show(w => { w.save('a-long-skill-name-that-has-to-wrap-somewhere-in-a-narrow-window', 'Body', { global: true }) })
    await openExamples()
    await copy().click()
    await expect.poll(() => notice().textContent()).toContain('Copied')
    const fits = () => page.evaluate(() => { const pane = document.querySelector('.provider-settings-content')!; const right = pane.getBoundingClientRect().right; return pane.scrollWidth <= pane.clientWidth && [...pane.querySelectorAll('.my-skills button, .my-skills input:not([type=file])')].every(element => element.getBoundingClientRect().right <= right + 0.5) })
    expect(await fits()).toBe(true)
    await own().click()
    await library().getByLabel('Skill body').waitFor()
    expect(await fits()).toBe(true)
  })
})
