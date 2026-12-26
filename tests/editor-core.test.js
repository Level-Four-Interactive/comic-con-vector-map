'use strict';

/* Node tests for editor-core.js — no dependencies.
 * Run from the editor directory: node tests/editor-core.test.js
 */

const assert = require('node:assert');
const core = require('../editor-core.js');

const {
  parsePathSegments, serializePathSegments, transformPathD,
  rotatePoint, translatePoint, pathVertices, deletePathVertex,
  bboxOfPoints, polygonFromRect, rectBbox, polygonArea, bboxCenter,
  emptyPatch, normalizePatch, allOps, describeOp, pointInPolygon
} = core;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}`);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}
function approx(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected}`);
}
function approxPoint(actual, expected, eps = 1e-9) {
  approx(actual[0], expected[0], eps);
  approx(actual[1], expected[1], eps);
}

/* ---- parse / serialize ---- */

test('parse/serialize round-trip M L Z', () => {
  const d = 'M 10,20 L 30,20 L 30,40 Z';
  assert.strictEqual(serializePathSegments(parsePathSegments(d)), d);
});

test('H/V become L', () => {
  assert.strictEqual(
    serializePathSegments(parsePathSegments('M718.97,121.57 H754.63 V142.94 H718.97 Z')),
    'M 718.97,121.57 L 754.63,121.57 L 754.63,142.94 L 718.97,142.94 Z');
});

test('C segments round-trip, repeated C groups expand', () => {
  const d = 'M 0,0 C 1,2 3,4 5,6 7,8 9,10 11,12 L 20,20';
  assert.strictEqual(
    serializePathSegments(parsePathSegments(d)),
    'M 0,0 C 1,2 3,4 5,6 C 7,8 9,10 11,12 L 20,20');
});

test('implicit pairs after M become L; repeated L expands', () => {
  assert.strictEqual(
    serializePathSegments(parsePathSegments('M 0,0 10,0 10,10 L 20,10 20,20')),
    'M 0,0 L 10,0 L 10,10 L 20,10 L 20,20');
});

test('relative commands convert to absolute', () => {
  assert.strictEqual(
    serializePathSegments(parsePathSegments('m 10,10 l 5,0 h 5 v 5 c 1,1 2,2 3,3 z')),
    'M 10,10 L 15,10 L 20,10 L 20,15 C 21,16 22,17 23,18 Z');
});

test('relative m implicit pairs are relative line-tos', () => {
  assert.strictEqual(
    serializePathSegments(parsePathSegments('M 100,100 m 10,0 5,5')),
    'M 100,100 M 110,100 L 115,105');
});

test('serialize rounds to 3 decimals, trims zeros, normalizes -0', () => {
  assert.strictEqual(
    serializePathSegments([
      { cmd: 'M', pts: [[1.23456, -0.0001]] },
      { cmd: 'L', pts: [[2.5, 3.0]] },
      { cmd: 'Z', pts: [] }
    ]),
    'M 1.235,0 L 2.5,3 Z');
});

test('multiple subpaths parse', () => {
  const segs = parsePathSegments('M 0,0 L 1,1 M 5,5 L 6,6 Z');
  assert.deepStrictEqual(segs.map((s) => s.cmd), ['M', 'L', 'M', 'L', 'Z']);
});

/* ---- geometry math ---- */

test('rotatePoint 90 degrees around a center', () => {
  approxPoint(rotatePoint([10, 0], [0, 0], 90), [0, 10]);
  approxPoint(rotatePoint([12, 5], [10, 5], 180), [8, 5]);
  approxPoint(rotatePoint([3, 4], [3, 4], 37), [3, 4]);
  approxPoint(rotatePoint([10, 0], [0, 0], -90), [0, -10]);
});

test('translatePoint', () => {
  assert.deepStrictEqual(translatePoint([1, 2], 3, -4), [4, -2]);
});

test('transformPathD rotates every point including controls', () => {
  const d = transformPathD('M 10,0 L 20,0 C 20,5 25,5 30,0 Z',
    (p) => rotatePoint(p, [0, 0], 90));
  assert.strictEqual(d, 'M 0,10 L 0,20 C -5,20 -5,25 0,30 Z');
});

test('transformPathD translate', () => {
  assert.strictEqual(
    transformPathD('M 1,2 L 3,4', (p) => translatePoint(p, 10, -1)),
    'M 11,1 L 13,3');
});

/* ---- vertices ---- */

test('pathVertices roles', () => {
  const verts = pathVertices(parsePathSegments('M 0,0 L 10,0 C 1,1 2,2 3,3 Z'));
  assert.deepStrictEqual(verts.map((v) => v.role), ['move', 'line', 'control', 'control', 'end']);
  assert.deepStrictEqual(verts.map((v) => [v.seg, v.pt]), [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2]]);
  assert.deepStrictEqual(verts[1].point, [10, 0]);
});

