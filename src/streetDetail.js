// Street detail generation (pure, runs in the tile worker): road markings, bridges, rail tracks,
// street lamps, trees and street furniture. Coordinates are local [east, north] meters.
import { Color } from 'three';
import { densify, offsetLine, addRibbon, hash01, polylineLengths } from './meshing.js';
import { pointInRing } from './geo.js';

export const MARK = {
  white: new Color('#eeeeea'),
  yellow: new Color('#d9b13b'),
  rail: new Color('#6d6f73'),
  ballast: new Color('#857b6e'),
  sleeper: new Color('#5b4e42'),
  concrete: new Color('#a9a6a0'),
  retaining: new Color('#8e877b'),
};

const MAJOR = new Set(['motorway', 'trunk', 'primary', 'secondary']);
const NO_MARKINGS = new Set(['service', 'track', 'raceway']);
const LINE_W = 0.14;

// --- Polyline helpers ------------------------------------------------------------------------

const lerp2 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** Splits a polyline into dashes of `on` meters separated by `off` meters. */
export function cutDashes(pts, on, off) {
  const out = [];
  let cur = null;
  let inDash = true;
  let left = on; // meters left in the current dash or gap
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let t = 0;
    while (len - t > 1e-6) {
      const step = Math.min(len - t, left);
      if (inDash) {
        if (!cur) out.push((cur = [lerp2(a, b, t / len)]));
        cur.push(lerp2(a, b, (t + step) / len));
      }
      t += step;
      left -= step;
      if (left <= 1e-6) {
        inDash = !inDash;
        left = inDash ? on : off;
        if (!inDash) cur = null;
      }
    }
  }
  return out;
}

/** Calls fn(point, unitDir) every `spacing` meters along the polyline, starting at `start`. */
export function walkAlong(pts, spacing, start, fn) {
  let next = start;
  let s = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-6) continue;
    const d = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    while (next <= s + len) {
      fn(lerp2(a, b, (next - s) / len), d);
      next += spacing;
    }
    s += len;
  }
}

/** Stretches of a polyline whose points pass keep(p), cut to within half a meter or so. */
function keepWhere(pts, keep) {
  const out = [];
  let cur = null;
  for (const p of densify(pts, 1.5)) {
    if (!keep(p)) cur = null;
    else if (cur) cur.push(p);
    else out.push((cur = [p]));
  }
  return out;
}

function strokeLine(m, pts, offset, width, yAt, color, dash = null, keep = null) {
  const center = offset ? offsetLine(pts, offset) : pts;
  if (keep) {
    for (const piece of keepWhere(center, keep)) if (piece.length >= 2) strokeLine(m, simplify(piece), 0, width, yAt, color, dash);
    return;
  }
  for (const piece of dash ? cutDashes(center, dash[0], dash[1]) : [center]) {
    if (piece.length >= 2) addRibbon(m, piece, width, yAt, color);
  }
}

/** Drops the points densifying added on straight stretches. */
function simplify(pts) {
  return pts.filter((p, i) => {
    if (i === 0 || i === pts.length - 1) return true;
    const [a, b] = [pts[i - 1], pts[i + 1]];
    return Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) > 1e-3;
  });
}

const SKIRT_MIN = 0.12; // meters of gap above the terrain before a retaining wall is drawn
const SKIRT_SINK = 0.6; // the wall's foot goes this far into the ground (hides terrain-mesh error)

/**
 * Retaining wall below a surface edge, facing right of travel along `edge`: from top(e, n) down
 * into the terrain. Only where the surface stands above the ground (the downhill side of a road
 * cut into a slope), so roads, kerb bays and the cars on them never hang over thin air.
 */
function addSkirt(m, edge, top, heightAt) {
  for (let i = 0; i < edge.length - 1; i++) {
    const a = edge[i];
    const b = edge[i + 1];
    const ta = top(a[0], a[1]) - 0.02;
    const tb = top(b[0], b[1]) - 0.02;
    const ga = heightAt(a[0], a[1]);
    const gb = heightAt(b[0], b[1]);
    if (ta - ga < SKIRT_MIN && tb - gb < SKIRT_MIN) continue;
    const ba = Math.min(ta, ga - SKIRT_SINK);
    const bb = Math.min(tb, gb - SKIRT_SINK);
    const c = MARK.retaining;
    m.vert(a[0], ba, a[1], 0, 0, c);
    m.vert(b[0], bb, b[1], 0, 0, c);
    m.vert(b[0], tb, b[1], 0, 0, c);
    m.vert(a[0], ba, a[1], 0, 0, c);
    m.vert(b[0], tb, b[1], 0, 0, c);
    m.vert(a[0], ta, a[1], 0, 0, c);
  }
}

