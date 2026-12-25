// The vector tiles around the one being built: decoded once per worker, and their roads as lines.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { cachedFetch } from './cache.js';
import { classifyLine, clipLine } from './roadLines.js';

const KEEP = 12; // decoded tiles kept
const tiles = new Map(); // "z/x/y" -> Promise<VectorTile | null>
const lines = new WeakMap(); // VectorTile -> its road lines
const open = new WeakMap(); // VectorTile -> ids of its open tunnels
const OPEN_MAX = 60; // meters: longer tunnels are real ones
const OPEN_MAX_FLAT = 250; // meters: the same for those that aren't on a layer below the ground

export const decodeTile = (buffer) => (buffer?.byteLength ? new VectorTile(new PbfReader(new Uint8Array(buffer))) : null);

export function keepTile(z, x, y, tile) {
  const key = `${z}/${x}/${y}`;
  tiles.delete(key);
  tiles.set(key, tile); // most recently used last
  if (tiles.size > KEEP) tiles.delete(tiles.keys().next().value);
}

/** A decoded tile, or null when it's empty or can't be had (then it can't be shown either). */
export function neighbourTile(tileUrl, z, x, y) {
  const n = 2 ** z;
  const wrapped = ((x % n) + n) % n;
  const key = `${z}/${wrapped}/${y}`;
  const tile = tiles.get(key) ?? cachedFetch(tileUrl.replace('{z}', z).replace('{x}', wrapped).replace('{y}', y))
    .then(async (res) => (res.ok && res.status !== 204 ? decodeTile(await res.arrayBuffer()) : null))
    .catch(() => {
      tiles.delete(key); // try again next time
      return null;
    });
  keepTile(z, wrapped, y, tile);
  return tile;
}

/** Identifies a line of a tile by its ends (see openTunnels). */
export const tunnelId = (raw) => [raw[0], raw[raw.length - 1]].map((q) => `${q.x},${q.y}`).join(':');

/**
 * Short "tunnels" with nothing but bridges above them: streets that stay on the ground while the bridge
 * climbs over them. Railways can't climb that much, so below them only those marked as underground count: the
 * rest is dug in. Set of tunnelIds. Only those well inside the tile, so no neighbour needs to know.
 */
export function openTunnels(tile) {
  let out = open.get(tile);
  if (out) return out;
  out = new Set();
  open.set(tile, out);
  const layer = tile.layers.transportation;
  const tunnels = []; // [line, on a layer below the ground?]
  const above = []; // [type, line]
  for (let i = 0; i < (layer?.length ?? 0); i++) {
    const f = layer.feature(i);
    const type = f.type === 2 ? classifyLine(f.properties) : null;
    if (!type) continue;
    for (const raw of f.loadGeometry()) {
      if (type.tunnel && !type.foot) tunnels.push([raw, f.properties.layer < 0]);
      else if (!type.tunnel && !(type.foot && type.bridge)) above.push([type, raw]);
    }
  }
  if (!tunnels.length) return out;
  const E = layer.extent;
  for (const [raw, layered] of tunnels) {
    const max = ((layered ? OPEN_MAX : OPEN_MAX_FLAT) / 1700) * E; // a tile is about 1700 m wide at mid latitudes
    let length = 0;
    for (let i = 1; i < raw.length; i++) length += Math.hypot(raw[i].x - raw[i - 1].x, raw[i].y - raw[i - 1].y);
    if (length > max || raw.some((q) => q.x <= 0 || q.y <= 0 || q.x >= E || q.y >= E)) continue;
    const crossing = above.filter(([, line]) => crosses(raw, line));
    if (crossing.length && crossing.every(([type]) => type.bridge && (layered || !type.rail))) out.add(tunnelId(raw));
  }
  return out;
}

/** Do two lines cross, other than at a shared vertex? */
function crosses(a, b) {
  const side = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) {
      const [p, q, r, s] = [a[i - 1], a[i], b[j - 1], b[j]];
      if (Math.max(p.x, q.x) < Math.min(r.x, s.x) || Math.max(r.x, s.x) < Math.min(p.x, q.x)) continue;
      if (side(p, q, r) * side(p, q, s) < 0 && side(r, s, p) * side(r, s, q) < 0) return true;
    }
  }
  return false;
}

/** Road and rail lines of a tile, cut at its edges: [{ type (see classifyLine), cls, layer, E, piece: [{ x, y }] }]. */
export function tileLines(tile) {
  const layer = tile?.layers.transportation;
  if (!layer) return [];
  let out = lines.get(tile);
  if (out) return out;
  out = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    const kind = f.type === 2 ? classifyLine(f.properties) : null;
    if (!kind) continue;
    for (const raw of f.loadGeometry()) {
      const type = kind.tunnel && openTunnels(tile).has(tunnelId(raw)) ? { ...kind, tunnel: false } : kind;
      for (const piece of clipLine(raw, layer.extent)) {
        if (piece.length > 1) out.push({ type, cls: f.properties.class, layer: f.properties.layer, E: layer.extent, piece });
      }
    }
  }
  lines.set(tile, out);
  return out;
}
