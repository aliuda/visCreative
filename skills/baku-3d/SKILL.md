---
name: baku-3d
description: Render procedural studio stills and animated transparent overlays with the optional local Baku provider in visCreative.
---

Read the built-in `baku-3d` guide for the current scene schema and check `providers.list`. The author installs Baku 0.6.1 separately. Never download binaries or import files. Use CPU by default. Only set `device: "metal"` at the author's explicit request on macOS after warning that cold compilation can take several minutes or crash.

## Build a studio scene

Start with the subject's silhouette. Try a broad area key light for a soft reflection and a smaller back light for separation. Change roughness to vary the highlight width. Choose the materials, shapes and movement with the author. Use an editable JSON text node. The camera and lights face the origin, with Z pointing up. This example rotates a ring around a sphere.

```json
{
  "camera": [0, -8, 3],
  "objects": [
    {"shape":"torus", "rotation":[1,0,0], "spin":[0,0,6.283], "color":[0.7,0.25,0.08], "metallic":0.8, "roughness":0.25},
    {"shape":"sphere", "scale":[0.5,0.5,0.5], "color":[0.1,0.25,0.6]}
  ],
  "lights": [
    {"position":[-3,-4,5], "power":900, "size":4},
    {"position":[3,2,2], "power":500, "size":2}
  ]
}
```

Use only procedural data. Paths, .blend files, executable scripts and external textures are unsupported.

## Deliver to the canvas

Use `generation.submit` (`gen_submit`) with a fresh request ID and the actual text slot. For example, after a small preview, try 32–48 samples for a 1080p still.

```json
{
  "requestId":"ring-still-1", "kind":"image", "provider":"baku", "model":"frame",
  "prompt":"Studio ring with transparent background", "inputs":[{"slotId":"scene-text-slot"}],
  "params":{"width":1920,"height":1080,"transparent":true,"samples":32},
  "targets":[{"kind":"new_node","outputIndex":0}]
}
```

The provider sets `film_transparent` for an RGBA PNG. For motion, submit a new request with `kind: "video"`, `model: "sequence"` and `params: {"width":1280,"height":720,"frames":24,"fps":24,"samples":12,"transparent":true}`. Start with 12–24 samples at 24 fps. Use VP9 Alpha WebM on an overlay track or set `transparent: false` for opaque H.264 MP4. Check the delivered version with `generation.get`. Cancel unnecessary work with `generation.cancel`.
