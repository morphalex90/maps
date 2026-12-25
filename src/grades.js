// Keeps streets drivable on hillsides: elevation data has a sample every few meters, so next to a cliff a road that
// follows it jumps up and down. Real roads are cut into the slope or built up instead (pure, runs in the tile worker).
// Coordinates are local [east, north] meters.
import { densify, offsetLine } from './meshing.js';
import { profileSampler } from './streetDetail.js';

// Steepest a street of a class gets.
const GRADE = { motorway: 0.07, trunk: 0.08, primary: 0.1, secondary: 0.12, tertiary: 0.14, minor: 0.2 };
const OTHER = 0.24; // driveways and tracks
const CROSS_GRADE = 0.15; // between streets that overlap
const STEP = 6; // meters between the points of a street
const SLACK = 0.15; // meters: smaller corrections aren't worth it
const CELL = 24; // meters
const REACH = 500; // meters around the tile from which its streets may be affected
const ANCHOR_GRADE = 0.12; // grade at which streets come back from a height they have to meet

/**
 * Heights for a network of streets, none steeper than its class allows and as close to the ground as that lets them be:
 * halfway between the lowest such surface above the ground and the highest one below it. A height only depends on what's
 * close by along the streets, so neighbouring tiles agree. lines: [{ pts, keys, width, cls, rail, kind, open }], bridges (with a
 * `kind`; open = which ends are cut at a tile's edge) only link the streets at their ends;
 * inland(p) = meters to the edge of the tile; bounds = its bounds. Returns null when it's all flat enough, else
 * (line, pts, halfW, inTile) => meters above (or below, negative) the ground at (e, n), or null for a line that stays on it,
 * with .ends = heights where it's cut at the tile's edge; .at(key) = the height at a
 * vertex, .near(p) = at a point, .meeting(anchors) = the same with streets that meet given heights.
 */
export function easeGrades(lines, heightAt, { inland, bounds }) {
  const inReach = ([e, n]) => e > bounds.minE - REACH && e < bounds.maxE + REACH && n > bounds.minN - REACH && n < bounds.maxN + REACH;
  const nodes = [];
  const byKey = new Map();
  const add = () => nodes.push({ ground: -Infinity, links: [], len: [], cost: [] }) - 1;
  const courses = new Map(); // line -> { pts, ids }
  for (const l of lines) {
    if (l.rail || (l.kind ?? 'road') !== 'road' || !l.pts.some(inReach)) continue;
    const grade = GRADE[l.cls] ?? OTHER;
    const [pts, ids] = [[], []];
    l.keys.forEach((k, i) => {
      if (!byKey.has(k)) byKey.set(k, add());
      if (i) for (const p of densify([l.pts[i - 1], l.pts[i]], STEP).slice(1, -1)) [pts, ids].forEach((list, j) => list.push(j ? add() : p));
      pts.push(l.pts[i]);
      ids.push(byKey.get(k));
    });
    const half = (l.width ?? 6) / 2;
    pts.forEach((p, i) => {
      const v = nodes[ids[i]];
      const end = !i ? 0 : i === pts.length - 1 ? 1 : null;
      if (!l.kind || end !== null) Object.assign(v, { p, half: Math.max(v.half ?? 0, half), cut: !!l.kind && l.open[end] }); // bridges' ends may miss the streets by a little
      if (!l.kind) {
        const [a, b] = [pts[Math.max(0, i - 1)], pts[Math.min(pts.length - 1, i + 1)]];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const [x, y] = [(-(b[1] - a[1]) / len) * half, ((b[0] - a[0]) / len) * half];
        v.ground = Math.max(v.ground, heightAt(...p), heightAt(p[0] + x, p[1] + y), heightAt(p[0] - x, p[1] - y));
      }
      if (!i) return;
      const len = Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]);
      for (const [from, to] of [[v, ids[i - 1]], [nodes[ids[i - 1]], ids[i]]]) {
        from.links.push(to);
        from.len.push(len);
        from.cost.push(grade * len);
      }
    });
    if (!l.kind) courses.set(l, { pts, ids });
  }
  const cells = linkOverlaps(nodes);
  if (!nodes.some((v) => v.links.some((o, i) => nodes[o].ground - v.ground > v.cost[i] + SLACK))) return null;

  const ground = nodes.map((v) => v.ground);
  const above = spread(nodes, ground, 1);
  const below = spread(nodes, ground.map((h) => (h === -Infinity ? Infinity : h)), -1);
  const middle = above.map((h, i) => (h + below[i]) / 2);
  return meeting([]);

  /** Height of the streets that have a vertex at p, if any. */
  function near(p) {
    const [x, y] = p.map((c) => Math.floor(c / CELL));
    let best = null;
    for (const dx of [-1, 0, 1]) {
      for (const dy of [-1, 0, 1]) {
        for (const i of cells.get(cellOf(x + dx, y + dy)) ?? []) {
          const d = Math.hypot(nodes[i].p[0] - p[0], nodes[i].p[1] - p[1]);
          if (ground[i] > -Infinity && d < (best?.d ?? 1)) best = { d, i };
        }
      }
    }
    return best ? middle[best.i] : undefined;
  }

  /** The same, but anchors = [{ key, p, y }] = vertices where the streets have to meet a height. */
  function meeting(anchors) {
    const y = [...middle];
    const [up, down] = [new Map(), new Map()];
    for (const { key, p, y: height } of anchors) {
      const i = byKey.get(key);
      if (i === undefined) continue;
      if (Math.abs(height - y[i]) / ANCHOR_GRADE > inland(p) - 7) continue; // the neighbouring tile doesn't know
      (height > y[i] ? up : down).set(i, Math.abs(height - y[i]));
    }
    for (const [by, sign] of [[up, 1], [down, -1]]) {
      // Falls off along the streets.
      for (const [i, d] of by) {
        nodes[i].links.forEach((o, k) => {
          const to = d - nodes[i].len[k] * ANCHOR_GRADE;
          if (to <= (by.get(o) ?? 0)) return;
          by.delete(o); // visit it again
          by.set(o, to);
        });
      }
      for (const [i, d] of by) y[i] += sign * d;
    }

    const out = new Map();
    for (const [l, { pts, ids }] of courses) {
      if (!ids.some((i) => Math.abs(y[i] - ground[i]) > SLACK)) continue;
      out.set(l, { at: profileSampler(pts, ids.map((i) => y[i]), 0), off: profileSampler(pts, ids.map((i) => beyondSlack(y[i] - ground[i])), 0) });
    }
    /** pts = where the line ended up, halfW wide; inTile = which of its ends [start, end] aren't cut at the tile's edge. */
    const along = (l, line = l.pts, halfW = (l.width ?? 6) / 2, inTile = [true, true]) => {
      const course = out.get(l);
      if (!course) return null;
      const pts = densify(line, STEP);
      const [L, R] = [offsetLine(pts, halfW), offsetLine(pts, -halfW)];
      const off = pts.map((p, i) => {
        if ((i === 0 && !inTile[0]) || (i === pts.length - 1 && !inTile[1])) return course.off(...p); // as the neighbouring tile has it
        return beyondSlack(course.at(...p) - Math.max(heightAt(...p), heightAt(...L[i]), heightAt(...R[i])));
      });
      if (!off.some(Boolean)) return null;
      return Object.assign(profileSampler(pts, off, 0), { ends: [pts[0], pts[pts.length - 1]].map((p, end) => (inTile[end] || !course.off(...p) ? null : course.at(...p))) });
    };
    return Object.assign(along, { at: (k) => (ground[byKey.get(k)] > -Infinity ? y[byKey.get(k)] : undefined), near, meeting });
  }
}

