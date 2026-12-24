// Underpasses: short road tunnels below a railway or another road, and the open trenches in which the
// streets on both sides run down to them (pure, runs in the tile worker).
// Coordinates are local [east, north] meters.
import { densify, offsetLine, polylineLengths } from './meshing.js';
import { profileSampler } from './streetDetail.js';

export const CLEARANCE = 4.5; // road surface to ceiling
const DEPTH = 5; // road surface below the ground above it
const MAX_DEPTH = 7.5;
const MAX_SPAN = 250; // meters; longer tunnels are real ones, not underpasses
const GRADES = [0.08, 0.11, 0.15]; // ramps, steeper where there is no room
const MARGIN = 0.3; // kerb between the carriageway and the trench wall
const PARAPET = 0.9;
const SUNK = 0.02; // meters below ground from which a road needs a trench

/**
 * Decides which tunnels become underpasses, and how deep the roads around them lie.
 * tunnels, groundLines: [{ pts, keys }], uncut; ground lines with `rail` can't be lowered, nor can the
 * vertices in keepLevel. inside(p) = false near the tile's edge, where the neighbouring tile doesn't
 * know about the ramp. Those without room for their ramps are left out.
 * Returns { tunnels: Map tunnel -> (e, n) => road height, portals: Map "e,n" -> road height,
 * sagOf(line) => (e, n) => meters below the terrain, or null }.
 */
export function planUnderpasses({ tunnels, groundLines, heightAt, keepLevel, inside }) {
  const accepted = new Map();
  const portals = new Map();
  const sag = new Map(); // vertex id -> [meters, grade] of the ramps
  const links = new Map();
  for (const l of tunnels.length ? groundLines : []) {
    l.keys.forEach((k, i) => {
      if (!links.has(k)) links.set(k, []);
      for (const j of [i - 1, i + 1]) if (l.keys[j] !== undefined) links.get(k).push({ to: l.keys[j], a: l.pts[i], b: l.pts[j], rail: l.rail });
    });
  }

  for (const group of connected(tunnels)) {
    const nodes = new Map(); // vertex id -> { p, near: [[node, distance]], y }
    for (const t of group) {
      t.keys.forEach((k, i) => {
        const v = nodes.get(k) ?? { p: t.pts[i], near: [] };
        nodes.set(k, v);
        if (!i) return;
        const o = nodes.get(t.keys[i - 1]);
        const d = Math.hypot(v.p[0] - o.p[0], v.p[1] - o.p[1]) || 0.01;
        v.near.push([o, d]);
        o.near.push([v, d]);
      });
    }
    const all = [...nodes.values()];
    const span = Math.hypot(...[0, 1].map((c) => Math.max(...all.map((v) => v.p[c])) - Math.min(...all.map((v) => v.p[c]))));
    const mouths = [...nodes].filter(([k]) => links.has(k));
    if (span > MAX_SPAN || mouths.length < 2 || !all.every((v) => inside(v.p))) continue;
    if (all.some((v) => v.near.length === 1 && !mouths.some((m) => m[1] === v))) continue; // leads nowhere

    // Straight from mouth to mouth, then as deep as it takes to stay covered.
    for (const v of all) v.y = heightAt(...v.p);
    const free = all.filter((v) => !mouths.some((m) => m[1] === v));
    for (let it = 0; it < 300 && free.length; it++) {
      for (const v of free) v.y = v.near.reduce((sum, [o, d]) => sum + o.y / d, 0) / v.near.reduce((sum, [, d]) => sum + 1 / d, 0);
    }
    let depth = DEPTH;
    for (const t of group) {
      const at = profileSampler(t.pts, t.keys.map((k) => nodes.get(k).y), 0);
      for (const p of densify(t.pts, 5)) depth = Math.max(depth, DEPTH + at(...p) - heightAt(...p));
    }
    if (depth > MAX_DEPTH) continue;

    const ramps = GRADES.map((g) => ramp(mouths.map(([k]) => k), depth, g)).find((r) => r);
    if (!ramps) continue;
    for (const [k, v] of ramps) if (v[0] > (sag.get(k)?.[0] ?? 0)) sag.set(k, v);
    for (const [, v] of mouths) portals.set(`${v.p}`, v.y - depth);
    for (const t of group) accepted.set(t, profileSampler(t.pts, t.keys.map((k) => nodes.get(k).y - depth), 0));
  }

  /** Depths along the roads from a tunnel's mouths, or null if something that must stay level is in the way. */
  function ramp(from, depth, grade) {
    const out = new Map(from.map((k) => [k, [depth, grade]]));
    const queue = [...from];
    if (from.some((k) => keepLevel.has(k))) return null;
    while (queue.length) {
      const k = queue.shift();
      const here = out.get(k)[0];
      for (const { to, a, b, rail } of links.get(k) ?? []) {
        if (rail) return null;
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const reach = Math.min(1, here / grade / (len || 1));
        if (!inside([a[0] + (b[0] - a[0]) * reach, a[1] + (b[1] - a[1]) * reach])) return null;
        const d = here - len * grade;
        if (d <= (out.get(to)?.[0] ?? SUNK)) continue;
        if (keepLevel.has(to)) return null;
        out.set(to, [d, grade]);
        queue.push(to);
      }
    }
    return out;
  }

  const sagOf = ({ pts, keys, rail }) => {
    if (rail || !keys.some((k) => sag.has(k))) return null;
    const line = [];
    const depths = [];
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const [[da, ga], [db, gb]] = [sag.get(keys[i - 1]) ?? [0, 1], sag.get(keys[i]) ?? [0, 1]];
      const piece = densify([a, b], 3);
      const s = polylineLengths(piece);
      const L = s[s.length - 1];
      piece.forEach((p, j) => {
        if (j === 0 && i > 1) return;
        line.push(p);
        depths.push(Math.max(0, da - s[j] * ga, db - (L - s[j]) * gb));
      });
    }
    return profileSampler(line, depths, 0);
  };
  return { tunnels: accepted, portals, sagOf };
}

