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

const d2 = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2;

/** Emits a CCW triangle, recursively halving its longest edge while longer than maxEdge. */
function emitTriangle(m, a, b, c, yAt, color, maxEdge, depth) {
  if (maxEdge > 0 && depth < 12) {
    const ab = d2(a, b);
    const bc = d2(b, c);
    const ca = d2(c, a);
    const longest = Math.max(ab, bc, ca);
    if (longest > maxEdge * maxEdge) {
      // Split the longest edge at its midpoint; both halves keep CCW order.
      if (longest === ab) {
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        emitTriangle(m, a, mid, c, yAt, color, maxEdge, depth + 1);
        emitTriangle(m, mid, b, c, yAt, color, maxEdge, depth + 1);
      } else if (longest === bc) {
        const mid = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
        emitTriangle(m, a, b, mid, yAt, color, maxEdge, depth + 1);
        emitTriangle(m, a, mid, c, yAt, color, maxEdge, depth + 1);
      } else {
        const mid = [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2];
        emitTriangle(m, a, b, mid, yAt, color, maxEdge, depth + 1);
        emitTriangle(m, mid, b, c, yAt, color, maxEdge, depth + 1);
      }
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
export function addWalls(m, rings, bottom, top, color, { uSpacing = 4, floorH = FLOOR_H, vOrigin = bottom, plain = false } = {}) {
  const v0 = plain ? 0.02 : (bottom - vOrigin) / floorH;
  const v1 = plain ? 0.02 : (top - vOrigin) / floorH;
  const spacing = plain ? Infinity : uSpacing;
  for (const ring of rings) {
    let u = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const ua = u / spacing;
      u += Math.hypot(b[0] - a[0], b[1] - a[1]);
      const ub = u / spacing;
      m.vert(a[0], bottom, a[1], ua, v0, color);
      m.vert(b[0], bottom, b[1], ub, v0, color);
      m.vert(b[0], top, b[1], ub, v1, color);
      m.vert(a[0], bottom, a[1], ua, v0, color);
      m.vert(b[0], top, b[1], ub, v1, color);
      m.vert(a[0], top, a[1], ua, v1, color);
    }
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