test('deletePathVertex removes an L', () => {
  const segs = parsePathSegments('M 0,0 L 10,0 L 10,10 Z');
  assert.strictEqual(serializePathSegments(deletePathVertex(segs, 1, 0)), 'M 0,0 L 10,10 Z');
});

test('deletePathVertex on M converts next L to M', () => {
  const segs = parsePathSegments('M 0,0 L 10,0 L 10,10 Z');
  assert.strictEqual(serializePathSegments(deletePathVertex(segs, 0, 0)), 'M 10,0 L 10,10 Z');
});

test('deletePathVertex on C end deletes whole C', () => {
  const segs = parsePathSegments('M 0,0 C 1,1 2,2 3,3 L 10,10');
  assert.strictEqual(serializePathSegments(deletePathVertex(segs, 1, 2)), 'M 0,0 L 10,10');
});

test('deletePathVertex refuses C control points', () => {
  const segs = parsePathSegments('M 0,0 C 1,1 2,2 3,3 L 10,10');
  assert.strictEqual(deletePathVertex(segs, 1, 0), null);
  assert.strictEqual(deletePathVertex(segs, 1, 1), null);
});

test('deletePathVertex keeps at least M plus one drawing segment', () => {
  assert.strictEqual(deletePathVertex(parsePathSegments('M 0,0 L 10,0'), 1, 0), null);
  assert.strictEqual(deletePathVertex(parsePathSegments('M 0,0 L 10,0 Z'), 1, 0), null);
  assert.strictEqual(deletePathVertex(parsePathSegments('M 0,0 L 10,0'), 0, 0), null);
  assert.strictEqual(deletePathVertex(parsePathSegments('M 0,0 C 1,1 2,2 3,3'), 1, 2), null);
});

test('deletePathVertex refuses M followed by C and bad indexes', () => {
  const segs = parsePathSegments('M 0,0 C 1,1 2,2 3,3 L 10,10');
  assert.strictEqual(deletePathVertex(segs, 0, 0), null);
  assert.strictEqual(deletePathVertex(segs, 99, 0), null);
  assert.strictEqual(deletePathVertex(segs, 1, 99), null);
});

/* ---- cell polygon helpers ---- */

test('polygonFromRect is TL TR BR BL', () => {
  assert.deepStrictEqual(polygonFromRect([10, 20, 30, 40]),
    [[10, 20], [30, 20], [30, 40], [10, 40]]);
});

test('rectBbox normalizes rects and accepts polygons', () => {
  assert.deepStrictEqual(rectBbox([30, 40, 10, 20]), [10, 20, 30, 40]);
  assert.deepStrictEqual(rectBbox([[10, 20], [30, 20], [30, 40], [10, 40]]), [10, 20, 30, 40]);
});

test('bboxOfPoints and bboxCenter', () => {
  assert.deepStrictEqual(bboxOfPoints([[5, -1], [2, 9], [7, 3]]), [2, -1, 7, 9]);
  assert.deepStrictEqual(bboxOfPoints([]), [0, 0, 0, 0]);
  assert.deepStrictEqual(bboxCenter([2, -1, 7, 9]), [4.5, 4]);
});

test('polygonArea sign and magnitude', () => {
  approx(Math.abs(polygonArea(polygonFromRect([0, 0, 10, 4]))), 40);
});

test('pointInPolygon still works after the move to core', () => {
  const square = polygonFromRect([0, 0, 10, 10]);
  assert.strictEqual(pointInPolygon([5, 5], square), true);
  assert.strictEqual(pointInPolygon([15, 5], square), false);
});

/* ---- patch shape ---- */

test('emptyPatch includes the new arrays', () => {
  const p = emptyPatch();
  assert.deepStrictEqual(p.rotations, []);
  assert.deepStrictEqual(p.cellEdits, []);
  assert.deepStrictEqual(p.pathEdits, []);
});

test('normalizePatch defaults new keys for old patches', () => {
  const old = {
    version: 1, event: 'cci26',
    deletions: { paths: [], labels: [], booths: [], rooms: [] },
    labelEdits: [{ level: 'exhibit', index: 1 }],
    vertexMoves: []
  };
  const p = normalizePatch(old);
  assert.deepStrictEqual(p.rotations, []);
  assert.deepStrictEqual(p.cellEdits, []);
  assert.deepStrictEqual(p.pathEdits, []);
  assert.strictEqual(p.labelEdits.length, 1);
});

test('normalizePatch tolerates junk and preserves new ops', () => {
  assert.deepStrictEqual(normalizePatch(null).rotations, []);
  assert.deepStrictEqual(normalizePatch({ rotations: 'nope' }).rotations, []);
  const rot = { kind: 'room', level: 'upper', venue: 'Room 6A', center: [1, 2], degrees: 15 };
  assert.deepStrictEqual(normalizePatch({ rotations: [rot] }).rotations, [rot]);
});

