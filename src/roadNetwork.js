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

/**
 * Builds crossed(p, dir, layer) = level (0 = ground) of the highest road or railway passing under a
 * deck of that layer at p, or null. Lines merging at a shallow angle don't count.
 */
export function crossingLevels(groundLines, bridgeLines) {
  const index = new LineIndex();
  for (const l of groundLines) index.add(l.pts, 0);
  for (const l of bridgeLines) if (l.kind !== 'foot') index.add(l.pts, Math.max(1, l.layer ?? 1));
  return (p, d, layer) => {
    let level = null;
    index.near(p, 7, (seg, across, along) => {
      if (seg.data >= layer || across > 7 || along < 0 || along > seg.len) return;
      if (Math.abs(d[0] * seg.dir[1] - d[1] * seg.dir[0]) > 0.35) level = Math.max(level ?? 0, seg.data);
    });
    return level;
  };
}

// --- Bridges ---------------------------------------------------------------------------------

const LEVEL_H = 5.5; // clearance per OSM layer
const HEADROOM = 5.3; // deck surface above a road or railway it crosses
const GRADE = { road: 0.07, rail: 0.04, foot: 0.2 }; // steepest climb of a deck above the line between its banks
const CREST_GRADE = { road: 0.1, rail: 0.06, foot: 0.35 }; // steepest a deck follows the ground below it
const MAX_RAISE = 3; // meters a landing may be built up so a short overpass clears what it crosses
const APPROACH = 0.07; // grade of the embankments leading up to raised landings
const SINK_GRADE = 0.12; // grade at which roads come down to a deck they can't pass below
const LAYER_BLEND = 40;

const JOIN = 1.5; // meters

/**
 * Lines ending on another one between two of its vertices (the tiler dropped the one at the junction)
 * share a vertex there. Ends that are `open` or in endKeys are left alone.
 */
