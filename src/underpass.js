// Road tunnels: from short underpasses below a railway to long ones below a hill, and the open trenches
// in which the streets on both sides run down to them (pure, runs in the tile worker).
// Coordinates are local [east, north] meters.
import { Mesher, densify, offsetLine } from './meshing.js';
import { TUNNEL_H as CLEARANCE } from './roadLines.js';
import { profileSampler } from './streetDetail.js';

const DEPTH = 5; // road surface below the ground above it
const MAX_DEPTH = 7.5; // at the mouth
const LEVEL = 5.5; // further down per layer, where tunnels cross
const GRADES = [0.08, 0.11, 0.15]; // ramps, steeper where there is no room
const MAX_GRADE = 0.2; // of a tunnel between mouths at different heights
const MARGIN = 0.3; // kerb between the carriageway and the trench wall
const OVERLAP = 7; // meters between the middles of two branches
const BESIDE = 4; // the same of two tubes of a tunnel
const PARAPET = 0.9;
const SUNK = 0.02; // meters below ground from which a road needs a trench

/**
 * Decides how deep tunnels and the roads leading into them lie. Works on a network that reaches into
 * the neighbouring tiles, so that both sides of a tile edge come to the same result.
 * tunnels, ground: [{ pts, keys }] cut at tile edges; ground lines with `rail` can't be lowered, nor can
 * the vertices in `level`; edge = vertices on tile edges. tileOf(p) = which tile a point is in,
 * streetAt(vertex id) = height of the streets there where they leave the ground (see grades.js).
 * Tunnels with fewer than two mouths, that span more than two tiles or have no room for their ramps are left out.
 * Returns { tunnels: Map tunnel -> (e, n) => road height, portals: Map "e,n" -> road height,
 * closed: Set of "e,n" where a branch ends underground, sag: Map vertex id -> [meters below ground, grade at which that decreases along the roads] }.
 */
