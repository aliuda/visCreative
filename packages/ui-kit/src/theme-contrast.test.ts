import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { checkTheme, contrast, luminance, over, parseHex, resolveTheme, themeTokens, type Rgba, type ThemeColors } from './theme-contract'

const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8')

function token(name: string): Rgba {
  const value = css.match(new RegExp(`--vis-${name}:\\s*([^;]+);`))?.[1]?.trim() ?? ''
  const alias = value.match(/^var\(--vis-([\w-]+)\)$/)
  if (alias) return token(alias[1]!)
  if (/^#[a-f0-9]{6}$/i.test(value)) return parseHex(value)
  const rgba = value.match(/^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/)
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])]
  throw new Error(`Cannot parse --vis-${name}: "${value}"`)
}

const surfaces = ['surface-canvas', 'surface-chrome', 'surface-card', 'surface-hud', 'surface-modal']

it('computes the WCAG reference ratios', () => {
  expect(contrast([0, 0, 0, 1], [255, 255, 255, 1])).toBeCloseTo(21, 5)
  expect(contrast([118, 118, 118, 1], [255, 255, 255, 1])).toBeCloseTo(4.54, 2)
})

it.each(['text', 'text-dim', 'text-faint', 'accent-text', 'ok', 'warn', 'danger', 'sovereign'].flatMap(text => surfaces.map(surface => [text, surface] as const)))(
  '--vis-%s is readable on --vis-%s', (text, surface) => {
    expect(contrast(token(text), token(surface))).toBeGreaterThanOrEqual(4.5)
  })

it.each(['text', 'text-dim', 'accent-text'].flatMap(text => surfaces.map(surface => [text, surface] as const)))(
  '--vis-%s is readable on --vis-accent-soft over --vis-%s', (text, surface) => {
    expect(contrast(token(text), over(token('accent-soft'), token(surface)))).toBeGreaterThanOrEqual(4.5)
  })

it('primary buttons carry dark ink on the brand accent', () => {
  expect(token('accent-fill')).toEqual(token('accent'))
  expect(contrast(token('on-accent'), token('accent-fill'))).toBeGreaterThanOrEqual(5.5)
  expect(contrast(token('on-accent'), token('accent-fill-hover'))).toBeGreaterThanOrEqual(6.9)
})

it.each(surfaces)('primary buttons stand out from --vis-%s', surface => {
  expect(contrast(token('accent-fill'), token(surface))).toBeGreaterThanOrEqual(3.8)
})

it('surfaces climb in even steps', () => {
  const steps = surfaces.slice(1).map((surface, index) => {
    expect(luminance(token(surface))).toBeGreaterThan(luminance(token(surfaces[index]!)))
    return Number(contrast(token(surface), token(surfaces[index]!)).toFixed(3))
  })
  // The last step is 1.089, just under the nominal 1.09; modals also have the strongest border and shadow.
  expect(steps).toEqual([1.099, 1.098, 1.112, 1.089])
})

it('component roles map onto the surface ladder', () => {
  const roles = { bg: 'canvas', canvas: 'canvas', panel: 'chrome', node: 'card', surface: 'card' }
  for (const [role, surface] of Object.entries(roles)) expect(token(role)).toEqual(token(`surface-${surface}`))
  expect(['chrome', 'card', 'hud', 'modal'].map(level => token(`border-${level}`)[3])).toEqual([0.08, 0.1, 0.12, 0.16])
})

it('accent ink and accent fills are only used together', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const files = globSync(['packages/**/src/**/*.css', 'apps/*/src/**/*.css'], { cwd: root, exclude: name => name === 'node_modules' || name === 'dist' })
  expect(files.length).toBeGreaterThan(20)
  const mismatched = files.flatMap(file => [...readFileSync(`${root}/${file}`, 'utf8').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector, body]) => !/:root|:hover/.test(selector!) && body!.includes('var(--vis-accent-fill)') !== body!.includes('color: var(--vis-on-accent)'))
    .map(([, selector]) => `${file}: ${selector!.trim()}`))
  expect(mismatched).toEqual([])
})

it('count badges keep dark ink readable on the accent', () => {
  expect(contrast(token('person-ink'), token('accent'))).toBeGreaterThanOrEqual(4.5)
})

