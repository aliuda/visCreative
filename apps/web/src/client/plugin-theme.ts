import { useLayoutEffect, useMemo } from 'react'
import { resolveTheme, type ThemeColors, type ThemeProblem } from '@vis/ui-kit'

const applied = new WeakMap<HTMLElement, string[]>()

function writeTheme(root: HTMLElement, variables: Record<string, string> | null) {
  const previous = applied.get(root)
  if (!previous && !variables) return

  // Build the entire declaration off the document. The scene observes root style
  // mutations, so it must see one consistent palette and keep unrelated styles.
  const next = root.ownerDocument.createElement('div').style
  next.cssText = root.style.cssText
  for (const token of previous ?? []) next.removeProperty(token)
  if (variables) {
    for (const [token, value] of Object.entries(variables)) next.setProperty(token, value)
    applied.set(root, Object.keys(variables))
  } else applied.delete(root)
  if (root.style.cssText !== next.cssText) root.style.cssText = next.cssText
}

export function usePluginTheme(colors: ThemeColors | undefined): ThemeProblem | undefined {
  const theme = useMemo(() => colors && resolveTheme(colors), [colors])
  useLayoutEffect(() => {
    if (!theme?.variables) return writeTheme(document.documentElement, null)
    const forced = window.matchMedia('(forced-colors: active)')
    const update = () => writeTheme(document.documentElement, forced.matches ? null : theme.variables)
    update()
    forced.addEventListener('change', update)
    return () => forced.removeEventListener('change', update)
  }, [theme])
  // Only clear on unmount. Effect cleanup also runs between two valid choices.
  useLayoutEffect(() => () => writeTheme(document.documentElement, null), [])
  return theme?.problems[0]
}
