# Comic-Con Vector Map Editor

A static editor for the San Diego Comic-Con vector maps, served by GitHub Pages
from this repository. It loads the generated map data in `data/`, applies the
manual-edit patch in `data/edits-cci26.json`, and lets you trim paths, delete
elements, move/edit labels, drag booth-polygon and room-zone vertices, rotate
individual elements or whole layers, edit path vertices, and add/move/remove
room-zone cells.

The important design point: **manual edits are saved as a patch, not by
rewriting the generated data files.** When the floorplan pipeline regenerates
the maps (for example when the 2027 data lands), it applies the patch after
generation, so corrections carry over instead of being overwritten.

## Files

| Path | What it is |
|---|---|
| `index.html`, `editor.css`, `editor.js` | The editor. Plain HTML/CSS/JS, no build step, no external dependencies. |
| `editor-core.js` | Pure patch/path-geometry logic shared by the editor and the Node tests. Loaded before `editor.js`; also requireable from Node. |
| `tests/editor-core.test.js` | Node tests for `editor-core.js` (no dependencies): `node tests/editor-core.test.js`. |
| `data/vector-data.json` | Exhibit Hall PDF vector paths (grouped by style) + text-layer labels. |
| `data/levels.json` | Mezzanine (470 paths) and Upper Level (1,455 paths) Facility Guide vectors, room zones, markers. |
| `data/exhibitors.json` | GoExpo CCI26 directory join (1,064 of 1,084 booths matched). |
| `data/levels-rooms.json` | Panel-room zones cross-checked against the schedule. |
| `data/edits-cci26.json` | The manual-edit patch. This is the only file the editor commits. |

## Using the editor

- Switch between **Exhibit Hall**, **Mezzanine**, and **Upper** levels.
- Toggle layers (paths, labels, booth polygons, room zones). Turn a layer off
  when it blocks selecting something underneath it — for example, turn booth
  polygons off to click an individual Exhibit Hall path inside a booth.
- Drag empty space to pan; mouse wheel (or pinch) zooms; the rotate control
  rotates the view only and is not saved.
- Click a path, label, booth polygon, or room zone to select it.
  - **Delete selected** removes it via the patch.
  - Drag a selected label to move it; use the label-text box to rename it.
  - Drag the round handles to move booth-polygon vertices or room-zone corners.
  - **Rotate selected (saved)** in the inspector sets an element rotation by
    angle, or drag the blue handle above the selection. Works for paths,
    labels, room labels, booth polygons, and room zones. Rotating a booth
    also rotates its outline path. Clear removes the rotation.
  - A selected **path** shows vertex handles (blue = curve control points).
    Click a handle to select the vertex, drag to move it, **Delete vertex**
    to remove it (control points can't be deleted; deleting a curve end
    point removes the whole curve segment), translate by dx/dy, or drag the
    path body to translate it. Vertex/translate edits are stored as a
    replacement path `d` (`pathEdits`) and clear any element rotation on
    that path, since the rotation is baked into the new geometry.
  - A selected **room zone** shows its cells: click a cell to select it
    (the inspector shows the cell number), drag the cell body to move it,
    drag corner handles to resize, **Add cell…** then drag a rectangle to
    add a cell, or **Remove selected cell**. Plain original cells keep the
    old corner `vertexMoves` recording; added/moved/rotated cells are
    stored as `cellEdits` polygons.
- **Rotate layer (saved)** in the left panel rotates a whole layer
  (paths/labels on every level, booth polygons on Exhibit Hall, room zones
  on Mezzanine/Upper) around the page centre and saves it in the patch.
  This is separate from the view rotation, which is never saved.
- **Check mode** flags booth labels whose centre sits outside their booth
  polygon and duplicate booth numbers. Click an issue to jump to that booth.
- The **Changes** panel lists every patch operation in plain language and marks
  which ones are already saved versus pending.
- **Undo/Redo** cover the editing session. **Download patch** saves
  `edits-cci26.json` locally as a fallback.