/** Retaining walls along both edges of a ground road/path/track of the given width. */
export function addRoadSkirts(m, line, width, yAt, heightAt) {
  const pts = densify(line, 6);
  if (pts.length < 2) return;
  addSkirt(m, offsetLine(pts, -width / 2), yAt, heightAt); // right edge, faces right
  addSkirt(m, offsetLine(pts, width / 2).reverse(), yAt, heightAt); // left edge, walked backwards
}

/** Retaining walls round a flat polygon (any winding), each facing outwards. */
function addPolySkirt(m, poly, yAt, heightAt) {
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  const ring = area > 0 ? [...poly, poly[0]] : [...poly, poly[0]].reverse(); // CCW: outside is on the right
  addSkirt(m, ring, yAt, heightAt);
}

/** Upward-facing flat triangle(s) from [east, north] points. */
function flatPoly(m, pts, yAt, color) {
  for (let i = 1; i < pts.length - 1; i++) {
    let [a, b, c] = [pts[0], pts[i], pts[i + 1]];
    if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) < 0) [b, c] = [c, b];
    for (const p of [a, b, c]) m.vert(p[0], yAt(p[0], p[1]), p[1], 0, 0, color);
  }
}

/** Shape given in road-local (u along, v left) coords, placed at p facing d. */
export function shape(m, p, d, uv, yAt, color) {
  const pts = uv.map(([u, v]) => [p[0] + d[0] * u - d[1] * v, p[1] + d[1] * u + d[0] * v]);
  flatPoly(m, pts, yAt, color);
}

// --- Road markings ---------------------------------------------------------------------------

/**
 * Lane lines, edge lines and oneway arrows. The lane count isn't in the tiles, so it's estimated
 * from the drawn road width (≈3 m per lane). clear(p) = false where another road's surface is
 * (junctions, merging carriageways): nothing is painted there.
 */
export function addRoadMarkings(m, pts, { cls, width, oneway }, yAt, clear) {
  if (width < 5 || NO_MARKINGS.has(cls)) return;
  const lanes = Math.max(1, Math.floor(width / 2.9));
  const white = MARK.white;
  if (oneway) {
    for (let k = 1; k < lanes; k++) strokeLine(m, pts, -width / 2 + (k * width) / lanes, LINE_W, yAt, white, [3, 6], clear);
    // Arrows in every lane, every 45 m.
    walkAlong(pts, 45, 12, (p, d) => {
      const dir = oneway < 0 ? [-d[0], -d[1]] : d;
      for (let k = 0; k < lanes; k++) {
        const off = -width / 2 + ((k + 0.5) * width) / lanes;
        const c = [p[0] - d[1] * off, p[1] + d[0] * off];
        if (![-3, 0, 3].every((u) => clear([c[0] + d[0] * u, c[1] + d[1] * u]))) continue;
        shape(m, c, dir, [[-1.6, -0.12], [0.4, -0.12], [0.4, 0.12], [-1.6, 0.12]], yAt, white);
        shape(m, c, dir, [[0.4, -0.5], [1.6, 0], [0.4, 0.5]], yAt, white);
      }
    });
  } else {
    if (MAJOR.has(cls)) {
      strokeLine(m, pts, 0.12, LINE_W, yAt, white, null, clear); // double solid centre line
      strokeLine(m, pts, -0.12, LINE_W, yAt, white, null, clear);
    } else {
      strokeLine(m, pts, 0, LINE_W, yAt, white, [3, 5], clear);
    }
    if (lanes >= 4) {
      strokeLine(m, pts, width / 4, LINE_W, yAt, white, [3, 6], clear);
      strokeLine(m, pts, -width / 4, LINE_W, yAt, white, [3, 6], clear);
    }
  }
  if (width >= 8) {
    strokeLine(m, pts, width / 2 - 0.35, LINE_W, yAt, white, null, clear);
    strokeLine(m, pts, -(width / 2 - 0.35), LINE_W, yAt, white, null, clear);
  }
}

/** Runway: dashed centre line and solid edges; taxiway: yellow centre line. */
export function addRunwayMarkings(m, pts, cls, width, yAt) {
  if (cls === 'taxiway') {
    strokeLine(m, pts, 0, 0.3, yAt, MARK.yellow);
    return;
  }
  strokeLine(m, pts, 0, 0.9, yAt, MARK.white, [30, 20]);
  for (const side of [1, -1]) strokeLine(m, pts, side * (width / 2 - 1.5), 0.9, yAt, MARK.white);
}

/** Zebra crossing across a road of `width` at p, d = road direction. */
export function addZebra(m, p, d, width, yAt) {
  for (let v = -width / 2 + 0.4; v + 0.5 <= width / 2 - 0.3; v += 1) {
    shape(m, p, d, [[-1.5, v], [1.5, v], [1.5, v + 0.5], [-1.5, v + 0.5]], yAt, MARK.white);
  }
}

// --- Rail tracks -----------------------------------------------------------------------------