/** Groups of lines that share vertices. */
function connected(lines) {
  const byKey = new Map();
  for (const l of lines) for (const k of l.keys) (byKey.get(k) ?? byKey.set(k, []).get(k)).push(l);
  const seen = new Set();
  const groups = [];
  for (const l of lines) {
    if (seen.has(l)) continue;
    const group = new Set([l]);
    for (const m of group) for (const k of m.keys) for (const o of byKey.get(k)) group.add(o); // grows while walked
    for (const m of group) seen.add(m);
    groups.push([...group]);
  }
  return groups;
}

const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);

/** The holes that sunken roads leave in everything lying on the ground, and their walls. */
export class Trenches {
  constructor(cell = 16) {
    this.cell = cell;
    this.cells = new Map(); // "x,y" -> [{ ring (CCW), road, open }]
    this.roads = [];
    this.bounds = [Infinity, Infinity, -Infinity, -Infinity]; // of all open holes
  }

  get empty() {
    return !this.roads.length;
  }

  #cellsOf(ring, fn) {
    const c = this.cell;
    const [e, n] = [ring.map((p) => p[0]), ring.map((p) => p[1])];
    for (let x = Math.floor(Math.min(...e) / c); x <= Math.floor(Math.max(...e) / c); x++) {
      for (let y = Math.floor(Math.min(...n) / c); y <= Math.floor(Math.max(...n) / c); y++) fn(`${x},${y}`);
    }
  }

  #addHole(ring, road, open) {
    if (cross(ring[0], ring[1], ring[2]) < 0) ring = [...ring].reverse();
    const hole = { ring, road, open };
    if (open) for (const [e, n] of ring) this.bounds = [Math.min(this.bounds[0], e), Math.min(this.bounds[1], n), Math.max(this.bounds[2], e), Math.max(this.bounds[3], n)];
    this.#cellsOf(ring, (k) => (this.cells.get(k) ?? this.cells.set(k, []).get(k)).push(hole));
  }

  /**
   * A road lying sagAt(e, n) below ground (null = a covered tunnel), its surface at yAt(e, n).
   * mouths = which of a tunnel's ends [start, end] come out into the open.
   */
  add(line, width, yAt, sagAt = null, mouths = []) {
    const pts = densify(line, 3);
    const half = width / 2 + MARGIN;
    const [L, R] = [offsetLine(pts, half), offsetLine(pts, -half)];
    const deep = pts.map((p) => !sagAt || sagAt(...p) > SUNK);
    const road = { pts, L, R, deep, half, yAt, covered: !sagAt, mouths: [0, pts.length - 1].filter((_, end) => mouths[end]) };
    if (!deep.some(Boolean)) return;
    this.roads.push(road);
    for (let i = 0; i < pts.length - 1; i++) {
      if (deep[i] || deep[i + 1]) this.#addHole([R[i], R[i + 1], L[i + 1], L[i]], road, !!sagAt);
    }
  }

  /** Rounds off a sunken road's end, where it meets another at an angle. */
  addEnd(p, width) {
    const r = width / 2 + MARGIN;
    this.#addHole(Array.from({ length: 8 }, (_, i) => [p[0] + r * Math.cos((i * Math.PI) / 4), p[1] + r * Math.sin((i * Math.PI) / 4)]), null, true);
  }

  /** Holes touching a bounding box. */
  #near(ring, openOnly = true) {
    const out = new Set();
    this.#cellsOf(ring, (k) => {
      for (const h of this.cells.get(k) ?? []) if (h.open || !openOnly) out.add(h);
    });
    return out;
  }

  touches(pts, pad) {
    return densify(pts, 6).some(([e, n]) => this.#near([[e - pad, n - pad], [e + pad, n + pad]]).size);
  }

  #inside(p, except) {
    for (const h of this.#near([p], false)) {
      if (h.road !== except && h.ring.every((a, i) => cross(a, h.ring[(i + 1) % h.ring.length], p) > 0.05)) return true;
    }
    return false;
  }

  /**
   * Cuts the holes out of a triangle: verts = three arrays starting [east, up, -north, ...]. Returns
   * the triangles left, or null when it isn't touched.
   */
  cut(verts) {
    const at = (v) => [v[0], -v[2]];
    const b = this.bounds;
    const [e, n] = [verts.map((v) => v[0]), verts.map((v) => -v[2])];
    if (Math.max(...e) < b[0] || Math.min(...e) > b[2] || Math.max(...n) < b[1] || Math.min(...n) > b[3]) return null;
    const holes = this.#near(verts.map(at));
    if (!holes.size) return null;
    let polys = [verts];
    let touched = false;
    for (const { ring } of holes) {
      const next = [];
      for (const poly of polys) {
        const outside = [];
        let rest = poly;
        for (let i = 0; i < ring.length && rest.length > 2; i++) {
          const side = rest.map((v) => cross(ring[i], ring[(i + 1) % ring.length], at(v)));
          const [inn, out] = [[], []];
          rest.forEach((v, k) => {
            const m = (k + 1) % rest.length;
            if (side[k] >= 0) inn.push(v);
            if (side[k] <= 0) out.push(v);
            if (side[k] * side[m] < 0) {
              const t = side[k] / (side[k] - side[m]);
              const q = v.map((c, j) => c + (rest[m][j] - c) * t);
              inn.push(q);
              out.push(q);
            }
          });
          if (out.length > 2 && side.some((s) => s < 0)) outside.push(out);
          rest = side.some((s) => s > 0) ? inn : [];
        }
        if (rest.length > 2) {
          touched = true;
          next.push(...outside);
        } else next.push(poly);
      }
      polys = next;
    }
    return touched ? polys.flatMap((p) => p.slice(2).map((v, i) => [p[0], p[i + 1], v])) : null;
  }

  /** Cuts the holes out of what a Mesher holds. */
  cutMesher(m) {
    const [pos, uv, col] = [m.pos, m.uv, m.col];
    if (this.empty) return;
    [m.pos, m.uv, m.col] = [[], [], []];
    for (let i = 0; i < pos.length / 3; i += 3) {
      const vert = (k) => [pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2], uv[k * 2], uv[k * 2 + 1], col[k * 3], col[k * 3 + 1], col[k * 3 + 2]];
      const tri = [vert(i), vert(i + 1), vert(i + 2)];
      for (const v of (this.cut(tri) ?? [tri]).flat()) {
        m.pos.push(v[0], v[1], v[2]);
        m.uv.push(v[3], v[4]);
        m.col.push(v[5], v[6], v[7]);
      }
    }
  }

  /** The same for the terrain mesh ({ pos, normal, index }). */
  cutTerrain({ pos, normal, index }) {
    const [p, n, idx] = [[], [], []];
    const base = pos.length / 3;
    for (let i = 0; i < index.length; i += 3) {
      const tri = [0, 1, 2].map((k) => index[i + k]);
      const left = this.cut(tri.map((v) => [...pos.subarray(v * 3, v * 3 + 3), ...normal.subarray(v * 3, v * 3 + 3)]));
      if (!left) {
        idx.push(...tri);
        continue;
      }
      for (const v of left.flat()) {
        idx.push(base + p.length / 3);
        p.push(v[0], v[1], v[2]);
        n.push(v[3], v[4], v[5]);
      }
    }
    const join = (a, b) => {
      const out = new Float32Array(a.length + b.length);
      out.set(a);
      out.set(b, a.length);
      return out;
    };
    return { pos: join(pos, p), normal: join(normal, n), index: new Uint32Array(idx) };
  }

  /**
   * Retaining walls with a parapet along the trenches, and the walls, ceilings and mouths of the
   * tunnels, for a mesh drawn from both sides. block(a, b, bottom, top) registers a wall for the car.
   */
  addWalls(m, heightAt, color, block) {
    const quad = (a, b, a0, b0, a1, b1) => {
      const q = [[a, a0], [b, b0], [b, b1], [a, a0], [b, b1], [a, a1]];
      for (const [p, y] of q) m.vert(p[0], y, p[1], 0, 0, color);
    };
    for (const road of this.roads) {
      const { pts, L, R, deep, yAt, covered } = road;
      for (const edge of [L, R]) {
        for (let i = 0; i < pts.length - 1; i++) {
          if (!deep[i] && !deep[i + 1]) continue;
          const [a, b] = [edge[i], edge[i + 1]];
          if (this.#inside([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], road)) continue; // opens into another one
          const [ya, yb] = [yAt(...pts[i]), yAt(...pts[i + 1])];
          const [ga, gb] = [heightAt(...a), heightAt(...b)];
          const rail = !covered && Math.max(ga - ya, gb - yb) > 0.8 ? PARAPET : 0.03;
          const [ta, tb] = covered ? [ya + CLEARANCE, yb + CLEARANCE] : [Math.max(ga, ya) + rail, Math.max(gb, yb) + rail];
          quad(a, b, Math.min(ya, ga) - 0.3, Math.min(yb, gb) - 0.3, ta, tb);
          if (covered || rail === PARAPET) block(a, b, Math.min(ya, yb) - 0.5, Math.max(ta, tb));
        }
      }
      if (!covered) continue;
      for (let i = 0; i < pts.length - 1; i++) {
        const [ya, yb] = [yAt(...pts[i]) + CLEARANCE, yAt(...pts[i + 1]) + CLEARANCE];
        for (const [p, y] of [[L[i], ya], [R[i + 1], yb], [R[i], ya], [L[i], ya], [L[i + 1], yb], [R[i + 1], yb]]) m.vert(p[0], y, p[1], 0, 0, color);
      }
      for (const i of road.mouths) {
        const y = yAt(...pts[i]) + CLEARANCE;
        const [ta, tb] = [heightAt(...L[i]) + PARAPET, heightAt(...R[i]) + PARAPET];
        quad(L[i], R[i], y, y, ta, tb);
        block(L[i], R[i], y, Math.max(ta, tb));
      }
    }
  }
}