Booth polygons are derived in the editor from the Exhibit Hall PDF itself: for
each printed booth/table label, the smallest PDF outline containing the label
centre becomes the polygon; where no unique outline exists (for example the
Artists' Alley strips), a label-box fallback is used and the selection panel
says so. No QuickBooths geometry is published in this repo.

## Saving to GitHub (one-time token setup)

Saving commits `data/edits-cci26.json` to `main` through the GitHub Contents
API. You need a fine-grained personal access token scoped to only this repo:

1. On GitHub, open **Settings → Developer settings → Personal access tokens →
   Fine-grained tokens**, then **Generate new token**.
2. Name it something like `comic-con-vector-map-editor` and pick an expiration.
3. Set **Resource owner** to `Level-Four-Interactive`. If GitHub says the
   organization must approve the token, approve it under the organization's
   **Settings → Personal access tokens** (or ask an org owner to).
4. Under **Repository access**, choose **Only select repositories** and select
   `Level-Four-Interactive/comic-con-vector-map`.
5. Under **Permissions → Repository permissions**, set **Contents** to
   **Read and write**. Leave everything else as **No access**.
6. Generate the token, copy it, and paste it into the editor's **GitHub token**
   box. It is stored only in your browser's `localStorage` and sent only to
   `api.github.com` when you save. Use **Forget token** to remove it from the
   browser.

Then edit, review the Changes panel, click **Save to GitHub**, confirm the
commit message, and the editor commits the patch. If someone else saved first,
GitHub returns a conflict and the editor tells you to reload rather than
overwriting their change.

## Patch format (`data/edits-cci26.json`)

```json
{
  "version": 1,
  "event": "cci26",
  "deletions": {
    "paths": [
      {"level": "exhibit", "group": 12, "subpath": 34, "fingerprint": "0123456789abcdef"},
      {"level": "upper", "index": 45, "fingerprint": "0123456789abcdef"}
    ],
    "labels": [
      {"level": "exhibit", "index": 123, "fingerprint": "0123456789abcdef"}
    ],
    "booths": [{"booth": "2329", "labelIndex": 123}],
    "rooms": [{"level": "upper", "venue": "Room 6A"}]
  },
  "labelEdits": [
    {"level": "exhibit", "index": 123, "fingerprint": "…", "from": "2329", "to": "2329", "dx": 1.25, "dy": -0.5},
    {"level": "upper", "kind": "room", "venue": "Room 6A", "from": "6A", "to": "6A", "dx": 2, "dy": 0}
  ],
  "vertexMoves": [
    {"kind": "booth", "booth": "2329", "labelIndex": 123, "vertex": 0,
     "from": [10, 20], "to": [11, 20],
     "sourcePath": {"group": 12, "subpath": 34, "coordinateIndex": 0, "fingerprint": "…"},
     "points": [[11, 20], [30, 20], [30, 40], [10, 40]]},
    {"kind": "room", "level": "upper", "venue": "Room 6A", "cell": 0, "corner": 0,
     "from": [100, 200], "to": [101, 200]}
  ],
  "rotations": [
    {"kind": "room", "level": "upper", "venue": "Room 6A", "center": [572, 253], "degrees": 15},
    {"kind": "path", "level": "upper", "index": 45, "fingerprint": "…", "center": [175, 352], "degrees": -5},
    {"kind": "label", "level": "exhibit", "index": 123, "fingerprint": "…", "center": [100, 200], "degrees": 90},
    {"kind": "roomLabel", "level": "upper", "venue": "Room 6A", "center": [572, 253], "degrees": 15},
    {"kind": "booth", "level": "exhibit", "booth": "2329", "labelIndex": 123, "center": [100, 200], "degrees": 30},
    {"kind": "layer", "level": "upper", "layer": "paths", "center": [396, 306], "degrees": -5}
  ],
  "cellEdits": [
    {"level": "upper", "venue": "Room 6BCF", "action": "add", "id": "cell-…", "polygon": [[0, 0], [10, 0], [10, 10], [0, 10]]},
    {"level": "upper", "venue": "Room 6BCF", "action": "move", "cell": 1, "from": [[0, 0], [10, 0], [10, 10], [0, 10]], "polygon": [[5, 0], [15, 0], [15, 10], [5, 10]]},
    {"level": "upper", "venue": "Room 6BCF", "action": "remove", "cell": 2, "from": [[0, 0], [10, 0], [10, 10], [0, 10]]},
    {"level": "upper", "venue": "Room 6BCF", "action": "move", "addedId": "cell-…", "polygon": [[5, 0], [15, 0], [15, 10], [5, 10]]},
    {"level": "upper", "venue": "Room 6BCF", "action": "remove", "addedId": "cell-…"}
  ],
  "pathEdits": [
    {"level": "upper", "index": 45, "fingerprint": "…", "d": "M 179.6,354.6 L 177.8,351.1 L 171.4,349.2 Z"},
    {"level": "exhibit", "group": 12, "subpath": 34, "fingerprint": "…", "d": "M 0,0 L 10,0 L 10,10 Z"}
  ]
}
```

Identity rules, designed so the pipeline can apply the patch deterministically
after regeneration:

- **Exhibit Hall paths** are identified by style-group index + subpath index
  (the grouped `d` string split at each `M` command), plus a fingerprint:
  the first 16 hex chars of the SHA-256 of the exact subpath `d` string.
- **Mezzanine/Upper paths** are identified by index in `levels.json`, plus the
  same fingerprint of the exact path `d`.
- **Labels** are identified by index in the text array, plus a fingerprint of
  the canonical JSON (sorted keys, compact separators) of the original label
  object.
- If a fingerprint does not match at the recorded index after regeneration,
  the applier searches for the exact fingerprint and only then applies the
  operation; if it cannot find it, it warns and skips rather than editing the
  wrong element.
- **Booth vertex moves** record the full resulting polygon (`points`) and, when
  the polygon came from a simple PDF outline, the `sourcePath` coordinate to
  rewrite in `vector-data.json`. Fallback label-box polygons have
  `sourcePath: null` and are materialized by the pipeline into
  `page-assets/booth-polygons.json` when such edits exist.
- **Room vertex moves** address a zone cell (`[x1, y1, x2, y2]`) and corner
  (`0`=top-left, `1`=top-right, `2`=bottom-right, `3`=bottom-left).
- **Room label moves** are stored as `dx`/`dy` and applied as a `labelOffset`
  on the room in the generated levels asset.
- **Rotations** (`rotations`) carry the same identity fields as the other
  ops for their element kind (`path`, `label`, `roomLabel`, `booth`,
  `room`), plus `center` (the element bbox centre when applied; label
  centre for labels) and `degrees`. Layer rotations use
  `{"kind": "layer", "layer": "paths"|"labels"|"booths"|"rooms"}` with the
  page centre; booths only on Exhibit Hall, rooms only on
  Mezzanine/Upper, labels/paths on every level.
- **Cell edits** (`cellEdits`) address room-zone cells as polygons in
  pre-rotation (base) space. Original cells are addressed by their original
  index (`cell`, with `from` = the original polygon); added cells get an
  `id` on `add` and are later moved/removed by `addedId`.
- **Path edits** (`pathEdits`) replace a path's whole `d` (fingerprint of
  the *original* `d`), stored pre-layer-rotation. Editing vertices bakes in
  and removes any element rotation on that path; if the result is back to
  the unedited geometry the op is dropped.