/** Two rails (+ ballast and sleepers for railways; trams run embedded in the street). */
export function addTrack(m, pts, yAt, ballast) {
  const up = (dy) => (e, n) => yAt(e, n) + dy;
  if (ballast) {
    addRibbon(m, pts, 3.4, yAt, MARK.ballast);
    strokeLine(m, pts, 0, 2.6, up(0.03), MARK.sleeper, [0.25, 0.4]);
  }
  const railY = up(ballast ? 0.07 : 0.035);
  strokeLine(m, pts, 0.72, 0.09, railY, MARK.rail);
  strokeLine(m, pts, -0.72, 0.09, railY, MARK.rail);
}

// --- Road profiles ---------------------------------------------------------------------------

const SMOOTH_R = 15; // meters: half-window of the along-road height smoothing
const BLOCK = 8; // segments of a profile per bounding box
const PIN_EASE = 25; // meters over which a road eases from a junction's height to its own
const DIP = 0.05; // meters the smoothed road may sit below the terrain (eaten by the draw lift)

/**
 * Heights along a road on the ground. Real roads are level across their width and change grade
 * gradually, so the profile is sampled on the centreline and both edges, smoothed along the road,
 * and shared by the whole cross-section. Never more than DIP below the terrain under the road
 * (no ground poking through). Ends are not smoothed, so roads meeting at a junction match there.
 * pinAt(p) = height of a road already there (or null): this one meets it and eases off over PIN_EASE.
 * raiseAt(e, n) = height of the embankment the road runs on, if any; offsetAt = how far its course leaves the ground
 * otherwise (see grades.js).
 * Returns { pts, y, at(e, n), exact(e, n) } with pts densified and lift included.
 */
export function roadProfile(line, heightAt, halfW, lift, pinAt = () => null, raiseAt = null, cut = null, offsetAt = null) {
  const pts = densify(line, 6);
  const s = polylineLengths(pts);
  const L = s[s.length - 1];
  const left = offsetLine(pts, halfW);
  const right = offsetLine(pts, -halfW);
  const need = pts.map((p, i) => Math.max(heightAt(p[0], p[1]), heightAt(left[i][0], left[i][1]), heightAt(right[i][0], right[i][1])) + (offsetAt?.(p[0], p[1]) ?? 0));
  const y = need.map((h, i) => {
    const r = Math.min(SMOOTH_R, s[i], L - s[i]);
    if (r <= 0) return h + lift;
    let sum = 0;
    let wsum = 0;
    for (let j = i; j >= 0 && s[i] - s[j] <= r; j--) {
      const w = 1 - (s[i] - s[j]) / (r + 1e-6);
      sum += need[j] * w;
      wsum += w;
    }
    for (let j = i + 1; j < pts.length && s[j] - s[i] <= r; j++) {
      const w = 1 - (s[j] - s[i]) / (r + 1e-6);
      sum += need[j] * w;
      wsum += w;
    }
    return Math.max(sum / wsum, h - DIP) + lift;
  });
  const raise = pts.map((p) => raiseAt?.(p[0], p[1]) ?? 0); // negative: sunk into a trench
  for (let i = 0; i < y.length; i++) y[i] += raise[i];
  // At a tile edge the height only depends on what the neighbouring tile knows as well.
  const last = pts.length - 1;
  for (const [end, i, j] of [[0, 0, 1], [1, last, last - 1]]) {
    if (!cut?.ends[end]) continue;
    const [p, q] = [pts[i], pts[j]];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    const side = [((p[1] - q[1]) / len) * cut.halfW, ((q[0] - p[0]) / len) * cut.halfW];
    const street = offsetAt?.ends?.[end] ?? Math.max(heightAt(...p), heightAt(p[0] + side[0], p[1] + side[1]), heightAt(p[0] - side[0], p[1] - side[1]));
    y[i] = street + raise[i] + lift;
  }
  const pins = [];
  const first = new Map(); // where a line meets itself, it has one height
  pts.forEach((p, i) => {
    const k = `${p}`;
    if ((i === 0 && cut?.ends[0]) || (i === last && cut?.ends[1])) {
      pins.push({ i, s: s[i], delta: 0 });
      return;
    }
    if (first.has(k)) {
      const o = first.get(k);
      if (!pins.some((q) => q.i === o)) pins.push({ i: o, s: s[o], delta: 0 });
      pins.push({ i, s: s[i], delta: y[o] + pins.find((q) => q.i === o).delta - y[i] });
      return;
    }
    first.set(k, i);
    const h = pinAt(p);
    if (h !== null) pins.push({ i, s: s[i], delta: h + lift - y[i] });
  });
  pins.sort((a, b) => a.i - b.i);
  if (pins.length) {
    let k = 0; // pins[k - 1] is the last pin at or before vertex i
    for (let i = 0; i < pts.length; i++) {
      while (k < pins.length && pins[k].i <= i) k++;
      const [p, q] = [pins[k - 1], pins[k]];
      if (p?.i === i) {
        y[i] += p.delta;
        continue;
      }
      const wp = p ? Math.max(0, 1 - (s[i] - p.s) / PIN_EASE) : 0;
      const wq = q ? Math.max(0, 1 - (q.s - s[i]) / PIN_EASE) : 0;
      const shift = (wp * (p?.delta ?? 0) + wq * (q?.delta ?? 0)) / Math.max(1, wp + wq);
      y[i] = raise[i] < 0 ? y[i] + shift : Math.max(y[i] + shift, need[i] - DIP + lift);
    }
  }
  // `at` is quick for walking along the line; `exact` finds the true nearest stretch from anywhere.
  return { pts, y, at: profileSampler(pts, y, halfW + 6), exact: profileSampler(pts, y, 0) };
}