const cellOf = (x, y) => x * 65536 + y;

/** Links streets that overlap side by side, as where they merge at a sharp angle: they can't be at different heights.
 * Bridges cut at a tile's edge only go on in their other half. */
function linkOverlaps(nodes) {
  const cells = new Map();
  nodes.forEach((v, i) => {
    if (!v.p) return;
    const [x, y] = v.p.map((c) => Math.floor(c / CELL));
    for (let c = 0; c < 9; c++) {
      for (const o of cells.get(cellOf(x + (c % 3) - 1, y + Math.floor(c / 3) - 1)) ?? []) {
        const u = nodes[o];
        const [dx, dy] = [u.p[0] - v.p[0], u.p[1] - v.p[1]];
        const most = v.cut ? 1 : Math.min(CELL, u.half + v.half);
        if (dx * dx + dy * dy > most * most || !u.cut !== !v.cut || v.links.includes(o)) continue;
        const len = Math.hypot(dx, dy);
        for (const [from, to] of [[v, o], [u, i]]) {
          from.links.push(to);
          from.len.push(len);
          from.cost.push(CROSS_GRADE * len);
        }
      }
    }
    const k = cellOf(x, y);
    (cells.get(k) ?? cells.set(k, []).get(k)).push(i);
  });
  return cells;
}

const beyondSlack = (d) => Math.sign(d) * Math.max(0, Math.abs(d) - SLACK);

/**
 * sign 1: raises heights until none is lower than a neighbour's by more than the cost of the link between them; -1: lowers
 * them likewise. Highest first, so every node is settled at once.
 */
function spread(nodes, heights, sign) {
  const y = heights.map((h) => h * sign);
  const heap = [];
  const push = (i) => {
    let at = heap.push([y[i], i]) - 1;
    while (at > 0) {
      const up = (at - 1) >> 1;
      if (heap[up][0] >= heap[at][0]) break;
      [heap[up], heap[at]] = [heap[at], heap[up]];
      at = up;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      for (let at = 0; ;) {
        let big = at;
        for (const c of [2 * at + 1, 2 * at + 2]) if (c < heap.length && heap[c][0] > heap[big][0]) big = c;
        if (big === at) break;
        [heap[big], heap[at]] = [heap[at], heap[big]];
        at = big;
      }
    }
    return top;
  };
  nodes.forEach((v, i) => v.links.some((o, k) => y[o] < y[i] - v.cost[k] - 1e-6) && push(i));
  while (heap.length) {
    const [h, i] = pop();
    if (h < y[i]) continue; // raised since
    const v = nodes[i];
    v.links.forEach((o, k) => {
      const to = h - v.cost[k];
      if (to <= y[o] + 1e-6) return;
      y[o] = to;
      push(o);
    });
  }
  return y.map((h) => h * sign);
}
