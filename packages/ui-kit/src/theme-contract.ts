// The manifest names are stable even if a component token changes. Defaults are
// independent of the current document, so a second theme never inherits the first.
export const themeTokens = {
  'surface-canvas': ['--vis-surface-canvas', '#121212'],
  'surface-chrome': ['--vis-surface-chrome', '#1c1c1c'],
  'surface-card': ['--vis-surface-card', '#242424'],
  'surface-hud': ['--vis-surface-hud', '#2c2c2c'],
  'surface-modal': ['--vis-surface-modal', '#323232'],
  text: ['--vis-text', '#e6e6e6'],
  'text-dim': ['--vis-text-dim', '#b4b4b4'],
  'text-faint': ['--vis-text-faint', '#9a9a9a'],
  accent: ['--vis-accent', '#7b7fff'],
  'accent-hover': ['--vis-accent-fill-hover', '#9295ff'],
  'accent-text': ['--vis-accent-text', '#a5a8ff'],
  'on-accent': ['--vis-on-accent', '#141414'],
  ok: ['--vis-ok', '#4cc38a'],
  warn: ['--vis-warn', '#e8b04b'],
  danger: ['--vis-danger', '#f17474'],
  edge: ['--vis-edge', '#696969'],
  'input-edge': ['--vis-input-edge', '#484848'],
  'border-strong': ['--vis-border-strong', '#5a5a5a'],
} as const

export type ThemeKey = keyof typeof themeTokens
export type ThemeColors = Partial<Record<ThemeKey, string | undefined>>
export type ThemeProblem = { check: string, foreground: string, background: string }
export type Rgba = [number, number, number, number]

export function parseHex(value: string): Rgba {
  const rgb = Number.parseInt(value.slice(1), 16)
  return [rgb >> 16, (rgb >> 8) & 255, rgb & 255, 1]
}

export const over = (top: Rgba, base: Rgba): Rgba => {
  const mix = (i: 0 | 1 | 2) => top[i] * top[3] + base[i] * (1 - top[3])
  return [mix(0), mix(1), mix(2), 1]
}

