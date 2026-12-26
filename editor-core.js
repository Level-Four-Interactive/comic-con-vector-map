'use strict';

/*
 * Pure logic for the Comic-Con vector map editor: patch shape, path
 * geometry, and plain-language descriptions of patch operations.
 *
 * Loaded as a classic script in the browser (exposes `EditorCore`) and
 * requireable from Node for tests. No DOM access in this file.
 */
(function (global) {
  function round(n) { return Math.round(n * 1000) / 1000; }

  function emptyPatch() {
    return {
      version: 1,
      event: 'cci26',
      deletions: { paths: [], labels: [], booths: [], rooms: [] },
      labelEdits: [],
      vertexMoves: [],
      rotations: [],
      cellEdits: [],
      pathEdits: []
    };
  }

  function normalizePatch(input) {
    const p = Object.assign(emptyPatch(), input || {});
    p.deletions = Object.assign({ paths: [], labels: [], booths: [], rooms: [] }, p.deletions || {});
    p.labelEdits = Array.isArray(p.labelEdits) ? p.labelEdits : [];
    p.vertexMoves = Array.isArray(p.vertexMoves) ? p.vertexMoves : [];
    p.rotations = Array.isArray(p.rotations) ? p.rotations : [];
    p.cellEdits = Array.isArray(p.cellEdits) ? p.cellEdits : [];
    p.pathEdits = Array.isArray(p.pathEdits) ? p.pathEdits : [];
    return p;
  }

  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
  }

  function splitSubpaths(d) {
    const starts = [];
    for (let i = 0; i < d.length; i++) {
      if (d[i] === 'M' && (i === 0 || !/[A-Za-z]/.test(d[i - 1]))) starts.push(i);
    }
    return starts.map((s, i) => d.slice(s, i + 1 < starts.length ? starts[i + 1] : d.length).trim()).filter(Boolean);
  }

  function numbersIn(d) {
    return (String(d).match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi) || []).map(Number);
  }

  function bboxOf(d) {
    const nums = numbersIn(d);
    if (nums.length < 2) return [0, 0, 0, 0];
    const xs = [], ys = [];
    for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  function parsePoints(d) {
    const tokens = String(d).match(/[MLHVCSQTAZ]|-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi) || [];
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
    return String(d).replace(/(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)\s*,\s*(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)/gi, (m) => {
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

  /* ---- Path geometry ---- */

  // Parse an SVG path `d` string into absolute segments:
  //   {cmd: 'M'|'L'|'C'|'Z', pts: [[x, y], ...]}
  // H/V become L, relative (lowercase) commands become absolute, implicit
  // coordinate pairs after M become L, and repeated L/C/H/V groups are
  // expanded into one segment each.
  function parsePathSegments(d) {
    const tokens = String(d).match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || [];
    const segments = [];
    let i = 0;
    let cmd = null;          // current command letter as written
    let cur = [0, 0];        // current point
    let subpathStart = [0, 0];

    function isCommand(tok) { return /^[A-Za-z]$/.test(tok); }
    function nextNumber() {
      if (i >= tokens.length || isCommand(tokens[i])) {
        throw new Error(`Malformed path data: expected a number in "${d}"`);
      }
      return Number(tokens[i++]);
    }
    function hasNumber() { return i < tokens.length && !isCommand(tokens[i]); }

    while (i < tokens.length) {
      if (isCommand(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z' || cmd === 'z') {
          segments.push({ cmd: 'Z', pts: [] });
          cur = subpathStart.slice();
          cmd = null;
          continue;
        }
      }
      if (!cmd) throw new Error(`Malformed path data: coordinates without a command in "${d}"`);
      const relative = cmd === cmd.toLowerCase();
      const upper = cmd.toUpperCase();
      if (!hasNumber()) throw new Error(`Malformed path data: ${cmd} without coordinates in "${d}"`);

      if (upper === 'M') {
        let first = true;
        while (hasNumber()) {
          let x = nextNumber(), y = nextNumber();
          if (relative) { x += cur[0]; y += cur[1]; }
          if (first) {
            segments.push({ cmd: 'M', pts: [[x, y]] });
            subpathStart = [x, y];
            first = false;
          } else {
            segments.push({ cmd: 'L', pts: [[x, y]] });
          }
          cur = [x, y];
        }
      } else if (upper === 'L') {
        while (hasNumber()) {
          let x = nextNumber(), y = nextNumber();
          if (relative) { x += cur[0]; y += cur[1]; }
          segments.push({ cmd: 'L', pts: [[x, y]] });
          cur = [x, y];
        }
      } else if (upper === 'H') {
        while (hasNumber()) {
          let x = nextNumber();
          if (relative) x += cur[0];
          cur = [x, cur[1]];
          segments.push({ cmd: 'L', pts: [cur.slice()] });
        }
      } else if (upper === 'V') {
        while (hasNumber()) {
          let y = nextNumber();
          if (relative) y += cur[1];
          cur = [cur[0], y];
          segments.push({ cmd: 'L', pts: [cur.slice()] });
        }
      } else if (upper === 'C') {
        while (hasNumber()) {
          const pts = [];
          for (let k = 0; k < 3; k++) {
            let x = nextNumber(), y = nextNumber();
            if (relative) { x += cur[0]; y += cur[1]; }
            pts.push([x, y]);
          }
          segments.push({ cmd: 'C', pts });
          cur = pts[2].slice();
        }
      } else {
        throw new Error(`Unsupported path command "${cmd}" in "${d}"`);
      }
    }
    return segments;
  }

  function formatNumber(n) {
    let r = Math.round(n * 1000) / 1000;
    if (Object.is(r, -0)) r = 0;
    let s = r.toFixed(3);
    if (s.indexOf('.') !== -1) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }

  function serializePathSegments(segments) {
    return segments.map((seg) => {
      if (seg.cmd === 'Z') return 'Z';
      const pts = seg.pts.map((p) => `${formatNumber(p[0])},${formatNumber(p[1])}`).join(' ');
      return `${seg.cmd} ${pts}`;
    }).join(' ');
  }

  function transformPathD(d, fn) {
    const segments = parsePathSegments(d).map((seg) => ({
      cmd: seg.cmd,
      pts: seg.pts.map((p) => fn(p.slice()))
    }));
    return serializePathSegments(segments);
  }

  function rotatePoint(point, center, degrees) {
    const rad = degrees * Math.PI / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const dx = point[0] - center[0], dy = point[1] - center[1];
    return [center[0] + dx * cos - dy * sin, center[1] + dx * sin + dy * cos];
  }

  function translatePoint(point, dx, dy) {
    return [point[0] + dx, point[1] + dy];
  }

  // Flatten segments to editable vertices. `seg`/`pt` index into the
  // segment list and that segment's pts; role is move/line/control/end.
  function pathVertices(segments) {
    const vertices = [];
    segments.forEach((seg, segIndex) => {
      seg.pts.forEach((point, ptIndex) => {
        let role;
        if (seg.cmd === 'M') role = 'move';
        else if (seg.cmd === 'L') role = 'line';
        else if (seg.cmd === 'C') role = ptIndex < 2 ? 'control' : 'end';
        else role = 'line';
        vertices.push({ seg: segIndex, pt: ptIndex, point: point.slice(), role });
      });
    });
    return vertices;
  }

  // Return a new segment list with one vertex deleted, or null when the
  // vertex is not deletable:
  //  - C control points are not deletable; deleting a C end point deletes
  //    the whole C segment.
  //  - Deleting an M converts the following L into the new M.
  //  - The result must keep at least an M plus one drawing (L/C) segment.
  function deletePathVertex(segments, segIndex, ptIndex) {
    const seg = segments[segIndex];
    if (!seg || !seg.pts[ptIndex]) return null;
    let result;
    if (seg.cmd === 'C') {
      if (ptIndex < 2) return null;
      result = segments.filter((_, i) => i !== segIndex);
    } else if (seg.cmd === 'M') {
      const next = segments[segIndex + 1];
      if (!next || next.cmd !== 'L') return null;
      result = segments
        .filter((_, i) => i !== segIndex)
        .map((s, i) => (i === segIndex ? { cmd: 'M', pts: s.pts.map((p) => p.slice()) } : s));
    } else if (seg.cmd === 'L') {
      result = segments.filter((_, i) => i !== segIndex);
    } else {
      return null;
    }
    const hasMove = result.some((s) => s.cmd === 'M');
    const hasDrawing = result.some((s) => s.cmd === 'L' || s.cmd === 'C');
    if (!hasMove || !hasDrawing || result.length < 2) return null;
    return result.map((s) => ({ cmd: s.cmd, pts: s.pts.map((p) => p.slice()) }));
  }

  function bboxOfPoints(points) {
    if (!points || !points.length) return [0, 0, 0, 0];
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  // Room cell rect [x1, y1, x2, y2] -> polygon TL, TR, BR, BL.
  function polygonFromRect(rect) {
    return [
      [rect[0], rect[1]],
      [rect[2], rect[1]],
      [rect[2], rect[3]],
      [rect[0], rect[3]]
    ];
  }

  // Bbox of a rect [x1, y1, x2, y2] (normalized) or of a polygon's points.
  function rectBbox(rectOrPolygon) {
    if (Array.isArray(rectOrPolygon) && rectOrPolygon.length === 4 &&
        rectOrPolygon.every((v) => typeof v === 'number')) {
      const r = rectOrPolygon;
      return [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
    }
    return bboxOfPoints(rectOrPolygon);
  }

  function polygonArea(polygon) {
    let sum = 0;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      sum += (polygon[j][0] + polygon[i][0]) * (polygon[j][1] - polygon[i][1]);
    }
    return sum / 2;
  }

  function bboxCenter(bbox) {
    return [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
  }

  /* ---- Patch operations ---- */

  function allOps(p) {
    const patch = normalizePatch(p);
    return [
      ...patch.deletions.paths.map((op) => ({ type: 'pathDeletion', op })),
      ...patch.deletions.labels.map((op) => ({ type: 'labelDeletion', op })),
      ...patch.deletions.booths.map((op) => ({ type: 'boothDeletion', op })),
      ...patch.deletions.rooms.map((op) => ({ type: 'roomDeletion', op })),
      ...patch.labelEdits.map((op) => ({ type: 'labelEdit', op })),
      ...patch.vertexMoves.map((op) => ({ type: 'vertexMove', op })),
      ...patch.rotations.map((op) => ({ type: 'rotation', op })),
      ...patch.cellEdits.map((op) => ({ type: 'cellEdit', op })),
      ...patch.pathEdits.map((op) => ({ type: 'pathEdit', op }))
    ];
  }

  function formatDegrees(degrees) {
    return `${round(degrees)}°`;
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
    if (type === 'rotation') {
      const by = `by ${formatDegrees(op.degrees)}`;
      if (op.kind === 'layer') return `Rotate ${op.level} ${op.layer} layer ${by}`;
      if (op.kind === 'path') return op.level === 'exhibit'
        ? `Rotate Exhibit Hall path group ${op.group}, subpath ${op.subpath} ${by}`
        : `Rotate ${op.level} path #${op.index} ${by}`;
      if (op.kind === 'label') return `Rotate ${op.level} label #${op.index} ${by}`;
      if (op.kind === 'roomLabel') return `Rotate ${op.venue} label ${by}`;
      if (op.kind === 'booth') return `Rotate booth ${op.booth} ${by}`;
      if (op.kind === 'room') return `Rotate ${op.venue} ${by}`;
      return `Rotate ${op.kind} ${by}`;
    }
    if (type === 'cellEdit') {
      if (op.action === 'add') return `Add cell to ${op.venue}`;
      if (op.addedId != null) {
        return op.action === 'remove'
          ? `Remove added cell from ${op.venue}`
          : `Move added cell of ${op.venue}`;
      }
      return op.action === 'remove'
        ? `Remove cell ${op.cell} from ${op.venue}`
        : `Move cell ${op.cell} of ${op.venue}`;
    }
    if (type === 'pathEdit') return op.level === 'exhibit'
      ? `Edit Exhibit Hall path group ${op.group}, subpath ${op.subpath} vertices`
      : `Edit ${op.level} path #${op.index} vertices`;
    return type;
  }

  const EditorCore = {
    round,
    emptyPatch,
    normalizePatch,
    canonical,
    splitSubpaths,
    numbersIn,
    bboxOf,
    parsePoints,
    isSimplePairPath,
    replaceCoordinatePair,
    pointInPolygon,
    parsePathSegments,
    serializePathSegments,
    transformPathD,
    rotatePoint,
    translatePoint,
    pathVertices,
    deletePathVertex,
    bboxOfPoints,
    polygonFromRect,
    rectBbox,
    polygonArea,
    bboxCenter,
    allOps,
    describeOp
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = EditorCore;
  }
  global.EditorCore = EditorCore;
})(typeof globalThis !== 'undefined' ? globalThis : this);