export function joinLooseEnds(lines, endKeys = new Set()) {
  const count = new Map();
  for (const l of lines) for (const k of new Set(l.keys)) count.set(k, (count.get(k) ?? 0) + 1);
  const index = new LineIndex();
  for (const l of lines) index.add(l.pts, l, 2);
  for (const l of lines) {
    for (const [end, i] of [[0, 0], [1, l.pts.length - 1]]) {
      const k = l.keys[i];
      if (l.open[end] || endKeys.has(k) || count.get(k) > 1) continue;
      const p = l.pts[i];
      let hit = null;
      index.near(p, 2, (s, across, along) => {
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

/**
 * Decks keep a drivable grade through ground that rises above them (hillsides, or buildings baked into
 * the elevation data): lowers what is steeper, which then lies in a cutting.
 */
function cutCrests(edges) {
  for (const e of edges) e.steepest = Math.max(CREST_GRADE[e.kind], (1.05 * Math.abs(e.b.base - e.a.base)) / e.L);
  for (let pass = 0; pass < 12; pass++) {
    let moved = 0;
    for (const e of edges) {
      const { deck, s, a, b, lift } = e;
      const last = deck.length - 1;
      const lower = (i, y) => {
        if (y >= deck[i] - 0.01) return;
        moved = Math.max(moved, deck[i] - y);
        deck[i] = y;
      };
      for (const [i, v] of [[0, a], [last, b]]) if (v.low !== undefined) lower(i, v.low + lift);
      for (let i = 1; i <= last; i++) lower(i, deck[i - 1] + (s[i] - s[i - 1]) * e.steepest);
      for (let i = last - 1; i >= 0; i--) lower(i, deck[i + 1] + (s[i + 1] - s[i]) * e.steepest);
      for (const [i, v] of [[0, a], [last, b]]) v.low = Math.min(v.low ?? Infinity, deck[i] - lift);
    }
    if (pass && moved < 0.02) break;
  }
}

/**
 * Decks span the dips in the ground below: raises the low stretches until none is steeper than its
 * grade, as far as the climb from the landings allows. Works across the nodes bridges share.
 */
function fillSags(edges) {
  for (let pass = 0; pass < 12; pass++) {
    let moved = 0;
    for (const e of edges) {
      const { deck, s, a, b, L, lift } = e;
      const last = deck.length - 1;
      const raise = (i, y) => {
        const cap = Math.min(a.cap + s[i] * e.grade, b.cap + (L - s[i]) * e.grade) + lift;
        const to = Math.min(y, cap);
        if (to <= deck[i] + 0.01) return;
        moved = Math.max(moved, to - deck[i]);
        deck[i] = to;
      };
      for (const [i, v] of [[0, a], [last, b]]) if (v.top !== undefined && v.dist !== 0) raise(i, v.top + lift);
      for (let i = 1; i <= last; i++) raise(i, deck[i - 1] - (s[i] - s[i - 1]) * e.grade);
      for (let i = last - 1; i >= 0; i--) raise(i, deck[i + 1] - (s[i + 1] - s[i]) * e.grade);
      for (const [i, v] of [[0, a], [last, b]]) v.top = Math.max(v.top ?? -Infinity, deck[i] - lift);
    }
    if (pass && moved < 0.02) break;
  }
}

/**
 * Deck heights for all bridges of a tile. OSM splits viaducts into many ways, so heights are solved
 * on the graph of connected bridge ways: only ends that meet a ground road (or lead nowhere) come
 * down to the terrain; shared nodes and ends beyond the tile stay up.
 *
 * lines: [{ pts, keys, width, layer, kind ('road' | 'rail' | 'foot'), lift, open: [start, end], edges }], unclipped; keys = one id per vertex.
 * groundKeys: Set of vertex ids used by lines on the ground.
 * edges = vertices on the tile's edge: [{ i, y }], y = height the neighbouring tile has there too, so
 * the two halves of a bridge meet (undefined if unknown).
 * crossed(p, dir, layer) = level (0 = ground) of the highest road or railway passing under a deck at p, or null.
 * mayRaise(p) = false where a neighbouring tile couldn't know about a raised landing.
 * Sets line.deckAt(e, n), and line.sagAt(e, n) = meters it lies below ground where it's in a cutting
 * (else null). Returns a Map from vertex id to { at: "e,n", y, raise } for every landing:
 * the ground height decks meet there and how far that is above the terrain.
 */
export function solveBridges(lines, groundKeys, heightAt, crossed, mayRaise) {
  joinLooseEnds(lines, groundKeys);
  const uses = new Map();
  for (const l of lines) for (const k of new Set(l.keys)) uses.set(k, (uses.get(k) ?? 0) + 1);

  // Split every way at the nodes it shares with other bridges.
  const nodes = new Map();
  const node = (k, p) => {
    let v = nodes.get(k);
    if (!v) nodes.set(k, (v = { p, raise: 0, ground: heightAt(p[0], p[1]), edges: [], dist: Infinity, fixed: false }));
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
      const e = { raw: ground, a: node(l.keys[from], raw[0]), b: node(l.keys[i], raw[raw.length - 1]), pts, s, L: s[s.length - 1] || 0.01, c: LEVEL_H * Math.max(1, l.layer || 1), lift: l.lift, kind: l.kind, grade: GRADE[l.kind], layer: Math.max(1, l.layer || 1) };
      for (const q of l.edges) if (q.y !== undefined && (q.i === i || q.i === from)) Object.assign(q.i === i ? e.b : e.a, { fixed: true, given: q.y });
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

  // Highest each deck can be, climbing at its grade from the landings (`from` = the nearest one).
  const climbFromLandings = () => {
    const known = (v) => v.dist === 0 || v.given !== undefined;
    for (const v of nodes.values()) [v.cap, v.from] = v.given !== undefined ? [v.given, null] : v.dist === 0 ? [v.ground + v.raise, v] : [Infinity, null];
    const queue = [...nodes.values()].filter(known);
    while (queue.length) {
      const v = queue.shift();
      for (const e of v.edges) {
        const o = e.a === v ? e.b : e.a;
        const cap = v.cap + e.L * e.grade;
        if (!known(o) && cap < o.cap - 1e-6) {
          [o.cap, o.from] = [cap, v.from];
          queue.push(o);
        }
      }
    }
  };
  climbFromLandings();
  // Short overpasses can't climb high enough on their own: build up the ground they start from.
  const raises = new Map();
  for (const e of edges) {
    if (e.kind === 'foot') continue;
    for (let i = 1; i < e.pts.length - 1; i++) {
      const [p, q] = [e.pts[i - 1], e.pts[i + 1]];
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      const level = crossed(e.pts[i], [(q[0] - p[0]) / len, (q[1] - p[1]) / len], e.layer);
      if (level === null) continue;
      const need = heightAt(...e.pts[i]) + HEADROOM + level * LEVEL_H;
      for (const [v, d] of [[e.a, e.s[i]], [e.b, e.L - e.s[i]]]) {
        const short = need - (v.cap + d * e.grade);
        if (v.from && short > 0 && mayRaise(v.from.p)) raises.set(v.from, Math.min(MAX_RAISE, Math.max(short, raises.get(v.from) ?? 0)));
      }
    }
  }
  for (const [v, r] of raises) v.raise = r;
  climbFromLandings();

  // Straight lines between the banks: relax the free nodes, each deck pulling by 1 / length.
  for (const v of nodes.values()) {
    v.base = v.given ?? v.ground + v.raise;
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
      // Terrain bumps below the deck are averaged out, except at the nodes other decks share.
      const r = Math.min(20, u, L - u);
      let sum = 0;
      let n = 0;
      for (let j = i; j >= 0 && u - s[j] <= r; j--) [sum, n] = [sum + raw[j], n + 1];
      for (let j = i + 1; j < pts.length && s[j] - u <= r; j++) [sum, n] = [sum + raw[j], n + 1];
      const base = a.base + ((b.base - a.base) * u) / L;
      const cap = Math.min(a.cap + u * e.grade, b.cap + (L - u) * e.grade);
      return Math.max(base, Math.min(sum / n + c, cap));
    });
    // Round off the crests and dips, then keep clear of the ground.
    for (let k = 0; k < 4; k++) e.deck = e.deck.map((y, i, d) => (i && i < d.length - 1 ? (d[i - 1] + 2 * y + d[i + 1]) / 4 : y));
    const end = e.deck.length - 1;
    e.deck = e.deck.map((y, i) => (((i ? i === end && b : a) || {}).given ?? Math.max(y, raw[i] + Math.min(0.3, 0.1 * Math.min(s[i], L - s[i])))) + e.lift);
  }
  cutCrests(edges);
  fillSags(edges);
  for (const l of lines) {
    const join = (key) => l.parts.flatMap((e, i) => (i ? e[key].slice(1) : e[key]));
    const [pts, deck, raw] = [join('pts'), join('deck'), join('raw')];
    l.deckAt = profileSampler(pts, deck, 0);
    const depth = deck.map((y, i) => raw[i] - y + l.lift + 0.05);
    l.sagAt = depth.some((d) => d > 0.1) ? profileSampler(pts, depth, 0) : null;
  }
  const landings = new Map();
  for (const l of lines) {
    for (const i of [0, l.pts.length - 1]) {
      const v = nodes.get(l.keys[i]);
      if (v.dist === 0) landings.set(l.keys[i], { at: `${l.pts[i]}`, y: l.deckAt(...l.pts[i]) - l.lift, raise: v.raise });
    }
  }
  return landings;
}

/**
 * Embankments: how far the vertices of the ground roads around raised landings are lifted, falling
 * off along the roads. lines: [{ pts, keys }]. Returns a Map from vertex id to [meters, grade].
 */
export function spreadRaises(landings, lines) {
  const raise = new Map();
  for (const [k, { raise: r }] of landings) if (r > 0.05) raise.set(k, r);
  return spreadAlong(raise, lines, APPROACH);
}

/** Map vertex id -> meters, falling off by `grade` along the lines: Map vertex id -> [meters, grade]. */
function spreadAlong(values, lines, grade) {
  if (!values.size) return values;
  const links = new Map();
  const link = (k, o, d) => (links.get(k) ?? links.set(k, []).get(k)).push([o, d]);
  for (const { pts, keys } of lines) {
    for (let i = 1; i < pts.length; i++) {
      const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      link(keys[i], keys[i - 1], d);
      link(keys[i - 1], keys[i], d);
    }
  }
  const queue = [...values.keys()];
  while (queue.length) {
    const k = queue.shift();
    for (const [o, d] of links.get(k) ?? []) {
      const r = values.get(k) - d * grade;
      if (r > (values.get(o) ?? 0) + 1e-6) {
        values.set(o, r);
        queue.push(o);
      }
    }
  }
  return new Map([...values].map(([k, r]) => [k, [r, grade]]));
}

/**
 * Roads that cross a bridge deck lying in a cutting can't pass below it: they come down to its level.
 * Adds a vertex to those lines there. lines: [{ pts, keys }] on the ground; reachable(p, meters) = false
 * where a neighbouring tile would have to know.
 * Returns a Map from vertex id to [meters below ground, grade] like spreadRaises.
 */
export function sinkCrossings(bridgeLines, lines, reachable) {
  const cuts = new LineIndex();
  for (const l of bridgeLines) if (l.sagAt && l.kind !== 'foot') cuts.add(l.pts, l);
  const depth = new Map();
  if (!cuts.cells.size) return depth;
  for (const l of lines) {
    for (let i = 1; i < l.pts.length; i++) {
      const [a, b] = [l.pts[i - 1], l.pts[i]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      let best = null;
      for (let s = 0; s <= len; s += 10) {
        cuts.near([a[0] + ((b[0] - a[0]) * s) / len, a[1] + ((b[1] - a[1]) * s) / len], 10, ({ a: c, dir, len: size, data }) => {
          const cross = (b[0] - a[0]) * dir[1] - (b[1] - a[1]) * dir[0];
          if (Math.abs(cross) < 0.2 * len) return;
          const u = ((c[0] - a[0]) * dir[1] - (c[1] - a[1]) * dir[0]) / cross;
          const v = ((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / cross;
          if (u * len < 0.5 || (1 - u) * len < 0.5 || v < 0 || v > size) return;
          const p = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
          const d = data.sagAt(...p);
          if (d > 0.3 && d > (best?.d ?? 0) && reachable(p, d / SINK_GRADE)) best = { p, d };
        });
      }
      if (!best) continue;
      const k = `cut ${best.p}`;
      l.pts.splice(i, 0, best.p);
      l.keys.splice(i, 0, k);
      depth.set(k, best.d);
      i++;
    }
  }
  return spreadAlong(depth, lines, SINK_GRADE);
}

/**
 * Heights that fall off along the roads from some vertices: values = Map vertex id -> [meters, grade].
 * Returns (e, n) => meters along the line { pts, keys }, or null when it's level all the way.
 */
export function slopeAlong({ pts, keys }, values) {
  if (!keys.some((k) => values.has(k))) return null;
  const line = [];
  const heights = [];
  for (let i = 1; i < pts.length; i++) {
    const [[va, ga], [vb, gb]] = [values.get(keys[i - 1]) ?? [0, 1], values.get(keys[i]) ?? [0, 1]];
    const piece = densify([pts[i - 1], pts[i]], 3);
    const s = polylineLengths(piece);
    const L = s[s.length - 1];
    piece.forEach((p, j) => {
      if (j === 0 && i > 1) return;
      line.push(p);
      heights.push(Math.max(0, va - s[j] * ga, vb - (L - s[j]) * gb));
    });
  }
  return profileSampler(line, heights, 0);
}
