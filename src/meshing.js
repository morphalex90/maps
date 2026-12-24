// Pure mesh-building helpers (no DOM): used inside the tile worker.
// Input points are local [east, north] meters; output is world space (x = east, y = up, z = -north).
import { Color, ShapeUtils, Vector2 } from 'three';

export const FLOOR_H = 3.2;

const c = (hex) => new Color(hex);
export const COLORS = {
  road: c('#4a4c50'),
  foot: c('#bdb3a3'),
  plaza: c('#cbbfa9'),
  park: c('#7fa65a'),
  wood: c('#557a3c'),
  water: c('#4f86b8'),
  pool: c('#45c3dd'),
  poolside: c('#e4ded2'),
  sand: c('#d9c998'),
  rock: c('#9b968d'),
  ice: c('#e8eff3'),
  farmland: c('#a9ac6b'),
  wetland: c('#6f8f66'),
  pitch: c('#6fae62'),
  apron: c('#8d8f91'),
  taxiway: c('#6a6c70'),
  runway: c('#3f4145'),
  kerb: c('#a3a19b'),
};

export const hash01 = (n) => {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
};

/** Accumulates non-indexed triangles with uv + vertex color; finish() returns typed arrays with flat normals. */
export class Mesher {
  pos = [];
  uv = [];
  col = [];

  vert(east, y, north, u, v, color) {
    this.pos.push(east, y, -north);
    this.uv.push(u, v);
    this.col.push(color.r, color.g, color.b);
  }

  append(other) {
    for (const key of ['pos', 'uv', 'col']) for (const v of other[key]) this[key].push(v);
  }

  finish() {
    const pos = new Float32Array(this.pos);
    const normal = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 9) {
      const ux = pos[i + 3] - pos[i];
      const uy = pos[i + 4] - pos[i + 1];
      const uz = pos[i + 5] - pos[i + 2];
      const vx = pos[i + 6] - pos[i];
      const vy = pos[i + 7] - pos[i + 1];
      const vz = pos[i + 8] - pos[i + 2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;
      for (let k = 0; k < 9; k += 3) {
        normal[i + k] = nx;
        normal[i + k + 1] = ny;
        normal[i + k + 2] = nz;
      }
    }
    return { pos, normal, uv: new Float32Array(this.uv), col: new Float32Array(this.col) };
  }
}

/**
 * Polygon (outer CCW, holes CW) facing up. `y` is a number or a (east, north) => height function;
 * with maxEdge > 0 triangles are split until no edge is longer, so the surface can follow terrain.
 */
export function fillPolygon(m, { outer, holes }, y, color, maxEdge = 0) {
  const yAt = typeof y === 'function' ? y : () => y;
  const toV = (p) => new Vector2(p[0], p[1]);
  const faces = ShapeUtils.triangulateShape(outer.map(toV), holes.map((h) => h.map(toV)));
  const all = [...outer, ...holes.flat()];
  for (const [i, j, k] of faces) {
    const a = all[i];
    let b = all[j];
    let d = all[k];
    if ((b[0] - a[0]) * (d[1] - a[1]) - (b[1] - a[1]) * (d[0] - a[0]) < 0) [b, d] = [d, b];
    emitTriangle(m, a, b, d, yAt, color, maxEdge, 0);
  }
}

const MIN_EDGE = 2;
const MAX_BEND = 0.04;
const middle = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

