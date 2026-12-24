// Building style inference + roof geometry (pure, runs in the tile worker).
// OpenMapTiles buildings only carry height/min_height/colour, so the style comes from
// height, footprint shape, the POIs inside the footprint and the surrounding land use.
import { Color } from 'three';
import { hash01 } from './meshing.js';
import { signedArea, pointInRing } from './geo.js';

const palette = (...hex) => hex.map((h) => new Color(h));
export const PALETTES = {
  plaster: palette('#e8d9c0', '#d9b99b', '#c98f6b', '#e3c89a', '#cfc6b8', '#b8a48c', '#e6e0d4', '#d4a373'),
  glass: palette('#8fb3c9', '#7d9bb0', '#a7c4cf', '#6f8fa6', '#9aa9b5', '#86a9a3'),
  industrial: palette('#b9bcbf', '#a3a8ad', '#c9c4b8', '#8f969c', '#b5ad9c'),
  pitchedRoof: palette('#a5533a', '#8c4a35', '#b0613f', '#6b5f57', '#5a5f66'),
  slateRoof: palette('#6b5f57', '#5a5f66', '#4f545a', '#75604f', '#8c4a35'),
  flatRoof: palette('#8e8a84', '#9b968e', '#7f7b76', '#a29d94', '#8a8f93'),
  stone: palette('#e9e2cf', '#d8cbb0', '#cdbfa6', '#ddd3c0'),
  brick: palette('#a8674a', '#97593f', '#b27a58'),
};

export const pick = (list, seed) => list[Math.floor(hash01(seed) * list.length) % list.length];

// POI classes (OpenMapTiles `poi` layer) that tell us what a building is.
export const POI_KIND = {
  worship: new Set(['place_of_worship']),
  monument: new Set(['monument']),
  civic: new Set(['museum', 'castle', 'town_hall', 'library', 'school', 'college', 'hospital', 'theatre', 'sports_centre', 'swimming_pool', 'swimming', 'stadium', 'police', 'prison', 'courthouse']),
  shop: new Set([
    'shop', 'restaurant', 'cafe', 'clothing_store', 'grocery', 'fast_food', 'ice_cream', 'bar', 'beer',
    'bank', 'pharmacy', 'bakery', 'butcher', 'hairdresser', 'alcohol_shop', 'laundry', 'bicycle', 'car',
    'music', 'post', 'art_gallery',
  ]),
  office: new Set(['office']),
};
// Land use (OpenMapTiles `landuse`) -> zone kind, most specific first when zones overlap.
export const ZONE_KIND = {
  garages: 'garages', industrial: 'industrial', railway: 'railway', commercial: 'commercial', retail: 'commercial',
  school: 'civic', university: 'civic', college: 'civic', hospital: 'civic', library: 'civic',
};

/**
 * Regional building habits, from the map origin: `pitched` = town blocks have tiled pitched roofs
 * (Europe), `slate` = those are mostly grey (north of the Alps), `flat` = even houses have flat roofs
 * (North Africa, Middle East).
 */
export function regionAt({ lat, lon }) {
  const flat = lat > 12 && lat < 37 && lon > -18 && lon < 60 && !(lat > 34.5 && lon > 11 && lon < 27);
  return { flat, slate: lat > 48, pitched: !flat && lat > 34.5 && lat < 71 && lon > -11 && lon < 42 };
}

const luma = (c) => 0.3 * c.r + 0.6 * c.g + 0.1 * c.b;
/** Tagged façade colours that can't be curtain wall: brick, stone, plaster. */
const isMasonry = (c) => c.r > c.b * 1.25 && luma(c) > 0.04;

/**
 * Decide a style for one building (or for all parts of one, given the whole building's data).
 * info: { h, min, area, pois: Set of kinds, zone: ZONE_KIND value|'airport'|null, colour, region, seed }
 */