/**
 * Height at (e, n) from per-vertex heights along a polyline: linear along the nearest segment.
 * Callers mostly walk the line in order, so segments near the last hit are tried first; a full
 * scan runs only when nothing within `near` meters is found there.
 */
export function profileSampler(pts, ys, near) {
  const n1 = pts.length - 1;
  if (n1 < 1) return () => ys[0];
  const near2 = near * near;
  let last = 0;
  const seg = (i, e, n) => {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((e - a[0]) * dx + (n - a[1]) * dy) / len2));
    return [(e - a[0] - dx * t) ** 2 + (n - a[1] - dy * t) ** 2, t];
  };
  const boxes = []; // min e, max e, min n, max n of every BLOCK segments
  for (let i = 0; i < n1; i += BLOCK) {
    const box = [Infinity, -Infinity, Infinity, -Infinity];
    for (let j = i; j <= Math.min(n1, i + BLOCK); j++) {
      const [e, n] = pts[j];
      if (e < box[0]) box[0] = e;
      if (e > box[1]) box[1] = e;
      if (n < box[2]) box[2] = n;
      if (n > box[3]) box[3] = n;
    }
    boxes.push(...box);
  }
  return (e, n) => {
    let best = Infinity;
    let bi = 0;
    let bt = 0;
    const scan = (from, to) => {
      for (let i = Math.max(0, from); i < Math.min(n1, to); i++) {
        const [d, t] = seg(i, e, n);
        if (d < best) [best, bi, bt] = [d, i, t];
      }
    };
    scan(last - 3, last + 4);
    if (best > near2) {
      // Anywhere on the line, skipping the blocks that are farther away than what we have.
      for (let k = 0, i = 0; i < n1; k += 4, i += BLOCK) {
        const de = Math.max(boxes[k] - e, 0, e - boxes[k + 1]);
        const dn = Math.max(boxes[k + 2] - n, 0, n - boxes[k + 3]);
        if (de * de + dn * dn < best) scan(i, i + BLOCK);
      }
    }
    last = bi;
    return ys[bi] + (ys[bi + 1] - ys[bi]) * bt;
  };
}

// --- Bridges ---------------------------------------------------------------------------------

/** Deck underside + parapets (both sides, double-faced). */
export function addBridgeStructure(m, profile, width) {
  const { pts, deckAt } = profile;
  addRibbon(m, pts, width, (e, n) => deckAt(e, n) - 0.9, MARK.concrete, true);
  for (const side of [1, -1]) {
    const edge = offsetLine(pts, (side * width) / 2);
    for (let i = 0; i < edge.length - 1; i++) {
      const a = edge[i];
      const b = edge[i + 1];
      const ya = deckAt(a[0], a[1]);
      const yb = deckAt(b[0], b[1]);
      const quad = [[a, ya - 0.9], [b, yb - 0.9], [b, yb + 0.8], [a, ya - 0.9], [b, yb + 0.8], [a, ya + 0.8]];
      for (const order of [quad, [...quad].reverse()]) {
        for (const [p, y] of order) m.vert(p[0], y, p[1], 0, 0, MARK.concrete);
      }
    }
  }
}

// --- Occupancy: where props may go -----------------------------------------------------------

export class Occupancy {
  constructor(cell = 20) {
    this.cell = cell;
    this.roads = new Map();
    this.buildings = new Map();
    this.points = new Map();
    this.decks = new Map();
  }