it('primary and send buttons use the readable fills', () => {
  for (const selector of ['button.is-primary', 'button.vis-send-button']) {
    const rule = (suffix: string) => css.split('\n').join(' ').split(`${selector}${suffix}`)[1]?.split('}')[0]
    expect(rule(' {')).toContain('background: var(--vis-accent-fill);')
    expect(rule(' {')).toContain('color: var(--vis-on-accent);')
    expect(rule(':hover')).toContain('background: var(--vis-accent-fill-hover);')
  }
})

it('a blocked primary button stays readable, and one that is working keeps its own look', () => {
  const rule = (selector: string) => css.split(`${selector} {`)[1]?.split('}')[0] ?? ''
  const blocked = rule('button.is-primary:disabled')
  for (const declaration of ['background: var(--vis-surface-hud);', 'color: var(--vis-text-faint);', 'opacity: 1;']) expect(blocked).toContain(declaration)
  // Dialogs map the HUD level to the modal one, so both fills count
  for (const fill of ['surface-hud', 'surface-modal']) expect(contrast(token('text-faint'), token(fill))).toBeGreaterThanOrEqual(4.5)
  const working = rule('button.is-primary[aria-busy="true"]:disabled')
  for (const declaration of ['background: var(--vis-accent-fill);', 'color: var(--vis-on-accent);', 'opacity: 1;']) expect(working).toContain(declaration)
  expect(css.indexOf('button.is-primary[aria-busy="true"]:disabled')).toBeGreaterThan(css.indexOf('button.is-primary:disabled {'))
  expect(css.indexOf('button.is-primary:disabled {')).toBeGreaterThan(css.indexOf('button:disabled {'))
})

it.each(['surface-chrome', 'surface-card', 'surface-hud', 'surface-modal'])('a switch shows its outline, thumb and state on --vis-%s', surface => {
  const rule = (selector: string) => css.split(`${selector} {`)[1]?.split('}')[0] ?? ''
  expect(rule('input.vis-switch')).toMatch(/border: 1px solid var\(--vis-text-faint\);[\s\S]*color: var\(--vis-text-dim\);/)
  expect(rule('input.vis-switch:checked')).toMatch(/background: var\(--vis-accent-fill\);[\s\S]*color: var\(--vis-on-accent\);/)
  expect(rule('input.vis-switch::after')).toContain('background: currentColor;')
  // WCAG 1.4.11: 3:1 for the parts of a control that carry its state
  for (const part of ['text-faint', 'text-dim', 'accent-fill']) expect(contrast(token(part), token(surface))).toBeGreaterThanOrEqual(3)
  expect(contrast(token('on-accent'), token('accent-fill'))).toBeGreaterThanOrEqual(3)
})

it('dim and faint text stay distinct tiers', () => {
  expect(luminance(token('text'))).toBeGreaterThan(luminance(token('text-dim')))
  expect(contrast(token('text-dim'), token('text-faint'))).toBeGreaterThanOrEqual(1.3)
})

it('keeps all 18 pristine theme defaults and protected gate inputs equal to the stylesheet', () => {
  expect(Object.keys(themeTokens)).toHaveLength(18)
  for (const [property, value] of Object.values(themeTokens)) expect(css).toContain(`${property}: ${value};`)
  expect(token('person-ink')).toEqual(parseHex('#141414'))
  expect(token('sovereign')).toEqual(parseHex('#e9a46a'))
  expect(token('fill-hover')).toEqual([255, 255, 255, 0.06])
  expect(token('fill-active')).toEqual([255, 255, 255, 0.10])
  expect(token('scene-grid-minor')).toEqual(parseHex('#303030'))
  expect(token('prompt-remove')).toEqual(parseHex('#404040'))
  expect(token('problem-background')).toEqual([239, 106, 106, 0.12])
  expect(token('minimap-outline')).toEqual(parseHex('#a5a8ff'))
  expect(checkTheme({})).toEqual([])
})

const deepSea: ThemeColors = JSON.parse(readFileSync(new URL('../../../services/studiod/src/plugins/vis.deep-sea/plugin.json', import.meta.url), 'utf8'))
  .contributes.themes[0].colors

