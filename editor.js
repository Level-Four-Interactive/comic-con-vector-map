'use strict';

/* Pure patch/geometry logic lives in editor-core.js (loaded first). */
const {
  emptyPatch, normalizePatch, canonical, splitSubpaths, bboxOf, parsePoints,
  isSimplePairPath, replaceCoordinatePair, pointInPolygon, round,
  parsePathSegments, serializePathSegments, transformPathD, rotatePoint,
  translatePoint, pathVertices, deletePathVertex, bboxOfPoints,
  polygonFromRect, polygonArea, bboxCenter, allOps, describeOp
} = EditorCore;

const OWNER = 'Level-Four-Interactive';
const REPO = 'comic-con-vector-map';
const PATCH_PATH = 'data/edits-cci26.json';
const TOKEN_KEY = 'comicConVectorMapEditor.githubToken';
const SVGNS = 'http://www.w3.org/2000/svg';
const BOOTH_RE = /^(\d{3,4}|[A-Z]{2}-\d{2})$/;
const NEUTRAL_FILLS = {
  '#ffcc06': '#ffffff', '#00b5cb': '#ffffff', '#8ed5e1': '#ffffff',
  '#d4effc': '#ffffff', '#dcf1f4': '#ffffff', '#e1e0d7': '#ffffff',
  '#dcddde': '#ffffff', '#a8a9ac': '#ffffff'
};
const WALL_STROKE = '#585a5b';

const $ = (id) => document.getElementById(id);
const svg = $('map');
const statusEl = $('status');

let base = null;
let loadedPatch = emptyPatch();
let patch = emptyPatch();
let resolved = emptyResolved();
let currentLevel = 'exhibit';
let selection = null;
let undoStack = [];
let redoStack = [];
let exhibitSubpaths = [];
let booths = [];
let boothBySourcePath = new Map();
let view = { scale: 1, tx: 0, ty: 0, rotation: 0 };
let drag = null;
let preview = null;
let checkIssues = [];
let selectedVertex = null;   // {seg, pt} into the selected path's editing segments
let drawCellMode = false;
let cellIdCounter = 0;
const hashCache = new Map();
const pointers = new Map();
let pinch = null;

function emptyResolved() {
  // opTargets maps a canonical rotation/pathEdit op to the element it
  // resolved to by fingerprint (in case indexes shifted on regeneration).
  return { paths: new Set(), labels: new Set(), booths: new Set(), rooms: new Set(), opTargets: new Map() };
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

async function fingerprint(text) {
  if (!hashCache.has(text)) {
    hashCache.set(text, crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then((buf) =>
      Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16)));
  }
  return hashCache.get(text);
}

function labelFingerprint(label) { return fingerprint(canonical(label)); }

function buildDerived() {
  exhibitSubpaths = [];
  base.vector.groups.forEach((group, gi) => {
    splitSubpaths(group.d).forEach((d, si) => {
      exhibitSubpaths.push({ group: gi, subpath: si, d, bbox: bboxOf(d), style: group });
    });
  });

  const labels = base.vector.texts
    .map((label, index) => ({ label, index, booth: String(label.t).trim() }))
    .filter((x) => BOOTH_RE.test(x.booth));
  const chosen = labels.map(({ label }) => {
    const cx = (label.x + label.x1) / 2, cy = (label.y + label.y1) / 2;
    const candidates = exhibitSubpaths.filter((p) => {
      const b = p.bbox, w = b[2] - b[0], h = b[3] - b[1];
      return b[0] <= cx && cx <= b[2] && b[1] <= cy && cy <= b[3] && w > 2 && w < 100 && h > 2 && h < 80;
    }).sort((a, b) => (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1]) -
                       (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]));
    return candidates[0] || null;
  });
  const candidateCounts = new Map();
  chosen.forEach((p) => { if (p) candidateCounts.set(`${p.group}:${p.subpath}`, (candidateCounts.get(`${p.group}:${p.subpath}`) || 0) + 1); });

  booths = labels.map(({ label, index, booth }, i) => {
    const source = chosen[i];
    const uniqueSource = source && candidateCounts.get(`${source.group}:${source.subpath}`) === 1 ? source : null;
    let points, coordinateIndexes = [];
    if (uniqueSource) {
      const parsed = parsePoints(uniqueSource.d);
      points = parsed.map((p) => p.point);
      coordinateIndexes = parsed.map((p) => p.coordinateIndex);
    } else {
      points = [[label.x - 1, label.y - 1], [label.x1 + 1, label.y - 1],
                [label.x1 + 1, label.y1 + 1], [label.x - 1, label.y1 + 1]];
      coordinateIndexes = points.map(() => null);
    }
    return {
      booth, labelIndex: index, label,
      points, coordinateIndexes,
      sourcePath: uniqueSource ? { group: uniqueSource.group, subpath: uniqueSource.subpath } : null,
      derivedFrom: uniqueSource ? 'PDF booth outline' : 'label box fallback'
    };
  });
  boothBySourcePath = new Map();
  booths.forEach((b) => {
    if (b.sourcePath) boothBySourcePath.set(`${b.sourcePath.group}:${b.sourcePath.subpath}`, b);
  });
}

async function resolvePatch() {
  resolved = emptyResolved();
  for (const del of patch.deletions.paths) {
    if (del.level === 'exhibit') {
      let found = exhibitSubpaths.find((p) => p.group === del.group && p.subpath === del.subpath);
      if (!found || (del.fingerprint && await fingerprint(found.d) !== del.fingerprint)) {
        found = null;
        for (const p of exhibitSubpaths) {
          if (del.fingerprint && await fingerprint(p.d) === del.fingerprint) { found = p; break; }
        }
      }
      if (found) resolved.paths.add(`exhibit:${found.group}:${found.subpath}`);
    } else {
      const paths = base.levels.levels[del.level].paths;
      let index = del.index;
      if (!paths[index] || (del.fingerprint && await fingerprint(paths[index].d) !== del.fingerprint)) {
        index = -1;
        for (let i = 0; i < paths.length; i++) {
          if (del.fingerprint && await fingerprint(paths[i].d) === del.fingerprint) { index = i; break; }
        }
      }
      if (index >= 0) resolved.paths.add(`${del.level}:${index}`);
    }
  }
  for (const del of patch.deletions.labels) {
    const labels = del.level === 'exhibit' ? base.vector.texts : base.levels.levels[del.level].texts;
    let index = del.index;
    if (!labels[index] || (del.fingerprint && await labelFingerprint(labels[index]) !== del.fingerprint)) {
      index = -1;
      for (let i = 0; i < labels.length; i++) {
        if (del.fingerprint && await labelFingerprint(labels[i]) === del.fingerprint) { index = i; break; }
      }
    }
    if (index >= 0) resolved.labels.add(`${del.level}:${index}`);
  }
  patch.deletions.booths.forEach((d) => resolved.booths.add(`${d.booth}:${d.labelIndex}`));
  patch.deletions.rooms.forEach((d) => resolved.rooms.add(`${d.level}:${d.venue}`));
  // Rotations and pathEdits that address a path/label by index+fingerprint
  // resolve the same way deletions do, so rendering follows the element if
  // indexes shifted on regeneration.
  for (const op of [...patch.rotations, ...patch.pathEdits]) {
    const isPath = op.kind === 'path' || op.d != null;
    const isLabel = op.kind === 'label';
    if (!isPath && !isLabel) continue;
    let target = null;
    if (isPath && op.level === 'exhibit') {
      let found = exhibitSubpaths.find((p) => p.group === op.group && p.subpath === op.subpath);
      if (!found || (op.fingerprint && await fingerprint(found.d) !== op.fingerprint)) {
        found = null;
        for (const p of exhibitSubpaths) {
          if (op.fingerprint && await fingerprint(p.d) === op.fingerprint) { found = p; break; }
        }
      }
      if (found) target = `path:exhibit:${found.group}:${found.subpath}`;
    } else if (isPath) {
      const paths = base.levels.levels[op.level].paths;
      let index = op.index;
      if (!paths[index] || (op.fingerprint && await fingerprint(paths[index].d) !== op.fingerprint)) {
        index = -1;
        for (let i = 0; i < paths.length; i++) {
          if (op.fingerprint && await fingerprint(paths[i].d) === op.fingerprint) { index = i; break; }
        }
      }
      if (index >= 0) target = `path:${op.level}:${index}`;
    } else {
      const labels = op.level === 'exhibit' ? base.vector.texts : base.levels.levels[op.level].texts;
      let index = op.index;
      if (!labels[index] || (op.fingerprint && await labelFingerprint(labels[index]) !== op.fingerprint)) {
        index = -1;
        for (let i = 0; i < labels.length; i++) {
          if (op.fingerprint && await labelFingerprint(labels[i]) === op.fingerprint) { index = i; break; }
        }
      }
      if (index >= 0) target = `label:${op.level}:${index}`;
    }
    if (target) resolved.opTargets.set(canonical(op), target);
  }
}

/* ---- Rotation / pathEdit / cellEdit lookup ---- */

function pathTargetKey(level, group, subpath, index) {
  return level === 'exhibit' ? `path:exhibit:${group}:${subpath}` : `path:${level}:${index}`;
}
const opCanonicalCache = new WeakMap();
function opCanonical(op) {
  let key = opCanonicalCache.get(op);
  if (!key) { key = canonical(op); opCanonicalCache.set(op, key); }
  return key;
}
function opMatchesPath(op, level, group, subpath, index) {
  const resolvedTarget = resolved.opTargets.size ? resolved.opTargets.get(opCanonical(op)) : null;
  if (resolvedTarget) return resolvedTarget === pathTargetKey(level, group, subpath, index);
  if (op.level !== level) return false;
  return level === 'exhibit'
    ? op.group === group && op.subpath === subpath
    : op.index === index;
}
function opMatchesLabel(op, level, index) {
  const resolvedTarget = resolved.opTargets.size ? resolved.opTargets.get(opCanonical(op)) : null;
  if (resolvedTarget) return resolvedTarget === `label:${level}:${index}`;
  return op.level === level && op.index === index;
}
function layerValid(level, layer) {
  if (layer === 'booths') return level === 'exhibit';
  if (layer === 'rooms') return level === 'mezzanine' || level === 'upper';
  return layer === 'paths' || layer === 'labels';
}
function storedLayerRotation(level, layer) {
  if (!layerValid(level, layer)) return null;
  return patch.rotations.find((op) => op.kind === 'layer' && op.level === level && op.layer === layer) || null;
}
function layerRotation(level, layer) {
  return storedLayerRotation(level, layer);
}
// Preview rotation (during a rotate-handle drag) overrides the stored op
// for the element being dragged; the patch itself is untouched until release.
function previewRotationFor(match) {
  if (preview && preview.kind === 'rotation' && match(preview.target)) {
    return Math.abs(preview.degrees) < 0.001
      ? null
      : { kind: preview.target.kind, center: preview.center, degrees: preview.degrees };
  }
  return undefined;
}
function pathRotation(level, group, subpath, index) {
  if (preview && preview.kind === 'pathEdit' &&
      preview.level === level && preview.group === group &&
      preview.subpath === subpath && preview.index === index) {
    return null; // editing bakes the element rotation into the preview d
  }
  const fromPreview = previewRotationFor((t) => t.kind === 'path' && t.level === level &&
    (level === 'exhibit' ? t.group === group && t.subpath === subpath : t.index === index));
  if (fromPreview !== undefined) return fromPreview;
  return patch.rotations.find((op) => op.kind === 'path' && opMatchesPath(op, level, group, subpath, index)) || null;
}
function labelRotation(level, index) {
  const fromPreview = previewRotationFor((t) => t.kind === 'label' && t.level === level && t.index === index);
  if (fromPreview !== undefined) return fromPreview;
  return patch.rotations.find((op) => op.kind === 'label' && opMatchesLabel(op, level, index)) || null;
}
function roomLabelRotation(level, venue) {
  const fromPreview = previewRotationFor((t) => t.kind === 'roomLabel' && t.level === level && t.venue === venue);
  if (fromPreview !== undefined) return fromPreview;
  return patch.rotations.find((op) => op.kind === 'roomLabel' && op.level === level && op.venue === venue) || null;
}
function boothRotation(booth, labelIndex) {
  const fromPreview = previewRotationFor((t) => t.kind === 'booth' && t.booth === booth && t.labelIndex === labelIndex);
  if (fromPreview !== undefined) return fromPreview;
  return patch.rotations.find((op) => op.kind === 'booth' && op.booth === booth && op.labelIndex === labelIndex) || null;
}
function roomRotation(level, venue) {
  const fromPreview = previewRotationFor((t) => t.kind === 'room' && t.level === level && t.venue === venue);
  if (fromPreview !== undefined) return fromPreview;
  return patch.rotations.find((op) => op.kind === 'room' && op.level === level && op.venue === venue) || null;
}
function pathEditFor(level, group, subpath, index) {
  if (preview && preview.kind === 'pathEdit' && preview.level === level &&
      preview.group === group && preview.subpath === subpath && preview.index === index) {
    return { d: preview.d };
  }
  return patch.pathEdits.find((op) => opMatchesPath(op, level, group, subpath, index)) || null;
}
function boothForSourcePath(group, subpath) {
  return boothBySourcePath.get(`${group}:${subpath}`) || null;
}
// Apply a list of rotation ops ({center, degrees}, nulls skipped) in order.
function applyRotations(point, ops) {
  let p = point.slice();
  for (const op of ops) if (op) p = rotatePoint(p, op.center, op.degrees);
  return p;
}
function inverseRotations(point, ops) {
  let p = point.slice();
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i]) p = rotatePoint(p, ops[i].center, -ops[i].degrees);
  }
  return p;
}
function rotateVector(dx, dy, ops) {
  let v = [dx, dy];
  for (const op of ops) if (op) v = rotatePoint(v, [0, 0], op.degrees);
  return v;
}
function inverseRotateVector(dx, dy, ops) {
  let v = [dx, dy];
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i]) v = rotatePoint(v, [0, 0], -ops[i].degrees);
  }
  return v;
}
function rotationTransformAttr(ops) {
  // SVG transform lists apply right-to-left to points, so list the last
  // rotation first: rotate(layer) rotate(element) == element then layer.
  const parts = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i]) parts.push(`rotate(${round(ops[i].degrees)} ${round(ops[i].center[0])} ${round(ops[i].center[1])})`);
  }
  return parts.length ? parts.join(' ') : null;
}
function normalizeDegrees(degrees) {
  return ((degrees + 540) % 360) - 180;
}