  #cells(x0, y0, x1, y1, fn) {
    const c = this.cell;
    for (let x = Math.floor(x0 / c); x <= Math.floor(x1 / c); x++) {
      for (let y = Math.floor(y0 / c); y <= Math.floor(y1 / c); y++) fn(`${x},${y}`);
    }
  }

  #push(map, key, v) {
    let list = map.get(key);
    if (!list) map.set(key, (list = []));
    list.push(v);
  }

  addRoad(pts, halfW, info = null) {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const seg = { a, b, halfW, info };
      this.#cells(Math.min(a[0], b[0]) - halfW, Math.min(a[1], b[1]) - halfW, Math.max(a[0], b[0]) + halfW, Math.max(a[1], b[1]) + halfW, (k) => this.#push(this.roads, k, seg));
    }
  }

  /** A bridge deck, clear(e, n) meters above the ground. */
  addDeck(pts, halfW, clear) {
    for (let i = 0; i < pts.length - 1; i++) {
      const [a, b] = [pts[i], pts[i + 1]];
      this.#cells(Math.min(a[0], b[0]) - halfW, Math.min(a[1], b[1]) - halfW, Math.max(a[0], b[0]) + halfW, Math.max(a[1], b[1]) + halfW, (k) => this.#push(this.decks, k, { a, b, halfW, clear }));
    }
  }

  /** Is there a bridge less than `height` meters above the ground within `margin` of p? */
  belowDeck(p, height, margin = 1) {
    let hit = false;
    this.#cells(p[0] - margin, p[1] - margin, p[0] + margin, p[1] + margin, (k) => {
      hit ||= (this.decks.get(k) ?? []).some(({ a, b, halfW, clear }) => {
        const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
        const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
        const q = [a[0] + dx * t, a[1] + dy * t];
        return Math.hypot(p[0] - q[0], p[1] - q[1]) < halfW + margin && clear(...q) < height;
      });
    });
    return hit;
  }

  addBuilding(ring) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of ring) {
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    const b = { ring, x0, y0, x1, y1 };
    this.#cells(x0, y0, x1, y1, (k) => this.#push(this.buildings, k, b));
  }

  addPoint(p, r) {
    this.#push(this.points, this.#key(p), { p, r });
  }

  #key(p) {
    return `${Math.floor(p[0] / this.cell)},${Math.floor(p[1] / this.cell)}`;
  }

  inBuilding(p) {
    return (this.buildings.get(this.#key(p)) ?? []).some(
      (b) => p[0] >= b.x0 && p[0] <= b.x1 && p[1] >= b.y0 && p[1] <= b.y1 && pointInRing(p, b.ring),
    );
  }

  /** Nearest road segment: { dist, foot, dir, halfW, info } or null. */
  nearestRoad(p, maxDist = 30, accept = null) {
    let best = null;
    this.#cells(p[0] - maxDist, p[1] - maxDist, p[0] + maxDist, p[1] + maxDist, (k) => {
      for (const s of this.roads.get(k) ?? []) {
        const dx = s.b[0] - s.a[0];
        const dy = s.b[1] - s.a[1];
        const len2 = dx * dx + dy * dy;
        if (len2 < 1e-6 || (accept && !accept(s))) continue;
        const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / len2));
        const foot = [s.a[0] + dx * t, s.a[1] + dy * t];
        const dist = Math.hypot(p[0] - foot[0], p[1] - foot[1]);
        if (dist <= maxDist && (!best || dist < best.dist)) {
          const len = Math.sqrt(len2);
          best = { dist, foot, dir: [dx / len, dy / len], halfW: s.halfW, info: s.info };
        }
      }
    });
    return best;
  }

  /** On any road/path surface (optionally ignoring the road whose info.road is `except`). */
  onRoad(p, margin = 0.3, except = null) {
    let hit = false;
    this.#cells(p[0] - 1, p[1] - 1, p[0] + 1, p[1] + 1, (k) => {
      if (hit) return;
      for (const s of this.roads.get(k) ?? []) {
        if (except && s.info?.road === except) continue;
        const dx = s.b[0] - s.a[0];
        const dy = s.b[1] - s.a[1];
        const len2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / len2));
        if (Math.hypot(p[0] - s.a[0] - dx * t, p[1] - s.a[1] - dy * t) < s.halfW + margin) {
          hit = true;
          return;
        }
      }
    });
    return hit;
  }

  /** On the carriageway of a street, or within `margin` of it (narrow paths and railways don't count). */
  onCarRoad(p, margin = 0) {
    const road = this.nearestRoad(p, 12, (s) => s.info?.road || s.halfW >= 2);
    return !!road && road.dist < road.halfW + margin;
  }

  nearPoint(p, r) {
    let hit = false;
    this.#cells(p[0] - r, p[1] - r, p[0] + r, p[1] + r, (k) => {
      if (!hit) hit = (this.points.get(k) ?? []).some((q) => Math.hypot(q.p[0] - p[0], q.p[1] - p[1]) < r + q.r);
    });
    return hit;
  }

  /** Any building footprint (bounding box) within r meters. */
  nearBuilding(p, r) {
    let hit = false;
    this.#cells(p[0] - r, p[1] - r, p[0] + r, p[1] + r, (k) => {
      if (hit) return;
      hit = (this.buildings.get(k) ?? []).some(
        (b) => Math.hypot(Math.max(b.x0 - p[0], 0, p[0] - b.x1), Math.max(b.y0 - p[1], 0, p[1] - b.y1)) < r,
      );
    });
    return hit;
  }

  /** Parked cars as oriented boxes (4.4 × 2 m), so rows from nearby aisles don't interpenetrate. */
  addCar(c, d) {
    this.#push(this.points, this.#key(c), { p: c, r: 1.6, car: d }); // r keeps lamps and trees out of the bay
  }

  carFits(c, d) {
    let fits = true;
    this.#cells(c[0] - 5, c[1] - 5, c[0] + 5, c[1] + 5, (k) => {
      if (!fits) return;
      for (const q of this.points.get(k) ?? []) {
        if (!q.car) continue;
        const dx = q.p[0] - c[0];
        const dy = q.p[1] - c[1];
        // Separating-axis test on both boxes' axes (half extents 2.2 × 1.0).
        const sep = (ax, ay) => {
          const dist = Math.abs(dx * ax + dy * ay);
          const ext = (e) => 2.2 * Math.abs(e[0] * ax + e[1] * ay) + 1.0 * Math.abs(-e[1] * ax + e[0] * ay);
          return dist > ext(d) + ext(q.car);
        };
        if (!(sep(d[0], d[1]) || sep(-d[1], d[0]) || sep(q.car[0], q.car[1]) || sep(-q.car[1], q.car[0]))) {
          fits = false;
          return;
        }
      }
    });
    return fits;
  }

  free(p, r = 0.5) {
    return !this.onRoad(p) && !this.inBuilding(p) && !this.nearPoint(p, r);
  }
}