it('accepts Deep Sea and generates complete declarations without changing media, presence or meaning', () => {
  const { variables, problems } = resolveTheme(deepSea)
  expect(problems).toEqual([])
  expect(variables).toMatchObject({
    '--vis-accent-fill': '#4fb3d9',
    '--vis-accent-fill-hover': '#74c6e6',
    '--vis-focus': '#4fb3d9',
    '--vis-node-border-selected': '#4fb3d9',
    '--vis-accent-soft': 'rgba(79, 179, 217, 0.18)',
    '--vis-canvas-dot': '#1a2534',
    '--vis-thumb': 'linear-gradient(#2d3b4e, #273549) border-box',
    '--vis-island': 'linear-gradient(#283446, #212e40) border-box',
    '--vis-scene-grid-minor': '#2b313a',
    '--vis-problem-background': 'rgba(245, 128, 128, 0.12)',
    '--vis-prompt-remove': '#364356',
    '--vis-minimap-outline': '#8fd3ee',
    '--vis-input-edge': '#484848',
  })
  expect(Object.keys(variables!)).toHaveLength(18 + 11)
  expect(Object.keys(variables!).some(name => /media|mask|person|alpha|frame|scrim|sovereign|shadow/.test(name))).toBe(false)
})

it('reports exactly the four failed rows of the nearly flat palette in RFC 0067', () => {
  const flat = {
    ...deepSea,
    'surface-canvas': '#303030', 'surface-chrome': '#313131', 'surface-card': '#323232',
    'surface-hud': '#333333', 'surface-modal': '#343434', edge: '#909090', 'input-edge': '#303030',
  }
  const { variables, problems } = resolveTheme(flat)
  expect(variables).toBeNull()
  expect(problems).toEqual([
    { check: 'problem-text', foreground: 'danger', background: 'problem-background' },
    { check: 'input-edge', foreground: 'input-edge', background: 'surface-canvas' },
    { check: 'canvas-dot', foreground: 'canvas-dot', background: 'surface-canvas' },
    { check: 'surface-separation', foreground: 'surface-chrome', background: 'surface-canvas' },
  ])
})

it('compares faint text on hover at full precision even when both ratios display as 3.78', () => {
  const base = over(token('fill-hover'), token('surface-modal'))
  const floor = contrast(token('text-faint'), base)
  const near = contrast(parseHex('#999a9c'), base)
  expect(floor).toBeCloseTo(3.7833, 4)
  expect(near).toBeGreaterThan(3.78)
  expect(near).toBeLessThan(floor)
  expect(checkTheme({ 'text-faint': '#999a9c' }).map(p => p.check)).toEqual(['faint-hover'])
})

const violations: [string, ThemeColors][] = [
  ['surface-text', { ok: '#121212' }],
  ['soft-text', { 'accent-text': '#9a9a9a' }],
  ['fill-text', { 'text-dim': '#afafaf' }],
  ['faint-hover', { 'text-faint': '#989898' }],
  ['problem-text', { danger: '#343434' }],
  ['prompt-remove', { text: '#404040' }],
  ['accent-ink', { 'accent-hover': '#141414' }],
  ['accent-ink', { accent: '#111111', 'accent-hover': '#333333', 'on-accent': '#ffffff' }],
  ['accent', { accent: '#323232' }],
  ['edge', { edge: '#121212' }],
  ['input-edge', { 'input-edge': '#464646' }],
  ['canvas-dot', { 'surface-card': '#121212' }],
  ['surface-separation', { 'surface-chrome': '#303030' }],
  ['minor-grid', { 'surface-canvas': '#000000' }],
  ['minimap', { 'accent-text': '#2c2c2c' }],
  ['text-tiers', { 'text-dim': '#9a9a9a' }],
  ['text-tiers', { text: '#b4b4b4' }],
  ['luminance', { 'surface-modal': '#464646' }],
]
it.each(violations)('rejects the %s violation in %o', (check, colors) => {
  const result = resolveTheme(colors)
  expect(result.variables).toBeNull()
  expect(result.problems.map(p => p.check)).toContain(check)
})

it.each(['var(--vis-text)', 'url(example)', 'red', '#fff', '#fffffff0', '#12345z', '#111111; color: red'])(
  'refuses %s before producing CSS', text => {
    expect(resolveTheme({ text })).toEqual({ variables: null, problems: [{ check: 'color', foreground: 'text', background: '#rrggbb' }] })
  })

it('rejects unknown and protected color names even outside the manifest parser', () => {
  for (const name of ['sovereign', 'frame-gray', 'constructor', 'toString', '__proto__', '--vis-text']) {
    expect(resolveTheme({ [name]: '#ffffff' }).variables).toBeNull()
  }
})