export function planTunnels({ tunnels, ground, level, edge }, heightAt, tileOf, streetAt = () => undefined) {
  const plan = { tunnels: new Map(), portals: new Map(), closed: new Set(), sag: new Map() };
  if (!tunnels.length) return plan;
  const links = new Map();
  for (const l of ground) {
    l.keys.forEach((k, i) => {
      if (!links.has(k)) links.set(k, []);
      for (const j of [i - 1, i + 1]) if (l.keys[j] !== undefined) links.get(k).push({ to: l.keys[j], a: l.pts[i], b: l.pts[j], rail: l.rail });
    });
  }

  for (const groups of sideBySide(connected(tunnels))) if (groups.length < 2 || !solve(groups.flat())) for (const group of groups) solve(group);
  return plan;

  /** Plans tunnels that depend on each other; false when there is no way. */
  function solve(group) {
    const touched = new Set();
    const nodes = new Map(); // vertex id -> node { p, near: [[node, distance]] }
    const all = [];
    const add = (p) => all[all.push({ p, near: [], ground: heightAt(...p) }) - 1];
    const join = (a, b) => {
      const d = Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]) || 0.01;
      a.near.push([b, d]);
      b.near.push([a, d]);
    };
    const lines = group.map((t) => {
      const line = [];
      t.pts.forEach((p, i) => {
        if (!nodes.has(t.keys[i])) nodes.set(t.keys[i], add(p));
        const v = nodes.get(t.keys[i]);
        if (i) {
          const between = densify([t.pts[i - 1], p], 5).slice(1, -1).map(add);
          touched.add(tileOf([(p[0] + t.pts[i - 1][0]) / 2, (p[1] + t.pts[i - 1][1]) / 2]));
          for (const q of [...between, v]) {
            join(line[line.length - 1], q);
            line.push(q);
          }
        } else line.push(v);
      });
      return { t, line, layer: Math.max(1, -(t.layer ?? -1)) };
    });
    // Not where a street above happens to share a vertex with the tunnel passing below it.
    const through = new Set(group.flatMap((t) => t.keys.slice(1, -1)));
    const mouths = [...nodes].filter(([k]) => links.has(k) && !through.has(k));
    for (const [k, v] of mouths) Object.assign(v, { mouth: true, ground: streetAt(k) ?? v.ground });
    if (touched.size > 2 || mouths.length < 2 || [...nodes].some(([k, v]) => v.near.length === 1 && !v.mouth && edge.has(k))) return false;

    // Straight from mouth to mouth, but always covered, and deeper on lower layers.
    relax(all);
    const away = spread(all, (v) => (v.mouth ? 0 : Infinity), 1);
    for (const v of all) v.want = Math.min(v.line, v.ground) - DEPTH;
    for (const { line, layer } of lines) {
      if (layer > 1) for (const v of line) v.want = Math.min(v.want, v.ground - DEPTH - Math.min((layer - 1) * LEVEL, Math.max(0, away.get(v) - 10) * 0.06));
    }
    const grade = Math.max(GRADES[0], 1.05 * Math.max(...all.flatMap((v) => v.near.map(([o, d]) => (d < 1 ? 0 : Math.abs(o.line - v.line) / d)))));
    if (grade > MAX_GRADE) return false;
    const closed = all.filter((v) => v.near.length === 1 && !v.mouth);
    // Where branches overlap beside a fork they lie at the same height.
    lines.forEach(({ line, layer }, i) => {
      for (const o of lines.slice(i + 1)) {
        if (o.layer !== layer) continue;
        for (const a of line) for (const b of o.line) if (a !== b && Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]) < OVERLAP && !a.near.some(([v]) => v === b)) join(a, b);
      }
    });
    const y = spread(all, (v) => v.want, grade);
    const from = new Map(mouths.map(([k, v]) => [k, v.ground - y.get(v)]));
    if (Math.max(...from.values()) > MAX_DEPTH) return false;

    const ramps = GRADES.map((g) => ramp(from, g, new Set(touched))).find((r) => r);
    if (!ramps) return false;
    for (const [k, v] of ramps) if (v[0] > (plan.sag.get(k)?.[0] ?? 0)) plan.sag.set(k, v);
    for (const [, v] of mouths) plan.portals.set(`${v.p}`, y.get(v));
    for (const v of closed) plan.closed.add(`${v.p}`);
    for (const { t, line } of lines) plan.tunnels.set(t, profileSampler(line.map((v) => v.p), line.map((v) => y.get(v)), 0));
    return true;
  }

  /** Depths along the roads from a tunnel's mouths, or null if something that must stay level is in the way. */
  function ramp(from, grade, touched) {
    const out = new Map([...from].map(([k, d]) => [k, [d, grade]]));
    const queue = [...from.keys()];
    if (queue.some((k) => level.has(k))) return null;
    while (queue.length) {
      const k = queue.shift();
      const here = out.get(k)[0];
      const roads = links.get(k) ?? [];
      if (edge.has(k) && roads.length < 2 && !from.has(k)) return null; // goes on where we can't follow
      if (roads.length < 2 && !from.has(k) && here > 1) return null; // ends in a pit
      for (const { to, a, b, rail } of roads) {
        if (rail) return null;
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const half = Math.min(1, here / grade / (len || 1)) / 2;
        touched.add(tileOf([a[0] + (b[0] - a[0]) * half, a[1] + (b[1] - a[1]) * half]));
        if (touched.size > 2) return null;
        const d = here - len * grade;
        if (d <= (out.get(to)?.[0] ?? SUNK)) continue;
        if (level.has(to)) return null;
        out.set(to, [d, grade]);
        queue.push(to);
      }
    }
    return out;
  }
}