// --- Lamps and trees -------------------------------------------------------------------------

const LAMP_H = 9; // meters below a bridge deck that lamps and trees need
const TREE_H = 11;
const LAMP_ROADS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'busway']);
const AVENUE_ROADS = new Set(['trunk', 'primary', 'secondary', 'tertiary']);

/** Street lamps along car roads (both sides, staggered, on wide roads; one side on small ones). */
export function placeLamps(roads, occ, addProp, budget) {
  let count = 0;
  for (const r of roads) {
    if (!LAMP_ROADS.has(r.cls) || r.bridge || r.width < 5) continue;
    const both = r.width >= 9;
    const spacing = both ? 28 : 34;
    let side = 1;
    walkAlong(r.pts, spacing, 8 + hash01(r.seed) * 10, (p, d) => {
      if (count >= budget) return;
      const left = [-d[1], d[0]];
      const at = (off) => [p[0] + left[0] * off * side, p[1] + left[1] * off * side];
      let q = at(r.width / 2 + 0.7);
      if (!occ.free(q, 2)) q = at(r.width / 2 + 2.9); // behind a parking lane
      if (occ.free(q, 2) && !occ.belowDeck(q, LAMP_H)) {
        // Lamp arm (local +X) points back over the road.
        addProp('lamp', q, Math.atan2(-left[1] * side, -left[0] * side));
        occ.addPoint(q, 0.5);
        count++;
      }
      side = both ? -side : side;
    });
  }
  return count;
}

/** Tree-lined avenues: some major roads get a tree row on both sides. */
export function placeAvenueTrees(roads, occ, addProp, budget) {
  let count = 0;
  for (const r of roads) {
    if (!AVENUE_ROADS.has(r.cls) || r.bridge || hash01(r.seed + 11) > 0.55) continue;
    walkAlong(r.pts, 11, 5, (p, d) => {
      for (const side of [1, -1]) {
        if (count >= budget) return;
        const at = (off) => [p[0] - d[1] * off * side, p[1] + d[0] * off * side];
        let q = at(r.width / 2 + 2.2);
        if (!occ.free(q, 1.5)) q = at(r.width / 2 + 4.4); // behind a parking lane
        if (occ.free(q, 1.5) && !occ.belowDeck(q, TREE_H, 2.5)) {
          addProp('tree', q, hash01(q[0] * 3.1 + q[1]) * 6.28, 0.85 + hash01(q[0] + q[1] * 1.7) * 0.4);
          occ.addPoint(q, 1);
          count++;
        }
      }
    });
  }
  return count;
}

/** Scatter trees inside parks (sparse) and woods (dense) on a jittered grid. */
export function placeAreaTrees(poly, kind, occ, addProp, budget) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of poly.outer) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  const area = (x1 - x0) * (y1 - y0);
  const spacing = Math.max(kind === 'wood' ? 8 : 15, Math.sqrt(area / 1500)); // cap per polygon
  let count = 0;
  for (let x = x0; x < x1 && count < budget; x += spacing) {
    for (let y = y0; y < y1 && count < budget; y += spacing) {
      const h = hash01(x * 12.7 + y * 3.3);
      if (kind === 'park' && h < 0.35) continue; // leave open lawns
      const q = [x + (hash01(x + y * 7.1) - 0.5) * spacing * 0.8, y + (hash01(x * 5.3 - y) - 0.5) * spacing * 0.8];
      if (!pointInRing(q, poly.outer) || poly.holes.some((hole) => pointInRing(q, hole))) continue;
      if (!occ.free(q, 1.5) || occ.belowDeck(q, TREE_H, 2.5)) continue;
      const conifer = kind === 'wood' && h > 0.6;
      addProp(conifer ? 'conifer' : 'tree', q, h * 6.28, 0.8 + hash01(q[0] - q[1]) * 0.6);
      occ.addPoint(q, 1);
      count++;
    }
  }
  return count;
}