function labelEdit(level, index) {
  return patch.labelEdits.find((e) => e.level === level && e.index === index && e.kind !== 'room');
}
function roomLabelEdit(level, venue) {
  return patch.labelEdits.find((e) => e.level === level && e.kind === 'room' && e.venue === venue);
}
function currentLabel(level, index, original) {
  const edit = labelEdit(level, index);
  let dx = edit ? edit.dx || 0 : 0, dy = edit ? edit.dy || 0 : 0;
  if (preview && preview.kind === 'label' && preview.level === level && preview.index === index) {
    dx += preview.dx; dy += preview.dy;
  }
  return {
    text: edit && edit.to != null ? edit.to : original.t,
    x: original.x + dx, y: original.y + dy,
    x1: original.x1 + dx, y1: original.y1 + dy,
    dx, dy, edit
  };
}
// Booth polygon points before any rotation (derived -> vertexMoves).
// Stored vertexMove points are in this pre-rotation space.
function boothBasePoints(booth) {
  let points = booth.points.map((p) => p.slice());
  const moves = patch.vertexMoves.filter((m) => m.kind === 'booth' && m.booth === booth.booth && m.labelIndex === booth.labelIndex);
  for (const move of moves) {
    if (Array.isArray(move.points) && move.points.length) points = move.points.map((p) => p.slice());
    if (points[move.vertex]) points[move.vertex] = move.to.slice();
  }
  if (preview && preview.kind === 'boothVertex' && preview.booth === booth.booth && preview.labelIndex === booth.labelIndex) {
    points[preview.vertex] = preview.point.slice();
  }
  return points;
}
// Booth polygon points as rendered: base -> element rotation -> booths layer.
function boothPoints(booth) {
  const ops = [boothRotation(booth.booth, booth.labelIndex), layerRotation('exhibit', 'booths')];
  return boothBasePoints(booth).map((p) => applyRotations(p, ops));
}
function applyRoomCorner(cells, cellIndex, corner, point) {
  const c = cells[cellIndex];
  if (!c) return;
  if (corner === 0) { c[0] = point[0]; c[1] = point[1]; }
  if (corner === 1) { c[2] = point[0]; c[1] = point[1]; }
  if (corner === 2) { c[2] = point[0]; c[3] = point[1]; }
  if (corner === 3) { c[0] = point[0]; c[3] = point[1]; }
}
function roomCorner(cell, corner) {
  return [[cell[0], cell[1]], [cell[2], cell[1]], [cell[2], cell[3]], [cell[0], cell[3]]][corner];
}
function roomBasePolygon(room, cellIndex) {
  if (Array.isArray(room.cellPolygons) && room.cellPolygons[cellIndex]) {
    return room.cellPolygons[cellIndex].map((p) => p.slice());
  }
  return polygonFromRect(room.cells[cellIndex]);
}
function cellRefKey(ref) {
  return ref.type === 'added' ? `added:${ref.addedId}` : `original:${ref.cell}`;
}
// Effective room cells before room/layer rotation, in render order.
// Each entry: {ref, polygon (base space), moved, added} where ref is
// {type:'original', cell} or {type:'added', addedId}.
// Order: base polygons -> room vertexMoves -> cellEdits (remove/move/add).
function roomCellEntries(level, room) {
  const entries = room.cells.map((cell, i) => ({
    ref: { type: 'original', cell: i },
    polygon: roomBasePolygon(room, i),
    moved: false,
    added: false
  }));
  const hasCellPolygons = Array.isArray(room.cellPolygons);
  patch.vertexMoves
    .filter((m) => m.kind === 'room' && m.level === level && m.venue === room.venue)
    .forEach((m) => {
      const entry = entries[m.cell];
      if (!entry) return;
      if (hasCellPolygons) {
        if (entry.polygon[m.corner]) entry.polygon[m.corner] = m.to.slice();
      } else {
        const rect = room.cells[m.cell].slice();
        // Rebuild from the rect so corner moves keep rect semantics even
        // when several corners of the same cell were moved.
        patch.vertexMoves
          .filter((x) => x.kind === 'room' && x.level === level && x.venue === room.venue && x.cell === m.cell)
          .forEach((x) => applyRoomCorner([rect], 0, x.corner, x.to));
        entry.polygon = polygonFromRect(rect);
      }
    });
  for (const op of patch.cellEdits) {
    if (op.level !== level || op.venue !== room.venue) continue;
    if (op.action === 'add') {
      entries.push({
        ref: { type: 'added', addedId: op.id },
        polygon: op.polygon.map((p) => p.slice()),
        moved: false,
        added: true
      });
    } else if (op.addedId != null) {
      const entry = entries.find((e) => e.ref.type === 'added' && e.ref.addedId === op.addedId);
      if (!entry) continue;
      if (op.action === 'remove') entries.splice(entries.indexOf(entry), 1);
      else if (op.action === 'move' && op.polygon) {
        entry.polygon = op.polygon.map((p) => p.slice());
        entry.moved = true;
      }
    } else if (op.cell != null) {
      const entry = entries.find((e) => e.ref.type === 'original' && e.ref.cell === op.cell);
      if (!entry) continue;
      if (op.action === 'remove') entries.splice(entries.indexOf(entry), 1);
      else if (op.action === 'move' && op.polygon) {
        entry.polygon = op.polygon.map((p) => p.slice());
        entry.moved = true;
      }
    }
  }
  if (preview && preview.kind === 'cell' && preview.level === level && preview.venue === room.venue) {
    const entry = entries.find((e) => cellRefKey(e.ref) === cellRefKey(preview.ref));
    if (entry) entry.polygon = preview.polygon.map((p) => p.slice());
  }
  return entries;
}
// Cell polygon as rendered: base -> room element rotation -> rooms layer.
function roomCellDisplayPolygon(level, room, entry) {
  const ops = [roomRotation(level, room.venue), layerRotation(level, 'rooms')];
  return entry.polygon.map((p) => applyRotations(p, ops));
}
function largestCellEntry(entries) {
  if (!entries.length) return null;
  return entries.slice().sort((a, b) =>
    Math.abs(polygonArea(b.polygon)) - Math.abs(polygonArea(a.polygon)))[0];
}
// Room label anchor (pre labels-layer rotation): largest effective cell
// polygon bbox centre + base labelOffset + labelEdit dx/dy (+ drag preview).
function roomLabelAnchor(level, room) {
  const entries = roomCellEntries(level, room);
  let centre;
  if (entries.length) {
    centre = bboxCenter(bboxOfPoints(largestCellEntry(entries).polygon));
  } else if (room.cells.length) {
    const polys = room.cells.map((c, i) => roomBasePolygon(room, i));
    centre = bboxCenter(bboxOfPoints(polys.slice().sort((a, b) =>
      Math.abs(polygonArea(b)) - Math.abs(polygonArea(a)))[0]));
  } else {
    centre = [0, 0];
  }
  const edit = roomLabelEdit(level, room.venue);
  let dx = (room.labelOffset ? room.labelOffset[0] : 0) + (edit ? edit.dx || 0 : 0);
  let dy = (room.labelOffset ? room.labelOffset[1] : 0) + (edit ? edit.dy || 0 : 0);
  if (preview && preview.kind === 'roomLabel' && preview.level === level && preview.venue === room.venue) {
    dx += preview.dx; dy += preview.dy;
  }
  return { centre: [centre[0] + dx, centre[1] + dy], dx, dy, edit };
}

/* ---- Effective path geometry ----
 * Order: base d -> booth sourcePath vertex moves -> pathEdit replacement
 * (wins over sourcePath moves) -> path element rotation -> booth element /
 * booths-layer rotation (booth outlines only) -> paths layer rotation. */
function exhibitSubpathSourceD(p) {
  let d = p.d;
  patch.vertexMoves
    .filter((m) => m.kind === 'booth' && m.sourcePath && m.sourcePath.group === p.group && m.sourcePath.subpath === p.subpath && m.sourcePath.coordinateIndex != null)
    .forEach((m) => { d = replaceCoordinatePair(d, m.sourcePath.coordinateIndex, m.to); });
  if (preview && preview.kind === 'boothVertex' && preview.sourcePath &&
      preview.sourcePath.group === p.group && preview.sourcePath.subpath === p.subpath &&
      preview.sourcePath.coordinateIndex != null) {
    d = replaceCoordinatePair(d, preview.sourcePath.coordinateIndex, preview.point);
  }
  return d;
}
// d after sourcePath moves and any pathEdit, before all rotations.
function pathBaseD(level, group, subpath, index) {
  const edit = pathEditFor(level, group, subpath, index);
  if (edit) return edit.d;
  if (level === 'exhibit') {
    const p = exhibitSubpaths.find((x) => x.group === group && x.subpath === subpath);
    return p ? exhibitSubpathSourceD(p) : '';
  }
  const rec = base.levels.levels[level].paths[index];
  return rec ? rec.d : '';
}
function pathOriginalD(level, group, subpath, index) {
  if (level === 'exhibit') {
    const p = exhibitSubpaths.find((x) => x.group === group && x.subpath === subpath);
    return p ? p.d : '';
  }
  const rec = base.levels.levels[level].paths[index];
  return rec ? rec.d : '';
}
// Rotations that apply to a path after its own element rotation:
// booth element + booths layer for booth outlines (exhibit only).
function pathBoothRotations(level, group, subpath) {
  if (level !== 'exhibit') return [];
  const booth = boothForSourcePath(group, subpath);
  if (!booth) return [];
  return [boothRotation(booth.booth, booth.labelIndex), layerRotation('exhibit', 'booths')];
}
// The d vertex/translate editing works on: base + path element rotation
// baked in, before booth/paths-layer rotations. Committing it as a
// pathEdit therefore removes the path element rotation op.
function pathEditingD(level, group, subpath, index) {
  if (preview && preview.kind === 'pathEdit' && preview.level === level &&
      preview.group === group && preview.subpath === subpath && preview.index === index) {
    return preview.d;
  }
  const d = pathBaseD(level, group, subpath, index);
  const rot = pathRotation(level, group, subpath, index);
  return rot ? transformPathD(d, (p) => rotatePoint(p, rot.center, rot.degrees)) : d;
}
// Fully rendered d (all rotations applied to the points).
function pathDisplayD(level, group, subpath, index) {
  let d = pathEditingD(level, group, subpath, index);
  const ops = [...pathBoothRotations(level, group, subpath), layerRotation(level, 'paths')];
  for (const op of ops) {
    if (op) d = transformPathD(d, (p) => rotatePoint(p, op.center, op.degrees));
  }
  return d;
}
// Exhibit subpaths that cannot join their style group's shared d because a
// pathEdit, path rotation, or booth rotation applies to them individually.
function specialExhibitKeys() {
  const keys = new Set();
  const addPathOp = (op) => {
    const target = resolved.opTargets.size ? resolved.opTargets.get(opCanonical(op)) : null;
    if (target && target.startsWith('path:exhibit:')) keys.add(target.slice('path:exhibit:'.length));
    else if (op.level === 'exhibit') keys.add(`${op.group}:${op.subpath}`);
  };
  patch.pathEdits.forEach(addPathOp);
  patch.rotations.filter((op) => op.kind === 'path').forEach(addPathOp);
  if (preview && preview.kind === 'pathEdit' && preview.level === 'exhibit') {
    keys.add(`${preview.group}:${preview.subpath}`);
  }
  if (preview && preview.kind === 'rotation' && preview.target.kind === 'path' && preview.target.level === 'exhibit') {
    keys.add(`${preview.target.group}:${preview.target.subpath}`);
  }
  const boothLayer = layerRotation('exhibit', 'booths');
  booths.forEach((booth) => {
    if (!booth.sourcePath) return;
    if (boothLayer || boothRotation(booth.booth, booth.labelIndex)) {
      keys.add(`${booth.sourcePath.group}:${booth.sourcePath.subpath}`);
    }
  });
  return keys;
}