/** Sets v.line: heights on straight lines between the mouths, which lie on the ground. */
function relax(all) {
  for (const v of all) v.line = v.ground;
  // Runs of points between junctions are solved exactly, so a few rounds do.
  const away = spread(all, (v) => (v.mouth || v.near.length > 2 ? 0 : Infinity), 1);
  const knots = all.filter((v) => away.get(v) === 0);
  const runs = [];
  for (const k of knots) {
    for (const [first, d] of k.near) {
      const run = [[k, 0], [first, d]];
      while (away.get(run[run.length - 1][0]) !== 0) {
        const [v, s] = run[run.length - 1];
        const next = v.near.find(([o]) => o !== run[run.length - 2][0]);
        if (!next) break;
        run.push([next[0], s + next[1]]);
      }
      runs.push(run);
    }
  }
  const inner = knots.filter((v) => !v.mouth);
  for (let it = 0; it < 200 && inner.length; it++) {
    for (const v of inner) {
      let [sum, w] = [0, 0];
      for (const run of runs) {
        if (run[0][0] !== v) continue;
        const [o, d] = run[run.length - 1];
        [sum, w] = [sum + o.line / d, w + 1 / d];
      }
      if (w) v.line = sum / w;
    }
  }
  for (const run of runs) {
    const [a, [b, L]] = [run[0][0], run[run.length - 1]];
    const end = away.get(b) === 0 ? b.line : a.line; // level into a dead end
    for (const [v, s] of run) if (away.get(v) !== 0) v.line = a.line + ((end - a.line) * s) / L;
  }
}

/** Lowest value reachable from any node, rising by `grade` per meter on the way: Map node -> value. */
function spread(all, value, grade) {
  const out = new Map(all.map((v) => [v, value(v)]));
  const queue = all.filter((v) => out.get(v) < Infinity);
  while (queue.length) {
    const v = queue.pop();
    for (const [o, d] of v.near) {
      const to = out.get(v) + d * grade;
      if (to >= out.get(o) - 1e-6) continue;
      out.set(o, to);
      queue.push(o);
    }
  }
  return out;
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

/** Puts groups together whose tunnels run beside each other on the same layer, closer than they are wide: tubes of one tunnel, that have to be at the same height. */
function sideBySide(groups) {
  const course = groups.map((g) => g.map((t) => ({ layer: t.layer ?? -1, pts: densify(t.pts, 5) })));
  const beside = (a, b) => a.some((s) => b.some((t) => {
    if (s.layer !== t.layer) return false;
    let n = 0;
    for (const p of s.pts) if (t.pts.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < BESIDE)) n++;
    return n > 4; // else they cross
  }));
  const out = [];
  groups.forEach((group, i) => {
    const joined = out.filter((o) => o.some((j) => beside(course[i], course[j])));
    for (const o of joined) out.splice(out.indexOf(o), 1);
    out.push([...joined.flat(), i]);
  });
  return out.map((o) => o.map((i) => groups[i]));
}

const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);

/** The holes that sunken roads leave in everything lying on the ground, and their walls. */
export class Trenches {
  constructor(cell = 16) {
    this.cell = cell;
    this.cells = new Map(); // "x,y" -> [{ ring (CCW), road, open }]
    this.roads = [];
    this.open = new Set(); // numbers of the cells with open holes
  }

  get empty() {
    return !this.roads.length;
  }

