// Bridges across a tile edge: both tiles solve the pair of tiles they share it with, from the same
// input in the same order, so they arrive at the same deck height there.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { cachedFetch } from './cache.js';
import { classifyLine, clipLine } from './roadLines.js';
import { crossingLevels, joinLooseEnds, solveBridges } from './roadNetwork.js';
import { pairHeights } from './terrain.js';
import { tileBounds, tileToLonLat } from './tilemath.js';

const SNAP = 4; // tile units within which the two halves of a line are the same one
const EPS = 1e-6;

async function fetchTile(tileUrl, z, x, y) {
  try {
    const n = 2 ** z;
    const res = await cachedFetch(tileUrl.replace('{z}', z).replace('{x}', ((x % n) + n) % n).replace('{y}', y));
    if (!res.ok || res.status === 204) return null;
    return new VectorTile(new PbfReader(new Uint8Array(await res.arrayBuffer())));
  } catch {
    return null; // offline: the neighbour can't be shown either
  }
}

/**
 * Sets `y` (meters, without lift) on the tile-edge crossings (line.edges: [{ i, at: tile units }]) of
 * the tile's bridge lines. Only loads the neighbours a bridge leads to.
 */
export async function seamHeights({ z, x, y, tile, tileUrl, project }, bridgeLines) {
  const sides = [[-1, 0, (q) => q.x, 0], [1, 0, (q) => q.x, 1], [0, -1, (q) => q.y, 0], [0, 1, (q) => q.y, 1]];
  await Promise.all(sides.map(async ([dx, dy, across, far]) => {
    const own = bridgeLines.flatMap((l) => l.edges.filter((q) => Math.abs(across(q.at) - far * l.extent) < EPS).map((q) => ({ l, q })));
    if (!own.length) return;
    const other = await fetchTile(tileUrl, z, x + dx, y + dy);
    if (!other) return;
    const parts = [{ x, y, tile, mine: true }, { x: x + dx, y: y + dy, tile: other }];
    if (!far) parts.reverse(); // west or north one first
    for (const t of parts) t.bounds = tileBounds(t.x, t.y, project, z);
    const heightAt = await pairHeights(z, parts[0], parts[1]);
    if (!heightAt) return;
    const seam = solvePair(parts, dx !== 0, heightAt, project, z).map((s) => ({ ...s, t: parts[0].mine ? s.tA : s.tB }));
    for (const { l, q } of own) {
      const t = dx ? q.at.y : q.at.x;
      let best = null;
      for (const s of seam) if (s.kind === l.kind && Math.abs(s.t - t) < (best ? Math.abs(best.t - t) : SNAP)) best = s;
      if (best) q.y = best.y;
    }
  }));
}

/** Deck heights where bridges cross the edge between two tiles: [{ kind, tA, tB, y }], t = position along it. */
function solvePair(tiles, beside, heightAt, project, z) {
  const bridges = [];
  const ground = [];
  const groundKeys = new Set();
  const ends = [[], []]; // bridge ends on the shared edge, per tile
  const key = (p) => `${Math.round(p.x * 16)},${Math.round(p.y * 16)}`;
  tiles.forEach((t, side) => {
    const layer = t.tile.layers.transportation;
    for (let i = 0; i < (layer?.length ?? 0); i++) {
      const f = layer.feature(i);
      const type = f.type === 2 ? classifyLine(f.properties) : null;
      if (!type || (type.tunnel && !type.foot)) continue;
      const E = layer.extent;
      const shift = (p) => ({ x: p.x + (beside ? side * E : 0), y: p.y + (beside ? 0 : side * E) });
      const toLocal = (p) => project(tileToLonLat(t.x + p.x / E, t.y + p.y / E, z));
      for (const piece of f.loadGeometry().flatMap((raw) => clipLine(raw, E))) {
        if (piece.length < 2) continue;
        const l = { pts: piece.map(toLocal), keys: piece.map((p) => key(shift(p))) };
        if (!type.bridge) {
          for (const k of l.keys) groundKeys.add(k);
          if (!type.foot) ground.push(l);
          continue;
        }
        Object.assign(l, { kind: type.kind, width: type.width, layer: f.properties.layer, lift: 0, edges: [], open: [0, piece.length - 1].map((at, end) => {
          const p = piece[at];
          const along = beside ? p.y : p.x;
          const onShared = Math.abs((beside ? p.x : p.y) - (side ? 0 : E)) < EPS;
          if (onShared) ends[side].push({ l, at, end, t: along });
          return onShared || p.x < EPS || p.y < EPS || p.x > E - EPS || p.y > E - EPS;
        }) });
        bridges.push(l);
      }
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
  if (!seam.length) return [];

  // Only the bridges connected to the edge matter.
  joinLooseEnds(bridges, groundKeys);
  const byKey = new Map();
  for (const l of bridges) for (const k of l.keys) (byKey.get(k) ?? byKey.set(k, []).get(k)).push(l);
  const linked = new Set(seam.flatMap(({ a, b }) => [a.l, b.l]));
  for (const l of linked) for (const k of l.keys) for (const o of byKey.get(k)) linked.add(o); // grows while walked
  const inland = ([e, n]) => tiles.some(({ bounds: q }) => Math.min(e - q.minE, q.maxE - e, n - q.minN, q.maxN - n) > 50);
  solveBridges(bridges.filter((l) => linked.has(l)), groundKeys, heightAt, crossingLevels(ground, bridges), inland);
  return seam.map(({ a, b }) => ({ kind: a.l.kind, tA: a.t, tB: b.t, y: a.l.deckAt(...a.l.pts[a.end ? a.l.pts.length - 1 : 0]) }));
}