function pageSize() {
  if (currentLevel === 'exhibit') return [base.vector.page.w, base.vector.page.h];
  const lv = base.levels.levels[currentLevel];
  return [lv.w, lv.h];
}
function el(name, attrs, parent) {
  const node = document.createElementNS(SVGNS, name);
  Object.entries(attrs || {}).forEach(([k, v]) => { if (v != null) node.setAttribute(k, v); });
  if (parent) parent.appendChild(node);
  return node;
}
function worldTransform() {
  const [w, h] = pageSize();
  return `translate(${view.tx} ${view.ty}) rotate(${view.rotation} ${w / 2} ${h / 2}) scale(${view.scale})`;
}
function render() {
  if (!base) return;
  const [w, h] = pageSize();
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.innerHTML = '';
  const world = el('g', { transform: worldTransform(), id: 'world' }, svg);
  el('rect', { x: 0, y: 0, width: w, height: h, fill: '#ffffff' }, world);
  if (currentLevel === 'exhibit') renderExhibit(world);
  else renderLevel(world, currentLevel);
  renderSelection(world);
  updateInspector();
  updateDiff();
  $('undoBtn').disabled = !undoStack.length;
  $('redoBtn').disabled = !redoStack.length;
}
function exhibitGroupAttrs(g, i) {
  const attrs = { 'data-kind': 'path-group', 'data-group': i };
  if (g.type === 'f') { attrs.fill = g.fill || '#221f1f'; attrs.stroke = 'none'; }
  else if (g.type === 'fs') {
    attrs.fill = g.fill || 'none'; attrs.stroke = g.stroke || '#221f1f';
    attrs['stroke-width'] = 1; attrs['vector-effect'] = 'non-scaling-stroke';
  } else {
    attrs.fill = 'none'; attrs.stroke = g.stroke || '#221f1f';
    attrs['stroke-width'] = g.w >= 0.25 ? 1.3 : 1; attrs['vector-effect'] = 'non-scaling-stroke';
  }
  return attrs;
}
function renderExhibit(world) {
  if ($('layerPaths').checked) {
    const pathsLayer = layerRotation('exhibit', 'paths');
    const special = specialExhibitKeys();
    const order = { f: 0, fs: 1, s: 2 };
    base.vector.groups.map((g, i) => ({ g, i }))
      .sort((a, b) => (order[a.g.type] || 0) - (order[b.g.type] || 0))
      .forEach(({ g, i }) => {
        const subpaths = exhibitSubpaths.filter((p) =>
          p.group === i && !resolved.paths.has(`exhibit:${p.group}:${p.subpath}`));
        const shared = subpaths.filter((p) => !special.has(`${p.group}:${p.subpath}`));
        if (shared.length) {
          const attrs = exhibitGroupAttrs(g, i);
          attrs.d = shared.map((p) => exhibitSubpathSourceD(p)).join(' ');
          if (pathsLayer) attrs.transform = rotationTransformAttr([pathsLayer]);
          el('path', attrs, world);
        }
        // Edited/rotated subpaths render individually, in group order.
        subpaths.filter((p) => special.has(`${p.group}:${p.subpath}`)).forEach((p) => {
          const attrs = exhibitGroupAttrs(g, i);
          attrs.d = pathBaseD('exhibit', p.group, p.subpath, undefined);
          const ops = [
            pathRotation('exhibit', p.group, p.subpath, undefined),
            ...pathBoothRotations('exhibit', p.group, p.subpath),
            pathsLayer
          ];
          const transform = rotationTransformAttr(ops);
          if (transform) attrs.transform = transform;
          el('path', attrs, world);
        });
      });
  }
  if ($('layerBooths').checked) {
    const problemBooths = new Set(checkIssues.map((x) => `${x.booth}:${x.labelIndex}`));
    booths.forEach((booth) => {
      if (resolved.booths.has(`${booth.booth}:${booth.labelIndex}`)) return;
      const points = boothPoints(booth);
      const selected = selection && selection.kind === 'booth' && selection.booth === booth.booth && selection.labelIndex === booth.labelIndex;
      el('polygon', {
        points: points.map((p) => p.join(',')).join(' '),
        class: 'booth-polygon' + (selected ? ' selected' : '') + (problemBooths.has(`${booth.booth}:${booth.labelIndex}`) ? ' problem' : ''),
        'data-kind': 'booth', 'data-booth': booth.booth, 'data-label-index': booth.labelIndex
      }, world);
    });
  }
  if ($('layerLabels').checked) renderTextLabels(world, 'exhibit', base.vector.texts);
}
function renderTextLabels(world, level, labels) {
  const problemLabels = new Set(checkIssues.map((x) => x.labelIndex));
  const labelsLayer = layerRotation(level, 'labels');
  labels.forEach((original, index) => {
    if (resolved.labels.has(`${level}:${index}`)) return;
    const cur = currentLabel(level, index, original);
    const selected = selection && selection.kind === 'label' && selection.level === level && selection.index === index;
    // Element rotation turns the text around the op centre (coords
    // unchanged); the labels layer then rotates the anchor around the
    // layer centre and the total text rotation is element + layer.
    const elemRot = labelRotation(level, index);
    let anchor = [cur.x, cur.y + original.size * 0.95];
    let centre = [(cur.x + cur.x1) / 2, (cur.y + cur.y1) / 2];
    if (labelsLayer) {
      anchor = rotatePoint(anchor, labelsLayer.center, labelsLayer.degrees);
      centre = rotatePoint(centre, labelsLayer.center, labelsLayer.degrees);
    }
    const attrs = {
      x: round(anchor[0]), y: round(anchor[1]), 'font-size': original.size,
      class: 'map-label' + (selected ? ' selected' : '') + (level === 'exhibit' && problemLabels.has(index) ? ' problem' : ''),
      'data-kind': 'label', 'data-level': level, 'data-index': index
    };
    const total = (elemRot ? elemRot.degrees : 0) + (labelsLayer ? labelsLayer.degrees : 0);
    if (total) {
      const pivot = labelsLayer ? centre : (elemRot.center || centre);
      attrs.transform = `rotate(${round(total)} ${round(pivot[0])} ${round(pivot[1])})`;
    }
    if (BOOTH_RE.test(String(cur.text).trim())) {
      attrs.textLength = Math.max(0.1, cur.x1 - cur.x).toFixed(2);
      attrs.lengthAdjust = 'spacingAndGlyphs';
    }
    const node = el('text', attrs, world);
    node.textContent = cur.text;
  });
}
function renderLevel(world, level) {
  const lv = base.levels.levels[level];
  if ($('layerPaths').checked) {
    const pathsLayer = layerRotation(level, 'paths');
    lv.paths.forEach((rec, index) => {
      if (resolved.paths.has(`${level}:${index}`)) return;
      const fill = rec.fill ? (NEUTRAL_FILLS[rec.fill] || rec.fill) : null;
      const attrs = {
        d: pathBaseD(level, undefined, undefined, index),
        'data-kind': 'level-path', 'data-level': level, 'data-index': index
      };
      const transform = rotationTransformAttr([
        pathRotation(level, undefined, undefined, index), pathsLayer
      ]);
      if (transform) attrs.transform = transform;
      if (fill && rec.stroke) {
        attrs.fill = fill; attrs.stroke = WALL_STROKE; attrs['stroke-width'] = 1; attrs['vector-effect'] = 'non-scaling-stroke';
      } else if (fill) { attrs.fill = fill; attrs.stroke = 'none'; }
      else {
        attrs.fill = 'none'; attrs.stroke = WALL_STROKE;
        attrs['stroke-width'] = rec.w >= 0.25 ? 1.3 : 1; attrs['vector-effect'] = 'non-scaling-stroke';
      }
      el('path', attrs, world);
    });
  }
  const rooms = base.rooms.levels[level].rooms;
  if ($('layerRooms').checked) {
    rooms.forEach((room) => {
      if (resolved.rooms.has(`${level}:${room.venue}`)) return;
      const selected = selection && selection.kind === 'room' && selection.level === level && selection.venue === room.venue;
      roomCellEntries(level, room).forEach((entry) => {
        const display = roomCellDisplayPolygon(level, room, entry);
        const cellSelected = selected && selection.cellRef &&
          cellRefKey(selection.cellRef) === cellRefKey(entry.ref);
        el('polygon', {
          points: display.map((p) => `${round(p[0])},${round(p[1])}`).join(' '),
          class: 'room-zone' + (selected ? ' selected' : '') + (cellSelected ? ' cell-selected' : ''),
          'data-kind': 'room', 'data-level': level, 'data-venue': room.venue,
          'data-cell-ref': cellRefKey(entry.ref)
        }, world);
      });
    });
  }
  if ($('layerLabels').checked) {
    renderTextLabels(world, level, lv.texts || []);
    const labelsLayer = layerRotation(level, 'labels');
    rooms.forEach((room) => {
      if (resolved.rooms.has(`${level}:${room.venue}`)) return;
      const anchor = roomLabelAnchor(level, room);
      const elemRot = roomLabelRotation(level, room.venue);
      let centre = anchor.centre;
      let textPoint = [centre[0], centre[1] + 3];
      if (labelsLayer) {
        centre = rotatePoint(centre, labelsLayer.center, labelsLayer.degrees);
        textPoint = rotatePoint(textPoint, labelsLayer.center, labelsLayer.degrees);
      }
      const selected = selection && selection.kind === 'roomLabel' && selection.level === level && selection.venue === room.venue;
      const attrs = {
        x: round(textPoint[0]), y: round(textPoint[1]),
        'font-size': 9, 'text-anchor': 'middle',
        class: 'map-label' + (selected ? ' selected' : ''),
        'data-kind': 'room-label', 'data-level': level, 'data-venue': room.venue
      };
      const total = (elemRot ? elemRot.degrees : 0) + (labelsLayer ? labelsLayer.degrees : 0);
      if (total) {
        const pivot = labelsLayer ? centre : (elemRot.center || centre);
        attrs.transform = `rotate(${round(total)} ${round(pivot[0])} ${round(pivot[1])})`;
      }
      const node = el('text', attrs, world);
      node.textContent = anchor.edit && anchor.edit.to != null ? anchor.edit.to : room.label;
    });
  }
}
// Display-space bbox + pre-layer rotation centre for the current selection,
// used for the rotate handle and rotation commits.
function selectionGeometry() {
  if (!selection) return null;
  const sel = selection;
  if (sel.kind === 'path') {
    const displayD = pathDisplayD(sel.level, sel.group, sel.subpath, sel.index);
    const baseD = pathBaseD(sel.level, sel.group, sel.subpath, sel.index);
    return {
      bbox: bboxOf(displayD),
      centre: bboxCenter(bboxOf(baseD)),
      pivotOps: [...pathBoothRotations(sel.level, sel.group, sel.subpath), layerRotation(sel.level, 'paths')]
    };
  }
  if (sel.kind === 'label') {
    const original = sel.level === 'exhibit' ? base.vector.texts[sel.index] : base.levels.levels[sel.level].texts[sel.index];
    const cur = currentLabel(sel.level, sel.index, original);
    const centre = [(cur.x + cur.x1) / 2, (cur.y + cur.y1) / 2];
    const layer = layerRotation(sel.level, 'labels');
    const displayCentre = layer ? rotatePoint(centre, layer.center, layer.degrees) : centre;
    const w = Math.max(cur.x1 - cur.x, 4), h = Math.max(cur.y1 - cur.y, 4);
    return {
      bbox: [displayCentre[0] - w / 2, displayCentre[1] - h / 2, displayCentre[0] + w / 2, displayCentre[1] + h / 2],
      centre,
      pivotOps: [layer]
    };
  }
  if (sel.kind === 'roomLabel') {
    const room = base.rooms.levels[sel.level].rooms.find((r) => r.venue === sel.venue);
    const centre = roomLabelAnchor(sel.level, room).centre;
    const layer = layerRotation(sel.level, 'labels');
    const displayCentre = layer ? rotatePoint(centre, layer.center, layer.degrees) : centre;
    return {
      bbox: [displayCentre[0] - 12, displayCentre[1] - 6, displayCentre[0] + 12, displayCentre[1] + 6],
      centre,
      pivotOps: [layer]
    };
  }
  if (sel.kind === 'booth') {
    const booth = booths.find((b) => b.booth === sel.booth && b.labelIndex === sel.labelIndex);
    if (!booth) return null;
    return {
      bbox: bboxOfPoints(boothPoints(booth)),
      centre: bboxCenter(bboxOfPoints(boothBasePoints(booth))),
      pivotOps: [layerRotation('exhibit', 'booths')]
    };
  }
  if (sel.kind === 'room') {
    const room = base.rooms.levels[sel.level].rooms.find((r) => r.venue === sel.venue);
    if (!room) return null;
    const entries = roomCellEntries(sel.level, room);
    const basePoints = entries.flatMap((e) => e.polygon);
    const displayPoints = entries.flatMap((e) => roomCellDisplayPolygon(sel.level, room, e));
    const fallback = bboxCenter([0, 0, ...pageSize()]);
    return {
      bbox: displayPoints.length ? bboxOfPoints(displayPoints) : [fallback[0] - 10, fallback[1] - 10, fallback[0] + 10, fallback[1] + 10],
      centre: basePoints.length ? bboxCenter(bboxOfPoints(basePoints)) : fallback,
      pivotOps: [layerRotation(sel.level, 'rooms')]
    };
  }
  return null;
}
function elementRotationForSelection() {
  if (!selection) return null;
  const sel = selection;
  if (sel.kind === 'path') return pathRotation(sel.level, sel.group, sel.subpath, sel.index);
  if (sel.kind === 'label') return labelRotation(sel.level, sel.index);
  if (sel.kind === 'roomLabel') return roomLabelRotation(sel.level, sel.venue);
  if (sel.kind === 'booth') return boothRotation(sel.booth, sel.labelIndex);
  if (sel.kind === 'room') return roomRotation(sel.level, sel.venue);
  return null;
}
function renderSelection(world) {
  if (preview && preview.kind === 'drawCell') {
    const [a, b] = preview.points;
    el('rect', {
      x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]),
      width: Math.abs(b[0] - a[0]), height: Math.abs(b[1] - a[1]),
      class: 'draw-cell-preview'
    }, world);
  }
  if (!selection) return;
  if (selection.kind === 'path') {
    const displayD = pathDisplayD(selection.level, selection.group, selection.subpath, selection.index);
    if (displayD) el('path', { d: displayD, class: 'selected-path' }, world);
    // Vertex handles in display space; editing happens in editing space
    // (element rotation baked in, booth/paths-layer rotations removed).
    const editingD = pathEditingD(selection.level, selection.group, selection.subpath, selection.index);
    let segments = [];
    try { segments = parsePathSegments(editingD); } catch (err) { segments = []; }
    const ops = [...pathBoothRotations(selection.level, selection.group, selection.subpath),
                 layerRotation(selection.level, 'paths')];
    pathVertices(segments).forEach((vertex) => {
      const point = applyRotations(vertex.point, ops);
      const isSelected = selectedVertex && selectedVertex.seg === vertex.seg && selectedVertex.pt === vertex.pt;
      el('circle', {
        cx: round(point[0]), cy: round(point[1]),
        r: (vertex.role === 'control' ? 3 : 4) / view.scale,
        class: 'vertex-handle' + (vertex.role === 'control' ? ' control' : '') + (isSelected ? ' vertex-selected' : ''),
        'data-kind': 'path-vertex', 'data-seg': vertex.seg, 'data-pt': vertex.pt, 'data-role': vertex.role
      }, world);
    });
  }
  if (selection.kind === 'booth') {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    if (booth) boothPoints(booth).forEach((point, vertex) => {
      el('circle', {
        cx: round(point[0]), cy: round(point[1]), r: 4 / view.scale, class: 'vertex-handle',
        'data-kind': 'booth-vertex', 'data-vertex': vertex
      }, world);
    });
  }
  if (selection.kind === 'room') {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    if (room) roomCellEntries(selection.level, room).forEach((entry) => {
      const display = roomCellDisplayPolygon(selection.level, room, entry);
      const cellSelected = selection.cellRef && cellRefKey(selection.cellRef) === cellRefKey(entry.ref);
      display.forEach((point, corner) => {
        el('circle', {
          cx: round(point[0]), cy: round(point[1]), r: 4 / view.scale,
          class: 'vertex-handle' + (cellSelected ? ' cell-selected' : ''),
          'data-kind': 'room-vertex', 'data-cell-ref': cellRefKey(entry.ref), 'data-corner': corner
        }, world);
      });
    });
  }
  // Rotate handle above the selection bbox, with a connector line.
  const geometry = selectionGeometry();
  if (geometry) {
    const [x1, y1, x2] = geometry.bbox;
    const cx = (x1 + x2) / 2;
    const handleY = y1 - 24 / view.scale;
    el('line', {
      x1: round(cx), y1: round(y1), x2: round(cx), y2: round(handleY),
      class: 'rotate-connector'
    }, world);
    el('circle', {
      cx: round(cx), cy: round(handleY), r: 6 / view.scale, class: 'rotate-handle',
      'data-kind': 'rotate-handle'
    }, world);
  }
}
function selectionText() {
  if (!selection) return 'Click a path, label, booth polygon, or room zone.';
  const rot = elementRotationForSelection();
  const rotText = rot ? `\nRotation: ${round(rot.degrees)}°` : '';
  if (selection.kind === 'path') {
    const displayD = pathDisplayD(selection.level, selection.group, selection.subpath, selection.index);
    const bbox = bboxOf(displayD).map(round).join(', ');
    const edited = patch.pathEdits.some((op) =>
      opMatchesPath(op, selection.level, selection.group, selection.subpath, selection.index));
    const head = selection.level === 'exhibit'
      ? `Exhibit Hall path\ngroup ${selection.group}, subpath ${selection.subpath}\nbbox ${bbox}`
      : `${selection.level} path #${selection.index}\nbbox ${bbox}`;
    return head + (edited ? '\nVertices edited (pathEdit)' : '') + rotText +
      '\nDrag a vertex handle, or drag the path body to translate.';
  }
  if (selection.kind === 'label') {
    const original = selection.level === 'exhibit' ? base.vector.texts[selection.index] : base.levels.levels[selection.level].texts[selection.index];
    const cur = currentLabel(selection.level, selection.index, original);
    return `${selection.level} label #${selection.index}\n“${cur.text}”\nDrag to move; edit text below.` + rotText;
  }
  if (selection.kind === 'roomLabel') {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    const edit = roomLabelEdit(selection.level, selection.venue);
    return `${room.venue} label\n“${edit && edit.to != null ? edit.to : room.label}”\nDrag to move; edit text below.` + rotText;
  }
  if (selection.kind === 'booth') {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    const names = base.exhibitors.booths[selection.booth] || [];
    return `Booth ${selection.booth}\n${names.length ? names.join('\n') : 'No GoExpo exhibitor name'}\nPolygon: ${booth ? booth.derivedFrom : 'unknown'}\nDrag round handles to move vertices.` + rotText;
  }
  if (selection.kind === 'room') {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    const entries = roomCellEntries(selection.level, room);
    let cellText = 'Click a cell to select it.';
    if (selection.cellRef) {
      cellText = selection.cellRef.type === 'added'
        ? `Selected cell: added cell (${selection.cellRef.addedId})`
        : `Selected cell: cell ${selection.cellRef.cell}`;
    }
    return `${room.venue}\n${room.events} events · ${entries.length} zone cell(s)\n${cellText}\nDrag a cell body to move it; drag corner handles to resize.` + rotText;
  }
  return '';
}
function updateInspector() {
  $('selectionBox').textContent = selectionText();
  const input = $('labelTextInput');
  let value = '', enabled = false;
  if (selection && selection.kind === 'label') {
    const original = selection.level === 'exhibit' ? base.vector.texts[selection.index] : base.levels.levels[selection.level].texts[selection.index];
    value = currentLabel(selection.level, selection.index, original).text;
    enabled = true;
  } else if (selection && selection.kind === 'roomLabel') {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    const edit = roomLabelEdit(selection.level, selection.venue);
    value = edit && edit.to != null ? edit.to : room.label;
    enabled = true;
  }
  if (document.activeElement !== input) input.value = value;
  input.disabled = !enabled;
  $('applyLabelBtn').disabled = !enabled;
  $('deleteBtn').disabled = !selection;

  // Rotation controls for every selection type.
  $('rotationControls').hidden = !selection;
  if (selection) {
    const rot = elementRotationForSelection();
    const angleInput = $('rotateAngleInput');
    if (document.activeElement !== angleInput) angleInput.value = rot ? round(rot.degrees) : 0;
    $('clearRotateBtn').disabled = !rot;
  }

  // Path vertex controls.
  $('pathControls').hidden = !(selection && selection.kind === 'path');
  if (selection && selection.kind === 'path') {
    const editingD = pathEditingD(selection.level, selection.group, selection.subpath, selection.index);
    let vertex = null;
    try {
      vertex = pathVertices(parsePathSegments(editingD))
        .find((v) => selectedVertex && v.seg === selectedVertex.seg && v.pt === selectedVertex.pt) || null;
    } catch (err) { vertex = null; }
    const deleteBtn = $('deleteVertexBtn');
    if (!vertex) {
      $('vertexInfo').textContent = 'Click a vertex handle to select it; drag to move it. Blue handles are curve control points. Drag the path body to translate the whole path.';
      deleteBtn.disabled = true;
    } else if (vertex.role === 'control') {
      $('vertexInfo').textContent = `Selected vertex: curve control point at (${round(vertex.point[0])}, ${round(vertex.point[1])}). Control points can be dragged but not deleted — delete the curve end point to remove the whole curve segment.`;
      deleteBtn.disabled = true;
    } else {
      $('vertexInfo').textContent = `Selected vertex: ${vertex.role} point at (${round(vertex.point[0])}, ${round(vertex.point[1])}). Drag to move it.`;
      deleteBtn.disabled = false;
    }
  }

  // Room cell controls.
  $('roomControls').hidden = !(selection && selection.kind === 'room');
  if (selection && selection.kind === 'room') {
    $('cellInfo').textContent = selection.cellRef
      ? (selection.cellRef.type === 'added'
        ? `Selected cell: added cell (${selection.cellRef.addedId}). Drag its body to move it, corner handles to resize.`
        : `Selected cell: cell ${selection.cellRef.cell}. Drag its body to move it, corner handles to resize.`)
      : 'Click a cell to select it; drag its body to move it, drag corner handles to resize.';
    $('removeCellBtn').disabled = !selection.cellRef;
    $('addCellBtn').textContent = drawCellMode ? 'Cancel add cell' : 'Add cell…';
    $('addCellHint').hidden = !drawCellMode;
  }
  updateLayerRotationUI();
}
function updateLayerRotationUI() {
  const select = $('layerRotateSelect');
  if (!select) return;
  for (const option of select.options) {
    option.disabled = !layerValid(currentLevel, option.value);
  }
  if (!layerValid(currentLevel, select.value)) select.value = 'paths';
  const op = storedLayerRotation(currentLevel, select.value);
  const angleInput = $('layerRotateAngle');
  if (document.activeElement !== angleInput) angleInput.value = op ? round(op.degrees) : 0;
  $('clearLayerRotateBtn').disabled = !op;
  $('layerRotateCurrent').textContent = op
    ? `Current: ${currentLevel} ${select.value} layer rotated ${round(op.degrees)}° around the page centre (saved in the patch).`
    : `No saved rotation for the ${currentLevel} ${select.value} layer.`;
}
function diffEntries() {
  const loaded = allOps(loadedPatch);
  const current = allOps(patch);
  const loadedCounts = new Map();
  loaded.forEach(({ type, op }) => {
    const key = type + canonical(op);
    loadedCounts.set(key, (loadedCounts.get(key) || 0) + 1);
  });
  const entries = [];
  current.forEach(({ type, op }) => {
    const key = type + canonical(op);
    if (loadedCounts.get(key)) {
      loadedCounts.set(key, loadedCounts.get(key) - 1);
      entries.push({ text: describeOp(type, op), pending: false });
    } else entries.push({ text: describeOp(type, op), pending: true });
  });
  const currentCounts = new Map();
  current.forEach(({ type, op }) => {
    const key = type + canonical(op);
    currentCounts.set(key, (currentCounts.get(key) || 0) + 1);
  });
  loaded.forEach(({ type, op }) => {
    const key = type + canonical(op);
    if (currentCounts.get(key)) currentCounts.set(key, currentCounts.get(key) - 1);
    else entries.push({ text: `Remove saved change: ${describeOp(type, op)}`, pending: true });
  });
  return entries;
}
function updateDiff() {
  const entries = diffEntries();
  const pending = entries.filter((e) => e.pending).length;
  $('diffSummary').textContent = pending
    ? `${pending} pending change${pending === 1 ? '' : 's'} not yet saved to GitHub.`
    : 'No pending changes.';
  $('diffList').innerHTML = entries.map((e) =>
    `<li class="${e.pending ? '' : 'saved'}">${esc(e.text)}${e.pending ? '' : ' (already saved)'}</li>`).join('');
}
function snapshot() {
  return {
    patch: clone(patch),
    resolved: {
      paths: Array.from(resolved.paths), labels: Array.from(resolved.labels),
      booths: Array.from(resolved.booths), rooms: Array.from(resolved.rooms),
      opTargets: Array.from(resolved.opTargets.entries())
    },
    selection: clone(selection),
    selectedVertex: clone(selectedVertex)
  };
}
function restore(snap) {
  patch = clone(snap.patch);
  resolved = {
    paths: new Set(snap.resolved.paths), labels: new Set(snap.resolved.labels),
    booths: new Set(snap.resolved.booths), rooms: new Set(snap.resolved.rooms),
    opTargets: new Map(snap.resolved.opTargets || [])
  };
  selection = clone(snap.selection);
  selectedVertex = clone(snap.selectedVertex || null);
  preview = null;
  drawCellMode = false;
  computeChecks();
  render();
}
function mutate(fn) {
  undoStack.push(snapshot());
  if (undoStack.length > 100) undoStack.shift();
  redoStack = [];
  fn();
  computeChecks();
  render();
}
async function select(next) {
  const samePath = selection && next && selection.kind === 'path' && next.kind === 'path' &&
    selection.level === next.level && selection.group === next.group &&
    selection.subpath === next.subpath && selection.index === next.index;
  if (!samePath) selectedVertex = null;
  if (!next || next.kind !== 'room') drawCellMode = false;
  selection = next;
  if (selection && selection.kind === 'path') {
    const d = selection.level === 'exhibit'
      ? exhibitSubpaths.find((p) => p.group === selection.group && p.subpath === selection.subpath).d
      : base.levels.levels[selection.level].paths[selection.index].d;
    selection.fingerprint = await fingerprint(d);
  }
  if (selection && selection.kind === 'label') {
    const original = selection.level === 'exhibit' ? base.vector.texts[selection.index] : base.levels.levels[selection.level].texts[selection.index];
    selection.fingerprint = await labelFingerprint(original);
  }
  if (selection && selection.kind === 'booth') {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    if (booth && booth.sourcePath) {
      const source = exhibitSubpaths.find((p) => p.group === booth.sourcePath.group && p.subpath === booth.sourcePath.subpath);
      selection.sourceFingerprint = await fingerprint(source.d);
    }
  }
  render();
}
async function deleteSelected() {
  if (!selection) return;
  const sel = selection;
  if (sel.kind === 'path' && !sel.fingerprint) await select(sel);
  if (sel.kind === 'label' && !sel.fingerprint) await select(sel);
  mutate(() => {
    if (sel.kind === 'path') {
      const op = sel.level === 'exhibit'
        ? { level: 'exhibit', group: sel.group, subpath: sel.subpath, fingerprint: sel.fingerprint }
        : { level: sel.level, index: sel.index, fingerprint: sel.fingerprint };
      if (!patch.deletions.paths.some((x) => canonical(x) === canonical(op))) patch.deletions.paths.push(op);
      resolved.paths.add(sel.level === 'exhibit' ? `exhibit:${sel.group}:${sel.subpath}` : `${sel.level}:${sel.index}`);
    } else if (sel.kind === 'label') {
      const op = { level: sel.level, index: sel.index, fingerprint: sel.fingerprint };
      if (!patch.deletions.labels.some((x) => canonical(x) === canonical(op))) patch.deletions.labels.push(op);
      resolved.labels.add(`${sel.level}:${sel.index}`);
    } else if (sel.kind === 'booth') {
      const op = { booth: sel.booth, labelIndex: sel.labelIndex };
      if (!patch.deletions.booths.some((x) => canonical(x) === canonical(op))) patch.deletions.booths.push(op);
      resolved.booths.add(`${sel.booth}:${sel.labelIndex}`);
    } else if (sel.kind === 'room' || sel.kind === 'roomLabel') {
      const op = { level: sel.level, venue: sel.venue };
      if (!patch.deletions.rooms.some((x) => canonical(x) === canonical(op))) patch.deletions.rooms.push(op);
      resolved.rooms.add(`${sel.level}:${sel.venue}`);
    }
    selection = null;
    selectedVertex = null;
    drawCellMode = false;
  });
  statusEl.textContent = 'Deleted. Undo is available; save when ready.';
}
async function upsertLabelEdit(sel, changes, rotationCentre) {
  if (sel.kind === 'label') {
    if (!sel.fingerprint) await select(sel);
    const original = sel.level === 'exhibit' ? base.vector.texts[sel.index] : base.levels.levels[sel.level].texts[sel.index];
    mutate(() => {
      let edit = labelEdit(sel.level, sel.index);
      if (!edit) {
        edit = { level: sel.level, index: sel.index, fingerprint: sel.fingerprint, from: original.t, to: original.t, dx: 0, dy: 0 };
        patch.labelEdits.push(edit);
      }
      Object.assign(edit, changes);
      edit.dx = round(edit.dx || 0); edit.dy = round(edit.dy || 0);
      if (edit.to === edit.from && !edit.dx && !edit.dy) {
        patch.labelEdits = patch.labelEdits.filter((x) => x !== edit);
      }
      if (rotationCentre) updateRotationCentre(sel, rotationCentre);
    });
  } else if (sel.kind === 'roomLabel') {
    const room = base.rooms.levels[sel.level].rooms.find((r) => r.venue === sel.venue);
    mutate(() => {
      let edit = roomLabelEdit(sel.level, sel.venue);
      if (!edit) {
        edit = { level: sel.level, kind: 'room', venue: sel.venue, from: room.label, to: room.label, dx: 0, dy: 0 };
        patch.labelEdits.push(edit);
      }
      Object.assign(edit, changes);
      edit.dx = round(edit.dx || 0); edit.dy = round(edit.dy || 0);
      if (edit.to === edit.from && !edit.dx && !edit.dy) {
        patch.labelEdits = patch.labelEdits.filter((x) => x !== edit);
      }
      if (rotationCentre) updateRotationCentre(sel, rotationCentre);
    });
  }
}

