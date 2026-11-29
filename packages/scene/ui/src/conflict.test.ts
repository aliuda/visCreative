import { EMPTY_SCENE, type SceneDoc } from '@vis/protocol'
import { expect, it } from 'vitest'
import { sceneConflictSummary } from './conflict'

const box = (id: string, name: string, x = 0) => ({ id, name, kind: 'primitive', shape: 'box', size: [1, 1, 1], transform: { position: [x, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } })
const view = (id: string, name: string) => ({ id, name, aspectRatio: '16:9', camera: { position: [0, 1, 5], target: [0, 0, 0], focalLengthMm: 35 } })
const scene = (objects: object[], views: object[]) => ({ ...EMPTY_SCENE, objects, views }) as unknown as SceneDoc

it('lists objects and views only in my draft, only in theirs, and changed in both (RFC 0053)', () => {
  const mine = scene([box('a', 'Table'), box('b', 'Chair', 2), box('c', 'Lamp')], [view('v1', 'Wide'), view('v2', 'Close')])
  const theirs = scene([box('a', 'Table'), box('b', 'Chair', 5), box('d', 'Door')], [view('v1', 'Wide'), view('v3', 'Overhead')])
  expect(sceneConflictSummary(mine, theirs)).toEqual({
    objects: { onlyMine: ['Lamp'], onlyTheirs: ['Door'], changed: ['Chair'] },
    views: { onlyMine: ['Close'], onlyTheirs: ['Overhead'], changed: [] },
  })
  expect(sceneConflictSummary(mine, mine)).toEqual({ objects: { onlyMine: [], onlyTheirs: [], changed: [] }, views: { onlyMine: [], onlyTheirs: [], changed: [] } })
})
