// How roads relate to each other and to the buildings beside them (pure, runs in the tile worker):
// spatial lookup of carriageways, realistic widths, and bridge decks solved as one connected network.
// Coordinates are local [east, north] meters.
import { densify, offsetLine, polylineLengths } from './meshing.js';
import { profileSampler, roadProfile } from './streetDetail.js';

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

export const segDist = (s, across, along) => Math.hypot(across, Math.max(0, -along, along - s.len));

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
 * each other, nor do a road in a trench and the street along its edge, and old-town lanes fit between the walls beside them.
 */
export function fitWidth(road, roadIndex, wallIndex) {
  let { width } = road;
  const beside = (counts, least) => {
    const gaps = [];
    let n = 0;
    sample(road.pts, 15, (p, d) => {
      let gap = Infinity;
      n++;
      roadIndex.near(p, DUAL_MAX, (s, across, along) => {
        const o = s.data;
        if (o === road || along < 0 || along > s.len || across < 3) return;
        if (counts(o, d[0] * s.dir[0] + d[1] * s.dir[1])) gap = Math.min(gap, across);
      });
      if (gap < DUAL_MAX) gaps.push(gap);
    });
    if (gaps.length > n * least) width = Math.min(width, Math.max(5, quantile(gaps, 0.3) - 0.6));
  };
  if (road.oneway) beside((o, along) => o.oneway && o.cls === road.cls && along * Math.sign(o.oneway * road.oneway) < -0.8, 0);
  if (!road.bridge && !road.passage && !road.underpass) {
    beside((o, along) => !o.bridge && !o.passage && !o.underpass && !o.aisle && (o.layer < 0) !== (road.layer < 0) && Math.abs(along) > 0.95, 0.5);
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

const NUDGE = 1.6; // meters a street may move away from a house
const NUDGE_EASE = 20; // meters along the street over which it does

/**
 * Moves streets whose edge runs into a house sideways, as far as there is room on the other side: their
 * width is only a guess. Lines meeting a moved vertex follow. streets = widest first, others = lines that
 * only follow; isFixed(p) = vertices that have to stay. Changes the `pts` of the lines.
 */
export function avoidWalls(streets, others, walls, isFixed) {
  const moved = new Map(); // vertex -> [dx, dy], once a street has passed through it
  for (const r of [...streets, ...others]) {
    const half = r.width / 2 + 0.3;
    const pts = densify(r.pts, 5);
    const s = polylineLengths(pts);
    const vertices = new Set(r.pts.map(String));
    const normals = pts.map((_, i) => {
      const [p, q] = [pts[Math.max(0, i - 1)], pts[Math.min(pts.length - 1, i + 1)]];
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      return [-(q[1] - p[1]) / len, (q[0] - p[0]) / len];
    });
    // How far each point would like to go to its left.
    const wish = pts.map((p, i) => {
      if (!r.nudge) return 0;
      const free = [Infinity, Infinity]; // to the left, to the right
      walls.near(p, half + NUDGE, (w, across, along) => {
        const t = Math.max(0, Math.min(w.len, along));
        const [dx, dy] = [w.a[0] + w.dir[0] * t - p[0], w.a[1] + w.dir[1] * t - p[1]];
        const side = dx * normals[i][0] + dy * normals[i][1] > 0 ? 0 : 1;
        free[side] = Math.min(free[side], Math.hypot(dx, dy));
      });
      const [left, right] = free;
      if (Math.min(left, right) >= half || Math.min(left, right) < 1.5) return 0; // it goes through that one
      const by = Math.min(NUDGE, half - Math.min(left, right), Math.abs(left - right) / 2);
      return left < right ? -by : by;
    });
    const pins = pts.flatMap((p, i) => {
      const at = vertices.has(`${p}`) ? moved.get(`${p}`) : null;
      if (at) return [{ s: s[i], by: at }];
      return isFixed(p) ? [{ s: s[i], by: [0, 0] }] : [];
    });
    if (wish.every((d) => !d) && pins.every(({ by }) => !by[0] && !by[1])) {
      if (r.nudge) for (const p of r.pts) if (!moved.has(`${p}`)) moved.set(`${p}`, [0, 0]);
      continue;
    }
    const out = pts.map((p, i) => {
      let [left, right] = [0, 0];
      wish.forEach((d, j) => {
        const v = d * Math.max(0, 1 - Math.abs(s[i] - s[j]) / NUDGE_EASE);
        [left, right] = [Math.max(left, v), Math.min(right, v)];
      });
      let own = left + right;
      const pull = [0, 0];
      let weight = 0;
      for (const pin of pins) {
        const w = Math.max(0, 1 - Math.abs(s[i] - pin.s) / NUDGE_EASE);
        own *= 1 - w;
        weight += w;
        for (const k of [0, 1]) pull[k] += pin.by[k] * w;
      }
      return [0, 1].map((k) => normals[i][k] * own + pull[k] / Math.max(1, weight));
    });
    if (r.nudge) {
      pts.forEach((p, i) => {
        if (vertices.has(`${p}`) && !moved.has(`${p}`)) moved.set(`${p}`, out[i]);
      });
    }
    // The points in between are only kept where they matter.
    r.pts = pts.flatMap((p, i) => (vertices.has(`${p}`) || out[i][0] || out[i][1] ? [[p[0] + (moved.get(`${p}`) ?? out[i])[0], p[1] + (moved.get(`${p}`) ?? out[i])[1]]] : []));
  }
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

/** Surface height of an already profiled road under p (null if none), except those in `skip`: joins roads at junctions. */
export function surfaceUnder(p, profiled, skip = new Set()) {
  let best = null;
  let bestD = Infinity;
  profiled.near(p, 8, (s, across, along) => {
    const d = segDist(s, across, along);
    if (skip.has(s.data)) return;
    const rank = d + (s.data.foot ? 100 : 0); // streets before footpaths
    if (d <= s.data.width / 2 && rank < bestD) [best, bestD] = [s.data, rank];
  });
  return best ? best.exactY(p[0], p[1]) - best.lift : null;
}

const JOIN = 1.5; // meters

/** Does an index segment pass p? */
const passes = ({ a, dir, len }, p) => {
  const [e, n] = [p[0] - a[0], p[1] - a[1]];
  const along = Math.max(0, Math.min(len, e * dir[0] + n * dir[1]));
  return Math.hypot(e - along * dir[0], n - along * dir[1]) < JOIN;
};

/**
 * Builds crossed(p, dir, layer) = level (0 = ground) of the highest road or railway passing under a
 * deck of that layer at p, or null. Lines merging at a shallow angle don't count. walks = pedestrian
 * streets on the ground: only road and rail bridges (crossed(p, dir, layer, true)) make way for them.
 * Nor do those that pass one of the points in `ends`, where the deck comes down.
 */
export function crossingLevels(groundLines, bridgeLines, walks = []) {
  const index = new LineIndex();
  const walkIndex = new LineIndex();
  for (const l of walks) walkIndex.add(l.pts, 0);
  for (const l of groundLines) index.add(l.pts, 0);
  for (const l of bridgeLines) if (l.kind !== 'foot') index.add(l.pts, Math.max(1, l.layer ?? 1));
  return (p, d, layer, overWalks = false, ends = []) => {
    let level = null;
    const check = (seg, across, along) => {
      if (seg.data >= layer || across > 7 || along < 0 || along > seg.len || ends.some((q) => passes(seg, q))) return;
      if (Math.abs(d[0] * seg.dir[1] - d[1] * seg.dir[0]) > 0.35) level = Math.max(level ?? 0, seg.data);
    };
    index.near(p, 7, check);
    if (overWalks) walkIndex.near(p, 7, check);
    return level;
  };
}

// --- Bridges ---------------------------------------------------------------------------------

const LEVEL_H = 5.5; // clearance per OSM layer
const HEADROOM = 5.3; // deck surface above a road or railway it crosses
const GRADE = { road: 0.07, rail: 0.04, foot: 0.35 }; // steepest climb of a deck above the line between its banks
const CREST_GRADE = { road: 0.1, rail: 0.06, foot: 0.35 }; // steepest a deck follows the ground below it
const MAX_RAISE = 5.5; // meters a landing may be built up so a short overpass clears what it crosses
const APPROACH = 0.07; // grade of the embankments leading up to raised landings
const SINK_GRADE = 0.12; // grade at which roads come down to a deck they can't pass below
const LOW = 3.6; // meters between a street and a deck below which the street has to dip
const HEADROOM_MIN = 4.4; // meters it then gets
const DIPS = [[0, 0.12], [0, 0.16], [0.8, 0.2], [1.3, 0.2], [1.8, 0.2]]; // [meters less than that, grade], tried in this order
const LANE = 2.5; // meters by which streets have to overlap to share a lane
const FORK = 45; // meters from a fork within which its streets may still overlap
const FORK_LEDGE = 3; // meters: farther apart they are meant to lie above each other
const STAIRS = 0.8; // steepest climb of footbridges over streets
const STEEP = 0.115; // grade between the ends of a bridge from which the lower one is built up
const LAYER_BLEND = 40;

/** How many ways meet at each node; a way coming back to its own middle meets itself there. */
function countUses(lines, count) {
  for (const { keys } of lines) {
    const seen = new Set();
    keys.forEach((k, i) => {
      if (seen.has(k) && (i === keys.length - 1 ? keys[0] === k && keys.indexOf(k, 1) === i : k === keys[i - 1])) return;
      seen.add(k);
      count.set(k, (count.get(k) ?? 0) + 1);
    });
  }
}

/**
 * Lines ending on another one between two of its vertices (the tiler dropped the one at the junction)
 * share a vertex there; with `snap` also with a vertex they stop just short of. Ends that are `open` or
 * in endKeys are left alone.
 */
export function joinLooseEnds(lines, endKeys = new Set(), snap = false) {
  const count = new Map();
  countUses(lines, count);
  const index = new LineIndex();
  for (const l of lines) index.add(l.pts, l, 2);
  for (const l of lines) {
    for (const [end, i] of [[0, 0], [1, l.pts.length - 1]]) {
      const k = l.keys[i];
      if (l.open[end] || endKeys.has(k) || count.get(k) > 1) continue;
      const p = l.pts[i];
      if (snap) {
        // Next to a corner of another line: that's the junction.
        let best = null;
        index.near(p, 2, ({ data: o, a, b }) => {
          if (o === l) return;
          for (const q of [a, b]) {
            const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
            if (d < (best?.d ?? JOIN)) best = { d, key: o.keys[o.pts.indexOf(q)] };
          }
        });
        if (best && !l.keys.includes(best.key)) {
          l.keys[i] = best.key;
          continue;
        }
      }
      let hit = null;
      index.near(p, 2, (s, across, along) => {
        if (s.data !== l && across < JOIN && along > 0 && along < s.len && (!hit || across < hit.across)) hit = { s, across };
      });
      if (!hit) continue;
      const o = hit.s.data;
      // Other lines may have been joined to the same stretch before.
      const { a, dir } = hit.s;
      const along = (q) => (q[0] - a[0]) * dir[0] + (q[1] - a[1]) * dir[1];
      const from = o.pts.indexOf(a);
      const to = o.pts.indexOf(hit.s.b);
      if (from < 0 || to <= from) continue;
      let at = from + 1;
      while (at < to && along(o.pts[at]) < along(p)) at++;
      if ([at - 1, at].some((j) => Math.hypot(o.pts[j][0] - p[0], o.pts[j][1] - p[1]) < 0.01)) continue;
      o.pts.splice(at, 0, p);
      o.keys.splice(at, 0, k);
      for (const q of o.edges) if (q.i >= at) q.i++;
      count.set(k, 2);
    }
  }
}

/**
 * Lines crossing at the same level without a common vertex (the tiler dropped it) get one there.
 * apart(a, b) = true for two lines that don't meet where they cross.
 */
export function joinCrossings(lines, apart = () => false) {
  const index = new LineIndex();
  lines.forEach((l, n) => l.pts.slice(1).forEach((b, i) => index.add([l.pts[i], b], { l, n, i })));
  const added = new Map(); // line -> [{ i (segment), u, p, key }]
  const add = (l, v) => (added.get(l) ?? added.set(l, []).get(l)).push(v);
  lines.forEach((l, n) => {
    for (let i = 0; i < l.pts.length - 1; i++) {
      const [a, b] = [l.pts[i], l.pts[i + 1]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const seen = new Set();
      for (let s = 0; s < len + 10; s += 10) {
        const t = Math.min(1, s / (len || 1));
        index.near([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], 10, (seg) => {
          const { l: o, n: m, i: j } = seg.data;
          if (m <= n || seen.has(seg)) return;
          seen.add(seg);
          if ([o.keys[j], o.keys[j + 1]].some((k) => k === l.keys[i] || k === l.keys[i + 1]) || apart(l, o)) return;
          const at = meet(a, b, seg, l.kind === 'rail' ? 0.05 : undefined); // switches are shallow
          if (!at) return;
          // Where one of them has a vertex, the other gets the same.
          const v = Math.hypot(at.p[0] - seg.a[0], at.p[1] - seg.a[1]) / seg.len;
          const own = at.u * len < JOIN ? i : (1 - at.u) * len < JOIN ? i + 1 : null;
          const other = v * seg.len < JOIN ? j : (1 - v) * seg.len < JOIN ? j + 1 : null;
          if (own !== null && other !== null) return;
          const [p, key] = own !== null ? [l.pts[own], l.keys[own]] : other !== null ? [o.pts[other], o.keys[other]] : [at.p, `x ${at.p}`];
          if (own === null) add(l, { i, u: at.u, p, key });
          if (other === null) add(o, { i: j, u: v, p, key });
        });
      }
    }
  });
  for (const [l, list] of added) {
    list.sort((a, b) => b.i - a.i || b.u - a.u); // from the end, so the numbers stay right
    for (const { i, p, key } of list) {
      if (l.keys.includes(key)) continue;
      l.pts.splice(i + 1, 0, p);
      l.keys.splice(i + 1, 0, key);
      for (const q of l.edges) if (q.i > i) q.i++;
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
      for (const [i, v] of [[0, a], [last, b]]) if (v.top !== undefined && (v.dist !== 0 || v.edges.length > 1)) raise(i, v.top + lift);
      for (let i = 1; i <= last; i++) raise(i, deck[i - 1] - (s[i] - s[i - 1]) * e.grade);
      for (let i = last - 1; i >= 0; i--) raise(i, deck[i + 1] - (s[i + 1] - s[i]) * e.grade);
      for (const [i, v] of [[0, a], [last, b]]) v.top = Math.max(v.top ?? -Infinity, deck[i] - lift);
    }
    if (pass && moved < 0.02) break;
  }
}

/** Ways drawn on the same course from one node to another, as a tram's along a street, lie on one deck: the highest of theirs. */
function shareDecks(edges) {
  for (const e of edges) {
    for (const o of e.a.edges) {
      if (o === e || o.deck.length !== e.deck.length || Math.abs(o.L - e.L) > 0.5) continue;
      const back = o.a !== e.a;
      const last = e.deck.length - 1;
      const [p, q] = [e.pts[last >> 1], o.pts[back ? last - (last >> 1) : last >> 1]];
      if ((back ? o.a : o.b) !== e.b || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1) continue;
      for (let i = 0; i <= last; i++) {
        const k = back ? last - i : i;
        const y = Math.max(e.deck[i] - e.lift, o.deck[k] - o.lift);
        [e.deck[i], o.deck[k]] = [y + e.lift, y + o.lift];
      }
    }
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
 * crossed = see crossingLevels.
 * inland(p) = meters to the edge of the tile(s): embankments have to end before it, as the neighbour doesn't know.
 * raisedAt = how far streets are built up already, see raisedStreets.
 * builtUp(p) = meters a landing is built up at least (negative: it lies in a cutting).
 * Sets line.deckAt(e, n), and line.sagAt(e, n) = meters it lies below ground where it's in a cutting
 * (else null). Returns a Map from vertex id to { at: "e,n", y, raise } for every landing:
 * the ground height decks meet there and how far that is above the terrain.
 */
export function solveBridges(lines, groundKeys, heightAt, crossed, inland, raisedAt = () => null, builtUp = () => 0) {
  joinLooseEnds(lines, groundKeys);
  // Not roads with roads: motorway ramps on the same layer often pass over each other all the same.
  joinCrossings(lines, (a, b) => (a.layer ?? 1) !== (b.layer ?? 1) || (a.kind === 'rail') !== (b.kind === 'rail') || (a.kind === 'road' && b.kind === 'road'));
  const uses = new Map();
  countUses(lines, uses);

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
  for (const v of nodes.values()) {
    if (v.dist !== 0) continue;
    v.raise = builtUp(v.p) ?? 0;
    if (v.raise < 0) v.low = v.ground + v.raise;
  }
  climbFromLandings();
  const landingsOf = (e) => [e.a, e.b].filter((v) => v.dist === 0).map((v) => v.p);
  // Footbridges get stairs as steep as it takes to clear the streets they cross.
  for (const e of edges) {
    if (e.kind !== 'foot') continue;
    for (let i = 1; i < e.pts.length - 1; i++) {
      const [p, q] = [e.pts[i - 1], e.pts[i + 1]];
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      const level = crossed(e.pts[i], [(q[0] - p[0]) / len, (q[1] - p[1]) / len], e.layer, false, landingsOf(e));
      if (level === null) continue;
      const need = heightAt(...e.pts[i]) + HEADROOM + level * LEVEL_H;
      for (const [v, d] of [[e.a, e.s[i]], [e.b, e.L - e.s[i]]]) if (v.dist === 0) e.grade = Math.max(e.grade, Math.min(STAIRS, (need - v.cap) / d));
    }
  }
  climbFromLandings();
  // Short overpasses can't climb high enough on their own: build up the ground they start from.
  const raises = new Map([...nodes.values()].filter((v) => v.raise).map((v) => [v, v.raise]));
  const maxRaise = (v) => Math.min(MAX_RAISE, (inland(v.p) - 7) * APPROACH);
  for (const e of edges) {
    if (e.kind === 'foot') continue;
    for (let i = 1; i < e.pts.length - 1; i++) {
      const [p, q] = [e.pts[i - 1], e.pts[i + 1]];
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      const level = crossed(e.pts[i], [(q[0] - p[0]) / len, (q[1] - p[1]) / len], e.layer, true, landingsOf(e));
      if (level === null) continue;
      const need = heightAt(...e.pts[i]) + HEADROOM + level * LEVEL_H;
      const up = level ? null : raisedAt(e.pts[i], [(q[0] - p[0]) / len, (q[1] - p[1]) / len]);
      for (const [v, d] of [[e.a, e.s[i]], [e.b, e.L - e.s[i]]]) {
        if (!v.from) continue;
        const short = need + (up?.(v.from.p) ?? 0) - (v.cap + d * e.grade);
        if (short <= 0) continue;
        const most = maxRaise(v.from);
        if (most > 0) raises.set(v.from, Math.max(raises.get(v.from) ?? 0, Math.min(most, v.from.raise + short)));
      }
    }
  }
  // Other landings close by come up with them, so the ramps in between aren't too steep.
  const lift = (v, height, grade) => {
    const reach = new Map([[v, height]]);
    for (const [u, y] of reach) { // grows while walked
      for (const e of u.edges) {
        if (e.kind === 'foot') continue;
        const o = e.a === u ? e.b : e.a;
        const to = y - e.L * grade;
        if (to <= Math.max(o.ground, reach.get(o) ?? -Infinity)) continue;
        reach.delete(o); // visit it again
        reach.set(o, to);
        if (o.dist === 0 && maxRaise(o) > 0) raises.set(o, Math.max(raises.get(o) ?? 0, Math.min(maxRaise(o), to - o.ground)));
      }
    }
  };
  for (const [v, r] of [...raises]) lift(v, v.ground + r, GRADE.road);
  // So does the low end of a bridge that would be too steep.
  for (const v of nodes.values()) if (v.given !== undefined || v.dist === 0) lift(v, v.given ?? v.ground + (raises.get(v) ?? 0), STEEP);
  for (const [v, r] of raises) v.raise = r;
  climbFromLandings();

  // Straight lines between the banks: relax the free nodes.
  for (const v of nodes.values()) {
    v.base = v.given ?? v.ground + v.raise;
    // Footbridges come up to the road they join, not the other way round.
    const roads = v.edges.filter((e) => e.kind !== 'foot');
    v.pull = roads.length ? roads : v.edges;
    v.c = v.pull.reduce((sum, e) => sum + e.c, 0) / v.pull.length;
  }
  const free = [...nodes.values()].filter((v) => !v.fixed);
  for (let it = 0; it < 200; it++) {
    let moved = 0;
    for (const v of free) {
      const near = v.pull.filter((e) => e.a !== e.b).map((e) => [(e.a === v ? e.b : e.a).base, e.L]);
      if (!near.length) continue;
      // On the straight line between the two neighbours with the steepest way between them, which keeps
      // the steepest of all the decks here as flat as possible.
      let [y, slope] = [near[0][0], -1];
      for (const [ya, la] of near) {
        for (const [yb, lb] of near) {
          if ((ya - yb) / (la + lb) > slope) [y, slope] = [(ya * lb + yb * la) / (la + lb), (ya - yb) / (la + lb)];
        }
      }
      moved = Math.max(moved, Math.abs(y - v.base));
      v.base = y;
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
  shareDecks(edges);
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
 * off along the roads. lines: [{ pts, keys }]; raisedTo(p) = meters a vertex is lifted by at least.
 * Returns a Map from vertex id to [meters, grade].
 */
export function spreadRaises(landings, lines, raisedTo = null) {
  const raise = new Map();
  if (raisedTo) for (const l of lines) l.keys.forEach((k, i) => raisedTo(l.pts[i]) > (raise.get(k) ?? 0) && raise.set(k, raisedTo(l.pts[i])));
  for (const [k, { raise: r }] of landings) if (r > Math.max(0.05, raise.get(k) ?? 0)) raise.set(k, r);
  return raise.size ? spreadAlong(raise, linksOf(lines), APPROACH) : raise;
}

/**
 * Builds raisedAt(p, dir) = (landing) => meters the highest of the lines crossing at p is lifted by
 * raises (see spreadRaises) and by leaving the ground otherwise (offsetOf, see grades.js), or null. Nothing for the landings that street is lifted by: those would only
 * push it further up.
 */
export function raisedStreets(lines, raises, landings, offsetOf = null) {
  const index = new LineIndex();
  for (const l of lines) {
    const [up, off] = [slopeAlong(l, raises), offsetOf?.(l)];
    if (up || off) index.add(l.pts, (e, n) => (up?.(e, n) ?? 0) + (off?.(e, n) ?? 0));
  }
  const own = new Map([...landings.values()].map((v) => [v.at, v.raise]));
  return (p, d) => {
    let most = 0;
    index.near(p, 7, (seg, across, along) => {
      if (across > 7 || along < 0 || along > seg.len || Math.abs(d[0] * seg.dir[1] - d[1] * seg.dir[0]) <= 0.35) return;
      most = Math.max(most, seg.data(seg.a[0] + seg.dir[0] * along, seg.a[1] + seg.dir[1] * along));
    });
    if (!most) return null;
    return (q) => ((own.get(`${q}`) ?? 0) > APPROACH * Math.hypot(q[0] - p[0], q[1] - p[1]) ? 0 : most);
  };
}

/** The neighbours of every vertex of some lines: Map vertex id -> [[vertex id, meters, from, to]]. */
function linksOf(lines) {
  const links = new Map();
  const link = (k, ...to) => (links.get(k) ?? links.set(k, []).get(k)).push(to);
  for (const { pts, keys } of lines) {
    for (let i = 1; i < pts.length; i++) {
      const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      link(keys[i], keys[i - 1], d, pts[i], pts[i - 1]);
      link(keys[i - 1], keys[i], d, pts[i - 1], pts[i]);
    }
  }
  return links;
}

/** Map vertex id -> meters, falling off by `grade` along the links: Map vertex id -> [meters, grade]. */
function spreadAlong(values, links, grade) {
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
 * Streets that dip for a bridge: down to the level of a deck lying in a cutting, or below one that is too
 * low to pass under (railway embankments are often missing in the elevation data). Adds a vertex to those
 * lines there. lines: [{ pts, keys, rail, width }] on the ground; those with `rail` and the vertices in `level`
 * stay as they are. reachable(p, meters) = false where a neighbouring tile would have to know; raises =
 * see spreadRaises, offsetOf see grades.js. Returns a Map from vertex id to [meters below ground, grade].
 */
export function sinkCrossings(bridgeLines, lines, { heightAt, raises, level, reachable, offsetOf = null }) {
  const decks = new LineIndex();
  for (const l of bridgeLines) decks.add(l.pts, l);
  if (!decks.cells.size) return new Map();
  const leastDip = DIPS[DIPS.length - 1];
  const deck0 = (seg) => seg.data.pts[0];
  const deckN = (seg) => seg.data.pts[seg.data.pts.length - 1];
  const dips = []; // [vertex id, dip, line]
  const rails = new LineIndex();
  for (const l of lines) if (l.rail) rails.add(l.pts, null);
  const streets = lines.filter((l) => !l.rail);
  for (const l of streets) {
    let surface = null; // the street's own height, which on a slope is above the ground at its middle
    for (let i = 1; i < l.pts.length; i++) {
      const [a, b] = [l.pts[i - 1], l.pts[i]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const up = Math.max(raises.get(l.keys[i - 1])?.[0] ?? 0, raises.get(l.keys[i])?.[0] ?? 0);
      let best = null;
      for (let s = 0; s <= len; s += 10) {
        decks.near([a[0] + ((b[0] - a[0]) * s) / len, a[1] + ((b[1] - a[1]) * s) / len], 10, (seg) => {
          const at = meet(a, b, seg);
          if (!at || Math.min(...[deck0(seg), deckN(seg)].map((q) => Math.hypot(q[0] - at.p[0], q[1] - at.p[1]))) < 1) return;
          const deck = seg.data;
          const sag = deck.kind === 'foot' ? 0 : deck.sagAt?.(...at.p) ?? 0;
          surface ??= roadProfile(l.pts, heightAt, (l.width ?? 0) / 2, 0).exact;
          const street = surface(...at.p) + (offsetOf?.(l)?.(...at.p) ?? 0);
          const gap = deck.deckAt(...at.p) - deck.lift - street - up;
          const d = sag > 0.3 ? sag : gap < LOW && gap > -1 ? HEADROOM_MIN - gap : 0; // deeper than that the deck itself is misplaced
          if (d > 0.3 && d > (best?.d ?? 0) && reachable(at.p, sag > 0.3 ? d / SINK_GRADE : (d - leastDip[0]) / leastDip[1])) best = { ...at, d, dir: [(b[0] - a[0]) / len, (b[1] - a[1]) / len], required: sag > 0.3 };
        });
      }
      if (!best) continue;
      const near = best.u * len < 0.5 ? i - 1 : (1 - best.u) * len < 0.5 ? i : null;
      const k = near === null ? `cut ${best.p}` : l.keys[near];
      dips.push([k, best, l]);
      if (near !== null) continue;
      l.pts.splice(i, 0, best.p);
      l.keys.splice(i, 0, k);
      i++;
    }
  }
  if (!dips.length) return new Map();
  const links = linksOf(streets);
  const courses = new LineIndex();
  for (const l of streets) courses.add(l.pts, l);
  const out = new Map();
  for (const [k, { p, d, dir, required }, l] of dips) {
    let dip = null;
    if (!required && besideLevel(p, dir, l)) continue;
    if (required) dip = spreadAlong(new Map([[k, d]]), links, SINK_GRADE);
    // Steeper and less deep where there is no room.
    else for (const [less, grade] of DIPS) {
      if (d - less < 0.3 || !reachable(p, (d - less) / grade)) continue;
      const found = spreadAlong(new Map([[k, d - less]]), links, grade);
      if (!inTheWay(found, grade)) {
        dip = found;
        break;
      }
    }
    if (!dip) continue;
    for (const [v, x] of dip) if (x[0] > (out.get(v)?.[0] ?? 0)) out.set(v, x);
  }
  return out;

  /** Does another street overlap line l lengthwise at p, without passing below a bridge there itself? It would hang over the dip. */
  function besideLevel(p, dir, l) {
    let found = false;
    courses.near(p, 14, ({ data: o, dir: d, len }, across, along) => {
      if (found || o === l || along < 0 || along > len || across > ((l.width ?? 6) + (o.width ?? 6)) / 2 - LANE) return;
      if (Math.abs(dir[0] * d[1] - dir[1] * d[0]) > 0.2) return;
      let passes = false;
      decks.near(p, 20, (deck) => (passes ||= o.pts.some((q, i) => i && meet(o.pts[i - 1], q, deck))));
      found = !passes;
    });
    return found;
  }

  /** Does a dip reach something that has to stay level: a bridge's end, or a railway on the ground? */
  function inTheWay(dip, grade) {
    for (const [k, [d]] of dip) {
      if (level.has(k)) return true;
      for (const [o, len, a, b] of links.get(k) ?? []) {
        const part = Math.min(1, d / grade / (len || 1));
        const [p, q] = [a, [a[0] + (b[0] - a[0]) * part, a[1] + (b[1] - a[1]) * part]];
        const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
        let hit = false;
        for (let s = 0; s <= L + 9.9 && !hit; s += 10) {
          const t = Math.min(1, s / (L || 1));
          rails.near([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t], 10, (seg) => (hit ||= !!meet(p, q, seg, 0)));
        }
        if (hit) return true;
      }
    }
    return false;
  }
}

/**
 * Beside a fork the two streets overlap for a while. Where one of them runs down from there (see planTunnels, sinkCrossings) the
 * other one has to come along until they part, or there'd be a ledge between them. Adds to sag = Map vertex id -> [meters below
 * ground, grade], and vertices to lines: [{ pts, keys, rail, width }] on the ground. level, reachable: see sinkCrossings.
 */
export function shareSags(lines, sag, { level, reachable }) {
  const sunk = new LineIndex();
  const streets = lines.filter((l) => !l.rail);
  for (const l of streets) {
    const at = slopeAlong(l, sag);
    if (at) sunk.add(l.pts, { l, at });
  }
  if (!sunk.cells.size) return;
  const forks = new Map(); // the same vertex on two streets
  for (const l of streets) for (const k of l.keys) (forks.get(k) ?? forks.set(k, new Set()).get(k)).add(l);
  const found = []; // [vertex id, meters]
  for (const l of streets) {
    const near = l.keys.flatMap((k, i) => (forks.get(k).size > 1 ? [{ p: l.pts[i], with: forks.get(k) }] : []));
    if (!near.length) continue;
    const own = slopeAlong(l, sag);
    for (let i = l.pts.length - 1; i > 0; i--) {
      const [a, b] = [l.pts[i - 1], l.pts[i]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const dir = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
      for (let s = Math.floor((len - 1) / 4) * 4; s > 0; s -= 4) {
        const p = [a[0] + dir[0] * s, a[1] + dir[1] * s];
        let most = 0;
        sunk.near(p, 14, ({ a: c, dir: d, len: size, data: o }, across, along) => {
          if (o.l === l || along < 0 || along > size || across > ((l.width ?? 6) + (o.l.width ?? 6)) / 2 - LANE) return;
          if (Math.abs(dir[0] * d[1] - dir[1] * d[0]) > 0.5) return;
          if (!near.some((v) => v.with.has(o.l) && Math.hypot(v.p[0] - p[0], v.p[1] - p[1]) < FORK)) return;
          most = Math.max(most, o.at(c[0] + d[0] * along, c[1] + d[1] * along) - across * SINK_GRADE);
        });
        const more = most - (own?.(...p) ?? 0);
        if (more < 0.3 || more > FORK_LEDGE || !reachable(p, most / SINK_GRADE)) continue;
        const k = `fork ${p}`;
        l.pts.splice(i, 0, p);
        l.keys.splice(i, 0, k);
        found.push([k, most]);
      }
    }
  }
  if (!found.length) return;
  const links = linksOf(streets);
  for (const [k, d] of found) {
    const by = spreadAlong(new Map([[k, d]]), links, SINK_GRADE);
    if ([...by.keys()].some((v) => level.has(v))) continue;
    for (const [v, x] of by) if (x[0] > (sag.get(v)?.[0] ?? 0)) sag.set(v, x);
  }
}

/** Where line a-b meets an index segment, unless they are nearly parallel: { p, u = part of a-b }. */
function meet(a, b, { a: c, dir, len: size }, minSine = 0.2) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const cross = (b[0] - a[0]) * dir[1] - (b[1] - a[1]) * dir[0];
  if (Math.abs(cross) <= minSine * len) return null;
  const u = ((c[0] - a[0]) * dir[1] - (c[1] - a[1]) * dir[0]) / cross;
  const v = ((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / cross;
  if (u < 0 || u > 1 || v < 0 || v > size) return null;
  return { p: [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u], u };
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