/* ---- allOps / describeOp ---- */

test('allOps includes new op types', () => {
  const p = emptyPatch();
  p.rotations.push({ kind: 'layer', level: 'upper', layer: 'paths', center: [396, 306], degrees: -5 });
  p.cellEdits.push({ level: 'upper', venue: 'Room 6BCF', action: 'add', id: 'cell-1', polygon: [[0, 0], [1, 0], [1, 1], [0, 1]] });
  p.pathEdits.push({ level: 'upper', index: 45, fingerprint: 'abc', d: 'M 0,0 L 1,1' });
  assert.deepStrictEqual(allOps(p).map((x) => x.type), ['rotation', 'cellEdit', 'pathEdit']);
});

test('describeOp rotation variants', () => {
  assert.strictEqual(
    describeOp('rotation', { kind: 'room', level: 'upper', venue: 'Room 6A', center: [0, 0], degrees: 15 }),
    'Rotate Room 6A by 15°');
  assert.strictEqual(
    describeOp('rotation', { kind: 'layer', level: 'upper', layer: 'paths', center: [0, 0], degrees: -5 }),
    'Rotate upper paths layer by -5°');
  assert.strictEqual(
    describeOp('rotation', { kind: 'booth', level: 'exhibit', booth: '2329', labelIndex: 3, center: [0, 0], degrees: 2.5 }),
    'Rotate booth 2329 by 2.5°');
  assert.strictEqual(
    describeOp('rotation', { kind: 'roomLabel', level: 'upper', venue: 'Room 6A', center: [0, 0], degrees: 90 }),
    'Rotate Room 6A label by 90°');
  assert.strictEqual(
    describeOp('rotation', { kind: 'label', level: 'exhibit', index: 7, fingerprint: 'x', center: [0, 0], degrees: -15 }),
    'Rotate exhibit label #7 by -15°');
  assert.strictEqual(
    describeOp('rotation', { kind: 'path', level: 'upper', index: 45, fingerprint: 'x', center: [0, 0], degrees: 10 }),
    'Rotate upper path #45 by 10°');
  assert.strictEqual(
    describeOp('rotation', { kind: 'path', level: 'exhibit', group: 2, subpath: 3, fingerprint: 'x', center: [0, 0], degrees: 10 }),
    'Rotate Exhibit Hall path group 2, subpath 3 by 10°');
});

test('describeOp cellEdit variants', () => {
  assert.strictEqual(
    describeOp('cellEdit', { level: 'upper', venue: 'Room 6BCF', action: 'add', id: 'c1', polygon: [] }),
    'Add cell to Room 6BCF');
  assert.strictEqual(
    describeOp('cellEdit', { level: 'upper', venue: 'Room 6BCF', action: 'remove', cell: 2, from: [] }),
    'Remove cell 2 from Room 6BCF');
  assert.strictEqual(
    describeOp('cellEdit', { level: 'upper', venue: 'Room 6BCF', action: 'move', cell: 1, from: [], polygon: [] }),
    'Move cell 1 of Room 6BCF');
  assert.strictEqual(
    describeOp('cellEdit', { level: 'upper', venue: 'Room 6BCF', action: 'remove', addedId: 'c1' }),
    'Remove added cell from Room 6BCF');
  assert.strictEqual(
    describeOp('cellEdit', { level: 'upper', venue: 'Room 6BCF', action: 'move', addedId: 'c1', polygon: [] }),
    'Move added cell of Room 6BCF');
});

test('describeOp pathEdit variants', () => {
  assert.strictEqual(
    describeOp('pathEdit', { level: 'upper', index: 45, fingerprint: 'x', d: 'M 0,0 L 1,1' }),
    'Edit upper path #45 vertices');
  assert.strictEqual(
    describeOp('pathEdit', { level: 'exhibit', group: 2, subpath: 3, fingerprint: 'x', d: 'M 0,0 L 1,1' }),
    'Edit Exhibit Hall path group 2, subpath 3 vertices');
});

test('describeOp existing ops unchanged', () => {
  assert.strictEqual(
    describeOp('vertexMove', { kind: 'room', level: 'upper', venue: 'Room 6A', cell: 0, corner: 1, from: [0, 0], to: [1, 2] }),
    'Move Room 6A cell 0 corner 1 to (1, 2)');
  assert.strictEqual(
    describeOp('labelEdit', { level: 'exhibit', index: 3, from: 'A', to: 'B', dx: 0, dy: 0 }),
    'exhibit label #3: rename “A” to “B”');
});

console.log(`\n${passed} tests passed${process.exitCode ? ' (with failures above)' : ''}`);
