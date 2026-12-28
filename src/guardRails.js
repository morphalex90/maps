// Guard rails along motorways and trunk roads (pure, runs in the tile worker). The tiles have no barriers,
// so they are generated: a steel beam on posts along both edges, open wherever something joins or crosses.
// Coordinates are local [east, north] meters.
import { Color } from 'three';
import { densify, offsetLine } from './meshing.js';
import { walkAlong } from './streetDetail.js';

const RAIL_ROADS = new Set(['motorway', 'trunk']);
const OFFSET = 0.2; // meters from the road's edge to the beam
const CLEAR = 0.05; // meters kept free beside roads running alongside
const MOUTH = 3; // the same beside roads that join or cross, so cars can turn
const POST_SPACING = 4;
const MIN_LENGTH = 12;
const DECK_CLEAR = 1.5; // a bridge deck closer to the ground than this is in the way
const TOWN = 10; // meters around buildings in which trunk roads are streets with pavements
const TOP = 0.75;
const HEIGHT = 0.31;
const STEEL = new Color('#a9afb3');
const POST = new Color('#7d8286');

// Cross-section of the beam, top to bottom: [height below its top, meters towards the road].
const PROFILE = [[0, 0], [0.08, 0.07], [HEIGHT / 2, 0.01], [HEIGHT - 0.08, 0.07], [HEIGHT, 0]];

/**
 * roads: [{ cls, pts, width, lift, yAt }] on the ground; lines: LineIndex of everything a rail must not stand
 * on, data { width }; blocked(p, y) = other reasons for a gap.
 * Draws the rails, calls addWall(a, b, bottom, top) for the car and returns their posts.
 */
export function addGuardRails(m, roads, { lines, occ, heightAt, blocked, addWall }) {
  const posts = [];
  for (const r of roads) {
    if (!RAIL_ROADS.has(r.cls)) continue;
    const groundAt = (p) => Math.max(r.yAt(p[0], p[1]) - r.lift, heightAt(p[0], p[1]));
    const free = (p, d) => {
      let hit = false;
      lines.near(p, 1, (s, across, along) => {
        if (hit) return;
        const joins = s.data !== r && Math.abs(d[0] * s.dir[1] - d[1] * s.dir[0]) > 0.4;
        hit = along > 0 && along < s.len && across < s.data.width / 2 + (joins ? MOUTH : CLEAR);
      });
      return !hit && !occ.inBuilding(p) && !occ.nearPoint(p, 0.3) && !occ.belowDeck(p, DECK_CLEAR, CLEAR)
        && !(r.cls === 'trunk' && occ.nearBuilding(p, TOWN)) && !blocked(p, groundAt(p), r);
    };
    for (const side of [1, -1]) {
      const edge = densify(offsetLine(r.pts, side * (r.width / 2 + OFFSET)), 1);
      for (const { pts, starts, ends } of stretches(edge, free)) {
        const nodes = [];
        walkAlong(pts, POST_SPACING, 0, (p) => nodes.push(p));
        const last = pts[pts.length - 1];
        // The last post stands at the end; the one before makes way if it'd be right beside it.
        if (nodes.length > 1 && dist(nodes[nodes.length - 1], last) < POST_SPACING / 2) nodes.pop();
        nodes.push(last);
        // Where a rail ends for good, its beam goes down into the ground.
        const tops = nodes.map((p, i) => groundAt(p) + ((i === 0 && !starts) || (i === nodes.length - 1 && !ends) ? 0.05 : TOP));
        drawBeam(m, nodes, tops, side);
        for (let i = 0; i < nodes.length - 1; i++) {
          const y = [groundAt(nodes[i]), groundAt(nodes[i + 1])];
          addWall(nodes[i], nodes[i + 1], Math.min(...y) - 0.5, Math.max(...y) + TOP);
          const d = unit(nodes[i], nodes[i + 1]);
          if (i || starts) drawPost(m, nodes[i], d, side, tops[i] - 0.05, y[0] - 0.6);
        }
        posts.push(...nodes);
      }
    }
  }
  return posts;
}

const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const unit = (a, b) => {
  const len = dist(a, b) || 1;
  return [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
};

/** Free parts of a line: { pts, starts, ends: does it reach the line's own start / end, where the next one carries on? }. */
function stretches(line, free) {
  const out = [];
  let cur = null;
  line.forEach((p, i) => {
    const d = unit(line[Math.max(0, i - 1)], line[Math.min(line.length - 1, i + 1)]);
    if (!free(p, d)) {
      cur = null;
      return;
    }
    if (!cur) out.push((cur = { pts: [], starts: i === 0, ends: false }));
    cur.pts.push(p);
    cur.ends = i === line.length - 1;
  });
  return out.filter(({ pts, starts, ends }) => {
    if (pts.length < 2) return false;
    if (starts && ends) return true;
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += dist(pts[i - 1], pts[i]);
    return len >= MIN_LENGTH;
  });
}

/** Two triangles a-b-c-d ([east, up, north]) facing `out`. */
function quad(m, [a, b, c, d], out, color) {
  const [u, v] = [b, d].map((p) => p.map((x, k) => x - a[k]));
  // Counter-clockwise in world space, whose z is -north.
  const n = [u[2] * v[1] - u[1] * v[2], u[0] * v[2] - u[2] * v[0], u[1] * v[0] - u[0] * v[1]];
  const order = n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0 ? [a, c, b, a, d, c] : [a, b, c, a, c, d];
  for (const p of order) m.vert(p[0], p[1], p[2], 0, 0, color);
}

function drawBeam(m, nodes, tops, side) {
  // The same beam moved towards the road, so its joints stay closed in bends.
  const shifted = PROFILE.map(([, v]) => (v ? offsetLine(nodes, -side * v) : nodes));
  for (let i = 0; i < nodes.length - 1; i++) {
    const d = unit(nodes[i], nodes[i + 1]);
    const face = [d[1] * side, 0, -d[0] * side]; // towards the road
    const at = (k, j) => [shifted[k][j][0], tops[j] - PROFILE[k][0], shifted[k][j][1]];
    for (let k = 0; k < PROFILE.length - 1; k++) quad(m, [at(k, i), at(k, i + 1), at(k + 1, i + 1), at(k + 1, i)], face, STEEL);
  }
}

function drawPost(m, p, d, side, top, bottom) {
  const away = [-d[1] * side, d[0] * side]; // from the road
  const at = (u, v, y) => [p[0] + d[0] * u + away[0] * v, y, p[1] + d[1] * u + away[1] * v];
  const [w, near, far] = [0.05, 0.01, 0.12];
  const box = (u0, v0, u1, v1, out) => quad(m, [at(u0, v0, bottom), at(u1, v1, bottom), at(u1, v1, top), at(u0, v0, top)], out, POST);
  box(-w, near, w, near, [-away[0], 0, -away[1]]);
  box(-w, far, w, far, [away[0], 0, away[1]]);
  box(-w, near, -w, far, [-d[0], 0, -d[1]]);
  box(w, near, w, far, [d[0], 0, d[1]]);
  quad(m, [at(-w, near, top), at(w, near, top), at(w, far, top), at(-w, far, top)], [0, 1, 0], POST);
}
