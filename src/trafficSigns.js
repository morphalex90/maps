// Traffic signs and the road markings that go with them (pure, runs in the tile worker). The tiles only have
// road classes and one-way streets, so priorities are inferred: smaller streets give way to bigger ones, everyone
// gives way to a roundabout. Coordinates are local [east, north] meters.
import { MARK, shape } from './streetDetail.js';
import { polylineLengths } from './meshing.js';

const RANK = { minor: 1, busway: 1, tertiary: 2, secondary: 3, primary: 4, trunk: 5, motorway: 6 };
const RAMP_RANK = 1.5;
const RING_RANK = 9;
const STOP_RANK = 3; // streets joining one of at least this rank stop, others yield
const LIT = 14; // meters around a crossing with traffic lights that belong to it
const MIN_ARM = 12; // meters of street needed behind a line
const RING_MAX = 350; // meters round the largest roundabout
const LINE = 0.4;

// Where traffic keeps left: [min lat, max lat, min lon, max lon], roughly.
const LEFT = [
  [49.8, 61, -11, 1.8], // British Isles
  [30, 46, 129.4, 146], [24, 30, 122.9, 132], // Japan
  [-48, -10, 112, 180], [-11, 1, 95, 141], // Australia, New Zealand, Indonesia
  [1, 20.4, 97.4, 102.2], [1, 7, 99.6, 119.3], // Thailand, Malaysia, Singapore
  [5.5, 30, 68, 92], [24, 35, 61, 75], // India, Sri Lanka, Bangladesh, Pakistan
  [-35, -17, 11.7, 41], [-27, 4.5, 29, 42], // southern and eastern Africa
  [35.7, 36.1, 14.1, 14.6], [34.5, 35.8, 32.2, 34.7], // Malta, Cyprus
  [22.1, 22.6, 113.8, 114.5], // Hong Kong
];
export const drivesLeft = ({ lat, lon }) => LEFT.some(([a, b, c, d]) => lat > a && lat < b && lon > c && lon < d);
export const isNorthAmerica = ({ lat, lon }) => lat > 24 && lat < 72 && lon > -170 && lon < -52;

// Block letters made of upright and level strokes: [u0, v0, u1, v1] in a box 1 wide and 1 high.
const T = 0.24;
const GLYPHS = {
  S: [[0, 1 - T / 2, 1, 1], [0, 0.5, T, 1 - T / 2], [0, 0.5 - T / 4, 1, 0.5 + T / 4], [1 - T, T / 2, 1, 0.5], [0, 0, 1, T / 2]],
  T: [[0, 1 - T / 2, 1, 1], [0.5 - T / 2, 0, 0.5 + T / 2, 1 - T / 2]],
  O: [[0, 0, T, 1], [1 - T, 0, 1, 1], [T, 0, 1 - T, T / 2], [T, 1 - T / 2, 1 - T, 1]],
  P: [[0, 0, T, 1], [T, 1 - T / 2, 1, 1], [1 - T, 0.5, 1, 1 - T / 2], [T, 0.5 - T / 4, 1, 0.5 + T / 4]],
};

/** Text as rectangles [u0, v0, u1, v1], centred, `width` x `height` in all. */
export function textRects(text, width, height) {
  const pitch = width / (text.length - 0.25);
  return [...text].flatMap((ch, i) => GLYPHS[ch].map(([u0, v0, u1, v1]) => [
    (i + u0 * 0.75) * pitch - width / 2, (v0 - 0.5) * height, (i + u1 * 0.75) * pitch - width / 2, (v1 - 0.5) * height,
  ]));
}

const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const rankOf = (r) => (r.ramp ? RAMP_RANK : RANK[r.cls] ?? 0);

/**
 * Streets that form a small circle: Map of street -> which way traffic goes round (1 = along its points, -1 = against).
 * Often they aren't tagged as one-way, then only curved pieces count.
 */
