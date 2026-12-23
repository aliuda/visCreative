import type { ShotAnalysis } from '@vis/protocol'

// RFC 0058 2.2: expected values for the pure parts of shot detection. The log lines are FFmpeg 9.0.2 output.

/** Analysis picture: frames fit this size before any metric, because blurdetect depends on resolution */
export const SHOT_ANALYSIS_SIZE = { width: 640, height: 360 } as const
/** Gray frames for motion: 80 ms apart, stretched to this size */
export const SHAKE_SAMPLE = { width: 160, height: 90, stepMs: 80 } as const

const at = (seconds: number, ...values: string[]) =>
  [`[Parsed_metadata_5 @ 0x1] frame:0    pts:0       pts_time:${seconds}`, ...values.map(value => `[Parsed_metadata_5 @ 0x1] ${value}`)]

/** One pass over 2 s sharp, 2 s of another picture, 1 s black and 2 s blurred, thinned to the lines that matter */
export const shotLogVector: { durationMs: number; lines: string[]; expected: { cutsMs: number[]; black: { startMs: number; endMs: number }[]; blur: { atMs: number; value: number }[] } } = {
  durationMs: 7000,
  lines: [
    ...at(0, 'lavfi.scd.mafd=0.000', 'lavfi.scd.score=0.000', 'lavfi.blur=5.398280'),
    '  Stream #0:0(und): Video: wrapped_avframe, yuv420p(progressive), 640x360 [SAR 1:1 DAR 16:9], q=2-31, 200 kb/s, 25 fps, 25 tbn (default)',
    ...at(1, 'lavfi.scd.score=0.884', 'lavfi.blur=5.354426'),
    // The detector logs the cut and the metadata printer repeats it: one cut
    '[Parsed_scdet_2 @ 0x1] lavfi.scd.score: 17.799, lavfi.scd.time: 2',
    ...at(2, 'lavfi.scd.score=17.799', 'lavfi.scd.time=2', 'lavfi.blur=7.512062'),
    '[Parsed_scdet_2 @ 0x1] lavfi.scd.score: 48.592, lavfi.scd.time: 4',
    // A black frame has no edges: blurdetect prints nan, which is no measurement
    ...at(4, 'lavfi.scd.time=4', 'lavfi.blur=nan', 'lavfi.black_start=4'),
    '[Parsed_scdet_2 @ 0x1] lavfi.scd.score: 42.968, lavfi.scd.time: 5',
    '[Parsed_blackdetect_4 @ 0x1] black_start:4 black_end:5 black_duration:1',
    ...at(5, 'lavfi.scd.time=5', 'lavfi.blur=19.267603'),
    ...at(6, 'lavfi.blur=18.361784'),
  ],
  expected: {
    cutsMs: [2000, 4000, 5000],
    black: [{ startMs: 4000, endMs: 5000 }],
    blur: [{ atMs: 0, value: 5.39828 }, { atMs: 1000, value: 5.354426 }, { atMs: 2000, value: 7.512062 }, { atMs: 5000, value: 19.267603 }, { atMs: 6000, value: 18.361784 }],
  },
}

/** Cuts to shots. keyframeMs is the middle of the shot, rounded down. Cuts within minShotMs of the last boundary or the end are dropped. */
export const shotSpanVectors: { name: string; durationMs: number; cutsMs: number[]; expected: [startMs: number, endMs: number, keyframeMs: number][] }[] = [
  { name: 'no cut is one shot', durationMs: 3000, cutsMs: [], expected: [[0, 3000, 1500]] },
  { name: 'cuts split the whole source without gaps', durationMs: 7000, cutsMs: [2000, 4000, 5000], expected: [[0, 2000, 1000], [2000, 4000, 3000], [4000, 5000, 4500], [5000, 7000, 6000]] },
  { name: 'a flash is not a shot', durationMs: 3000, cutsMs: [1000, 1080, 1199, 1200], expected: [[0, 1000, 500], [1000, 1200, 1100], [1200, 3000, 2100]] },
  { name: 'cuts at the edges, out of order or repeated', durationMs: 2000, cutsMs: [1500, 0, 1500, 100, 1900, 2000, 2400], expected: [[0, 1500, 750], [1500, 2000, 1750]] },
  { name: 'a source shorter than one shot', durationMs: 80, cutsMs: [40], expected: [[0, 80, 40]] },
]

/** shakePercent is 100 times the mean length of the change between consecutive shifts; null with fewer than two shifts. Shifts are fractions of the frame. */
export const shakeVectors: { name: string; shifts: [x: number, y: number][]; expected: number | null }[] = [
  { name: 'locked off', shifts: [[0, 0], [0, 0], [0, 0]], expected: 0 },
  { name: 'a steady pan is not shake', shifts: [[0.02, 0], [0.02, 0], [0.02, 0], [0.02, 0]], expected: 0 },
  { name: 'back and forth', shifts: [[0.01, 0], [-0.01, 0], [0.01, 0]], expected: 2 },
  { name: 'both axes count together', shifts: [[0, 0], [0.003, 0.004]], expected: 0.5 },
  { name: 'too short to tell', shifts: [[0.01, 0]], expected: null },
]

/** The clip behind shotLogVector, end to end. Frame-exact cuts; blur within 1 of these values; no shake expected of still or generated frames is asserted. */
export const shotAnalysisVector: Pick<ShotAnalysis, 'durationMs' | 'truncated'> & { shots: { startMs: number; endMs: number; blackMs: number; blur: number | null }[] } = {
  durationMs: 7000,
  truncated: false,
  shots: [
    { startMs: 0, endMs: 2000, blackMs: 0, blur: 5.4 },
    { startMs: 2000, endMs: 4000, blackMs: 0, blur: 7.5 },
    { startMs: 4000, endMs: 5000, blackMs: 1000, blur: null },
    { startMs: 5000, endMs: 7000, blackMs: 0, blur: 18.5 },
  ],
}
