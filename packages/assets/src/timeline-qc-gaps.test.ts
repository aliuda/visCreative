import { describe, expect, it } from 'vitest'
import type { TextClip, TimelineClip, TimelineDoc } from '@vis/protocol'
import { scanTimelineGaps } from './timeline-qc-gaps'

function audioClip(id: string, startMs: number, endMs: number, speed?: number): TimelineClip {
  const durationMs = endMs - startMs
  return {
    id,
    source: { nodeId: `node-${id}`, assetVersionId: `ver-${id}` },
    startMs,
    inMs: 0,
    outMs: Math.round(durationMs * (speed ?? 1)),
    volume: 1,
    fadeInMs: 0,
    fadeOutMs: 0,
    ...(speed !== undefined ? { speed } : {}),
  }
}

function overlayClip(id: string, startMs: number, endMs: number): TimelineClip {
  return {
    ...audioClip(id, startMs, endMs),
    overlay: { x: 0.5, y: 0.5, width: 0.25, opacity: 1 },
  }
}

function textClip(id: string, startMs: number, endMs: number): TextClip {
  return {
    id,
    startMs,
    durationMs: endMs - startMs,
    text: 'Caption',
    style: { preset: 'subtitle' },
    fadeInMs: 0,
    fadeOutMs: 0,
  }
}

const g1Doc: TimelineDoc = {
  version: 1,
  tracks: [
    {
      id: 'a1',
      kind: 'audio',
      muted: false,
      volume: 1,
      clips: [
        audioClip('c1', 0, 1000),
        audioClip('c2', 1040, 2000),
        audioClip('c3', 3000, 4000),
        audioClip('c4', 5001, 6000),
        audioClip('c5', 6000, 7000),
      ],
    },
  ],
}

describe('scanTimelineGaps', () => {
  it('G1: reports gaps strictly > 0 and <= maxMs', () => {
    expect(scanTimelineGaps(g1Doc, { audioOnly: false, maxMs: 1000 })).toEqual([
      {
        startMs: 1000,
        endMs: 1040,
        trackId: 'a1',
        trackKind: 'audio',
        previousClipId: 'c1',
        nextClipId: 'c2',
      },
      {
        startMs: 2000,
        endMs: 3000,
        trackId: 'a1',
        trackKind: 'audio',
        previousClipId: 'c2',
        nextClipId: 'c3',
      },
    ])
  })

  it('G2: filters to gaps strictly inside range 500-2500 and shifts to exported clock', () => {
    expect(scanTimelineGaps(g1Doc, {
      range: { startMs: 500, endMs: 2500 },
      audioOnly: false,
      maxMs: 1000,
    })).toEqual([
      {
        startMs: 500,
        endMs: 540,
        trackId: 'a1',
        trackKind: 'audio',
        previousClipId: 'c1',
        nextClipId: 'c2',
      },
    ])
  })

  it('G3: excludes a gap touching range.startMs (1000-3500) and shifts the interior gap', () => {
    expect(scanTimelineGaps(g1Doc, {
      range: { startMs: 1000, endMs: 3500 },
      audioOnly: false,
      maxMs: 1000,
    })).toEqual([
      {
        startMs: 1000,
        endMs: 2000,
        trackId: 'a1',
        trackKind: 'audio',
        previousClipId: 'c2',
        nextClipId: 'c3',
      },
    ])
  })

  it('excludes gaps touching range.endMs', () => {
    expect(scanTimelineGaps(g1Doc, {
      range: { startMs: 500, endMs: 1040 },
      audioOnly: false,
      maxMs: 1000,
    })).toEqual([])
  })

  it('scans visible overlay, unmuted audio, and visible text tracks; skips hidden, muted, and main video', () => {
    const doc: TimelineDoc = {
      version: 1,
      tracks: [
        {
          id: 'v1',
          kind: 'video',
          muted: false,
          volume: 1,
          clips: [audioClip('v-1', 0, 1000), audioClip('v-2', 1000, 2000)],
        },
        {
          id: 'ov-visible',
          kind: 'overlay',
          muted: true,
          hidden: false,
          volume: 1,
          clips: [overlayClip('o1', 0, 1000), overlayClip('o2', 1200, 2000)],
        },
        {
          id: 'ov-hidden',
          kind: 'overlay',
          muted: false,
          hidden: true,
          volume: 1,
          clips: [overlayClip('oh1', 0, 1000), overlayClip('oh2', 1200, 2000)],
        },
        {
          id: 'a-unmuted',
          kind: 'audio',
          muted: false,
          volume: 1,
          clips: [audioClip('a1', 0, 1000, 2), audioClip('a2', 1100, 2000)],
        },
        {
          id: 'a-muted',
          kind: 'audio',
          muted: true,
          volume: 1,
          clips: [audioClip('am1', 0, 1000), audioClip('am2', 1100, 2000)],
        },
      ],
      textTracks: [
        {
          id: 't-visible',
          hidden: false,
          clips: [textClip('t1', 0, 1000), textClip('t2', 1300, 2000)],
        },
        {
          id: 't-hidden',
          hidden: true,
          clips: [textClip('th1', 0, 1000), textClip('th2', 1300, 2000)],
        },
      ],
    }

    expect(scanTimelineGaps(doc, { audioOnly: false, maxMs: 500 })).toEqual([
      {
        startMs: 1000,
        endMs: 1100,
        trackId: 'a-unmuted',
        trackKind: 'audio',
        previousClipId: 'a1',
        nextClipId: 'a2',
      },
      {
        startMs: 1000,
        endMs: 1200,
        trackId: 'ov-visible',
        trackKind: 'overlay',
        previousClipId: 'o1',
        nextClipId: 'o2',
      },
      {
        startMs: 1000,
        endMs: 1300,
        trackId: 't-visible',
        trackKind: 'text',
        previousClipId: 't1',
        nextClipId: 't2',
      },
    ])

    // audioOnly skips overlay and text tracks, keeping only unmuted audio tracks
    expect(scanTimelineGaps(doc, { audioOnly: true, maxMs: 500 })).toEqual([
      {
        startMs: 1000,
        endMs: 1100,
        trackId: 'a-unmuted',
        trackKind: 'audio',
        previousClipId: 'a1',
        nextClipId: 'a2',
      },
    ])
  })

  it('sorts by startMs ascending, then trackId ascending', () => {
    const doc: TimelineDoc = {
      version: 1,
      tracks: [
        {
          id: 'b-track',
          kind: 'audio',
          muted: false,
          volume: 1,
          clips: [audioClip('b1', 0, 500), audioClip('b2', 700, 1000)],
        },
        {
          id: 'a-track',
          kind: 'audio',
          muted: false,
          volume: 1,
          clips: [audioClip('a1', 0, 500), audioClip('a2', 600, 1000)],
        },
      ],
      textTracks: [
        {
          id: 'z-text',
          hidden: false,
          clips: [textClip('z1', 0, 200), textClip('z2', 300, 600)],
        },
      ],
    }

    const result = scanTimelineGaps(doc, { audioOnly: false, maxMs: 1000 })
    expect(result.map(gap => `${gap.startMs}:${gap.trackId}`)).toEqual([
      '200:z-text',
      '500:a-track',
      '500:b-track',
    ])
  })
})
