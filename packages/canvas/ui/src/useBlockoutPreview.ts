import { useEffect, useRef, useState } from 'react'
import type { PrevizDoc } from '@vis/protocol'
import { blockoutFrameTimes } from './previz'

const FRAME_WIDTH = 320

/**
 * Draws the blockout frame of every panel that has no picture yet, without saving anything: only the author's Use blockout
 * frames writes `panel.blockout`, because that changes what generation follows. One hidden video is stepped through the panels
 * and released afterwards. Drawing on the visible canvases never reads pixels back, so a cross-origin asset host works too.
 */
export function useBlockoutPreview(doc: PrevizDoc, src: string | null) {
  const canvases = useRef(new Map<string, HTMLCanvasElement>())
  const [shown, setShown] = useState<{ key: string; ids: ReadonlySet<string> }>({ key: '', ids: new Set() })
  const empty = src ? doc.panels.filter(panel => !panel.image && !panel.blockout).map(panel => panel.id) : []
  const key = empty.length ? JSON.stringify([src, empty, doc.panels.map(panel => [panel.id, panel.durationSec])]) : ''
  const latest = useRef(doc)
  latest.current = doc
  useEffect(() => {
    if (!key || !src) return
    const video = document.createElement('video')
    video.muted = true
    video.preload = 'auto'
    let queue: { id: string; at: number }[] = []
    const next = () => {
      if (queue[0]) video.currentTime = queue[0].at
      else release()
    }
    const ready = () => {
      const times = blockoutFrameTimes(latest.current, video.duration)
      // Just past the boundary: a seek to the exact start may land on the last frame of the panel before.
      queue = times ? latest.current.panels.flatMap((panel, index) => empty.includes(panel.id) ? [{ id: panel.id, at: times[index]! + 0.001 }] : []) : []
      next()
    }
    const seeked = () => {
      const frame = queue.shift()
      const canvas = frame && canvases.current.get(frame.id)
      if (canvas && video.videoWidth) {
        canvas.width = FRAME_WIDTH
        canvas.height = Math.round(FRAME_WIDTH * video.videoHeight / video.videoWidth)
        canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height)
        setShown(previous => ({ key, ids: new Set([...previous.key === key ? previous.ids : [], frame.id]) }))
      }
      next()
    }
    const release = () => {
      video.removeEventListener('loadeddata', ready)
      video.removeEventListener('seeked', seeked)
      video.removeAttribute('src')
      video.load()
    }
    video.addEventListener('loadeddata', ready, { once: true })
    video.addEventListener('seeked', seeked)
    video.src = src
    return release
  }, [key])
  return {
    shows: (panelId: string) => shown.key === key && shown.ids.has(panelId),
    canvas: (panelId: string) => (element: HTMLCanvasElement | null) => { if (element) canvases.current.set(panelId, element); else canvases.current.delete(panelId) },
  }
}
