// Bridges across a tile edge: both tiles solve the pair of tiles they share it with, from the same
// input in the same order, so they arrive at the same deck height there.
import { neighbourTile, tileLines } from './neighbours.js';
import { LineIndex, crossingLevels, joinCrossings, joinLooseEnds, sinkCrossings, solveBridges, spreadRaises } from './roadNetwork.js';
import { densify } from './meshing.js';
import { PATH_WIDTH } from './roadLines.js';
import { profileSampler } from './streetDetail.js';
import { pairHeights } from './terrain.js';
import { tileBounds, tileToLonLat } from './tilemath.js';

export const SNAP = 4; // tile units within which the two halves of a line are the same one
const BESIDE = 200; // tile units from the edge within which buildings of this tile may stand on a neighbour's street
const AROUND = 80; // meters around tunnels and bridges in which streets may leave the ground
const NEAR = 240; // tile units from the edge within which a bridge's embankments may reach across it
const REACH = 600; // tile units from the edge within which streets matter to those bridges
const SHARED = 250; // meters from the edge within which both tiles know how streets climb (see REACH in grades.js)
const EPS = 1e-6;

/**
 * What the bridges at the tile's edges need both tiles to agree on. Sets `y` (meters, without lift) on the
 * tile-edge crossings (line.edges: [{ i, at: tile units }]) of the tile's bridge lines. Returns lists of
 * [point, value]: landings = meters a bridge's end is built up, raises = the same for the vertices of the
 * streets around (both above where streetAt(p), see grades.js, has them), dips = [meters below ground, grade] where they pass below a deck.
 */
export async function solveSeams({ z, x, y, tile, tileUrl, project, streetAt = () => undefined }, bridgeLines) {
  const out = { landings: [], raises: [], dips: [] };
  const sides = [[-1, 0, (q) => q.x, 0], [1, 0, (q) => q.x, 1], [0, -1, (q) => q.y, 0], [0, 1, (q) => q.y, 1]];
  await Promise.all(sides.map(async ([dx, dy, across, far]) => {
    const other = await neighbourTile(tileUrl, z, x + dx, y + dy);
    if (!other) return;
    if (!bridgesNear(tile, across, far) && !bridgesNear(other, across, 1 - far)) return;
    const parts = [{ x, y, tile, mine: true }, { x: x + dx, y: y + dy, tile: other }];
    if (!far) parts.reverse(); // west or north one first
    for (const t of parts) t.bounds = tileBounds(t.x, t.y, project, z);
    const heightAt = await pairHeights(z, parts[0], parts[1]);
    if (!heightAt) return;
    const pair = solvePair(parts, dx !== 0, heightAt, project, z, streetAt);
    for (const k of ['landings', 'raises', 'dips']) out[k].push(...pair[k]);
    const seam = pair.seam.map((s) => ({ ...s, t: parts[0].mine ? s.tA : s.tB }));
    const own = bridgeLines.flatMap((l) => l.edges.filter((q) => Math.abs(across(q.at) - far * l.extent) < EPS).map((q) => ({ l, q })));
    for (const { l, q } of own) {
      const t = dx ? q.at.y : q.at.x;
      let best = null;
      for (const s of seam) if (s.kind === l.kind && Math.abs(s.t - t) < (best ? Math.abs(best.t - t) : SNAP)) best = s;
      if (best) q.y = best.y;
    }
  }));
  return out;
}

const bridgesNear = (tile, across, far) => tileLines(tile).some(({ type, E, piece }) => type.bridge && piece.some((p) => Math.abs(across(p) - far * E) < NEAR));

/**
 * The bridges at the edge between two tiles: { seam: [{ kind, tA, tB, y }] = deck heights where they cross
 * it, t = position along it; landings, raises, dips: see solveSeams }.
 */
