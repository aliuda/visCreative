import { expect, it } from 'vitest'
import extensions from '../fixtures/upload-kinds.json'
import { AssetKind, BUILTIN_FONT_FAMILIES, classifyUploadName, CLOUD_FILE_LIMITS, MEDIA_TOOL_REQUIREMENTS } from './index'

it('classifies every shared extension regardless of case and ignores unknown or absent extensions', () => {
  for (const [extension, kind] of Object.entries(extensions)) {
    expect(AssetKind.parse(kind)).toBe(kind)
    expect(classifyUploadName('take.2' + extension.toUpperCase())).toBe(kind)
  }
  for (const name of ['.png', '.','final.', 'glb', 'folder.png/take', 'image.jpg.exe', 'a.woff', 'x.gltf', 'x.constructor']) {
    expect(classifyUploadName(name)).toBeNull()
  }
  expect(CLOUD_FILE_LIMITS).toEqual({ image: 52428800, video: 2147483648, audio: 314572800, font: 31457280, model: 33554432 })
})

it('requires all built-in caption families and excludes playlist demuxers', () => {
  expect(MEDIA_TOOL_REQUIREMENTS.fontFamilies).toEqual(Object.values(BUILTIN_FONT_FAMILIES))
  expect(MEDIA_TOOL_REQUIREMENTS.demuxers).not.toContain('concat')
  expect(MEDIA_TOOL_REQUIREMENTS.demuxers).not.toContain('hls')
  expect(MEDIA_TOOL_REQUIREMENTS.filters).toContain('concat')
})
