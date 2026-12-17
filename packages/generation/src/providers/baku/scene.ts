import { BakuScene } from '@vis/protocol'
import { ProviderError, type ProviderRequest } from '../types'

export function sceneScript(request: ProviderRequest, transparent: boolean, frames: number, fps: number) {
  const input = request.inputs[0]
  const text = input?.type === 'text' ? input.text : request.prompt
  const invalid = () => new ProviderError('rejected', 'Provide a procedural scene as JSON in the prompt or one text slot. See the baku-3d guide.', 'generation.baku_scene_invalid')
  if (request.inputs.length > 1 || (input && input.type !== 'text') || request.frames || text.length > 64_000) throw invalid()
  let value: unknown
  try { value = JSON.parse(text) } catch { throw invalid() }
  const scene = BakuScene.safeParse(value)
  if (!scene.success) throw invalid()

  // Compile data into an owned program. Raw scripts would also have access to Baku's file and session APIs.
  return `
const spec = ${JSON.stringify(scene.data)}
const scene = C.scene
for (const key of D.objects.keys()) D.objects.remove(D.objects.get(key), {do_unlink: true})
scene.render.engine = 'CYCLES'
scene.render.film_transparent = ${transparent}
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGBA'
scene.render.fps = ${fps}
scene.world.use_nodes = false
scene.world.color = spec.background

function link(data, position) {
  const object = D.objects.new(data.name, data)
  scene.collection.objects.link(object)
  object.location = position
  return object
}

function faceOrigin(data, position) {
  const object = link(data, position)
  object.rotation_euler = Vector(position.map(x => -x)).to_track_quat('-Z', 'Y').to_euler()
  return object
}

scene.camera = faceOrigin(D.cameras.new('Camera'), spec.camera)
for (const light of spec.lights) {
  const area = D.lights.new('Panel', 'AREA')
  area.energy = light.power
  area.size = light.size
  area.color = light.color
  faceOrigin(area, light.position)
}

function geometry(shape) {
  const vertices = []
  const faces = []
  if (shape === 'cube') {
    for (let i = 0; i < 8; i++) vertices.push([i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1])
    return [vertices, [[0,2,3,1],[4,5,7,6],[0,1,5,4],[2,6,7,3],[0,4,6,2],[1,3,7,5]]]
  }
  const ring = shape === 'torus'
  const stride = ring ? 32 : 33
  for (let i = 0; i < 64; i++) {
    const u = i * Math.PI / 32
    for (let j = 0; j < stride; j++) {
      const v = Math.PI * (ring ? j / 16 : j / 32 - 0.5)
      const radius = ring ? 1 + 0.28 * Math.cos(v) : Math.cos(v)
      vertices.push([radius * Math.cos(u), radius * Math.sin(u), (ring ? 0.28 : 1) * Math.sin(v)])
      if (j === 32) continue
      const next = (j + 1) % stride
      const a = i * stride
      const b = ((i + 1) % 64) * stride
      faces.push([a+j, b+j, b+next, a+next])
    }
  }
  return [vertices, faces]
}

for (const item of spec.objects) {
  const mesh = D.meshes.new(item.shape)
  const [vertices, faces] = geometry(item.shape)
  mesh.from_pydata(vertices, [], faces)
  mesh.update()
  if (item.shape !== 'cube') for (const polygon of mesh.polygons) polygon.use_smooth = true
  const material = D.materials.new('Surface')
  material.use_nodes = true
  const inputs = material.node_tree.nodes.get('Principled BSDF').inputs
  inputs.get('Base Color').default_value = [...item.color, 1]
  inputs.get('Metallic').default_value = item.metallic
  inputs.get('Roughness').default_value = item.roughness
  mesh.materials.append(material)
  const object = link(mesh, item.position)
  object.scale = item.scale
  object.rotation_euler = item.rotation
  if (${frames} > 1 && item.spin.some(x => x !== 0)) {
    for (let f = 0; f < ${frames}; f++) {
      object.rotation_euler = item.rotation.map((x, axis) => x + item.spin[axis] * f / ${frames})
      object.keyframe_insert('rotation_euler', {frame: f + 1})
    }
  }
}
scene.frame_set(1)
return true`
}