/* ---- Committing new-style edits (all through mutate/undo) ---- */

function rotationIdentity(sel) {
  if (sel.kind === 'path') {
    return sel.level === 'exhibit'
      ? { kind: 'path', level: 'exhibit', group: sel.group, subpath: sel.subpath, fingerprint: sel.fingerprint }
      : { kind: 'path', level: sel.level, index: sel.index, fingerprint: sel.fingerprint };
  }
  if (sel.kind === 'label') return { kind: 'label', level: sel.level, index: sel.index, fingerprint: sel.fingerprint };
  if (sel.kind === 'roomLabel') return { kind: 'roomLabel', level: sel.level, venue: sel.venue };
  if (sel.kind === 'booth') return { kind: 'booth', level: 'exhibit', booth: sel.booth, labelIndex: sel.labelIndex };
  if (sel.kind === 'room') return { kind: 'room', level: sel.level, venue: sel.venue };
  return null;
}
function storedRotationMatches(op, sel) {
  if (!sel || op.kind !== sel.kind) return false;
  if (sel.kind === 'path') return opMatchesPath(op, sel.level, sel.group, sel.subpath, sel.index);
  if (sel.kind === 'label') return opMatchesLabel(op, sel.level, sel.index);
  if (sel.kind === 'roomLabel' || sel.kind === 'room') return op.level === sel.level && op.venue === sel.venue;
  if (sel.kind === 'booth') return op.booth === sel.booth && op.labelIndex === sel.labelIndex;
  return false;
}
function storedElementRotation(sel) {
  return patch.rotations.find((op) => storedRotationMatches(op, sel)) || null;
}
function removeElementRotation(sel) {
  patch.rotations = patch.rotations.filter((op) => !storedRotationMatches(op, sel));
}
// Inside an existing mutate() call: keep a label's rotation centre on the
// label when the label is dragged.
function updateRotationCentre(sel, centre) {
  const op = storedElementRotation(sel);
  if (op) op.center = centre.map(round);
}
async function commitElementRotation(sel, degrees, centre) {
  if ((sel.kind === 'path' || sel.kind === 'label') && !sel.fingerprint) await select(sel);
  const rounded = round(normalizeDegrees(degrees));
  mutate(() => {
    if (!rounded) {
      removeElementRotation(sel);
      return;
    }
    const identity = rotationIdentity(sel);
    let op = storedElementRotation(sel);
    if (!op) {
      op = {};
      patch.rotations.push(op);
    } else {
      resolved.opTargets.delete(opCanonical(op));
      opCanonicalCache.delete(op);
    }
    Object.assign(op, identity, { center: centre.map(round), degrees: rounded });
  });
}
function commitLayerRotation(level, layer, degrees) {
  if (!layerValid(level, layer)) return;
  const [w, h] = level === 'exhibit'
    ? [base.vector.page.w, base.vector.page.h]
    : [base.levels.levels[level].w, base.levels.levels[level].h];
  const rounded = round(normalizeDegrees(degrees));
  mutate(() => {
    patch.rotations = patch.rotations.filter((op) =>
      !(op.kind === 'layer' && op.level === level && op.layer === layer));
    if (rounded) {
      patch.rotations.push({
        kind: 'layer', level, layer,
        center: [round(w / 2), round(h / 2)], degrees: rounded
      });
    }
  });
}
function canonicalD(d) {
  try { return serializePathSegments(parsePathSegments(d)); } catch (err) { return d; }
}
// Bake edited geometry into a pathEdit op and drop the path's element
// rotation (the editing d already includes it). If the result is back to
// the unedited geometry, the pathEdit op is removed instead.
async function commitPathEdit(sel, newD, extraFn) {
  if (!sel.fingerprint) await select(sel);
  const baseWithoutEdit = sel.level === 'exhibit'
    ? exhibitSubpathSourceD(exhibitSubpaths.find((p) => p.group === sel.group && p.subpath === sel.subpath))
    : pathOriginalD(sel.level, sel.group, sel.subpath, sel.index);
  const isBase = canonicalD(newD) === canonicalD(baseWithoutEdit);
  const existing = patch.pathEdits.find((op) => opMatchesPath(op, sel.level, sel.group, sel.subpath, sel.index));
  if (!isBase && existing && canonicalD(existing.d) === canonicalD(newD) && !storedElementRotation(sel)) {
    if (extraFn) { mutate(extraFn); }
    return;
  }
  mutate(() => {
    patch.pathEdits = patch.pathEdits.filter((op) =>
      !opMatchesPath(op, sel.level, sel.group, sel.subpath, sel.index));
    if (!isBase) {
      const identity = sel.level === 'exhibit'
        ? { level: 'exhibit', group: sel.group, subpath: sel.subpath, fingerprint: sel.fingerprint }
        : { level: sel.level, index: sel.index, fingerprint: sel.fingerprint };
      patch.pathEdits.push({ ...identity, d: canonicalD(newD) });
    }
    removeElementRotation(sel);
    if (extraFn) extraFn();
  });
}
async function deleteSelectedVertex() {
  if (!selection || selection.kind !== 'path' || !selectedVertex) return;
  const sel = selection;
  const editingD = pathEditingD(sel.level, sel.group, sel.subpath, sel.index);
  let segments;
  try { segments = parsePathSegments(editingD); } catch (err) { return; }
  const result = deletePathVertex(segments, selectedVertex.seg, selectedVertex.pt);
  if (!result) {
    statusEl.textContent = 'That vertex cannot be deleted (curve control points and the last drawing segment are kept).';
    return;
  }
  await commitPathEdit(sel, serializePathSegments(result), () => { selectedVertex = null; });
  statusEl.textContent = 'Vertex deleted in the patch.';
}
async function translateSelectedPath(dx, dy) {
  if (!selection || selection.kind !== 'path' || (!dx && !dy)) return;
  const sel = selection;
  // dx/dy are in display space; store pre-booth/layer-rotation geometry.
  const ops = [...pathBoothRotations(sel.level, sel.group, sel.subpath), layerRotation(sel.level, 'paths')];
  const [bdx, bdy] = inverseRotateVector(dx, dy, ops);
  const editingD = pathEditingD(sel.level, sel.group, sel.subpath, sel.index);
  await commitPathEdit(sel, transformPathD(editingD, (p) => translatePoint(p, bdx, bdy)));
}
function roundPolygon(polygon) {
  return polygon.map((p) => [round(p[0]), round(p[1])]);
}
function polygonsApproxEqual(a, b) {
  return a.length === b.length && a.every((p, i) =>
    Math.abs(p[0] - b[i][0]) < 0.001 && Math.abs(p[1] - b[i][1]) < 0.001);
}
function newCellId() {
  let id;
  do {
    cellIdCounter++;
    id = `cell-${Date.now().toString(36)}-${cellIdCounter}`;
  } while (patch.cellEdits.some((op) => op.id === id || op.addedId === id));
  return id;
}
// Record a moved/resized cell polygon (already in base space) as a cellEdit.
function commitCellPolygon(sel, ref, polygon) {
  const room = base.rooms.levels[sel.level].rooms.find((r) => r.venue === sel.venue);
  mutate(() => {
    if (ref.type === 'original') {
      const from = roomBasePolygon(room, ref.cell);
      const hasVertexMoves = patch.vertexMoves.some((m) =>
        m.kind === 'room' && m.level === sel.level && m.venue === sel.venue && m.cell === ref.cell);
      patch.cellEdits = patch.cellEdits.filter((op) =>
        !(op.level === sel.level && op.venue === sel.venue && op.cell === ref.cell && op.action === 'move'));
      if (!polygonsApproxEqual(polygon, from) || hasVertexMoves) {
        patch.cellEdits.push({
          level: sel.level, venue: sel.venue, action: 'move', cell: ref.cell,
          from: roundPolygon(from), polygon: roundPolygon(polygon)
        });
      }
    } else {
      const addOp = patch.cellEdits.find((op) =>
        op.level === sel.level && op.venue === sel.venue && op.action === 'add' && op.id === ref.addedId);
      patch.cellEdits = patch.cellEdits.filter((op) =>
        !(op.level === sel.level && op.venue === sel.venue && op.addedId === ref.addedId && op.action === 'move'));
      if (!addOp || !polygonsApproxEqual(polygon, addOp.polygon)) {
        patch.cellEdits.push({
          level: sel.level, venue: sel.venue, action: 'move', addedId: ref.addedId,
          polygon: roundPolygon(polygon)
        });
      }
    }
  });
}
function removeSelectedCell() {
  if (!selection || selection.kind !== 'room' || !selection.cellRef) return;
  const sel = selection;
  const ref = sel.cellRef;
  const room = base.rooms.levels[sel.level].rooms.find((r) => r.venue === sel.venue);
  const entry = roomCellEntries(sel.level, room).find((e) => cellRefKey(e.ref) === cellRefKey(ref));
  mutate(() => {
    if (ref.type === 'original') {
      patch.cellEdits = patch.cellEdits.filter((op) =>
        !(op.level === sel.level && op.venue === sel.venue && op.cell === ref.cell));
      patch.cellEdits.push({
        level: sel.level, venue: sel.venue, action: 'remove', cell: ref.cell,
        from: roundPolygon(roomBasePolygon(room, ref.cell))
      });
    } else {
      patch.cellEdits = patch.cellEdits.filter((op) =>
        !(op.level === sel.level && op.venue === sel.venue && op.addedId === ref.addedId));
      const op = {
        level: sel.level, venue: sel.venue, action: 'remove', addedId: ref.addedId
      };
      if (entry) op.polygon = roundPolygon(entry.polygon);
      patch.cellEdits.push(op);
    }
    selection = { ...sel, cellRef: null };
  });
  statusEl.textContent = 'Cell removed in the patch.';
}
function addCellToRoom(sel, polygon) {
  const id = newCellId();
  mutate(() => {
    patch.cellEdits.push({
      level: sel.level, venue: sel.venue, action: 'add', id,
      polygon: roundPolygon(polygon)
    });
    selection = { ...sel, cellRef: { type: 'added', addedId: id } };
    drawCellMode = false;
  });
  statusEl.textContent = `Cell added to ${sel.venue}.`;
}

