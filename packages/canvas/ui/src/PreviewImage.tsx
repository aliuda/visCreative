import { useCallback, useRef, useState, type ImgHTMLAttributes, type SyntheticEvent } from 'react'
import { useStore, type ReactFlowState } from '@xyflow/react'

/*
 * Canvas cards draw a cached preview (at most 960 px on its long side) instead of the original: decoding a 91 MP
 * original on every pan and zoom frame is what made large projects stutter. A card switches to the original only when
 * the preview would be magnified on screen, and switches back only well below that, so a pinch around the threshold
 * never swaps sources back and forth. Full previews, downloads and exports always use the original.
 */

/** Device pixels per preview pixel above which the original replaces the preview. */
export const ORIGINAL_ABOVE = 1
/** Device pixels per preview pixel below which an upgraded card returns to the preview. */
export const PREVIEW_BELOW = 0.8

/** Whether a card shows the original, given its current density and whether it shows the original now. */
export function showOriginal(density: number, original: boolean): boolean {
  return original ? density >= PREVIEW_BELOW : density > ORIGINAL_ABOVE
}

/** Device pixels per preview pixel for an object-fit: cover image filling a card of `card` flow units at this zoom. */
export function previewDensity(card: { w: number; h: number }, preview: { width: number; height: number }, zoom: number, pixelRatio: number): number {
  if (!(preview.width > 0 && preview.height > 0)) return 0
  return Math.max(card.w / preview.width, card.h / preview.height) * zoom * pixelRatio
}

const pixelRatio = () => (typeof window === 'undefined' ? 1 : window.devicePixelRatio) || 1
const NEVER = () => false

type ImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'>

/**
 * The preview with one bounded fallback: a preview that fails to load is replaced by the original once, and a failing
 * original is left alone, so a missing preview route never loops or shows a broken image icon in place of the media.
 */
export function usePreviewFallback(preview: string, original: string) {
  const [failed, setFailed] = useState<string | null>(null)
  const usable = preview !== original && failed !== preview
  const onError = useCallback(() => { if (usable) setFailed(preview) }, [usable, preview])
  return { usable, src: usable ? preview : original, onError }
}

export function PreviewImage({ preview, original, ...props }: ImageProps & { preview: string; original: string }) {
  const { src, onError } = usePreviewFallback(preview, original)
  return <img {...props} src={src} onError={onError} />
}

/**
 * Picks the preview or the original for a card of `w`×`h` flow units. The preview's own size, read when it loads,
 * sets the threshold, so hosts with other preview sizes and originals smaller than a preview need no configuration.
 * Only the boolean is subscribed: pan and zoom frames that do not cross a threshold render nothing.
 * An upgraded original that fails to load returns the card to its loaded preview and is not tried again for that pair.
 */
export function useTieredSource({ preview, original, w, h }: { preview: string; original: string; w: number; h: number }) {
  const { usable, onError: previewFailed } = usePreviewFallback(preview, original)
  const [natural, setNatural] = useState<{ src: string; width: number; height: number } | null>(null)
  const [brokenOriginal, setBrokenOriginal] = useState<{ preview: string; original: string } | null>(null)
  const size = usable && natural?.src === preview ? natural : null
  const upgradable = !!size && !(brokenOriginal?.preview === preview && brokenOriginal.original === original)
  // The selector reads the tier the card last rendered, which is what the hysteresis compares against.
  const upgraded = useRef(false)
  const selector = useCallback((state: ReactFlowState) => size ? showOriginal(previewDensity({ w, h }, size, state.transform[2], pixelRatio()), upgraded.current) : false, [size, w, h])
  const upgrade = useStore(upgradable ? selector : NEVER)
  upgraded.current = upgrade
  const src = usable && !upgrade ? preview : original
  // Only an upgrade can show the original while the preview is usable, and that preview has already loaded.
  const onError = useCallback(() => {
    if (usable && upgrade) setBrokenOriginal({ preview, original })
    else previewFailed()
  }, [usable, upgrade, preview, original, previewFailed])
  // Only the preview's first load is measured: the original's load event must not move the threshold it crossed.
  const onLoad = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    if (!usable || size) return
    const { naturalWidth: width, naturalHeight: height } = event.currentTarget
    if (width > 0 && height > 0) setNatural({ src: preview, width, height })
  }, [usable, size, preview])
  return { src, original: src === original, onLoad, onError }
}

export function TieredImage({ preview, original, w, h, onLoad, ...props }: ImageProps & { preview: string; original: string; w: number; h: number; onLoad?(): void }) {
  const source = useTieredSource({ preview, original, w, h })
  return <img {...props} src={source.src} onError={source.onError} onLoad={event => { source.onLoad(event); onLoad?.() }} />
}