function solvePair(tiles, beside, heightAt, project, z, streetAt) {
  const bridges = [];
  const ground = [];
  const walks = [];
  const tunnelKeys = [];
  const groundKeys = new Set();
  const ends = [[], []]; // bridge ends on the shared edge, per tile
  const streetEnds = []; // the same for the first tile's streets
  const edgeKeys = new Set();
  const key = (p) => `${Math.round(p.x * 16)},${Math.round(p.y * 16)}`;
  tiles.forEach((t, side) => {
    for (const { type, layer, E, piece } of tileLines(t.tile)) {
      const shift = (p) => ({ x: p.x + (beside ? side * E : 0), y: p.y + (beside ? 0 : side * E) });
      if (type.tunnel && !type.foot) {
        for (const p of piece) tunnelKeys.push(key(shift(p)));
        continue;
      }
      const l = { pts: piece.map((p) => project(tileToLonLat(t.x + p.x / E, t.y + p.y / E, z))), keys: piece.map((p) => key(shift(p))), rail: type.rail, width: type.width, open: [], edges: [] };
      const toEdge = (p) => Math.abs((beside ? p.x : p.y) - (side ? 0 : E));
      const onAnyEdge = (p) => p.x < EPS || p.y < EPS || p.x > E - EPS || p.y > E - EPS;
      l.near = piece.some((p) => toEdge(p) < (type.bridge ? NEAR : REACH));
      if (!type.bridge) {
        if (!type.foot) {
          for (const i of [0, piece.length - 1]) {
            const p = piece[i];
            if (!onAnyEdge(p)) continue;
            if (toEdge(p) < EPS) {
              // Both halves of a street share a vertex there.
              const end = { t: beside ? p.y : p.x, rail: type.rail, key: l.keys[i] };
              if (!side) streetEnds.push(end);
              else {
                let best = null;
                for (const q of streetEnds) if (q.rail === type.rail && Math.abs(q.t - end.t) < (best ? Math.abs(best.t - end.t) : SNAP)) best = q;
                if (best) l.keys[i] = best.key;
              }
            }
            edgeKeys.add(l.keys[i]);
          }
          ground.push(l);
        } else if (type.width >= PATH_WIDTH.pedestrian && !type.tunnel) walks.push(l);
        for (const k of l.keys) groundKeys.add(k);
        continue;
      }
      Object.assign(l, { kind: type.kind, layer, lift: 0, open: [0, piece.length - 1].map((at, end) => {
        const p = piece[at];
        const onShared = toEdge(p) < EPS;
        if (onShared) ends[side].push({ l, at, end, t: beside ? p.y : p.x });
        return onShared || onAnyEdge(p);
      }) });
      bridges.push(l);
    }
  });

  // Join the halves.
  const seam = [];
  for (const a of ends[0]) {
    let b = null;
    for (const c of ends[1]) if (!c.used && c.l.kind === a.l.kind && Math.abs(c.t - a.t) < (b ? Math.abs(b.t - a.t) : SNAP)) b = c;
    if (!b) continue;
    b.used = true;
    b.l.pts[b.at] = a.l.pts[a.at];
    b.l.keys[b.at] = a.l.keys[a.at];
    a.l.open[a.end] = b.l.open[b.end] = false;
    seam.push({ a, b });
  }

  // Only the bridges connected to the edge or close to it matter.
  joinLooseEnds(bridges, groundKeys);
  const byKey = new Map();
  for (const l of bridges) for (const k of l.keys) (byKey.get(k) ?? byKey.set(k, []).get(k)).push(l);
  const withLinked = (lines) => {
    const linked = new Set(lines);
    for (const l of linked) for (const k of l.keys) for (const o of byKey.get(k)) linked.add(o); // grows while walked
    return linked;
  };
  // Those that go on into a third tile keep to what each tile can do on its own.
  const whole = new Set();
  const beyond = new Set();
  for (const l of [...seam.flatMap(({ a, b }) => [a.l, b.l]), ...bridges.filter((o) => o.near)]) {
    if (whole.has(l) || beyond.has(l)) continue;
    const linked = withLinked([l]);
    for (const o of linked) ([...linked].some((q) => q.open.some(Boolean)) ? beyond : whole).add(o);
  }
  const crossed = crossingLevels(ground, bridges, walks);
  const out = { seam: [], landings: [], raises: [], dips: [] };
  const inTile = ([e, n]) => Math.max(...tiles.map(({ bounds: q }) => Math.min(e - q.minE, q.maxE - e, n - q.minN, q.maxN - n)));
  const [first, second] = tiles.map((t) => t.bounds);
  const lift = (p) => {
    if (Math.abs(beside ? p[0] - (first.maxE + second.minE) / 2 : p[1] - (first.minN + second.maxN) / 2) > SHARED) return 0;
    const by = (streetAt(p) ?? NaN) - heightAt(...p);
    return Math.abs(by) > 0.3 ? by : 0;
  };
  const offsetOf = (l) => {
    const by = l.pts.map(lift);
    return by.some(Boolean) ? profileSampler(l.pts, by, 0) : null;
  };
  if (beyond.size) solveBridges(bridges.filter((l) => beyond.has(l)), groundKeys, heightAt, crossed, inTile, undefined, lift);
  if (whole.size) {
    const [a, b] = tiles.map((t) => t.bounds);
    const all = { minE: Math.min(a.minE, b.minE), maxE: Math.max(a.maxE, b.maxE), minN: Math.min(a.minN, b.minN), maxN: Math.max(a.maxN, b.maxN) };
    const inPair = ([e, n]) => Math.min(e - all.minE, all.maxE - e, n - all.minN, all.maxN - n);
    const lines = bridges.filter((l) => whole.has(l));
    const landings = solveBridges(lines, groundKeys, heightAt, crossed, inPair, undefined, lift);
    for (const v of landings.values()) v.raise = Math.max(0, v.raise - lift(v.at.split(',').map(Number)));
    const streets = ground.filter((l) => l.near);
    joinLooseEnds(streets.filter((l) => !l.rail), edgeKeys, true);
    joinCrossings(streets.filter((l) => !l.rail));
    const raises = spreadRaises(landings, streets);
    const level = new Set([...tunnelKeys, ...bridges.flatMap((l) => [l.keys[0], l.keys[l.keys.length - 1]])]);
    const dips = sinkCrossings(lines, streets, { heightAt, raises, level, reachable: (p, d) => inPair(p) > d, offsetOf });
    for (const l of lines) l.keys.forEach((k, i) => landings.get(k)?.raise > 0.05 && out.landings.push([l.pts[i], landings.get(k).raise]));
    for (const l of streets) {
      l.keys.forEach((k, i) => {
        if (raises.has(k)) out.raises.push([l.pts[i], raises.get(k)[0]]);
        if (dips.has(k)) out.dips.push([l.pts[i], dips.get(k)]);
      });
    }
  }
  out.seam = seam.map(({ a, b }) => ({ kind: a.l.kind, tA: a.t, tB: b.t, y: a.l.deckAt(...a.l.pts[a.end ? a.l.pts.length - 1 : 0]) }));
  return out;
}