function computeChecks() {
  checkIssues = [];
  if (!$('checkMode').checked || !base) { renderCheckResults(); return; }
  const byText = new Map();
  booths.forEach((booth) => {
    if (resolved.booths.has(`${booth.booth}:${booth.labelIndex}`) || resolved.labels.has(`exhibit:${booth.labelIndex}`)) return;
    const cur = currentLabel('exhibit', booth.labelIndex, booth.label);
    const text = String(cur.text).trim();
    if (!byText.has(text)) byText.set(text, []);
    byText.get(text).push(booth);
    let center = [(cur.x + cur.x1) / 2, (cur.y + cur.y1) / 2];
    const labelsLayer = layerRotation('exhibit', 'labels');
    if (labelsLayer) center = rotatePoint(center, labelsLayer.center, labelsLayer.degrees);
    if (!pointInPolygon(center, boothPoints(booth))) {
      checkIssues.push({ booth: booth.booth, labelIndex: booth.labelIndex, message: `Booth ${text}: label centre is outside its polygon` });
    }
  });
  byText.forEach((list, text) => {
    if (list.length > 1) list.forEach((booth) => {
      checkIssues.push({ booth: booth.booth, labelIndex: booth.labelIndex, message: `Duplicate booth number ${text} (${list.length} labels)` });
    });
  });
  renderCheckResults();
}
function renderCheckResults() {
  const box = $('checkResults');
  if (!$('checkMode').checked) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = checkIssues.length
    ? `<strong>${checkIssues.length} issue${checkIssues.length === 1 ? '' : 's'}</strong>` +
      checkIssues.map((issue, i) => `<button type="button" data-issue="${i}">${esc(issue.message)}</button>`).join('')
    : '<strong>No booth-label problems found.</strong>';
  box.querySelectorAll('[data-issue]').forEach((button) => {
    button.addEventListener('click', async () => {
      const issue = checkIssues[Number(button.dataset.issue)];
      currentLevel = 'exhibit';
      syncLevelButtons();
      await select({ kind: 'booth', booth: issue.booth, labelIndex: issue.labelIndex });
    });
  });
}
function syncLevelButtons() {
  document.querySelectorAll('[data-level]').forEach((b) =>
    b.setAttribute('aria-pressed', b.dataset.level === currentLevel ? 'true' : 'false'));
}
function fitView() {
  view.scale = 1; view.tx = 0; view.ty = 0;
  render();
}
function svgPoint(event) {
  const ctm = svg.getScreenCTM();
  if (!ctm) return { x: 0, y: 0 };
  return new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
}
function mapPoint(event) {
  const p = svgPoint(event);
  const [w, h] = pageSize();
  const world = new DOMMatrix()
    .translate(view.tx, view.ty)
    .translate(w / 2, h / 2)
    .rotate(0, 0, view.rotation)
    .translate(-w / 2, -h / 2)
    .scale(view.scale);
  return world.inverse().transformPoint(p);
}
function zoomAt(event, factor) {
  const screen = svgPoint(event);
  const map = mapPoint(event);
  view.scale = Math.max(0.25, Math.min(30, view.scale * factor));
  const [w, h] = pageSize();
  const m = new DOMMatrix()
    .translate(w / 2, h / 2).rotate(0, 0, view.rotation).translate(-w / 2, -h / 2).scale(view.scale);
  const q = m.transformPoint(map);
  view.tx = screen.x - q.x;
  view.ty = screen.y - q.y;
  render();
}
function hitTestExhibitPath(point) {
  const pad = 4 / view.scale;
  const pathsLayer = layerRotation('exhibit', 'paths');
  const special = specialExhibitKeys();
  // Candidate bbox in display space: exact for edited/rotated subpaths,
  // rotated original bbox otherwise.
  const displayBbox = (p) => {
    if (special.has(`${p.group}:${p.subpath}`)) {
      return bboxOf(pathDisplayD('exhibit', p.group, p.subpath, undefined));
    }
    if (!pathsLayer) return p.bbox;
    const corners = polygonFromRect(p.bbox)
      .map((c) => rotatePoint(c, pathsLayer.center, pathsLayer.degrees));
    return bboxOfPoints(corners);
  };
  const candidates = exhibitSubpaths
    .filter((p) => !resolved.paths.has(`exhibit:${p.group}:${p.subpath}`))
    .map((p) => ({ p, bbox: displayBbox(p) }))
    .filter(({ bbox }) => point.x >= bbox[0] - pad && point.x <= bbox[2] + pad &&
                           point.y >= bbox[1] - pad && point.y <= bbox[3] + pad)
    .sort((a, b) => (a.bbox[2]-a.bbox[0])*(a.bbox[3]-a.bbox[1]) -
                    (b.bbox[2]-b.bbox[0])*(b.bbox[3]-b.bbox[1]));
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  for (const { p: candidate } of candidates.slice(0, 250)) {
    const isSpecial = special.has(`${candidate.group}:${candidate.subpath}`);
    const d = isSpecial
      ? pathDisplayD('exhibit', candidate.group, candidate.subpath, undefined)
      : exhibitSubpathSourceD(candidate);
    // Shared subpaths render under the paths-layer transform only, so test
    // them with the inverse-rotated point instead of transforming the d.
    const testPoint = !isSpecial && pathsLayer
      ? rotatePoint([point.x, point.y], pathsLayer.center, -pathsLayer.degrees)
      : [point.x, point.y];
    const path = new Path2D(d);
    const style = candidate.style;
    let hit = false;
    if (style.type === 'f' || style.type === 'fs') hit = ctx.isPointInPath(path, testPoint[0], testPoint[1]);
    if (!hit && style.type !== 'f') {
      ctx.lineWidth = Math.max(3 / view.scale, style.w || 0);
      hit = ctx.isPointInStroke(path, testPoint[0], testPoint[1]);
    }
    if (hit) return candidate;
  }
  return null;
}
function parseCellRefKey(key) {
  if (!key) return null;
  if (key.startsWith('added:')) return { type: 'added', addedId: key.slice('added:'.length) };
  if (key.startsWith('original:')) return { type: 'original', cell: Number(key.slice('original:'.length)) };
  return null;
}