/** WCAG 2.1 relative luminance and contrast ratio. */
export function luminance([r, g, b]: Rgba) {
  const linear = (channel: number) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

export function contrast(a: Rgba, b: Rgba) {
  const x = luminance(a)
  const y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

const hex = ([r, g, b]: Rgba) => '#' + [r, g, b].map(n => Math.round(n).toString(16).padStart(2, '0')).join('')
const tint = ([r, g, b]: Rgba, opacity: number): Rgba => [r, g, b, opacity]
const rgba = (color: Rgba) => `rgba(${color.join(', ')})`
const white = (opacity: number): Rgba => [255, 255, 255, opacity]
// Three.js and the remove button read opaque RGB. Check the same quantized values they draw.
const lift = (base: Rgba, opacity: number) => parseHex(hex(over(white(opacity), base)))
const gradient = (base: Rgba) => `linear-gradient(${hex(lift(base, 0.03))}, ${hex(base)}) border-box`

const surfaces = ['surface-canvas', 'surface-chrome', 'surface-card', 'surface-hud', 'surface-modal'] as const
const hover = white(0.06)
const active = white(0.10)
const hoverFloor = contrast(parseHex(themeTokens['text-faint'][1]), over(hover, parseHex(themeTokens['surface-modal'][1])))

type ThemeResult = { variables: Record<string, string> | null, problems: ThemeProblem[] }

/** Check the palette and generate its CSS together. No manifest strings enter declarations. */
export function resolveTheme(colors: ThemeColors): ThemeResult {
  for (const [key, value] of Object.entries(colors)) {
    if (!Object.hasOwn(themeTokens, key) || typeof value !== 'string' || !/^#[\da-f]{6}$/i.test(value)) {
      return { variables: null, problems: [{ check: 'color', foreground: Object.hasOwn(themeTokens, key) ? key : 'colors', background: '#rrggbb' }] }
    }
  }
  const variables: Record<string, string> = {}
  const palette = {} as Record<ThemeKey, Rgba>
  for (const key of Object.keys(themeTokens) as ThemeKey[]) {
    const [token, fallback] = themeTokens[key]
    palette[key] = parseHex(colors[key] ?? fallback)
    variables[token] = hex(palette[key])
  }
  const p = { ...palette, sovereign: parseHex('#e9a46a'), 'person-ink': parseHex('#141414') }
  const canvas = p['surface-canvas']
  const card = p['surface-card']
  const modal = p['surface-modal']
  const soft = tint(p.accent, 0.18)
  const problem = tint(p.danger, 0.12)
  const remove = lift(modal, 0.07)
  const grid = lift(canvas, 0.127)

  // Return the first failing pair for each row of RFC 0067 §5.3, in table order.
  const failed = new Map<string, ThemeProblem>()
  const requirePair = (check: string, foreground: string, background: string, passes: boolean) => {
    if (!passes && !failed.has(check)) failed.set(check, { check, foreground, background })
  }
  for (const surface of surfaces) {
    const base = p[surface]
    for (const key of ['text', 'text-dim', 'text-faint', 'accent-text', 'ok', 'warn', 'danger', 'sovereign'] as const) {
      requirePair('surface-text', key, surface, contrast(p[key], base) >= 4.5)
    }
    for (const key of ['text', 'text-dim', 'accent-text'] as const) {
      requirePair('soft-text', key, `accent-soft / ${surface}`, contrast(p[key], over(soft, base)) >= 4.5)
    }
    for (const key of ['text', 'text-dim'] as const) {
      requirePair('fill-text', key, `fill-hover / ${surface}`, contrast(p[key], over(hover, base)) >= 4.5)
      requirePair('fill-text', key, `fill-active / ${surface}`, contrast(p[key], over(active, base)) >= 4.5)
    }
    requirePair('faint-hover', 'text-faint', `fill-hover / ${surface}`, contrast(p['text-faint'], over(hover, base)) >= hoverFloor)
  }
  requirePair('problem-text', 'danger', 'problem-background', contrast(p.danger, over(problem, card)) >= 4.5)
  requirePair('prompt-remove', 'text', 'prompt-remove', contrast(p.text, remove) >= 4.5)
  for (const fill of ['accent', 'accent-hover'] as const) {
    requirePair('accent-ink', 'on-accent', fill, contrast(p['on-accent'], p[fill]) >= 4.5)
  }
  requirePair('accent-ink', 'person-ink', 'accent', contrast(p['person-ink'], p.accent) >= 4.5)
  for (const surface of surfaces) requirePair('accent', 'accent', surface, contrast(p.accent, p[surface]) >= 3)
  requirePair('edge', 'edge', 'surface-canvas', contrast(p.edge, canvas) >= 3)
  requirePair('input-edge', 'input-edge', 'surface-canvas', contrast(p['input-edge'], canvas) >= 2)
  requirePair('canvas-dot', 'canvas-dot', 'surface-canvas', contrast(card, canvas) >= 1.15)
  surfaces.slice(1).forEach((surface, index) => {
    const below = surfaces[index]!
    requirePair('surface-separation', surface, below, luminance(p[surface]) > luminance(p[below]) && contrast(p[surface], p[below]) >= 1.08)
  })
  requirePair('minor-grid', 'scene-grid-minor', 'surface-canvas', contrast(grid, canvas) >= 1.35)
  requirePair('minimap', 'minimap-outline', 'surface-hud', contrast(p['accent-text'], p['surface-hud']) >= 3)
  requirePair('text-tiers', 'text-dim', 'text-faint', contrast(p['text-dim'], p['text-faint']) >= 1.3)
  requirePair('text-tiers', 'text', 'text-dim', luminance(p.text) > luminance(p['text-dim']))
  for (const surface of surfaces) requirePair('luminance', surface, '0.06', luminance(p[surface]) <= 0.06)
  if (failed.size) return { variables: null, problems: [...failed.values()] }

  return {
    problems: [],
    variables: {
      ...variables,
      '--vis-accent-fill': hex(p.accent),
      '--vis-focus': hex(p.accent),
      '--vis-node-border-selected': hex(p.accent),
      '--vis-accent-soft': rgba(soft),
      '--vis-canvas-dot': hex(card),
      '--vis-thumb': gradient(modal),
      '--vis-island': gradient(p['surface-hud']),
      '--vis-scene-grid-minor': hex(grid),
      '--vis-problem-background': rgba(problem),
      '--vis-prompt-remove': hex(remove),
      '--vis-minimap-outline': hex(p['accent-text']),
    },
  }
}

export function checkTheme(colors: ThemeColors): ThemeProblem[] {
  return resolveTheme(colors).problems
}