/** Looks up [point, value] pairs by position: (p) => the greatest value there (or what `size` makes of it), or undefined. */
export function valuesAt(list, size = (v) => v) {
  const at = new Map();
  const id = (p) => `${Math.round(p[0] * 50)},${Math.round(p[1] * 50)}`;
  for (const [p, v] of list) if (!(size(at.get(id(p)) ?? null) >= size(v))) at.set(id(p), v);
  return (p) => at.get(id(p));
}

/** Gives lines a vertex at points that lie in between two of theirs. */
export function addVertices(lines, points) {
  const index = new LineIndex();
  for (const l of lines) index.add(l.pts, l);
  for (const p of points) {
    const hits = new Set();
    index.near(p, 1, (s, across, along) => across < 0.05 && along > 0.05 && along < s.len - 0.05 && hits.add(s));
    for (const { data: l } of hits) {
      for (let i = 1; i < l.pts.length; i++) {
        const [a, b] = [l.pts[i - 1], l.pts[i]];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const along = ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / (len || 1);
        const across = Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) / (len || 1);
        if (across > 0.05 || along < 0.05 || along > len - 0.05) continue;
        l.pts.splice(i, 0, p);
        l.keys.splice(i, 0, `seam ${p}`);
        break;
      }
    }
  }
}

/**
 * The car roads around a tile as one network with its own: own = { ground, tunnels, bridges }, lines { pts, keys,
 * raw (tile units), rail } cut at the tile's edges. Lines of the four tiles beside it are added in the
 * same units and share a vertex with the own line they continue.
 * Returns { ground, tunnels, bridges, far: streets and bridges of the tiles at its corners, level: vertex ids where bridges start, edge: ids on a tile edge, beside:
 * [{ pts, width }] = streets just across the edge, also those through buildings }.
 */