// --- Street furniture from POIs -------------------------------------------------------------

/** OpenMapTiles POI (class, subclass) -> prop type. */
export function furnitureType(cls, subclass) {
  if (cls === 'bus' && subclass !== 'bus_station') return 'busStop';
  if (cls === 'railway' && subclass === 'tram_stop') return 'tramStop';
  if (cls === 'entrance' && subclass === 'subway_entrance') return 'metro';
  if (cls === 'railway' && subclass === 'subway') return 'metro';
  return {
    drinking_water: 'fountain',
    waste_basket: 'bin',
    recycling: 'recycling',
    bollard: 'bollard',
    lift_gate: 'barrier',
    parking: 'parkingSign',
    bicycle_parking: 'bikeRack',
    telephone: 'phone',
    fuel: 'fuel',
  }[cls] ?? null;
}

const FURNITURE_SIZE = { busStop: 2, tramStop: 1, fuel: 6, recycling: 1.2 };

/**
 * Places a furniture item at its POI, moved off the carriageway onto the roadside and turned so
 * its local +X runs along the road and local +Z points away from it.
 */
export function placeFurniture(item, occ, addProp) {
  const { type } = item;
  let p = item.p;
  if (type !== 'fuel' && occ.inBuilding(p)) return false;
  const road = occ.nearestRoad(p, 25);
  let rot = 0;
  if (road) {
    let d = road.dir;
    // Put the item on the right of d (so +Z faces away from the road).
    const side = (p[0] - road.foot[0]) * -d[1] + (p[1] - road.foot[1]) * d[0]; // >0: left of d
    if (side > 0) d = [-d[0], -d[1]];
    const right = [d[1], -d[0]];
    const min = road.halfW + (FURNITURE_SIZE[type] ?? 0.6);
    if (type !== 'fuel' && road.dist < min) p = [road.foot[0] + right[0] * min, road.foot[1] + right[1] * min];
    rot = Math.atan2(d[1], d[0]);
  }
  if (occ.nearPoint(p, 0.4) || (type !== 'fuel' && occ.onCarRoad(p, 0.4))) return false;
  addProp(type, p, rot);
  occ.addPoint(p, FURNITURE_SIZE[type] ?? 0.4);
  return true;
}

// --- Parking ---------------------------------------------------------------------------------

const STALL_W = 2.5;
const STALL_D = 5;
const BAY_L = 5.8; // kerbside (parallel) bay length
const BAY_W = 2.1;
const KERB_ROADS = new Set(['minor', 'tertiary']);
const OCCUPIED = 0.6; // share of spaces with a parked car
const KERB_BUILT_UP = 25; // a building this close to the bay

/**
 * Car parks: painted stalls on both sides of every parking aisle (the tiles have no stall data,
 * but bays line both sides of an aisle almost everywhere). 90° stalls on two-way aisles, 60° on
 * one-way ones. addCar(p, dir) parks a car centred at p, its length along dir.
 */
export function placeParkingLots(aisles, occ, markings, yAt, addCar, budget) {
  let cars = 0;
  for (const a of aisles) {
    const angle = a.oneway ? Math.PI / 6 : 0; // lean from perpendicular
    const step = STALL_W / Math.cos(angle);
    for (const side of [1, -1]) {
      let prev = null; // base point of the previous stall line, if that stall was usable
      walkAlong(a.pts, step, step / 2, (p, d) => {
        const out = [-d[1] * side, d[0] * side]; // away from the aisle
        const lean = a.oneway < 0 ? -1 : 1; // stalls lean with the traffic direction
        const w = [out[0] * Math.cos(angle) + d[0] * Math.sin(angle) * lean, out[1] * Math.cos(angle) + d[1] * Math.sin(angle) * lean];
        const base = [p[0] + out[0] * (a.width / 2 + 0.1), p[1] + out[1] * (a.width / 2 + 0.1)];
        const tip = [base[0] + w[0] * STALL_D, base[1] + w[1] * STALL_D];
        const ok = !occ.inBuilding(tip) && !occ.onRoad(tip, 0.2) && !occ.nearPoint(tip, 0.5) && occ.carFits(tip, w);
        if (!ok) {
          prev = null;
          return;
        }
        thinLine(markings, base, tip, yAt);
        if (prev) {
          const c = [(prev[0] + base[0]) / 2 + w[0] * STALL_D / 2, (prev[1] + base[1]) / 2 + w[1] * STALL_D / 2];
          if (!occ.inBuilding(c) && occ.carFits(c, w)) {
            if (cars < budget && hash01(c[0] * 1.3 + c[1] * 7.7) < OCCUPIED) {
              addCar(c, w);
              cars++;
            }
            occ.addCar(c, w); // reserve the stall even when empty
          }
        }
        prev = base;
      });
    }
  }
  return cars;
}