svg.addEventListener('wheel', (event) => {
  event.preventDefault();
  zoomAt(event, event.deltaY < 0 ? 1.15 : 1 / 1.15);
}, { passive: false });

svg.addEventListener('pointerdown', async (event) => {
  svg.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pointers.size === 2) {
    const pts = Array.from(pointers.values());
    pinch = { distance: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), scale: view.scale };
    drag = null;
    preview = null;
    return;
  }
  const target = event.target;
  const kind = target.dataset ? target.dataset.kind : null;
  const startMap = mapPoint(event);
  drag = { pointerId: event.pointerId, startClient: [event.clientX, event.clientY], startMap, moved: false, kind };

  if (drawCellMode && selection && selection.kind === 'room') {
    drag.mode = 'drawCell';
    preview = { kind: 'drawCell', points: [[startMap.x, startMap.y], [startMap.x, startMap.y]] };
    render();
  } else if (kind === 'rotate-handle' && selection) {
    const geometry = selectionGeometry();
    const stored = storedElementRotation(selection);
    drag.mode = 'rotate';
    drag.target = { ...selection };
    drag.centre = stored ? stored.center.slice() : geometry.centre;
    drag.pivotDisplay = applyRotations(drag.centre, geometry.pivotOps);
    drag.startAngle = Math.atan2(startMap.y - drag.pivotDisplay[1], startMap.x - drag.pivotDisplay[0]) * 180 / Math.PI;
    drag.startDegrees = stored ? stored.degrees : 0;
  } else if (kind === 'path-vertex' && selection && selection.kind === 'path') {
    selectedVertex = { seg: Number(target.dataset.seg), pt: Number(target.dataset.pt) };
    drag.mode = 'pathVertex';
    drag.editingD = pathEditingD(selection.level, selection.group, selection.subpath, selection.index);
    try { drag.segments = parsePathSegments(drag.editingD); } catch (err) { drag.segments = []; }
    drag.ops = [...pathBoothRotations(selection.level, selection.group, selection.subpath),
                layerRotation(selection.level, 'paths')];
    render();
  } else if (kind === 'label') {
    const sel = { kind: 'label', level: target.dataset.level, index: Number(target.dataset.index) };
    await select(sel);
    drag.mode = 'label'; drag.selection = sel;
  } else if (kind === 'room-label') {
    const sel = { kind: 'roomLabel', level: target.dataset.level, venue: target.dataset.venue };
    await select(sel);
    drag.mode = 'roomLabel'; drag.selection = sel;
  } else if (kind === 'booth-vertex' && selection && selection.kind === 'booth') {
    drag.mode = 'boothVertex'; drag.vertex = Number(target.dataset.vertex);
  } else if (kind === 'room-vertex' && selection && selection.kind === 'room') {
    const ref = parseCellRefKey(target.dataset.cellRef);
    selection = { ...selection, cellRef: ref };
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    const entry = roomCellEntries(selection.level, room).find((e) => cellRefKey(e.ref) === cellRefKey(ref));
    drag.mode = 'roomCorner';
    drag.ref = ref;
    drag.corner = Number(target.dataset.corner);
    drag.startPolygon = entry ? entry.polygon.map((p) => p.slice()) : [];
    drag.plainOriginal = Boolean(ref && ref.type === 'original' && entry && !entry.moved &&
      !roomRotation(selection.level, selection.venue) && !layerRotation(selection.level, 'rooms'));
    drag.hasCellPolygons = Array.isArray(room.cellPolygons);
    render();
  } else if (kind === 'booth') {
    await select({ kind: 'booth', booth: target.dataset.booth, labelIndex: Number(target.dataset.labelIndex) });
    drag.mode = 'selectOnly';
  } else if (kind === 'room') {
    const ref = parseCellRefKey(target.dataset.cellRef);
    await select({ kind: 'room', level: target.dataset.level, venue: target.dataset.venue, cellRef: ref });
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    const entry = roomCellEntries(selection.level, room).find((e) => cellRefKey(e.ref) === cellRefKey(ref));
    drag.mode = 'roomCell';
    drag.ref = ref;
    drag.startPolygon = entry ? entry.polygon.map((p) => p.slice()) : [];
  } else if (kind === 'level-path' && selection && selection.kind === 'path' &&
             selection.level === currentLevel && selection.index === Number(target.dataset.index)) {
    drag.mode = 'pathBody';
    drag.editingD = pathEditingD(selection.level, selection.group, selection.subpath, selection.index);
    drag.ops = [...pathBoothRotations(selection.level, selection.group, selection.subpath),
                layerRotation(selection.level, 'paths')];
  } else if (currentLevel === 'exhibit' && selection && selection.kind === 'path' &&
             selection.level === 'exhibit' && $('layerPaths').checked &&
             (kind === 'path-group' || !kind)) {
    const hit = hitTestExhibitPath(startMap);
    if (hit && hit.group === selection.group && hit.subpath === selection.subpath) {
      drag.mode = 'pathBody';
      drag.editingD = pathEditingD(selection.level, selection.group, selection.subpath, selection.index);
      drag.ops = [...pathBoothRotations(selection.level, selection.group, selection.subpath),
                  layerRotation(selection.level, 'paths')];
    } else {
      drag.mode = 'panOrPath';
    }
  } else {
    drag.mode = 'panOrPath';
  }
});
svg.addEventListener('pointermove', (event) => {
  if (pointers.has(event.pointerId)) pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pinch && pointers.size === 2) {
    const pts = Array.from(pointers.values());
    const distance = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    if (distance > 0) {
      const mid = { clientX: (pts[0].x + pts[1].x) / 2, clientY: (pts[0].y + pts[1].y) / 2 };
      zoomAt(mid, (pinch.scale * distance / pinch.distance) / view.scale);
    }
    return;
  }
  if (!drag || drag.pointerId !== event.pointerId) return;
  const dxClient = event.clientX - drag.startClient[0];
  const dyClient = event.clientY - drag.startClient[1];
  if (Math.hypot(dxClient, dyClient) > 3) drag.moved = true;
  const point = mapPoint(event);
  const dx = point.x - drag.startMap.x, dy = point.y - drag.startMap.y;

  if (drag.mode === 'panOrPath' && drag.moved) {
    const rect = svg.getBoundingClientRect();
    const [w, h] = pageSize();
    const factor = Math.min(rect.width / w, rect.height / h);
    view.tx += (event.clientX - (drag.lastClient ? drag.lastClient[0] : drag.startClient[0])) / factor;
    view.ty += (event.clientY - (drag.lastClient ? drag.lastClient[1] : drag.startClient[1])) / factor;
    svg.classList.add('panning');
    render();
  } else if (drag.mode === 'rotate') {
    const angle = Math.atan2(point.y - drag.pivotDisplay[1], point.x - drag.pivotDisplay[0]) * 180 / Math.PI;
    const degrees = normalizeDegrees(drag.startDegrees + normalizeDegrees(angle - drag.startAngle));
    preview = { kind: 'rotation', target: drag.target, center: drag.centre, degrees };
    render();
  } else if (drag.mode === 'pathVertex') {
    const editingPoint = inverseRotations([point.x, point.y], drag.ops);
    const segments = drag.segments.map((seg) => ({ cmd: seg.cmd, pts: seg.pts.map((p) => p.slice()) }));
    if (segments[selectedVertex.seg] && segments[selectedVertex.seg].pts[selectedVertex.pt]) {
      segments[selectedVertex.seg].pts[selectedVertex.pt] = editingPoint.map(round);
    }
    preview = {
      kind: 'pathEdit', level: selection.level, group: selection.group,
      subpath: selection.subpath, index: selection.index,
      d: serializePathSegments(segments)
    };
    render();
  } else if (drag.mode === 'pathBody') {
    const [bdx, bdy] = inverseRotateVector(dx, dy, drag.ops);
    preview = {
      kind: 'pathEdit', level: selection.level, group: selection.group,
      subpath: selection.subpath, index: selection.index,
      d: transformPathD(drag.editingD, (p) => translatePoint(p, bdx, bdy))
    };
    render();
  } else if (drag.mode === 'label') {
    const [bdx, bdy] = inverseRotateVector(dx, dy, [layerRotation(drag.selection.level, 'labels')]);
    preview = { kind: 'label', level: drag.selection.level, index: drag.selection.index, dx: bdx, dy: bdy };
    render();
  } else if (drag.mode === 'roomLabel') {
    const [bdx, bdy] = inverseRotateVector(dx, dy, [layerRotation(drag.selection.level, 'labels')]);
    preview = { kind: 'roomLabel', level: drag.selection.level, venue: drag.selection.venue, dx: bdx, dy: bdy };
    render();
  } else if (drag.mode === 'boothVertex') {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    const ops = [boothRotation(selection.booth, selection.labelIndex), layerRotation('exhibit', 'booths')];
    const basePoint = inverseRotations([point.x, point.y], ops);
    preview = {
      kind: 'boothVertex', booth: selection.booth, labelIndex: selection.labelIndex,
      vertex: drag.vertex, point: basePoint.map(round),
      sourcePath: booth && booth.sourcePath && booth.coordinateIndexes[drag.vertex] != null
        ? { group: booth.sourcePath.group, subpath: booth.sourcePath.subpath, coordinateIndex: booth.coordinateIndexes[drag.vertex] }
        : null
    };
    render();
  } else if (drag.mode === 'roomCell') {
    const ops = [roomRotation(selection.level, selection.venue), layerRotation(selection.level, 'rooms')];
    const [bdx, bdy] = inverseRotateVector(dx, dy, ops);
    preview = {
      kind: 'cell', level: selection.level, venue: selection.venue, ref: drag.ref,
      polygon: drag.startPolygon.map((p) => translatePoint(p, bdx, bdy))
    };
    render();
  } else if (drag.mode === 'roomCorner') {
    const ops = [roomRotation(selection.level, selection.venue), layerRotation(selection.level, 'rooms')];
    const basePoint = inverseRotations([point.x, point.y], ops).map(round);
    drag.currentBasePoint = basePoint;
    let polygon;
    if (drag.plainOriginal && !drag.hasCellPolygons) {
      // Plain rect cell: keep existing rect-corner vertexMove semantics.
      const p = drag.startPolygon;
      const rect = [p[0][0], p[0][1], p[2][0], p[2][1]];
      applyRoomCorner([rect], 0, drag.corner, basePoint);
      polygon = polygonFromRect(rect);
    } else {
      polygon = drag.startPolygon.map((p) => p.slice());
      if (polygon[drag.corner]) polygon[drag.corner] = basePoint;
    }
    preview = {
      kind: 'cell', level: selection.level, venue: selection.venue, ref: drag.ref, polygon
    };
    render();
  } else if (drag.mode === 'drawCell') {
    preview = { kind: 'drawCell', points: [[drag.startMap.x, drag.startMap.y], [point.x, point.y]] };
    render();
  }
  drag.lastClient = [event.clientX, event.clientY];
});
svg.addEventListener('pointerup', async (event) => {
  pointers.delete(event.pointerId);
  if (pointers.size < 2) pinch = null;
  svg.classList.remove('panning');
  if (!drag || drag.pointerId !== event.pointerId) return;
  const finished = drag;
  drag = null;
  const point = mapPoint(event);

  if (finished.mode === 'rotate' && finished.moved) {
    const angle = Math.atan2(point.y - finished.pivotDisplay[1], point.x - finished.pivotDisplay[0]) * 180 / Math.PI;
    let degrees = normalizeDegrees(finished.startDegrees + normalizeDegrees(angle - finished.startAngle));
    if (Math.abs(degrees) < 0.05) degrees = 0;
    preview = null;
    await commitElementRotation(selection, degrees, finished.centre);
  } else if ((finished.mode === 'pathVertex' || finished.mode === 'pathBody') &&
             finished.moved && preview && preview.kind === 'pathEdit') {
    const newD = preview.d;
    preview = null;
    await commitPathEdit(selection, newD);
  } else if (finished.mode === 'label' && finished.moved && preview) {
    const edit = labelEdit(finished.selection.level, finished.selection.index);
    const totalDx = round((edit ? edit.dx || 0 : 0) + preview.dx);
    const totalDy = round((edit ? edit.dy || 0 : 0) + preview.dy);
    const original = finished.selection.level === 'exhibit'
      ? base.vector.texts[finished.selection.index]
      : base.levels.levels[finished.selection.level].texts[finished.selection.index];
    const centre = [(original.x + original.x1) / 2 + totalDx, (original.y + original.y1) / 2 + totalDy];
    preview = null;
    await upsertLabelEdit(finished.selection, { dx: totalDx, dy: totalDy }, centre);
  } else if (finished.mode === 'roomLabel' && finished.moved && preview) {
    const edit = roomLabelEdit(finished.selection.level, finished.selection.venue);
    const totalDx = round((edit ? edit.dx || 0 : 0) + preview.dx);
    const totalDy = round((edit ? edit.dy || 0 : 0) + preview.dy);
    const room = base.rooms.levels[finished.selection.level].rooms
      .find((r) => r.venue === finished.selection.venue);
    const centre = roomLabelAnchor(finished.selection.level, room).centre;
    preview = null;
    await upsertLabelEdit(finished.selection, { dx: totalDx, dy: totalDy }, centre);
  } else if (finished.mode === 'boothVertex' && preview) {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    const vertex = finished.vertex;
    const to = preview.point.slice();
    const points = boothBasePoints(booth);
    const existing = patch.vertexMoves.find((m) => m.kind === 'booth' && m.booth === booth.booth && m.labelIndex === booth.labelIndex && m.vertex === vertex);
    const from = existing ? existing.from : booth.points[vertex];
    const sourcePath = booth.sourcePath && booth.coordinateIndexes[vertex] != null && isSimplePairPath(
      exhibitSubpaths.find((p) => p.group === booth.sourcePath.group && p.subpath === booth.sourcePath.subpath).d)
      ? { group: booth.sourcePath.group, subpath: booth.sourcePath.subpath,
          coordinateIndex: booth.coordinateIndexes[vertex], fingerprint: selection.sourceFingerprint }
      : null;
    preview = null;
    mutate(() => {
      patch.vertexMoves = patch.vertexMoves.filter((m) => !(m.kind === 'booth' && m.booth === booth.booth && m.labelIndex === booth.labelIndex && m.vertex === vertex));
      if (Math.abs(to[0] - from[0]) > 0.001 || Math.abs(to[1] - from[1]) > 0.001) {
        patch.vertexMoves.push({
          kind: 'booth', booth: booth.booth, labelIndex: booth.labelIndex, vertex,
          from: from.map(round), to, sourcePath, points
        });
      } else {
        // Back at the original point: drop any other booth moves' stored
        // polygon snapshot influence by leaving them as they are.
      }
    });
  } else if (finished.mode === 'roomCell' && finished.moved && preview && preview.kind === 'cell') {
    const polygon = preview.polygon;
    preview = null;
    commitCellPolygon(selection, finished.ref, polygon);
  } else if (finished.mode === 'roomCorner' && finished.moved && preview && preview.kind === 'cell') {
    const polygon = preview.polygon;
    preview = null;
    if (finished.plainOriginal) {
      const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
      const cell = finished.ref.cell, corner = finished.corner, to = finished.currentBasePoint.slice();
      const existing = patch.vertexMoves.find((m) => m.kind === 'room' && m.level === selection.level && m.venue === selection.venue && m.cell === cell && m.corner === corner);
      const from = existing ? existing.from : roomBasePolygon(room, cell)[corner];
      mutate(() => {
        patch.vertexMoves = patch.vertexMoves.filter((m) => !(m.kind === 'room' && m.level === selection.level && m.venue === selection.venue && m.cell === cell && m.corner === corner));
        if (Math.abs(to[0] - from[0]) > 0.001 || Math.abs(to[1] - from[1]) > 0.001) {
          patch.vertexMoves.push({ kind: 'room', level: selection.level, venue: selection.venue, cell, corner, from: from.map(round), to });
        }
      });
    } else {
      commitCellPolygon(selection, finished.ref, polygon);
    }
  } else if (finished.mode === 'drawCell' && preview && preview.kind === 'drawCell') {
    const [a, b] = preview.points;
    preview = null;
    const x1 = Math.min(a[0], b[0]), x2 = Math.max(a[0], b[0]);
    const y1 = Math.min(a[1], b[1]), y2 = Math.max(a[1], b[1]);
    if (x2 - x1 > 2 && y2 - y1 > 2 && selection && selection.kind === 'room') {
      const ops = [roomRotation(selection.level, selection.venue), layerRotation(selection.level, 'rooms')];
      const displayPolygon = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
      const basePolygon = displayPolygon.map((p) => inverseRotations(p, ops));
      addCellToRoom(selection, basePolygon);
    } else {
      render();
    }
  } else if (finished.mode === 'panOrPath' && !finished.moved && $('layerPaths').checked) {
    if (currentLevel === 'exhibit') {
      const hit = hitTestExhibitPath(point);
      if (hit) await select({ kind: 'path', level: 'exhibit', group: hit.group, subpath: hit.subpath, bbox: hit.bbox });
      else await select(null);
    } else {
      const target = event.target;
      if (target.dataset && target.dataset.kind === 'level-path') {
        await select({ kind: 'path', level: currentLevel, index: Number(target.dataset.index) });
      } else await select(null);
    }
  } else {
    preview = null;
    render();
  }
});
svg.addEventListener('pointercancel', (event) => {
  pointers.delete(event.pointerId);
  drag = null; preview = null; pinch = null;
  svg.classList.remove('panning');
  render();
});

