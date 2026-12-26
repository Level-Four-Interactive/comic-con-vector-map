# Comic-Con Vector Map Editor

A static editor for the San Diego Comic-Con vector maps, served by GitHub Pages
from this repository. It loads the generated map data in `data/`, applies the
manual-edit patch in `data/edits-cci26.json`, and lets you trim paths, delete
elements, move/edit labels, and drag booth-polygon and room-zone vertices.

The important design point: **manual edits are saved as a patch, not by
rewriting the generated data files.** When the floorplan pipeline regenerates
the maps (for example when the 2027 data lands), it applies the patch after
generation, so corrections carry over instead of being overwritten.

## Files

| Path | What it is |
|---|---|
| `index.html`, `editor.css`, `editor.js` | The editor. Plain HTML/CSS/JS, no build step, no external dependencies. |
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