/**
 * Kerbside parallel parking on residential/minor streets (not in the tiles: generated). A parking
 * lane is added just outside the carriageway, so the drivable width doesn't change. Bays are
 * skipped at junctions (other roads), crossings, stops, buildings and anything else on the kerb.
 */
export function placeKerbParking(roads, occ, surface, markings, roadColor, addCar, budget, heightAt) {
  let cars = 0;
  for (const r of roads) {
    if (!KERB_ROADS.has(r.cls) || r.bridge || r.width < 6 || hash01(r.seed + 23) > 0.75) continue;
    for (const side of [1, -1]) {
      if (r.cls === 'tertiary' && side === -1 && hash01(r.seed + 5) < 0.5) continue; // often one side only
      // Bays that fit, grouped into rows; a single one between two gaps is left out.
      const rows = [];
      let row = null;
      walkAlong(r.pts, BAY_L, 4 + hash01(r.seed + side) * 3, (p, d) => {
        const bay = fitBay(p, d);
        if (!bay) row = null;
        else if (row) row.push(bay);
        else rows.push((row = [bay]));
      });
      for (const bays of rows) if (bays.length > 1) for (const bay of bays) drawBay(bay);

      function fitBay(p, d) {
        const out = [-d[1] * side, d[0] * side];
        const at = (u, v) => [p[0] + d[0] * u + out[0] * v, p[1] + d[1] * u + out[1] * v];
        const inner = r.width / 2;
        const c = at(0, inner + BAY_W / 2);
        // The whole bay (corners + centre) must be clear of buildings and other roads.
        const probes = [c, at(-BAY_L / 2, inner + BAY_W), at(BAY_L / 2, inner + BAY_W), at(-BAY_L / 2, inner + 0.3), at(BAY_L / 2, inner + 0.3)];
        if (probes.some((q) => occ.inBuilding(q)) || probes.slice(1).some((q) => occ.onRoad(q, 0.2, r))) return null;
        // Uphill side of a road cut into a slope: the ground rises over the bay (no room to park).
        if (probes.slice(1, 3).some((q) => heightAt(q[0], q[1]) > r.yAt(q[0], q[1]) + 0.05)) return null;
        const dir = side > 0 ? d : [-d[0], -d[1]]; // parked with the traffic on that side
        if (occ.belowDeck(c, Infinity, BAY_L)) return null;
        if (occ.nearPoint(c, BAY_L / 2) || !occ.carFits(c, dir)) return null;
        if (!occ.nearBuilding(at(0, inner + BAY_W + 2), KERB_BUILT_UP)) return null; // only in built-up streets, not country roads
        return { at, inner, c, dir };
      }

      function drawBay({ at, inner, c, dir }) {
        if (cars >= budget * 1.7 || !occ.carFits(c, dir)) return;
        const quad = [at(-BAY_L / 2, inner - 0.05), at(BAY_L / 2, inner - 0.05), at(BAY_L / 2, inner + BAY_W), at(-BAY_L / 2, inner + BAY_W)];
        // The bay continues the street's level cross-section.
        const markY = (e, n) => r.yAt(e, n) + 0.03;
        flatPoly(surface, quad, r.yAt, roadColor);
        addPolySkirt(surface, quad, r.yAt, heightAt); // on the downhill side the bay stands on a wall
        thinLine(markings, at(-BAY_L / 2, inner), at(-BAY_L / 2, inner + BAY_W), markY);
        thinLine(markings, at(-BAY_L / 2 + 0.05, inner + BAY_W - 0.07), at(BAY_L / 2 - 0.05, inner + BAY_W - 0.07), markY);
        occ.addCar(c, dir);
        if (cars < budget && hash01(c[0] * 2.1 - c[1] * 5.9) < OCCUPIED) {
          addCar(c, dir, r.yAt);
          cars++;
        }
      }
    }
  }
  return cars;
}

function thinLine(m, a, b, yAt, w = LINE_W) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 0.01) return;
  const n = [(-(b[1] - a[1]) / len) * (w / 2), ((b[0] - a[0]) / len) * (w / 2)];
  flatPoly(m, [[a[0] + n[0], a[1] + n[1]], [b[0] + n[0], b[1] + n[1]], [b[0] - n[0], b[1] - n[1]], [a[0] - n[0], a[1] - n[1]]], yAt, MARK.white);
}
