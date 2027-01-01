# Realtime character packages

The realtime character path is an optional Milestone 1 runtime. The existing
Alpha WebM/Sprite path remains the default and is the automatic fallback when
no valid GLB is available.

Each character package should keep its model and metadata together:

```text
characters/
└─ default/
   ├─ character.glb
   ├─ character.json
   ├─ preview.png
   └─ CREDITS.md
```

`character.glb` is the runtime asset. It may contain mesh geometry, a
skeleton, PBR materials, morph targets, and base animation clips. External
textures should be avoided when possible; embedded GLB textures make the
package portable and let Vite include the complete asset in the renderer
bundle.

The manifest is semantic rather than bone-index based:

```json
{
  "schemaVersion": 1,
  "id": "example-character",
  "name": "Example Character",
  "nodes": {
    "head": "Head",
    "eyes": ["Eye.L", "Eye.R"],
    "body": "Body",
    "ears": ["Ear.L", "Ear.R"],
    "tail": "Tail"
  },
  "hitRegions": {
    "head": ["Head", "Face"],
    "body": ["Body"]
  },
  "animationMapping": {
    "idle": "Idle",
    "walk": "Walk"
  },
  "groundOffset": 0.01
}
```

The renderer normalizes the model to the desktop-pet stage, keeps the Canvas
background transparent, preserves imported PBR materials, adds a soft IBL/key
light setup, and receives a transparent contact shadow. The product entry is
the persisted `PetSettings.petVisualMode` setting. The
`character-runtime=glb` query flag remains only as a development override.

For ordinary users, open `设置 → 外观`, choose `实时 3D`, and use `选择模型`.
The app copies the selected `.glb` into its managed user-data character
directory and persists only the generated character asset ID. The renderer
loads the copied file through the `penguin-character` resolver, so the
original source path is not a long-term product dependency.

The repository currently includes the default manifest as a placeholder but no
redistributable `character.glb`. Selecting realtime 3D therefore reports the
missing asset and keeps the existing Alpha WebM pet visible. A user-selected
GLB can still be loaded through the settings picker; add an approved bundled
GLB beside `assets/characters/default/character.json` only when its license is
recorded.

Before adding a package, record its source, license, author, and any texture
or modification terms in that package's `CREDITS.md`. Do not add a model with
unknown redistribution rights.