/** Is an edge too long, or does the ground bend away from it? Triangles on both sides find the same. */
function splits(a, b, yAt, maxEdge) {
  const len2 = (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
  if (len2 > maxEdge * maxEdge) return true;
  if (len2 <= MIN_EDGE * MIN_EDGE) return false;
  const m = middle(a, b);
  return Math.abs(yAt(m[0], m[1]) - (yAt(a[0], a[1]) + yAt(b[0], b[1])) / 2) > MAX_BEND;
}

/**
 * Emits a CCW triangle, halving its edges until none is longer than maxEdge and all follow the surface.
 * Each edge decides on its own whether it is split, so neighbouring triangles share all their vertices
 * and no cracks open between them.
 */
function emitTriangle(m, a, b, c, yAt, color, maxEdge, depth) {
  if (maxEdge > 0 && depth < 12) {
    const next = (p, q, r) => emitTriangle(m, p, q, r, yAt, color, maxEdge, depth + 1);
    const cut = [splits(a, b, yAt, maxEdge), splits(b, c, yAt, maxEdge), splits(c, a, yAt, maxEdge)];
    const count = cut[0] + cut[1] + cut[2];
    if (count) {
      // Turn the triangle so that a-b is split, and with two split edges c-a is the whole one.
      const turn = count === 2 ? (cut.indexOf(false) + 1) % 3 : cut.indexOf(true);
      [a, b, c] = [[a, b, c], [b, c, a], [c, a, b]][turn];
      const ab = middle(a, b);
      if (count === 1) {
        next(a, ab, c);
        next(ab, b, c);
        return;
      }
      const bc = middle(b, c);
      next(ab, b, bc);
      if (count === 2) {
        next(a, ab, bc);
        next(a, bc, c);
        return;
      }
      const ca = middle(c, a);
      next(a, ab, ca);
      next(ca, bc, c);
      next(ab, bc, ca);
      return;
    }
    const mid = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
    const flat = (yAt(a[0], a[1]) + yAt(b[0], b[1]) + yAt(c[0], c[1])) / 3;
    if (Math.abs(yAt(mid[0], mid[1]) - flat) > MAX_BEND) {
      for (const [p, q] of [[a, b], [b, c], [c, a]]) for (const v of [p, q, mid]) m.vert(v[0], yAt(v[0], v[1]), v[1], v[0] / 8, v[1] / 8, color);
      return;
    }
  }
  for (const p of [a, b, c]) m.vert(p[0], yAt(p[0], p[1]), p[1], p[0] / 8, p[1] / 8, color);
}

/**
 * Vertical walls for every ring edge, outward facing (outer CCW, holes CW), from y = bottom to top.
 * Texture mapping: u = distance along the wall / uSpacing, v = (y - vOrigin) / floorH,
 * so one texture tile = one window bay of one floor. `plain` samples a window-free texel.
 */
export function addWalls(m, rings, bottom, top, color, { uSpacing = 4, floorH = FLOOR_H, vOrigin = bottom, plain = false, openings = null, openTop = 0 } = {}) {
  if (openings) {
    // Archways: below openTop only the stretches between the openings are walled.
    const split = Math.min(top, Math.max(bottom, openTop));
    if (split > bottom) wallBand(m, rings, bottom, split, color, { uSpacing, floorH, vOrigin, plain, openings });
    if (top > split) wallBand(m, rings, split, top, color, { uSpacing, floorH, vOrigin, plain });
  } else {
    wallBand(m, rings, bottom, top, color, { uSpacing, floorH, vOrigin, plain });
  }
}

/** The parts of 0..1 not covered by the [t0, t1] intervals. */
export function gaps(intervals) {
  const out = [];
  let t = 0;
  for (const [a, b] of [...intervals].sort((p, q) => p[0] - q[0])) {
    if (a > t) out.push([t, a]);
    t = Math.max(t, b);
  }
  if (t < 1) out.push([t, 1]);
  return out;
}

const WHOLE = [[0, 1]];

function wallBand(m, rings, bottom, top, color, { uSpacing, floorH, vOrigin, plain, openings = null }) {
  const v0 = plain ? 0.02 : (bottom - vOrigin) / floorH;
  const v1 = plain ? 0.02 : (top - vOrigin) / floorH;
  const spacing = plain ? Infinity : uSpacing;
  for (const ring of rings) {
    let u = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const cut = openings?.(a, b);
      for (const [t0, t1] of cut?.length ? gaps(cut) : WHOLE) {
        const p = t0 === 0 ? a : [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const q = t1 === 1 ? b : [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        const ua = (u + len * t0) / spacing;
        const ub = (u + len * t1) / spacing;
        m.vert(p[0], bottom, p[1], ua, v0, color);
        m.vert(q[0], bottom, q[1], ub, v0, color);
        m.vert(q[0], top, q[1], ub, v1, color);
        m.vert(p[0], bottom, p[1], ua, v0, color);
        m.vert(q[0], top, q[1], ub, v1, color);
        m.vert(p[0], top, p[1], ua, v1, color);
      }
      u += len;
    }
  }
}

/** Distance from the start to every vertex of a polyline. */
export function polylineLengths(pts) {
  const s = [0];
  for (let i = 1; i < pts.length; i++) s.push(s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return s;
}

/** Half disc rounding off the end of a strip: p = end point, d = unit direction pointing out of it. */
export function addEndCap(m, p, d, radius, y, color) {
  const at = (a) => [p[0] + radius * (d[0] * Math.cos(a) - d[1] * Math.sin(a)), p[1] + radius * (d[1] * Math.cos(a) + d[0] * Math.sin(a))];
  const N = 6;
  for (let i = 0; i < N; i++) {
    const a = at(-Math.PI / 2 + (Math.PI * i) / N);
    const b = at(-Math.PI / 2 + (Math.PI * (i + 1)) / N);
    for (const q of [p, a, b]) m.vert(q[0], y, q[1], 0, 0, color);
  }
}

/** Polyline shifted sideways by d meters (positive = left of travel), with mitered joints. */
export function offsetLine(pts, d) {
  const n = pts.length;
  const out = [];
  const dir = (a, b) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
  };
  for (let i = 0; i < n; i++) {
    const prev = i > 0 ? dir(pts[i - 1], pts[i]) : null;
    const next = i < n - 1 ? dir(pts[i], pts[i + 1]) : null;
    let t = prev && next ? [prev[0] + next[0], prev[1] + next[1]] : prev || next;
    const len = Math.hypot(t[0], t[1]);
    t = len > 1e-6 ? [t[0] / len, t[1] / len] : prev || next;
    const scale = prev && next ? 1 / Math.max(0.35, t[0] * prev[0] + t[1] * prev[1]) : 1;
    out.push([pts[i][0] - t[1] * d * scale, pts[i][1] + t[0] * d * scale]);
  }
  return out;
}

/** Strip along a polyline, draped on yAt(east, north). flip = facing down (bridge undersides). */
export function addRibbon(m, line, width, yAt, color, flip = false) {
  const pts = densify(line, 6);
  if (pts.length < 2) return;
  const L = offsetLine(pts, width / 2);
  const R = offsetLine(pts, -width / 2);
  for (let i = 0; i < pts.length - 1; i++) {
    const quad = flip
      ? [L[i], R[i + 1], R[i], L[i], L[i + 1], R[i + 1]]
      : [L[i], R[i], R[i + 1], L[i], R[i + 1], L[i + 1]];
    for (const p of quad) m.vert(p[0], yAt(p[0], p[1]), p[1], 0, 0, color);
  }
}

/** Inserts points so no segment is longer than maxLen (lets flat strips follow terrain). */
export function densify(pts, maxLen) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / maxLen);
    for (let s = 1; s < steps; s++) out.push([a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps]);
    out.push(b);
  }
  return out;
}