export function findRoundabouts(streets, left) {
  const key = (p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
  const from = new Map();
  const ways = [];
  const add = (r, pts, way, len) => {
    const w = { r, pts, way, len, end: key(pts.at(-1)) };
    ways.push(w);
    from.set(key(pts[0]), [...(from.get(key(pts[0])) ?? []), w]);
  };
  const ends = new Map(); // point -> streets there
  for (const r of streets) for (const k of new Set(r.pts.map(key))) ends.set(k, (ends.get(k) ?? 0) + 1);
  for (const r of streets) {
    const len = polylineLengths(r.pts).at(-1);
    if (len > RING_MAX) continue;
    const back = [...r.pts].reverse();
    if (r.oneway) add(r, r.oneway < 0 ? back : r.pts, Math.sign(r.oneway), len);
    else if (r.pts.length > 2 && dist(r.pts[0], r.pts.at(-1)) < 0.985 * len) {
      const closed = key(r.pts[0]) === key(r.pts.at(-1));
      // A loop with a single way in is a turning circle.
      if (closed && [...new Set(r.pts.map(key))].filter((k) => ends.get(k) > 1).length < 2) continue;
      add(r, r.pts, 1, len);
      if (!closed) add(r, back, -1, len);
    }
  }
  const rings = new Map();
  const follow = (path, len) => {
    if (path.at(-1).end === key(path[0].pts[0])) {
      const pts = path.flatMap((w) => w.pts.slice(1));
      let area = 0;
      pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length];
        area += (p[0] * q[1] - q[0] * p[1]) / 2;
      });
      if (Math.abs(area) / len ** 2 < 0.066) return; // 0.0796 for a circle, 0.0625 for a square block
      const turn = Math.sign(area) * (left ? -1 : 1); // counter-clockwise where traffic keeps right
      for (const w of path) rings.set(w.r, w.r.oneway ? Math.sign(w.r.oneway) : w.way * turn);
      return;
    }
    if (path.length >= 10) return;
    for (const w of from.get(path.at(-1).end) ?? []) {
      if (len + w.len < RING_MAX && !path.some((q) => q.r === w.r)) follow([...path, w], len + w.len);
    }
  };
  for (const w of ways) if (!rings.has(w.r)) follow([w], w.len);
  return rings;
}

/**
 * streets: car roads on the ground { pts, width, cls, ramp, oneway, lift, yAt }; index: LineIndex of them.
 * rings: see findRoundabouts. lit: crossings with traffic lights [e, n]; zebras: [{ p, dir, width }]; usable(p, r) = can a line be painted there?
 * addSign(type, p, dir, r) stands a sign at p for traffic going dir, or returns false when there's no room.
 */
