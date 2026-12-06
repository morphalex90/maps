// Building style inference + roof geometry (pure, runs in the tile worker).
// OpenMapTiles buildings only carry height/min_height/colour, so the style comes from
// height, footprint shape, the POIs inside the footprint and the surrounding land use.
import { Color } from 'three';
import { hash01 } from './meshing.js';

const palette = (...hex) => hex.map((h) => new Color(h));
export const PALETTES = {
  plaster: palette('#e8d9c0', '#d9b99b', '#c98f6b', '#e3c89a', '#cfc6b8', '#b8a48c', '#e6e0d4', '#d4a373'),
  glass: palette('#8fb3c9', '#7d9bb0', '#a7c4cf', '#6f8fa6', '#9aa9b5', '#86a9a3'),
  industrial: palette('#b9bcbf', '#a3a8ad', '#c9c4b8', '#8f969c', '#b5ad9c'),
  pitchedRoof: palette('#a5533a', '#8c4a35', '#b0613f', '#6b5f57', '#5a5f66'),
  flatRoof: palette('#8e8a84', '#9b968e', '#7f7b76', '#a29d94', '#8a8f93'),
  stone: palette('#e9e2cf'),
};

export const pick = (list, seed) => list[Math.floor(hash01(seed) * list.length) % list.length];

// POI classes (OpenMapTiles `poi` layer) that tell us what a building is.
export const POI_KIND = {
  landmark: new Set(['attraction', 'place_of_worship', 'monument', 'castle', 'museum', 'town_hall']),
  shop: new Set([
    'shop', 'restaurant', 'cafe', 'clothing_store', 'grocery', 'fast_food', 'ice_cream', 'bar', 'beer',
    'bank', 'pharmacy', 'bakery', 'butcher', 'hairdresser', 'alcohol_shop', 'laundry', 'bicycle', 'car',
    'music', 'post', 'art_gallery',
  ]),
  office: new Set(['office']),
};
export const INDUSTRIAL_LANDUSE = new Set(['industrial', 'railway', 'garages']);
export const COMMERCIAL_LANDUSE = new Set(['commercial', 'retail']);

/**
 * Decide a style for one building.
 * info: { h, min, area, pois: Set of kinds, landuse: 'industrial'|'commercial'|null, rect: obb|null, seed }
 */
export function classify({ h, min, area, pois, landuse, rect, seed }) {
  const height = h - min;
  if (pois.has('landmark')) return 'landmark';
  if (h >= 40 || (pois.has('office') && h >= 20) || (landuse === 'commercial' && h >= 25)) return 'glass';
  if (landuse === 'industrial' || (area > 2500 && h <= 14 && !pois.has('shop'))) return 'industrial';
  if (min === 0 && height >= 7 && (pois.has('shop') || (landuse === 'commercial' && hash01(seed + 5) < 0.6))) {
    return 'shop';
  }
  if (rect && min === 0 && h <= 12 && area >= 30 && area <= 320 && !pois.has('shop')) return 'house';
  return 'apartment';
}

/** Minimal-area rectangle aligned to one of the ring's edges: { cx, cy, ux, uy, hu, hv }. */
export function orientedBox(ring) {
  let best = null;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.5) continue;
    const ux = (b[0] - a[0]) / len;
    const uy = (b[1] - a[1]) / len;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of ring) {
      const u = x * ux + y * uy;
      const v = -x * uy + y * ux;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u);
      v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) {
      const cu = (u0 + u1) / 2;
      const cv = (v0 + v1) / 2;
      best = { area, ux, uy, hu: (u1 - u0) / 2, hv: (v1 - v0) / 2, cx: cu * ux - cv * uy, cy: cu * uy + cv * ux };
    }
  }
  return best;
}

/**
 * Hipped roof over the footprint's oriented box, eaves overhanging by 0.4 m.
 * Ridge runs along the long side; slope ≈ 35°.
 */
export function addHipRoof(m, box, eaveY, color) {
  const long = box.hu >= box.hv;
  // s = unit vector along the ridge, t = across it.
  const [sx, sy] = long ? [box.ux, box.uy] : [-box.uy, box.ux];
  const [tx, ty] = [-sy, sx];
  const a = (long ? box.hu : box.hv) + 0.4;
  const b = (long ? box.hv : box.hu) + 0.4;
  const rise = Math.min(6, Math.max(1.5, b * 0.7));
  const r = Math.max(0, a - b); // ridge half-length (0 = pyramid)
  const P = (s, t, y) => [box.cx + sx * s + tx * t, y, box.cy + sy * s + ty * t];
  const E1 = P(-a, -b, eaveY);
  const E2 = P(a, -b, eaveY);
  const E3 = P(a, b, eaveY);
  const E4 = P(-a, b, eaveY);
  const R1 = P(-r, 0, eaveY + rise);
  const R2 = P(r, 0, eaveY + rise);
  tri(m, E1, E2, R2, color);
  tri(m, E1, R2, R1, color);
  tri(m, E3, E4, R1, color);
  tri(m, E3, R1, R2, color);
  tri(m, E2, E3, R2, color);
  tri(m, E4, E1, R1, color);
  return rise;
}

/** Triangle from [east, y, north] points, flipped if needed so it faces up/outward. */
function tri(m, p, q, r, color) {
  // Upward-facing iff CCW seen from above in east/north space.
  const cross = (q[0] - p[0]) * (r[2] - p[2]) - (q[2] - p[2]) * (r[0] - p[0]);
  if (cross < 0) [q, r] = [r, q];
  for (const v of [p, q, r]) m.vert(v[0], v[1], v[2], 0, 0, color);
}