export function classify({ h, min, area, pois, zone, colour, region, seed }) {
  const height = h - min;
  const shops = pois.has('shop');
  if (area < 25) return 'plain'; // kiosks, columns, chimneys
  if ((pois.has('monument') && area < 400) || (pois.has('worship') && !shops && !pois.has('office'))) return 'landmark';
  if (region.pitched && h >= 18 && h / Math.sqrt(area) > 3.2) return 'tower'; // medieval and bell towers
  if (zone === 'garages' || (area < 45 && h <= 4)) return 'plain';
  if (zone === 'airport' && area > 1500) return 'glass';
  if (!(colour && isMasonry(colour))) {
    const business = pois.has('office') || zone === 'commercial';
    const chance = h >= 90 ? 1 : h >= 55 ? 0.75 : h >= 28 ? (business ? 0.6 : 0.2) : 0;
    if (area > 250 && hash01(seed + 9) < chance * (region.pitched && h < 40 ? 0.4 : 1)) return 'glass';
  }
  if (pois.has('civic') || pois.has('monument') || zone === 'civic') return h < 45 ? 'civic' : 'apartment';
  if (zone === 'industrial' || (zone === 'railway' && area > 300)) return h <= 20 ? 'industrial' : 'apartment';
  if (min < 1 && height >= 4 && (shops || (zone === 'commercial' && (area > 1500 || hash01(seed + 5) < 0.6)))) return 'shop';
  if (area > 3500 && h <= 12 && !pois.size) return 'industrial';
  if (min < 1 && h <= 12 && area <= 320) return 'house';
  return 'apartment';
}

const EAVES = 0.4; // meters a hipped roof overhangs its walls

/**
 * Pitched roof for a footprint, or null when it needs a flat one. Rectilinear footprints (L, T, U…)
 * become the union of a hipped roof over every maximal rectangle; other convex ones get one face
 * per wall. Returns { rise, add(m, eaveY, color) }.
 */
export function pitchedRoof(ring) {
  const outline = dropCollinear(ring);
  if (outline.length < 3 || outline.length > 16) return null;
  const rects = coverRects(outline);
  if (rects) {
    const half = Math.max(...rects.map((r) => Math.min(r.hu, r.hv)));
    if (half > 11) return null; // too deep for one roof
    const slope = Math.min(0.7, 5 / half);
    return { rise: half * slope, add: (m, y, color) => rects.forEach((r) => addHipRoof(m, r, y, slope, color)) };
  }
  const faces = convexFaces(outline);
  if (!faces) return null;
  const top = Math.max(...faces.flatMap((f) => f.map((p) => p[2])));
  if (top > 11) return null;
  const slope = Math.min(0.7, 5 / top);
  return {
    rise: top * slope,
    add(m, y, color) {
      for (const f of faces) {
        const P = f.map((p) => [p[0], y + p[2] * slope, p[1]]);
        for (let i = 1; i < P.length - 1; i++) tri(m, P[0], P[i], P[i + 1], color);
      }
    },
  };
}

function dropCollinear(ring) {
  return ring.filter((p, i) => {
    const a = ring[(i + ring.length - 1) % ring.length];
    const b = ring[(i + 1) % ring.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) / len > 0.15;
  });
}

const SNAP = 0.9; // meters: walls closer than this to a common line are treated as aligned

/** Maximal rectangles covering a rectilinear ring, as oriented boxes; null if it isn't rectilinear. */
function coverRects(ring) {
  // Axes from the longest wall.
  let long = 0;
  let ux = 1;
  let uy = 0;
  const edges = ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > long) [long, ux, uy] = [len, (b[0] - a[0]) / len, (b[1] - a[1]) / len];
    return { a, b, len };
  });
  for (const { a, b, len } of edges) {
    const c = Math.abs(((b[0] - a[0]) * ux + (b[1] - a[1]) * uy) / len);
    if (len * Math.min(c, Math.sqrt(Math.max(0, 1 - c * c))) > SNAP) return null; // slanted wall
  }
  const local = ring.map(([x, y]) => [x * ux + y * uy, -x * uy + y * ux]);
  const lines = (k) => {
    const out = [];
    for (const v of local.map((p) => p[k]).sort((a, b) => a - b)) if (!out.length || v - out[out.length - 1] > SNAP) out.push(v);
    return out;
  };
  const us = lines(0);
  const vs = lines(1);
  const [nu, nv] = [us.length - 1, vs.length - 1];
  if (nu < 1 || nv < 1) return null;
  const inside = (i, j) => i >= 0 && j >= 0 && i < nu && j < nv && pointInRing([(us[i] + us[i + 1]) / 2, (vs[j] + vs[j + 1]) / 2], local);
  const full = (i0, i1, j0, j1) => {
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) if (!inside(i, j)) return false;
    return true;
  };
  const rects = [];
  let covered = 0;
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) if (inside(i, j)) covered += (us[i + 1] - us[i]) * (vs[j + 1] - vs[j]);
  if (Math.abs(covered / Math.abs(signedArea(ring)) - 1) > 0.08) return null;
  for (let i0 = 0; i0 < nu; i0++) for (let i1 = i0; i1 < nu; i1++) for (let j0 = 0; j0 < nv; j0++) for (let j1 = j0; j1 < nv; j1++) {
    if (!full(i0, i1, j0, j1)) continue;
    if (full(i0 - 1, i1, j0, j1) || full(i0, i1 + 1, j0, j1) || full(i0, i1, j0 - 1, j1) || full(i0, i1, j0, j1 + 1)) continue;
    const cu = (us[i0] + us[i1 + 1]) / 2;
    const cv = (vs[j0] + vs[j1 + 1]) / 2;
    rects.push({ ux, uy, hu: (us[i1 + 1] - us[i0]) / 2, hv: (vs[j1 + 1] - vs[j0]) / 2, cx: cu * ux - cv * uy, cy: cu * uy + cv * ux });
  }
  return rects.length ? rects : null;
}