export function addTrafficSigns(m, streets, { index, rings, lit, zebras, left, america, usable, addSign }) {
  const rank = (r) => (rings.has(r) ? RING_RANK : rankOf(r));
  const kerb = left ? -1 : 1; // 1: signs on the right
  /** A sign beside the road at p, for traffic going d. */
  const post = (type, r, p, d) => [0.6, 1.3, 2.2].some((gap) => {
    const off = (r.width / 2 + gap) * kerb;
    return addSign(type, [p[0] + d[1] * off, p[1] - d[0] * off], d, r);
  });
  const isLit = (p) => lit.some((q) => dist(p, q) < LIT);

  for (const r of streets) {
    const s = polylineLengths(r.pts);
    const L = s.at(-1);
    const at = (t) => {
      let i = 1;
      while (i < s.length - 1 && s[i] < t) i++;
      const [a, b] = [r.pts[i - 1], r.pts[i]];
      const len = s[i] - s[i - 1] || 1;
      const k = (t - s[i - 1]) / len;
      return { p: [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k], d: [(b[0] - a[0]) / len, (b[1] - a[1]) / len] };
    };
    const meets = meetings(r, s, index);

    // --- Lines and signs where it gives way -------------------------------------------------
    const crossed = rings.has(r) ? [] : meets.filter(({ o, sine, p, through }) => {
      if (sine < (rings.has(o) ? 0.3 : 0.5)) return false;
      return (rank(o) > rank(r) && through) || (r.width >= 8 && o.width >= 8 && isLit(p));
    });
    // Several pieces of one street, or streets that meet in one place, get one line: in front of the widest.
    const majors = [];
    for (const q of crossed.sort((a, b) => rank(b.o) - rank(a.o) || b.o.width / b.sine - a.o.width / a.sine)) {
      if (!majors.some((k) => Math.abs(k.t - q.t) < 4)) majors.push(q);
    }
    for (const way of [1, -1]) {
      if (r.oneway && Math.sign(r.oneway) !== way) continue;
      for (const { o, t, sine, p: junction } of majors) {
        const signal = isLit(junction);
        const cos = Math.sqrt(1 - sine * sine);
        let back = (o.width / 2 + 0.6 + (r.width / 2) * cos) / sine + LINE / 2;
        // In front of a zebra crossing, not on it.
        for (let k = 0; k < 10 && zebras.some((z) => t - way * back > 0 && t - way * back < L && dist(z.p, at(t - way * back).p) < 2.6); k++) back += 1;
        const [line, start] = [t - way * back, t - way * (back + MIN_ARM)];
        if (Math.min(line, start) < 0 || Math.max(line, start) > L) continue;
        // Not between the two carriageways of the same road.
        if (majors.some((q) => q.t !== t && (t - q.t) * way > 1 && (t - q.t) * way < back + MIN_ARM)) continue;
        const { p, d } = at(line);
        const dir = [d[0] * way, d[1] * way];
        if (!usable(p, r)) continue;
        const stop = !signal && !rings.has(o) && !r.ramp && rank(o) >= STOP_RANK;
        // Its lanes, from the middle of a two-way street to the kerb, in meters to the left of travel.
        const [v0, v1] = r.oneway ? [-r.width / 2 + 0.3, r.width / 2 - 0.3] : kerb > 0 ? [-r.width / 2 + 0.3, -0.15] : [0.15, r.width / 2 - 0.3];
        const yAt = (e, n) => r.yAt(e, n) + 0.03;
        if (signal || stop) shape(m, p, dir, [[-LINE / 2, v0], [LINE / 2, v0], [LINE / 2, v1], [-LINE / 2, v1]], yAt, MARK.white);
        else {
          const n = Math.max(1, Math.floor((v1 - v0) / 0.75));
          for (let i = 0; i < n; i++) {
            const v = v0 + ((i + 0.5) * (v1 - v0)) / n;
            shape(m, p, dir, [[0.3, v - 0.25], [0.3, v + 0.25], [-0.4, v]], yAt, MARK.white);
          }
        }
        if (stop && !r.oneway && v1 - v0 > 2) {
          const c = at(t - way * (back + 2.6));
          const cd = [c.d[0] * way, c.d[1] * way];
          const mid = (v0 + v1) / 2;
          for (const [u0, w0, u1, w1] of textRects('STOP', Math.min(2.4, v1 - v0 - 0.4), 1.8)) {
            shape(m, c.p, cd, [[w0, mid - u0], [w0, mid - u1], [w1, mid - u1], [w1, mid - u0]], yAt, MARK.white);
          }
        }
        if (!signal) post(stop ? 'stopSign' : 'yieldSign', r, p, dir);
      }
    }

    // --- One-way streets --------------------------------------------------------------------
    if (!r.oneway || rings.has(r) || L < 30) continue;
    const forward = r.oneway > 0;
    for (const first of [true, false]) {
      const atStart = first === forward; // of the polyline
      const end = atStart ? 0 : L;
      const here = meets.filter(({ t }) => Math.abs(t - end) < 1.5);
      const side = here.filter((q) => q.sine > 0.5);
      // Carries on as another piece of the same one-way street?
      if (!side.length || here.some((q) => q.sine <= 0.5 && q.o.oneway)) continue;
      const back = Math.max(...side.map((q) => q.o.width / 2 / q.sine)) + 1.5;
      if (back > L / 2) continue;
      const { p, d } = at(atStart ? back : L - back);
      if (!usable(p, r)) continue;
      const travel = forward ? d : [-d[0], -d[1]];
      if (!first) post('noEntrySign', r, p, [-travel[0], -travel[1]]);
      else if (!america && !r.ramp && !side.some((q) => rings.has(q.o)) && rankOf(r) < RANK.trunk) post('oneWaySign', r, p, travel);
    }
  }

  for (const { p, dir, width } of zebras) {
    for (const way of [1, -1]) {
      const d = [dir[0] * way, dir[1] * way];
      const near = [p[0] - d[0] * 2, p[1] - d[1] * 2];
      post(america ? 'crossingSignUS' : 'crossingSign', { width }, near, d);
    }
  }
}

