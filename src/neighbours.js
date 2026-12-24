// The vector tiles around the one being built: decoded once per worker, and their roads as lines.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { cachedFetch } from './cache.js';
import { classifyLine, clipLine } from './roadLines.js';

const KEEP = 12; // decoded tiles kept
const tiles = new Map(); // "z/x/y" -> Promise<VectorTile | null>
const lines = new WeakMap(); // VectorTile -> its road lines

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

/** Road and rail lines of a tile, cut at its edges: [{ type (see classifyLine), cls, layer, E, piece: [{ x, y }] }]. */
export function tileLines(tile) {
  const layer = tile?.layers.transportation;
  if (!layer) return [];
  let out = lines.get(tile);
  if (out) return out;
  out = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    const type = f.type === 2 ? classifyLine(f.properties) : null;
    if (!type) continue;
    for (const raw of f.loadGeometry()) {
      for (const piece of clipLine(raw, layer.extent)) {
        if (piece.length > 1) out.push({ type, cls: f.properties.class, layer: f.properties.layer, E: layer.extent, piece });
      }
    }
  }
  lines.set(tile, out);
  return out;
}