/** Roof faces of a convex CCW ring: points [x, y, distance to that face's wall]; null if not convex. */
function convexFaces(ring) {
  const walls = ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return { a, nx: -(b[1] - a[1]) / len, ny: (b[0] - a[0]) / len }; // inward normal
  });
  const dist = (w, p) => (p[0] - w.a[0]) * w.nx + (p[1] - w.a[1]) * w.ny;
  if (walls.some((w) => ring.some((p) => dist(w, p) < -0.3))) return null;
  const faces = [];
  for (const w of walls) {
    let face = ring;
    for (const o of walls) {
      if (o === w || !face.length) continue;
      const side = (p) => dist(o, p) - dist(w, p); // >= 0: w is the nearer wall
      const next = [];
      for (let i = 0; i < face.length; i++) {
        const [p, q] = [face[i], face[(i + 1) % face.length]];
        const [sp, sq] = [side(p), side(q)];
        if (sp >= 0) next.push(p);
        if (sp >= 0 !== sq >= 0) {
          const t = sp / (sp - sq);
          next.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
        }
      }
      face = next;
    }
    if (face.length >= 3) faces.push(face.map((p) => [p[0], p[1], Math.max(0, dist(w, p))]));
  }
  return faces.length ? faces : null;
}

/** Hipped roof over an oriented box, its ridge along the long side; eaves hang at the slope's own height. */
function addHipRoof(m, box, wallTop, slope, color) {
  const long = box.hu >= box.hv;
  // s = unit vector along the ridge, t = across it.
  const [sx, sy] = long ? [box.ux, box.uy] : [-box.uy, box.ux];
  const [tx, ty] = [-sy, sx];
  const a = (long ? box.hu : box.hv) + EAVES;
  const b = (long ? box.hv : box.hu) + EAVES;
  const eaveY = wallTop - EAVES * slope;
  const ridge = eaveY + b * slope;
  const r = Math.max(0, a - b); // ridge half-length (0 = pyramid)
  const P = (s, t, y) => [box.cx + sx * s + tx * t, y, box.cy + sy * s + ty * t];
  const E1 = P(-a, -b, eaveY);
  const E2 = P(a, -b, eaveY);
  const E3 = P(a, b, eaveY);
  const E4 = P(-a, b, eaveY);
  const R1 = P(-r, 0, ridge);
  const R2 = P(r, 0, ridge);
  tri(m, E1, E2, R2, color);
  tri(m, E1, R2, R1, color);
  tri(m, E3, E4, R1, color);
  tri(m, E3, R1, R2, color);
  tri(m, E2, E3, R2, color);
  tri(m, E4, E1, R1, color);
}

/** Triangle from [east, y, north] points, flipped if needed so it faces up/outward. */
function tri(m, p, q, r, color) {
  // Upward-facing iff CCW seen from above in east/north space.
  const cross = (q[0] - p[0]) * (r[2] - p[2]) - (q[2] - p[2]) * (r[0] - p[0]);
  if (cross < 0) [q, r] = [r, q];
  for (const v of [p, q, r]) m.vert(v[0], v[1], v[2], 0, 0, color);
}
