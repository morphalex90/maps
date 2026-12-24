// How roads relate to each other and to the buildings beside them (pure, runs in the tile worker):
// spatial lookup of carriageways, realistic widths, and bridge decks solved as one connected network.
// Coordinates are local [east, north] meters.
import { densify, offsetLine, polylineLengths } from './meshing.js';
import { profileSampler } from './streetDetail.js';

/** Uniform grid of polyline segments with arbitrary per-line data. */
export class LineIndex {
  constructor(cell = 20) {
    this.cell = cell;
    this.cells = new Map();
  }

  add(pts, data, pad = 0) {
    const c = this.cell;
    for (let i = 0; i < pts.length - 1; i++) {
      const [a, b] = [pts[i], pts[i + 1]];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      const seg = { a, b, len, dir: [dx / len, dy / len], data };
      for (let x = Math.floor((Math.min(a[0], b[0]) - pad) / c); x <= Math.floor((Math.max(a[0], b[0]) + pad) / c); x++) {
        for (let y = Math.floor((Math.min(a[1], b[1]) - pad) / c); y <= Math.floor((Math.max(a[1], b[1]) + pad) / c); y++) {
          const k = `${x},${y}`;
          const list = this.cells.get(k);
          if (list) list.push(seg);
          else this.cells.set(k, [seg]);
        }
      }
    }
  }

  /** fn(seg, distance across the line, position along the segment 0..len, unclamped) near p; may repeat. */
  near(p, r, fn) {
    const c = this.cell;
    for (let x = Math.floor((p[0] - r) / c); x <= Math.floor((p[0] + r) / c); x++) {
      for (let y = Math.floor((p[1] - r) / c); y <= Math.floor((p[1] + r) / c); y++) {
        for (const s of this.cells.get(`${x},${y}`) ?? []) {
          const px = p[0] - s.a[0];
          const py = p[1] - s.a[1];
          fn(s, Math.abs(px * s.dir[1] - py * s.dir[0]), px * s.dir[0] + py * s.dir[1]);
        }
      }
    }
  }
}

const segDist = (s, across, along) => Math.hypot(across, Math.max(0, -along, along - s.len));

/** Points every `step` meters along a polyline: fn(point, direction). */
function sample(pts, step, fn) {
  for (let i = 0; i < pts.length - 1; i++) {
    const [a, b] = [pts[i], pts[i + 1]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.5) continue;
    const n = Math.max(1, Math.round(len / step));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      fn([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], [(b[0] - a[0]) / len, (b[1] - a[1]) / len]);
    }
  }
}

const quantile = (list, q) => list.sort((a, b) => a - b)[Math.floor((list.length - 1) * q)];

const DUAL_MAX = 22; // meters between the centrelines of a dual carriageway
const MIN_WIDTH = 3.2; // narrowest carriageway that still fits the car

/**
 * Carriageway width of one road, from its class width. Halves of a dual carriageway don't overlap
 * each other, and old-town lanes fit between the walls beside them.
 */
export function fitWidth(road, roadIndex, wallIndex) {
  let { width } = road;
  if (road.oneway) {
    const gaps = [];
    sample(road.pts, 15, (p, d) => {
      let gap = Infinity;
      roadIndex.near(p, DUAL_MAX, (s, across, along) => {
        const o = s.data;
        if (o === road || !o.oneway || o.cls !== road.cls || along < 0 || along > s.len || across < 3) return;
        if ((d[0] * s.dir[0] + d[1] * s.dir[1]) * Math.sign(o.oneway * road.oneway) < -0.8) gap = Math.min(gap, across);
      });
      if (gap < DUAL_MAX) gaps.push(gap);
    });
    if (gaps.length) width = Math.min(width, Math.max(5, quantile(gaps, 0.3) - 0.6));
  }
  if (!road.bridge && !road.passage) {
    const free = [];
    sample(road.pts, 8, (p) => {
      let d = width;
      wallIndex.near(p, width / 2 + 1, (s, across, along) => (d = Math.min(d, segDist(s, across, along))));
      free.push(d);
    });
    if (free.length) width = Math.min(width, Math.max(Math.min(width, MIN_WIDTH), 2 * (quantile(free, 0.25) - 0.2)));
  }
  return width;
}

/** True when p lies on the carriageway of another road at the same level (its ends don't bulge). */
export function onOtherRoad(p, road, roadIndex, margin) {
  let hit = false;
  roadIndex.near(p, 8, (s, across, along) => {
    const o = s.data;
    if (hit || o === road || o.minorAccess || o.level !== road.level) return;
    hit = along > 0 && along < s.len && across < o.width / 2 - margin;
  });
  return hit;
}