export async function wideNetwork({ z, x, y, tileUrl, project }, own) {
  const net = { ground: [...own.ground], tunnels: [...own.tunnels], bridges: [...own.bridges], level: new Set(), edge: new Set(), beside: [] };
  const ends = []; // of own lines, on the tile's edge
  const E = 4096;
  const onEdge = (p) => [p.x, p.y].some((c) => Math.abs(c) < EPS || Math.abs(c - E) < EPS);
  for (const l of [...own.ground, ...own.tunnels]) {
    for (const i of [0, l.raw.length - 1]) {
      if (!onEdge(l.raw[i])) continue;
      ends.push({ p: l.raw[i], at: l.pts[i], key: l.keys[i], l });
      net.edge.add(l.keys[i]);
    }
  }
  const sides = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const tiles = await Promise.all(sides.map(([dx, dy]) => neighbourTile(tileUrl, z, x + dx, y + dy)));
  sides.forEach(([dx, dy], side) => {
    for (const { type, cls, layer, piece } of tileLines(tiles[side])) {
      const street = !type.rail && !type.bridge && (!type.tunnel || type.foot) && type.width >= 2.5; // tunnels for pedestrians are archways
      if (type.foot && !street) continue;
      const raw = piece.map((p) => ({ x: p.x + dx * E, y: p.y + dy * E }));
      const l = { raw, pts: raw.map((p) => project(tileToLonLat(x + p.x / E, y + p.y / E, z))), keys: raw.map((p) => p.x * 65536 + p.y), rail: type.rail, cls, width: type.width, open: [], edges: [] };
      const close = raw.some((p) => Math.max(-p.x, p.x - E, -p.y, p.y - E) < BESIDE);
      if (street && close) net.beside.push({ pts: l.pts, width: type.width });
      if (type.tunnel && close) l.close = true;
      if (type.foot) continue;
      const last = raw.length - 1;
      if (type.bridge) {
        for (const i of [0, last]) {
          if (!onEdge(piece[i])) {
            net.level.add(l.keys[i]);
            continue;
          }
          let best = null;
          for (const o of own.bridges) {
            for (const q of o.edges) {
              const d = Math.hypot(q.at.x - raw[i].x, q.at.y - raw[i].y);
              if (o.kind === type.kind && d < (best?.d ?? SNAP)) best = { d, key: o.keys[q.i] };
            }
          }
          if (best) l.keys[i] = best.key;
        }
        net.bridges.push(Object.assign(l, { kind: type.kind, open: [0, last].map((i) => onEdge(piece[i])) }));
        continue;
      }
      for (const i of [0, last]) {
        if (!onEdge(piece[i])) continue;
        let best = null;
        for (const q of ends) {
          const d = Math.hypot(q.p.x - raw[i].x, q.p.y - raw[i].y);
          if (!!q.l.rail === type.rail && d < (best?.d ?? SNAP)) best = { d, q };
        }
        if (best) {
          [l.keys[i], l.pts[i]] = [best.q.key, best.q.at];
          if (type.tunnel && best.q.l.tunnel) (l.halves ??= []).push(best.q.l);
        }
        net.edge.add(l.keys[i]);
      }
      if (!type.tunnel) net.ground.push(l);
      else net.tunnels.push(Object.assign(l, { tunnel: true, layer, layered: layer < 0 }));
    }
  });
  const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  const diagonal = await Promise.all(corners.map(([dx, dy]) => neighbourTile(tileUrl, z, x + dx, y + dy)));
  net.far = corners.flatMap(([dx, dy], i) => tileLines(diagonal[i]).flatMap(({ type, cls, piece }) => {
    if (type.foot || type.rail || type.tunnel) return [];
    const raw = piece.map((p) => ({ x: p.x + dx * E, y: p.y + dy * E }));
    return { pts: raw.map((p) => project(tileToLonLat(x + p.x / E, y + p.y / E, z))), keys: raw.map((p) => p.x * 65536 + p.y), cls, width: type.width, kind: type.bridge ? type.kind : undefined, open: [0, piece.length - 1].map((i) => onEdge(piece[i])) };
  }));
  return net;
}

/**
 * Joins the streets of a network (see wideNetwork) that meet between two vertices, and tells the passages among its tunnels. Not before
 * their grades are eased: neighbouring tiles don't find quite the same junctions, but have to come to the same heights.
 */
export function joinNetwork(net, isPassage) {
  // Junctions matter where streets leave the ground's level: around tunnels and bridges.
  const around = new Set();
  const cells = ({ pts }, fn) => {
    for (const [e, n] of densify(pts, AROUND / 2)) fn(Math.floor(e / AROUND), Math.floor(n / AROUND));
  };
  for (const l of [...net.tunnels, ...net.bridges]) {
    cells(l, (i, j) => {
      for (const u of [-1, 0, 1]) for (const v of [-1, 0, 1]) around.add(`${i + u},${j + v}`);
    });
  }
  const streets = net.ground.filter((l) => {
    let near = false;
    if (!l.rail) cells(l, (i, j) => (near ||= around.has(`${i},${j}`)));
    return near;
  });
  joinLooseEnds(streets, net.edge, true);
  joinCrossings(streets);
  // Both halves of a tunnel are the same kind of tunnel.
  for (const t of net.tunnels) t.passage = isPassage(t, net.ground);
  for (const t of net.tunnels) for (const o of t.halves ?? []) t.passage = o.passage = t.passage && o.passage;
  for (const t of net.tunnels) if (t.passage) for (const k of t.keys) net.level.add(k);
  for (const t of net.tunnels) if (t.passage && t.close) net.beside.push({ pts: t.pts, width: t.width });
}