document.querySelectorAll('[data-level]').forEach((button) => {
  button.addEventListener('click', () => {
    currentLevel = button.dataset.level;
    selection = null;
    selectedVertex = null;
    drawCellMode = false;
    preview = null;
    syncLevelButtons();
    fitView();
    statusEl.textContent = `${button.textContent} loaded. Click an element to edit it.`;
  });
});
['layerPaths', 'layerLabels', 'layerBooths', 'layerRooms'].forEach((id) =>
  $(id).addEventListener('change', render));
$('checkMode').addEventListener('change', () => { computeChecks(); render(); });
$('zoomInBtn').addEventListener('click', () => { view.scale = Math.min(30, view.scale * 1.25); render(); });
$('zoomOutBtn').addEventListener('click', () => { view.scale = Math.max(0.25, view.scale / 1.25); render(); });
$('fitBtn').addEventListener('click', fitView);
function setRotation(degrees) {
  view.rotation = ((degrees + 540) % 360) - 180;
  $('rotateRange').value = view.rotation;
  $('rotateValue').textContent = `${view.rotation}°`;
  render();
}
$('rotateRange').addEventListener('input', (e) => setRotation(Number(e.target.value)));
$('rotateLeftBtn').addEventListener('click', () => setRotation(view.rotation - 15));
$('rotateRightBtn').addEventListener('click', () => setRotation(view.rotation + 15));
$('rotateResetBtn').addEventListener('click', () => setRotation(0));
$('deleteBtn').addEventListener('click', deleteSelected);
$('applyRotateBtn').addEventListener('click', async () => {
  if (!selection) return;
  const degrees = Number($('rotateAngleInput').value);
  if (!Number.isFinite(degrees)) return;
  const geometry = selectionGeometry();
  await commitElementRotation(selection, degrees, geometry.centre);
  statusEl.textContent = degrees ? `Rotation set to ${round(normalizeDegrees(degrees))}°.` : 'Rotation cleared.';
});
$('clearRotateBtn').addEventListener('click', async () => {
  if (!selection) return;
  await commitElementRotation(selection, 0, [0, 0]);
  statusEl.textContent = 'Rotation cleared.';
});
$('layerRotateSelect').addEventListener('change', updateLayerRotationUI);
$('applyLayerRotateBtn').addEventListener('click', () => {
  const degrees = Number($('layerRotateAngle').value);
  if (!Number.isFinite(degrees)) return;
  const layer = $('layerRotateSelect').value;
  commitLayerRotation(currentLevel, layer, degrees);
  statusEl.textContent = degrees
    ? `${currentLevel} ${layer} layer rotation set to ${round(normalizeDegrees(degrees))}° (saved in the patch).`
    : `${currentLevel} ${layer} layer rotation cleared.`;
});
$('clearLayerRotateBtn').addEventListener('click', () => {
  const layer = $('layerRotateSelect').value;
  commitLayerRotation(currentLevel, layer, 0);
  statusEl.textContent = `${currentLevel} ${layer} layer rotation cleared.`;
});
$('deleteVertexBtn').addEventListener('click', deleteSelectedVertex);
$('applyTranslateBtn').addEventListener('click', async () => {
  const dx = Number($('translateDxInput').value) || 0;
  const dy = Number($('translateDyInput').value) || 0;
  await translateSelectedPath(dx, dy);
  if (dx || dy) statusEl.textContent = `Path translated by (${round(dx)}, ${round(dy)}).`;
});
$('addCellBtn').addEventListener('click', () => {
  if (!selection || selection.kind !== 'room') return;
  drawCellMode = !drawCellMode;
  preview = null;
  statusEl.textContent = drawCellMode
    ? `Drag a rectangle on the canvas to add a cell to ${selection.venue}.`
    : 'Add cell cancelled.';
  render();
});
$('removeCellBtn').addEventListener('click', removeSelectedCell);
$('applyLabelBtn').addEventListener('click', async () => {
  if (!selection || (selection.kind !== 'label' && selection.kind !== 'roomLabel')) return;
  await upsertLabelEdit(selection, { to: $('labelTextInput').value });
  statusEl.textContent = 'Label text updated in the patch.';
});
$('undoBtn').addEventListener('click', () => {
  if (!undoStack.length) return;
  redoStack.push(snapshot());
  restore(undoStack.pop());
});
$('redoBtn').addEventListener('click', () => {
  if (!redoStack.length) return;
  undoStack.push(snapshot());
  restore(redoStack.pop());
});
document.addEventListener('keydown', (event) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (event.key === 'Escape' && drawCellMode) {
    drawCellMode = false;
    preview = null;
    statusEl.textContent = 'Add cell cancelled.';
    render();
    return;
  }
  if ((event.key === 'Delete' || event.key === 'Backspace') && selection) {
    event.preventDefault();
    if (selection.kind === 'path' && selectedVertex) deleteSelectedVertex();
    else deleteSelected();
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    if (event.shiftKey) $('redoBtn').click(); else $('undoBtn').click();
  }
});
$('downloadBtn').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(patch, null, 2) + '\n'], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'edits-cci26.json';
  a.click();
  URL.revokeObjectURL(a.href);
});
$('tokenInput').addEventListener('change', (event) => {
  const token = event.target.value.trim();
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
});
$('forgetTokenBtn').addEventListener('click', () => {
  $('tokenInput').value = '';
  localStorage.removeItem(TOKEN_KEY);
  statusEl.textContent = 'Token forgotten in this browser.';
});
$('saveBtn').addEventListener('click', () => {
  const pending = diffEntries().filter((e) => e.pending).length;
  $('commitMessage').value = pending
    ? `Update Comic-Con map edits (${pending} change${pending === 1 ? '' : 's'})`
    : 'Update Comic-Con map edits';
  $('saveError').hidden = true;
  $('saveDialog').showModal();
});
$('saveForm').addEventListener('submit', async (event) => {
  if (event.submitter && event.submitter.value === 'cancel') return;
  event.preventDefault();
  const token = $('tokenInput').value.trim() || localStorage.getItem(TOKEN_KEY) || '';
  const errorBox = $('saveError');
  if (!token) {
    errorBox.textContent = 'Paste your fine-grained GitHub token in the left panel first.';
    errorBox.hidden = false;
    return;
  }
  localStorage.setItem(TOKEN_KEY, token);
  $('confirmSaveBtn').disabled = true;
  errorBox.hidden = true;
  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    const api = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${PATCH_PATH}`;
    const getResp = await fetch(`${api}?ref=main`, { headers });
    if (!getResp.ok) throw new Error(`GitHub could not read the current patch file (${getResp.status}). Check the token is scoped to this repo with Contents read/write.`);
    const current = await getResp.json();
    const text = JSON.stringify(patch, null, 2) + '\n';
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    bytes.forEach((b) => { binary += String.fromCharCode(b); });
    const putResp = await fetch(api, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: $('commitMessage').value.trim(),
        content: btoa(binary),
        sha: current.sha,
        branch: 'main'
      })
    });
    if (putResp.status === 409 || putResp.status === 422) {
      throw new Error('The patch file changed on GitHub since this page loaded. Reload the editor, re-apply your changes, and save again.');
    }
    if (!putResp.ok) {
      const detail = await putResp.text();
      throw new Error(`GitHub save failed (${putResp.status}). ${detail.slice(0, 240)}`);
    }
    const result = await putResp.json();
    loadedPatch = clone(patch);
    $('saveDialog').close();
    statusEl.innerHTML = `Saved. Commit: <a href="${esc(result.commit.html_url)}" target="_blank" rel="noopener">${esc(result.commit.sha.slice(0, 7))}</a>`;
    render();
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.hidden = false;
  } finally {
    $('confirmSaveBtn').disabled = false;
  }
});

async function loadJson(path) {
  const resp = await fetch(path, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`${path} returned ${resp.status}`);
  return resp.json();
}
async function init() {
  try {
    const [vector, levels, exhibitors, rooms, edits] = await Promise.all([
      loadJson('data/vector-data.json'),
      loadJson('data/levels.json'),
      loadJson('data/exhibitors.json'),
      loadJson('data/levels-rooms.json'),
      loadJson('data/edits-cci26.json')
    ]);
    base = { vector, levels, exhibitors, rooms };
    loadedPatch = normalizePatch(edits);
    patch = clone(loadedPatch);
    buildDerived();
    await resolvePatch();
    $('tokenInput').value = localStorage.getItem(TOKEN_KEY) || '';
    $('loading').hidden = true;
    computeChecks();
    fitView();
    statusEl.textContent = 'Exhibit Hall loaded. Click a path, label, booth polygon, or switch levels for room zones.';
  } catch (err) {
    $('loading').textContent = `Could not load editor data: ${err.message}`;
    statusEl.textContent = 'Editor data failed to load.';
  }
}
init();