/** Surface height of an already profiled road under p (null if none): joins roads at junctions. */
export function surfaceUnder(p, profiled) {
  let best = null;
  let bestD = Infinity;
  profiled.near(p, 8, (s, across, along) => {
    const d = segDist(s, across, along);
    const rank = d + (s.data.foot ? 100 : 0); // streets before footpaths
    if (d <= s.data.width / 2 && rank < bestD) [best, bestD] = [s.data, rank];
  });
  return best ? best.exactY(p[0], p[1]) - best.lift : null;
}

// --- Bridges ---------------------------------------------------------------------------------

const LEVEL_H = 5.5; // clearance per OSM layer
const RAMP = 8.4; // meters of ramp per meter of clearance
const ARCH = { road: 0.24, foot: 0.14 }; // clearance of short bridges per meter from their ends
const EDGE_EASE = 60;
const LAYER_BLEND = 40;

const JOIN = 0.8; // meters

/** Bridge ends that touch another bridge between two of its vertices (dropped by the tiler) share a node there. */
function joinLooseEnds(lines, groundKeys) {
  const count = new Map();
  for (const l of lines) for (const k of new Set(l.keys)) count.set(k, (count.get(k) ?? 0) + 1);
  const index = new LineIndex();
  for (const l of lines) index.add(l.pts, l, 1);
  for (const l of lines) {
    for (const [end, i] of [[0, 0], [1, l.pts.length - 1]]) {
      const k = l.keys[i];
      if (l.open[end] || groundKeys.has(k) || count.get(k) > 1) continue;
      const p = l.pts[i];
      let hit = null;
      index.near(p, 1, (s, across, along) => {
        if (s.data !== l && across < JOIN && along > 0 && along < s.len && (!hit || across < hit.across)) hit = { s, across };
      });
      if (!hit) continue;
      const o = hit.s.data;
      const at = o.pts.indexOf(hit.s.b);
      if (at < 1 || o.pts[at - 1] !== hit.s.a) continue; // already split here
      o.pts.splice(at, 0, p);
      o.keys.splice(at, 0, k);
      for (const q of o.edges) if (q.i >= at) q.i++;
      count.set(k, 2);
    }
  }
}

/** Share of the full clearance reached d meters from the ground (0..1). */
const climb = (d, ramp) => Math.sin((Math.PI / 2) * Math.min(1, d / Math.max(1, ramp)));

/**
 * Deck heights for all bridges of a tile. OSM splits viaducts into many ways, so heights are solved
 * on the graph of connected bridge ways: only ends that meet a ground road (or lead nowhere) come
 * down to the terrain; shared nodes and ends beyond the tile stay up.
 *
 * lines: [{ pts, keys, width, layer, foot, lift, open: [start, end], edges }], unclipped; keys = one id per vertex.
 * groundKeys: Set of vertex ids used by lines on the ground.
 * edges = vertices on the tile's edge: [{ i, near }], near = meters along the line to a ground end
 * within the buffer both tiles share (Infinity if none). Heights there only depend on what both
 * tiles know, so the two halves of a bridge meet.
 * Sets line.deckAt(e, n). Returns a Map from landing points ("e,n") to the ground height decks meet there.
 */