- Old patches without `rotations`/`cellEdits`/`pathEdits` keep working;
  the editor defaults them to empty arrays.

Application order (the editor renders exactly this): deletions win; then
`labelEdits`/`vertexMoves`/`pathEdits`/`cellEdits`; then element rotations;
then layer rotations. In detail: a path's effective `d` is base → booth
`sourcePath` vertex moves → `pathEdit` replacement → element rotation →
paths-layer rotation, and a booth's element/layer rotation also rotates its
outline path. Booth polygons rotate after their vertex moves; room cells
(base rects, or `cellPolygons` when present, as TL/TR/BR/BL polygons) take
vertex moves and cell edits before room/rooms-layer rotation. Labels take
their text/`dx`/`dy` edit, then element rotation around the op centre, then
the labels layer rotates the anchor around the layer centre with total text
rotation = element + layer degrees; room labels anchor on the largest
effective cell polygon's bbox centre plus their offset.

The regeneration pipeline (`generate_floorplans.py`, `--edits PATH`, defaulting
to a local `edits-cci26.json`) applies this patch after generating assets. An
empty patch is a no-op.

## Data provenance

The Exhibit Hall geometry and labels come from the official Comic-Con 2026
Exhibit Hall map PDF's vector lines and text layer. The Mezzanine and Upper
Level geometry comes from the San Diego Convention Center Facility Guide
(Visit San Diego), pp. 23–24. Exhibitor names come from the GoExpo CCI26
directory. Nothing here is branded as official, and no Comic-Con artwork or
logos are included.