/**
 * Where a street meets others: [{ o: the other one, t: meters along r, p, sine of the angle, through: does the
 * other carry on past r? }].
 */
function meetings(r, s, index) {
  const found = [];
  const seen = new Set();
  const last = r.pts.length - 1;
  for (let i = 0; i < last; i++) {
    const [a, b] = [r.pts[i], r.pts[i + 1]];
    const len = s[i + 1] - s[i];
    if (len < 1e-6) continue;
    const d = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    for (let k = 0; k <= len + 9.9; k += 10) {
      const q = Math.min(k, len);
      index.near([a[0] + d[0] * q, a[1] + d[1] * q], 6, (seg) => {
        if (seg.data === r || seen.has(`${i},${seg.id ??= nextId++}`)) return;
        seen.add(`${i},${seg.id}`);
        const cross = d[0] * seg.dir[1] - d[1] * seg.dir[0];
        const w = [seg.a[0] - a[0], seg.a[1] - a[1]];
        let u; // along r
        let v; // along the other
        if (Math.abs(cross) > 0.2) {
          u = (w[0] * seg.dir[1] - w[1] * seg.dir[0]) / cross;
          v = (w[0] * d[1] - w[1] * d[0]) / cross;
        } else {
          // Nearly in line: they only meet end to end.
          const ends = [[a, 0], [b, len]].flatMap(([p, t]) => [[seg.a, 0], [seg.b, seg.len]].map(([o, y]) => [dist(p, o), t, y]));
          const best = ends.sort((x, y) => x[0] - y[0])[0];
          if (best[0] > 0.5) return;
          [, u, v] = best;
        }
        const loose = [i === 0 ? 2 : 0.05, i === last - 1 ? 2 : 0.05]; // it may stop a little short of the other
        if (u < -loose[0] || u > len + loose[1] || v < -0.5 || v > seg.len + 0.5) return;
        const t = Math.min(s[last], Math.max(0, s[i] + u));
        const p = [a[0] + d[0] * u, a[1] + d[1] * u];
        const same = found.find((f) => f.o === seg.data && Math.abs(f.t - t) < 3);
        if (same) same.sine = Math.max(same.sine, Math.abs(cross));
        else found.push({ o: seg.data, t, p, sine: Math.abs(cross) });
      });
    }
  }
  for (const f of found) {
    const { pts } = f.o;
    const inside = dist(pts[0], f.p) > 3 && dist(pts.at(-1), f.p) > 3;
    const closed = dist(pts[0], pts.at(-1)) < 0.5;
    f.through = inside || closed || found.some((g) => g.o !== f.o && Math.abs(g.t - f.t) < 3 && g.sine > 0.3 && rankOf(g.o) >= rankOf(f.o));
  }
  return found;
}
let nextId = 1;
