import { useStoreApi } from '@xyflow/react'
import { createContext, createElement, useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createWidthGate, createZoomScale, ZoomScaleContext, type WidthGate, type ZoomScaleRef } from './zoom-scale'

export const zoomSelector = (state: { transform: [number, number, number] }) => state.transform[2]

// Readable zoom levels (RFC 0025).
/** Text cards show their title and summary below ENTER and full text again from LEAVE, so a zoom near the edge does not flicker. */
export const TEXT_SUMMARY_ENTER = 0.7
export const TEXT_SUMMARY_LEAVE = 0.73
/** Below this the word count bar and the source copy strip give way. Above it Open writing page must stay reachable. */
export const CARD_CHROME_ZOOM = 0.4
/** Below this a frame title keeps 12 px on screen */
export const FRAME_TITLE_ZOOM = 12 / 14
/** Cards narrower than this on screen, in px, hide their dimensions and duration */
export const METADATA_MIN_WIDTH = 140
/** Scales stop growing here, so a title still fits its card at the minimum zoom */
const SCALE_FLOOR = 0.2

export const nextSummary = (previous: boolean, zoom: number) => zoom < (previous ? TEXT_SUMMARY_LEAVE : TEXT_SUMMARY_ENTER)
/**
 * The zoom text compensates for: the next eighth of an octave down, so text is up to 9% larger than its target and never
 * smaller. Every write lays out the text of every card in view; exact values on each frame of a pinch cost a slow machine
 * a tenth of its frames.
 */
export const zoomStep = (zoom: number) => 2 ** (Math.floor(Math.log2(Math.max(zoom, SCALE_FLOOR)) * 8 + 1e-9) / 8)
/** Holds a 14 px frame title at 12 px or a little more on screen */
export const frameHeaderScale = (zoom: number) => zoom < FRAME_TITLE_ZOOM ? FRAME_TITLE_ZOOM / zoomStep(zoom) : 1
/** Holds an 11 px card title at 11 px or a little more on screen, zoomed in as well as out */
export const nodeLabelScale = (zoom: number) => 1 / zoomStep(zoom)

/** What the canvas shows at a zoom level. A new object only when an answer changes. */
export type DetailLevel = {
  /** Text cards show their title and summary */
  readonly summary: boolean
  /** Text cards hide the word count bar and the source copy strip */
  readonly low: boolean
}

/** Refs that follow the zoom without rendering React. Their identity never changes, so reading them costs no render. */
export type ZoomTrackers = {
  readonly frame: ZoomScaleRef
  /** Card labels, the handles beside a card and the edge layer: everything that keeps its size on screen at any zoom */
  readonly label: ZoomScaleRef
  readonly metadata: WidthGate['track']
}

/** The zoom state of one canvas. The summary has memory, so it lives here once: cards that each kept their own would disagree. */
export function createCanvasZoom(initial: number) {
  const text = createZoomScale()
  const frame = createZoomScale()
  const label = createZoomScale()
  const metadata = createWidthGate(METADATA_MIN_WIDTH)
  const listeners = new Set<() => void>()
  let current: number | undefined
  let level: DetailLevel = { summary: false, low: false }
  const set = (zoom: number) => {
    // The flow store also reports selections, measurements and pans.
    if (zoom === current) return
    current = zoom
    const summary = nextSummary(level.summary, zoom)
    const low = zoom < CARD_CHROME_ZOOM
    const scaled = zoomStep(zoom)
    text.set(summary ? scaled : undefined)
    frame.set(zoom < FRAME_TITLE_ZOOM ? scaled : undefined)
    label.set(scaled === 1 ? undefined : scaled)
    metadata.set(zoom)
    if (summary === level.summary && low === level.low) return
    level = { summary, low }
    for (const listener of listeners) listener()
  }
  set(initial)
  return {
    set,
    level: () => level,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    trackText: text.track,
    trackers: { frame: frame.track, label: label.track, metadata: metadata.track } satisfies ZoomTrackers as ZoomTrackers,
  }
}

/** What zoom changes on the cards. CanvasView passes it on without reading it, so detail rules live in this file only. */
export type CanvasDetail = DetailLevel & {
  /** Classes for the canvas wrapper, or an empty string */
  readonly className: string
  /** Keeps `--vis-zoom` current on the text bodies it is attached to */
  readonly trackText: ZoomScaleRef
  readonly trackers: ZoomTrackers
}

/**
 * One per canvas. Only crossing a detail threshold re-renders the canvas; the zoom value itself reaches the HUD and the
 * --vis-zoom of text bodies, frame headers and card labels directly.
 */
export function useCanvasDetail(): CanvasDetail {
  const flowStore = useStoreApi()
  const [zoom] = useState(() => createCanvasZoom(flowStore.getState().transform[2]))
  useLayoutEffect(() => {
    zoom.set(flowStore.getState().transform[2])
    return flowStore.subscribe(state => zoom.set(state.transform[2]))
  }, [flowStore, zoom])
  const level = useSyncExternalStore(zoom.subscribe, zoom.level, zoom.level)
  return useMemo(() => ({
    ...level,
    className: [level.summary ? 'is-text-summary' : '', level.low ? 'is-low-detail' : ''].filter(Boolean).join(' '),
    trackText: zoom.trackText,
    trackers: zoom.trackers,
  }), [level, zoom])
}

// Outside a canvas (no provider) nothing zooms: full text, and refs that do nothing.
const TextSummaryContext = createContext(false)
const ZoomTrackersContext = createContext<ZoomTrackers>({ frame: () => undefined, label: () => undefined, metadata: () => undefined })
export const useTextSummary = () => useContext(TextSummaryContext)
export const useZoomTrackers = () => useContext(ZoomTrackersContext)

export function CanvasDetailProvider({ detail, children }: { detail: CanvasDetail; children?: ReactNode }) {
  return createElement(ZoomScaleContext.Provider, { value: detail.trackText },
    createElement(ZoomTrackersContext.Provider, { value: detail.trackers },
      createElement(TextSummaryContext.Provider, { value: detail.summary }, children)))
}
