export const baku3d = `
# Baku studio rendering

Read providers_list first. If baku is absent, ask the author to install Baku 0.6.1 separately and expose ba on PATH or set VIS_BAKU_PATH. Never install or download it yourself. The optional local provider runs one Cycles job at a time. Always start on CPU. Only use device: 'metal' if the author explicitly requests it on macOS. Warn that cold compilation can take minutes and has crashed.

Use procedural JSON, never JavaScript, paths, external assets or .blend files. Keep the scene editable in a canvas code text node. For example:

{"camera":[0,-8,3],"lights":[{"position":[-3,-4,5],"power":900,"size":4},{"position":[3,2,2],"power":500,"size":2}],"objects":[{"shape":"torus","rotation":[1,0,0],"spin":[0,0,6.283],"color":[0.65,0.32,0.12],"metallic":0.8,"roughness":0.24}]}

Use Z up. The camera and 1–8 square area lights point at the origin. Each light takes position, power, size and optional RGB color. Set optional background RGB for the world. Use 1–64 objects with shape cube, sphere or torus and RGB color. Optional position, positive scale, XYZ Euler rotation and total spin are triples. Rotation and spin are radians. The last frame omits the duplicate loop endpoint. RGB, metallic and roughness range from 0 to 1.

Call generation.submit (gen_submit) with a fresh requestId, provider: 'baku', kind: 'image', model: 'frame', a descriptive prompt and inputs: [{slotId: textSlotId}]. Alternatively put the JSON directly in prompt with no inputs. Target outputIndex 0 on a new_node. Start with a small test. For a 1080p still try params {width:1920,height:1080,samples:32,transparent:true}. Cycles film_transparent gives an RGBA PNG. Try 32–48 samples for stills.

For kind: 'video', model: 'sequence', try params {width:1280,height:720,frames:24,fps:24,samples:12,transparent:true}. Budget 12–24 samples at 24 fps. Use even dimensions. Transparent sequences produce VP9 Alpha WebM for timeline overlays. Opaque sequences produce H.264 MP4. Wait for generation.get before using the delivered canvas node. Cancel unwanted renders with generation.cancel.
`.trim()
