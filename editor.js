'use strict';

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
let view = { scale: 1, tx: 0, ty: 0, rotation: 0 };
let drag = null;
let preview = null;
let checkIssues = [];
const hashCache = new Map();
const pointers = new Map();
let pinch = null;

function emptyPatch() {
  return {
    version: 1,
    event: 'cci26',
    deletions: { paths: [], labels: [], booths: [], rooms: [] },
    labelEdits: [],
    vertexMoves: []
  };
}
function emptyResolved() {
  return { paths: new Set(), labels: new Set(), booths: new Set(), rooms: new Set() };
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function round(n) { return Math.round(n * 1000) / 1000; }
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
async function fingerprint(text) {
  if (!hashCache.has(text)) {
    hashCache.set(text, crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then((buf) =>
      Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16)));
  }
  return hashCache.get(text);
}
function labelFingerprint(label) { return fingerprint(canonical(label)); }
function normalizePatch(input) {
  const p = Object.assign(emptyPatch(), input || {});
  p.deletions = Object.assign({ paths: [], labels: [], booths: [], rooms: [] }, p.deletions || {});
  p.labelEdits = Array.isArray(p.labelEdits) ? p.labelEdits : [];
  p.vertexMoves = Array.isArray(p.vertexMoves) ? p.vertexMoves : [];
  return p;
}
function splitSubpaths(d) {
  const starts = [];
  for (let i = 0; i < d.length; i++) {
    if (d[i] === 'M' && (i === 0 || !/[A-Za-z]/.test(d[i - 1]))) starts.push(i);
  }
  return starts.map((s, i) => d.slice(s, i + 1 < starts.length ? starts[i + 1] : d.length).trim()).filter(Boolean);
}
function numbersIn(d) {
  return (d.match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi) || []).map(Number);
}
function bboxOf(d) {
  const nums = numbersIn(d);
  if (nums.length < 2) return [0, 0, 0, 0];
  const xs = [], ys = [];
  for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
function parsePoints(d) {
  const tokens = d.match(/[MLHVCSQTAZ]|-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi) || [];
  const points = [];
  let cmd = '', x = 0, y = 0, i = 0, pairIndex = 0;
  while (i < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[i])) { cmd = tokens[i].toUpperCase(); i++; if (cmd === 'Z') continue; }
    if (cmd === 'M' || cmd === 'L') {
      x = Number(tokens[i]); y = Number(tokens[i + 1]); i += 2;
      points.push({ point: [x, y], coordinateIndex: pairIndex++ });
      if (cmd === 'M') cmd = 'L';
    } else if (cmd === 'H') {
      x = Number(tokens[i]); i++; points.push({ point: [x, y], coordinateIndex: null });
    } else if (cmd === 'V') {
      y = Number(tokens[i]); i++; points.push({ point: [x, y], coordinateIndex: null });
    } else if (cmd === 'C') {
      const vals = tokens.slice(i, i + 6).map(Number); i += 6;
      x = vals[4]; y = vals[5]; points.push({ point: [x, y], coordinateIndex: null });
    } else {
      i++;
    }
  }
  const deduped = [];
  for (const p of points) {
    const last = deduped[deduped.length - 1];
    if (!last || Math.abs(last.point[0] - p.point[0]) > 0.001 || Math.abs(last.point[1] - p.point[1]) > 0.001) deduped.push(p);
  }
  if (deduped.length > 1) {
    const a = deduped[0].point, b = deduped[deduped.length - 1].point;
    if (Math.abs(a[0] - b[0]) < 0.001 && Math.abs(a[1] - b[1]) < 0.001) deduped.pop();
  }
  return deduped;
}
function isSimplePairPath(d) { return /^[MLZ0-9,.\-\s]+$/i.test(d); }
function replaceCoordinatePair(d, coordinateIndex, point) {
  let seen = -1;
  return d.replace(/(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)\s*,\s*(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)/gi, (m) => {
    seen++;
    return seen === coordinateIndex ? `${round(point[0])},${round(point[1])}` : m;
  });
}
function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0], yi = polygon[i][1], xj = polygon[j][0], yj = polygon[j][1];
    if (((yi > point[1]) !== (yj > point[1])) &&
        point[0] < (xj - xi) * (point[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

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
function boothPoints(booth) {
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
function roomCells(level, room) {
  const cells = room.cells.map((c) => c.slice());
  patch.vertexMoves
    .filter((m) => m.kind === 'room' && m.level === level && m.venue === room.venue)
    .forEach((m) => applyRoomCorner(cells, m.cell, m.corner, m.to));
  if (preview && preview.kind === 'roomVertex' && preview.level === level && preview.venue === room.venue) {
    applyRoomCorner(cells, preview.cell, preview.corner, preview.point);
  }
  return cells;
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
function exhibitPathD(groupIndex) {
  return exhibitSubpaths
    .filter((p) => p.group === groupIndex && !resolved.paths.has(`exhibit:${p.group}:${p.subpath}`))
    .map((p) => {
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
    }).join(' ');
}
function renderExhibit(world) {
  if ($('layerPaths').checked) {
    const order = { f: 0, fs: 1, s: 2 };
    base.vector.groups.map((g, i) => ({ g, i }))
      .sort((a, b) => (order[a.g.type] || 0) - (order[b.g.type] || 0))
      .forEach(({ g, i }) => {
        const attrs = { d: exhibitPathD(i), 'data-kind': 'path-group', 'data-group': i };
        if (g.type === 'f') { attrs.fill = g.fill || '#221f1f'; attrs.stroke = 'none'; }
        else if (g.type === 'fs') {
          attrs.fill = g.fill || 'none'; attrs.stroke = g.stroke || '#221f1f';
          attrs['stroke-width'] = 1; attrs['vector-effect'] = 'non-scaling-stroke';
        } else {
          attrs.fill = 'none'; attrs.stroke = g.stroke || '#221f1f';
          attrs['stroke-width'] = g.w >= 0.25 ? 1.3 : 1; attrs['vector-effect'] = 'non-scaling-stroke';
        }
        el('path', attrs, world);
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
  labels.forEach((original, index) => {
    if (resolved.labels.has(`${level}:${index}`)) return;
    const cur = currentLabel(level, index, original);
    const selected = selection && selection.kind === 'label' && selection.level === level && selection.index === index;
    const attrs = {
      x: cur.x, y: cur.y + original.size * 0.95, 'font-size': original.size,
      class: 'map-label' + (selected ? ' selected' : '') + (level === 'exhibit' && problemLabels.has(index) ? ' problem' : ''),
      'data-kind': 'label', 'data-level': level, 'data-index': index
    };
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
    lv.paths.forEach((rec, index) => {
      if (resolved.paths.has(`${level}:${index}`)) return;
      const fill = rec.fill ? (NEUTRAL_FILLS[rec.fill] || rec.fill) : null;
      const attrs = { d: rec.d, 'data-kind': 'level-path', 'data-level': level, 'data-index': index };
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
      roomCells(level, room).forEach((cell, cellIndex) => {
        el('rect', {
          x: Math.min(cell[0], cell[2]), y: Math.min(cell[1], cell[3]),
          width: Math.abs(cell[2] - cell[0]), height: Math.abs(cell[3] - cell[1]),
          class: 'room-zone' + (selected ? ' selected' : ''),
          'data-kind': 'room', 'data-level': level, 'data-venue': room.venue, 'data-cell': cellIndex
        }, world);
      });
    });
  }
  if ($('layerLabels').checked) {
    renderTextLabels(world, level, lv.texts || []);
    rooms.forEach((room) => {
      if (resolved.rooms.has(`${level}:${room.venue}`)) return;
      const cells = roomCells(level, room);
      const largest = cells.slice().sort((a, b) => Math.abs((b[2]-b[0])*(b[3]-b[1])) - Math.abs((a[2]-a[0])*(a[3]-a[1])))[0];
      const edit = roomLabelEdit(level, room.venue);
      let dx = (room.labelOffset ? room.labelOffset[0] : 0) + (edit ? edit.dx || 0 : 0);
      let dy = (room.labelOffset ? room.labelOffset[1] : 0) + (edit ? edit.dy || 0 : 0);
      if (preview && preview.kind === 'roomLabel' && preview.level === level && preview.venue === room.venue) {
        dx += preview.dx; dy += preview.dy;
      }
      const selected = selection && selection.kind === 'roomLabel' && selection.level === level && selection.venue === room.venue;
      const node = el('text', {
        x: (largest[0] + largest[2]) / 2 + dx,
        y: (largest[1] + largest[3]) / 2 + 3 + dy,
        'font-size': 9, 'text-anchor': 'middle',
        class: 'map-label' + (selected ? ' selected' : ''),
        'data-kind': 'room-label', 'data-level': level, 'data-venue': room.venue
      }, world);
      node.textContent = edit && edit.to != null ? edit.to : room.label;
    });
  }
}
function renderSelection(world) {
  if (!selection) return;
  if (selection.kind === 'path') {
    let d = null;
    if (selection.level === 'exhibit') {
      const p = exhibitSubpaths.find((x) => x.group === selection.group && x.subpath === selection.subpath);
      if (p) d = p.d;
    } else {
      const p = base.levels.levels[selection.level].paths[selection.index];
      if (p) d = p.d;
    }
    if (d) el('path', { d, class: 'selected-path' }, world);
  }
  if (selection.kind === 'booth') {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    if (booth) boothPoints(booth).forEach((point, vertex) => {
      el('circle', {
        cx: point[0], cy: point[1], r: 4 / view.scale, class: 'vertex-handle',
        'data-kind': 'booth-vertex', 'data-vertex': vertex
      }, world);
    });
  }
  if (selection.kind === 'room') {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    if (room) roomCells(selection.level, room).forEach((cell, cellIndex) => {
      for (let corner = 0; corner < 4; corner++) {
        const point = roomCorner(cell, corner);
        el('circle', {
          cx: point[0], cy: point[1], r: 4 / view.scale, class: 'vertex-handle',
          'data-kind': 'room-vertex', 'data-cell': cellIndex, 'data-corner': corner
        }, world);
      }
    });
  }
}
function selectionText() {
  if (!selection) return 'Click a path, label, booth polygon, or room zone.';
  if (selection.kind === 'path') {
    return selection.level === 'exhibit'
      ? `Exhibit Hall path\ngroup ${selection.group}, subpath ${selection.subpath}\nbbox ${selection.bbox.map(round).join(', ')}`
      : `${selection.level} path #${selection.index}`;
  }
  if (selection.kind === 'label') {
    const original = selection.level === 'exhibit' ? base.vector.texts[selection.index] : base.levels.levels[selection.level].texts[selection.index];
    const cur = currentLabel(selection.level, selection.index, original);
    return `${selection.level} label #${selection.index}\n“${cur.text}”\nDrag to move; edit text below.`;
  }
  if (selection.kind === 'roomLabel') {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    const edit = roomLabelEdit(selection.level, selection.venue);
    return `${room.venue} label\n“${edit && edit.to != null ? edit.to : room.label}”\nDrag to move; edit text below.`;
  }
  if (selection.kind === 'booth') {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    const names = base.exhibitors.booths[selection.booth] || [];
    return `Booth ${selection.booth}\n${names.length ? names.join('\n') : 'No GoExpo exhibitor name'}\nPolygon: ${booth ? booth.derivedFrom : 'unknown'}\nDrag round handles to move vertices.`;
  }
  if (selection.kind === 'room') {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    return `${room.venue}\n${room.events} events · ${room.cells.length} zone cell(s)\nDrag round handles to move corners.`;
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
}
function allOps(p) {
  return [
    ...p.deletions.paths.map((op) => ({ type: 'pathDeletion', op })),
    ...p.deletions.labels.map((op) => ({ type: 'labelDeletion', op })),
    ...p.deletions.booths.map((op) => ({ type: 'boothDeletion', op })),
    ...p.deletions.rooms.map((op) => ({ type: 'roomDeletion', op })),
    ...p.labelEdits.map((op) => ({ type: 'labelEdit', op })),
    ...p.vertexMoves.map((op) => ({ type: 'vertexMove', op }))
  ];
}
function describeOp(type, op) {
  if (type === 'pathDeletion') return op.level === 'exhibit'
    ? `Delete Exhibit Hall path group ${op.group}, subpath ${op.subpath}`
    : `Delete ${op.level} path #${op.index}`;
  if (type === 'labelDeletion') return `Delete ${op.level} label #${op.index}`;
  if (type === 'boothDeletion') return `Delete booth polygon ${op.booth}`;
  if (type === 'roomDeletion') return `Delete room zone ${op.venue} (${op.level})`;
  if (type === 'labelEdit') {
    const where = op.kind === 'room' ? `${op.venue} label` : `${op.level} label #${op.index}`;
    const parts = [];
    if (op.to != null && op.to !== op.from) parts.push(`rename “${op.from}” to “${op.to}”`);
    if (op.dx || op.dy) parts.push(`move by (${round(op.dx || 0)}, ${round(op.dy || 0)})`);
    return `${where}: ${parts.join('; ') || 'edit'}`;
  }
  if (type === 'vertexMove') return op.kind === 'booth'
    ? `Move booth ${op.booth} vertex ${op.vertex} to (${round(op.to[0])}, ${round(op.to[1])})`
    : `Move ${op.venue} cell ${op.cell} corner ${op.corner} to (${round(op.to[0])}, ${round(op.to[1])})`;
  return type;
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
      booths: Array.from(resolved.booths), rooms: Array.from(resolved.rooms)
    },
    selection: clone(selection)
  };
}
function restore(snap) {
  patch = clone(snap.patch);
  resolved = {
    paths: new Set(snap.resolved.paths), labels: new Set(snap.resolved.labels),
    booths: new Set(snap.resolved.booths), rooms: new Set(snap.resolved.rooms)
  };
  selection = clone(snap.selection);
  preview = null;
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
  });
  statusEl.textContent = 'Deleted. Undo is available; save when ready.';
}
async function upsertLabelEdit(sel, changes) {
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
    });
  }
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
    const center = [(cur.x + cur.x1) / 2, (cur.y + cur.y1) / 2];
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
  const candidates = exhibitSubpaths.filter((p) => {
    if (resolved.paths.has(`exhibit:${p.group}:${p.subpath}`)) return false;
    const b = p.bbox;
    return point.x >= b[0] - pad && point.x <= b[2] + pad && point.y >= b[1] - pad && point.y <= b[3] + pad;
  }).sort((a, b) => (a.bbox[2]-a.bbox[0])*(a.bbox[3]-a.bbox[1]) - (b.bbox[2]-b.bbox[0])*(b.bbox[3]-b.bbox[1]));
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  for (const candidate of candidates.slice(0, 250)) {
    const path = new Path2D(candidate.d);
    const style = candidate.style;
    let hit = false;
    if (style.type === 'f' || style.type === 'fs') hit = ctx.isPointInPath(path, point.x, point.y);
    if (!hit && style.type !== 'f') {
      ctx.lineWidth = Math.max(3 / view.scale, style.w || 0);
      hit = ctx.isPointInStroke(path, point.x, point.y);
    }
    if (hit) return candidate;
  }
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
    return;
  }
  const target = event.target;
  const kind = target.dataset ? target.dataset.kind : null;
  const startMap = mapPoint(event);
  drag = { pointerId: event.pointerId, startClient: [event.clientX, event.clientY], startMap, moved: false, kind };

  if (kind === 'label') {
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
    drag.mode = 'roomVertex'; drag.cell = Number(target.dataset.cell); drag.corner = Number(target.dataset.corner);
  } else if (kind === 'booth') {
    await select({ kind: 'booth', booth: target.dataset.booth, labelIndex: Number(target.dataset.labelIndex) });
    drag.mode = 'selectOnly';
  } else if (kind === 'room') {
    await select({ kind: 'room', level: target.dataset.level, venue: target.dataset.venue });
    drag.mode = 'selectOnly';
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
  } else if (drag.mode === 'label') {
    preview = { kind: 'label', level: drag.selection.level, index: drag.selection.index, dx, dy };
    render();
  } else if (drag.mode === 'roomLabel') {
    preview = { kind: 'roomLabel', level: drag.selection.level, venue: drag.selection.venue, dx, dy };
    render();
  } else if (drag.mode === 'boothVertex') {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    preview = {
      kind: 'boothVertex', booth: selection.booth, labelIndex: selection.labelIndex,
      vertex: drag.vertex, point: [round(point.x), round(point.y)],
      sourcePath: booth && booth.sourcePath && booth.coordinateIndexes[drag.vertex] != null
        ? { group: booth.sourcePath.group, subpath: booth.sourcePath.subpath, coordinateIndex: booth.coordinateIndexes[drag.vertex] }
        : null
    };
    render();
  } else if (drag.mode === 'roomVertex') {
    preview = {
      kind: 'roomVertex', level: selection.level, venue: selection.venue,
      cell: drag.cell, corner: drag.corner, point: [round(point.x), round(point.y)]
    };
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
  const dx = point.x - finished.startMap.x, dy = point.y - finished.startMap.y;

  if (finished.mode === 'label' && finished.moved) {
    const edit = labelEdit(finished.selection.level, finished.selection.index);
    preview = null;
    await upsertLabelEdit(finished.selection, {
      dx: round((edit ? edit.dx || 0 : 0) + dx),
      dy: round((edit ? edit.dy || 0 : 0) + dy)
    });
  } else if (finished.mode === 'roomLabel' && finished.moved) {
    const edit = roomLabelEdit(finished.selection.level, finished.selection.venue);
    preview = null;
    await upsertLabelEdit(finished.selection, {
      dx: round((edit ? edit.dx || 0 : 0) + dx),
      dy: round((edit ? edit.dy || 0 : 0) + dy)
    });
  } else if (finished.mode === 'boothVertex' && preview) {
    const booth = booths.find((b) => b.booth === selection.booth && b.labelIndex === selection.labelIndex);
    const vertex = finished.vertex;
    const to = preview.point.slice();
    const points = boothPoints(booth);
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
      }
    });
  } else if (finished.mode === 'roomVertex' && preview) {
    const room = base.rooms.levels[selection.level].rooms.find((r) => r.venue === selection.venue);
    const cell = finished.cell, corner = finished.corner, to = preview.point.slice();
    const existing = patch.vertexMoves.find((m) => m.kind === 'room' && m.level === selection.level && m.venue === selection.venue && m.cell === cell && m.corner === corner);
    const from = existing ? existing.from : roomCorner(room.cells[cell], corner);
    preview = null;
    mutate(() => {
      patch.vertexMoves = patch.vertexMoves.filter((m) => !(m.kind === 'room' && m.level === selection.level && m.venue === selection.venue && m.cell === cell && m.corner === corner));
      if (Math.abs(to[0] - from[0]) > 0.001 || Math.abs(to[1] - from[1]) > 0.001) {
        patch.vertexMoves.push({ kind: 'room', level: selection.level, venue: selection.venue, cell, corner, from: from.map(round), to });
      }
    });
  } else if (finished.mode === 'panOrPath' && !finished.moved && $('layerPaths').checked) {
    if (currentLevel === 'exhibit') {
      const hit = hitTestExhibitPath(point);
      if (hit) await select({ kind: 'path', level: 'exhibit', group: hit.group, subpath: hit.subpath, bbox: hit.bbox });
      else { selection = null; render(); }
    } else {
      const target = event.target;
      if (target.dataset && target.dataset.kind === 'level-path') {
        await select({ kind: 'path', level: currentLevel, index: Number(target.dataset.index) });
      } else { selection = null; render(); }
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
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if ((event.key === 'Delete' || event.key === 'Backspace') && selection) {
    event.preventDefault(); deleteSelected();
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