export function solveBridges(lines, groundKeys, heightAt) {
  joinLooseEnds(lines, groundKeys);
  const uses = new Map();
  for (const l of lines) for (const k of new Set(l.keys)) uses.set(k, (uses.get(k) ?? 0) + 1);

  // Split every way at the nodes it shares with other bridges.
  const nodes = new Map();
  const node = (k, p) => {
    let v = nodes.get(k);
    if (!v) nodes.set(k, (v = { ground: heightAt(p[0], p[1]), edges: [], dist: Infinity, fixed: false }));
    return v;
  };
  const edges = [];
  for (const l of lines) {
    l.parts = [];
    let from = 0;
    const last = l.pts.length - 1;
    for (let i = 1; i <= last; i++) {
      if (i < last && uses.get(l.keys[i]) < 2 && !l.edges.some((q) => q.i === i)) continue;
      const raw = l.pts.slice(from, i + 1);
      const pts = densify(raw, 6);
      const s = polylineLengths(pts);
      // Highest ground across the deck's width, like the roads it joins (see roadProfile).
      const sides = [pts, offsetLine(pts, l.width / 2), offsetLine(pts, -l.width / 2)];
      const ground = pts.map((_, k) => Math.max(...sides.map((q) => heightAt(q[k][0], q[k][1]))));
      const e = { raw: ground, a: node(l.keys[from], raw[0]), b: node(l.keys[i], raw[raw.length - 1]), pts, s, L: s[s.length - 1] || 0.01, c: LEVEL_H * Math.max(1, l.layer || 1), lift: l.lift, arch: l.foot ? ARCH.foot : ARCH.road };
      for (const q of l.edges) if (q.i === i || q.i === from) (e.border ??= [])[q.i === i ? 1 : 0] = q.near;
      e.a.ground = Math.max(e.a.ground, ground[0]);
      e.b.ground = Math.max(e.b.ground, ground[ground.length - 1]);
      e.a.edges.push(e);
      e.b.edges.push(e);
      edges.push(e);
      l.parts.push(e);
      from = i;
    }
    for (const [i, end] of [[0, 0], [last, 1]]) {
      const v = nodes.get(l.keys[i]);
      if (l.open[end]) v.fixed = true;
      else if (groundKeys.has(l.keys[i]) || uses.get(l.keys[i]) < 2) [v.fixed, v.dist] = [true, 0];
    }
  }

  // Distance along the decks to the nearest point on the ground.
  const queue = [...nodes.values()].filter((v) => v.dist === 0);
  while (queue.length) {
    const v = queue.shift();
    for (const e of v.edges) {
      const o = e.a === v ? e.b : e.a;
      if (v.dist + e.L < o.dist - 1e-6) {
        o.dist = v.dist + e.L;
        queue.push(o);
      }
    }
  }
  // Longest climb available in each connected structure: short bridges only arch a little.
  for (const start of nodes.values()) {
    if (start.reach !== undefined) continue;
    const group = [start];
    start.reach = 0;
    let reach = 0;
    for (const v of group) {
      for (const e of v.edges) {
        reach = Math.max(reach, (e.a.dist + e.b.dist + e.L) / 2);
        for (const o of [e.a, e.b]) if (o.reach === undefined) group.push(Object.assign(o, { reach: 0 }));
      }
    }
    for (const v of group) v.reach = reach;
  }
  // Straight lines between the banks: relax the free nodes, each deck pulling by 1 / length.
  for (const v of nodes.values()) {
    v.base = v.ground;
    v.c = v.edges.reduce((sum, e) => sum + e.c, 0) / v.edges.length;
  }
  const free = [...nodes.values()].filter((v) => !v.fixed);
  for (let it = 0; it < 200; it++) {
    let moved = 0;
    for (const v of free) {
      let sum = 0;
      let w = 0;
      for (const e of v.edges) {
        if (e.a === e.b) continue;
        sum += (e.a === v ? e.b : e.a).base / e.L;
        w += 1 / e.L;
      }
      if (!w) continue;
      moved = Math.max(moved, Math.abs(sum / w - v.base));
      v.base = sum / w;
    }
    if (moved < 0.01) break;
  }

  for (const e of edges) {
    const { a, b, L, s, pts } = e;
    const blend = Math.min(LAYER_BLEND, L / 2);
    const raw = e.raw;
    e.deck = pts.map((_, i) => {
      const u = s[i];
      const c = e.c + (a.c - e.c) * Math.max(0, 1 - u / blend) + (b.c - e.c) * Math.max(0, 1 - (L - u) / blend);
      const up = climb(Math.min(a.dist + u, b.dist + L - u), Math.min(c * RAMP, a.reach));
      // Terrain bumps below the deck are averaged out, except at the nodes other decks share.
      const r = Math.min(20, u, L - u);
      let sum = 0;
      let n = 0;
      for (let j = i; j >= 0 && u - s[j] <= r; j--) [sum, n] = [sum + raw[j], n + 1];
      for (let j = i + 1; j < pts.length && s[j] - u <= r; j++) [sum, n] = [sum + raw[j], n + 1];
      const base = a.base + ((b.base - a.base) * u) / L;
      const clear = Math.min(c, e.arch * a.reach) * up;
      const y = Math.max(base + Math.min(0.6, clear), sum / n + clear, raw[i] + 0.3 * up);
      return (i === 0 ? Math.max(y, a.ground + clear) : i === pts.length - 1 ? Math.max(y, b.ground + clear) : y) + e.lift;
    });
    const end = pts.length - 1;
    const shift = [0, end].map((i, k) => {
      const near = e.border?.[k];
      if (near === undefined) return 0;
      return raw[i] + Math.min(e.c, e.arch * 2 * near) * climb(near, e.c * RAMP) + e.lift - e.deck[i];
    });
    const ease = Math.min(EDGE_EASE, L);
    e.deck = e.deck.map((y, i) => y + shift[0] * Math.max(0, 1 - s[i] / ease) + shift[1] * Math.max(0, 1 - (L - s[i]) / ease));
  }
  for (const l of lines) {
    const join = (key) => l.parts.flatMap((e, i) => (i ? e[key].slice(1) : e[key]));
    l.deckAt = profileSampler(join('pts'), join('deck'), 0);
  }
  const landings = new Map();
  for (const l of lines) {
    for (const i of [0, l.pts.length - 1]) if (nodes.get(l.keys[i]).dist === 0) landings.set(`${l.pts[i]}`, l.deckAt(...l.pts[i]) - l.lift);
  }
  return landings;
}
