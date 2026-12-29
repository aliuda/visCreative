import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8')

type Rgba = [number, number, number, number]
function token(name: string): Rgba {
  const value = css.match(new RegExp(`--vis-${name}:\\s*([^;]+);`))?.[1]?.trim() ?? ''
  const alias = value.match(/^var\(--vis-([\w-]+)\)$/)
  if (alias) return token(alias[1]!)
  const hex = value.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
  if (hex) return [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16), 1]
  const rgba = value.match(/^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/)
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])]
  throw new Error(`Cannot parse --vis-${name}: "${value}"`)
}

const over = (top: Rgba, base: Rgba): Rgba => {
  const mix = (i: 0 | 1 | 2) => top[i] * top[3] + base[i] * (1 - top[3])
  return [mix(0), mix(1), mix(2), 1]
}

/** WCAG 2.1 relative luminance and contrast ratio. */
function luminance([r, g, b]: Rgba) {
  const linear = (channel: number) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}
function contrast(a: Rgba, b: Rgba) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (high + 0.05) / (low + 0.05)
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