  #cellsOf(ring, fn) {
    const c = this.cell;
    const [e, n] = [ring.map((p) => p[0]), ring.map((p) => p[1])];
    for (let x = Math.floor(Math.min(...e) / c); x <= Math.floor(Math.max(...e) / c); x++) {
      for (let y = Math.floor(Math.min(...n) / c); y <= Math.floor(Math.max(...n) / c); y++) fn(`${x},${y}`, x, y);
    }
  }

  /** Quick test: may a triangle (offsets of its corners in a position array) touch a hole? */
  #maybe(pos, a, b, c) {
    const s = this.cell;
    const x0 = Math.floor(Math.min(pos[a], pos[b], pos[c]) / s);
    const x1 = Math.floor(Math.max(pos[a], pos[b], pos[c]) / s);
    const y0 = Math.floor(-Math.max(pos[a + 2], pos[b + 2], pos[c + 2]) / s);
    const y1 = Math.floor(-Math.min(pos[a + 2], pos[b + 2], pos[c + 2]) / s);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) if (this.open.has(x * 65536 + y)) return true;
    return false;
  }

  #addHole(ring, road, open) {
    if (cross(ring[0], ring[1], ring[2]) < 0) ring = [...ring].reverse();
    const hole = { ring, road, open };
    this.#cellsOf(ring, (k, x, y) => {
      (this.cells.get(k) ?? this.cells.set(k, []).get(k)).push(hole);
      if (open) this.open.add(x * 65536 + y);
    });
  }

  /**
   * A road lying sagAt(e, n) below ground (null = a covered tunnel), its surface at yAt(e, n).
   * mouths, closed = which of a tunnel's ends [start, end] come out into the open or are walled up.
   */
  add(line, width, yAt, sagAt = null, mouths = [], closed = []) {
    const pts = densify(line, 3);
    const half = width / 2 + MARGIN;
    const [L, R] = [offsetLine(pts, half), offsetLine(pts, -half)];
    const deep = pts.map((p) => !sagAt || sagAt(...p) > SUNK);
    const road = { pts, L, R, deep, half, yAt, covered: !sagAt, mouths: [0, pts.length - 1].filter((_, end) => mouths[end]), closed: [0, pts.length - 1].filter((_, end) => closed[end]) };
    if (!deep.some(Boolean)) return;
    this.roads.push(road);
    for (let i = 0; i < pts.length - 1; i++) {
      if (deep[i] || deep[i + 1]) this.#addHole([R[i], R[i + 1], L[i + 1], L[i]], road, !!sagAt);
    }
  }

  /** A sunken road of a neighbouring tile: only keeps walls from standing in its way. */
  addForeign(line, width, yAt, sagAt) {
    const pts = densify(line, 3);
    const half = width / 2 + MARGIN;
    const [L, R] = [offsetLine(pts, half), offsetLine(pts, -half)];
    for (let i = 0; i < pts.length - 1; i++) {
      if (sagAt(...pts[i]) > SUNK || sagAt(...pts[i + 1]) > SUNK) this.#addHole([R[i], R[i + 1], L[i + 1], L[i]], { yAt }, false);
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

  /** Is p in the open hole of a road that lies below y? */
  isOpen(p, y) {
    for (const h of this.#near([p])) if (h.road && h.road.yAt(...p) < y && h.ring.every((a, i) => cross(a, h.ring[(i + 1) % h.ring.length], p) > 0)) return true;
    return false;
  }

  /** Is p (at height y) on another sunken road of about the same level? */
  #inside(p, except, y) {
    for (const h of this.#near([p], false)) {
      if (h.road !== except && !(Math.abs((h.road?.yAt(...p) ?? y) - y) > 3) && h.ring.every((a, i) => cross(a, h.ring[(i + 1) % h.ring.length], p) > 0.05)) return true;
    }
    return false;
  }

  /**
   * Cuts the holes out of a triangle: verts = three arrays starting [east, up, -north, ...]. Returns
   * the triangles left, or null when it isn't touched.
   */
  cut(verts) {
    const at = (v) => [v[0], -v[2]];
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
    if (this.empty) return;
    const { pos, uv, col } = m;
    const out = new Mesher();
    for (let i = 0; i < pos.length / 3; i += 3) {
      const vert = (k) => [pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2], uv[k * 2], uv[k * 2 + 1], col[k * 3], col[k * 3 + 1], col[k * 3 + 2]];
      const left = this.#maybe(pos, i * 3, i * 3 + 3, i * 3 + 6) ? this.cut([vert(i), vert(i + 1), vert(i + 2)]) : null;
      if (!left) {
        for (let k = i * 3; k < i * 3 + 9; k++) out.pos.push(pos[k]);
        for (let k = i * 2; k < i * 2 + 6; k++) out.uv.push(uv[k]);
        for (let k = i * 3; k < i * 3 + 9; k++) out.col.push(col[k]);
        continue;
      }
      for (const v of left.flat()) {
        out.pos.push(v[0], v[1], v[2]);
        out.uv.push(v[3], v[4]);
        out.col.push(v[5], v[6], v[7]);
      }
    }
    [m.pos, m.uv, m.col] = [out.pos, out.uv, out.col];
  }

  /** The same for the terrain mesh ({ pos, normal, index }). */
  cutTerrain({ pos, normal, index }) {
    const [p, n, idx] = [[], [], []];
    const base = pos.length / 3;
    for (let i = 0; i < index.length; i += 3) {
      const tri = [0, 1, 2].map((k) => index[i + k]);
      const left = this.#maybe(pos, tri[0] * 3, tri[1] * 3, tri[2] * 3) && this.cut(tri.map((v) => [...pos.subarray(v * 3, v * 3 + 3), ...normal.subarray(v * 3, v * 3 + 3)]));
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
   * tunnels, for a mesh drawn from both sides. block(a, b, bottom, top) registers a wall for the car;
   * roofAt(p, floor) = height a tunnel has to stay below because of the streets above it.
   */
  addWalls(m, heightAt, color, block, roofAt) {
    const ceiling = (p, y) => Math.min(y + CLEARANCE, roofAt(p, y));
    const quad = (a, b, a0, b0, a1, b1) => {
      const q = [[a, a0], [b, b0], [b, b1], [a, a0], [b, b1], [a, a1]];
      for (const [p, y] of q) m.vert(p[0], y, p[1], 0, 0, color);
    };
    for (const road of this.roads) {
      const { pts, L, R, deep, yAt, covered } = road;
      for (const edge of [L, R]) {
        for (let i = 0; i < pts.length - 1; i++) {
          if (!deep[i] && !deep[i + 1]) continue;
          const [y0, y1] = [yAt(...pts[i]), yAt(...pts[i + 1])];
          const at = (t) => [edge[i][0] + (edge[i + 1][0] - edge[i][0]) * t, edge[i][1] + (edge[i + 1][1] - edge[i][1]) * t];
          const opens = (t) => this.#inside(at(t), road, y0); // into another one
          // Finer where another one begins.
          const n = opens(0) === opens(0.5) && opens(0.5) === opens(1) ? 1 : 4;
          for (let j = 0; j < n; j++) {
            if (opens((j + 0.5) / n)) continue;
            const [a, b] = [at(j / n), at((j + 1) / n)];
            const [ya, yb] = [y0 + ((y1 - y0) * j) / n, y0 + ((y1 - y0) * (j + 1)) / n];
            const [ga, gb] = [heightAt(...a), heightAt(...b)];
            const rail = !covered && Math.max(ga - ya, gb - yb) > 0.8 ? PARAPET : 0.03;
            const [ta, tb] = covered ? [ceiling(a, ya), ceiling(b, yb)] : [Math.min(Math.max(ga, ya) + rail, roofAt(a, ya)), Math.min(Math.max(gb, yb) + rail, roofAt(b, yb))]; // no parapet across a street
            quad(a, b, Math.min(ya, ga) - 0.3, Math.min(yb, gb) - 0.3, ta, tb);
            if (covered || rail === PARAPET) block(a, b, Math.min(ya, yb) - 0.5, covered ? Math.min(ta, tb) : Math.max(ta, tb));
          }
        }
      }
      if (!covered) continue;
      for (let i = 0; i < pts.length - 1; i++) {
        const [ya, yb] = [yAt(...pts[i]), yAt(...pts[i + 1])];
        for (const [p, y] of [[L[i], ya], [R[i + 1], yb], [R[i], ya], [L[i], ya], [L[i + 1], yb], [R[i + 1], yb]]) m.vert(p[0], ceiling(p, y), p[1], 0, 0, color);
      }
      for (const i of road.closed) {
        const y = yAt(...pts[i]);
        quad(L[i], R[i], y - 0.3, y - 0.3, y + CLEARANCE, y + CLEARANCE);
        block(L[i], R[i], y - 0.5, y + CLEARANCE);
      }
      for (const i of road.mouths) {
        const floor = yAt(...pts[i]);
        const y = floor + CLEARANCE;
        const [ta, tb] = [L[i], R[i]].map((p) => Math.min(heightAt(...p) + PARAPET, roofAt(p, floor)));
        if (Math.max(ta, tb) <= y) continue;
        quad(L[i], R[i], y, y, ta, tb);
        block(L[i], R[i], y, Math.max(ta, tb));
      }
    }
  }
}
