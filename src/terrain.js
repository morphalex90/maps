// Terrain elevation from the public AWS Terrain Tiles (Terrarium PNG encoding, Mapzen/Tilezen).
// One 256×256 heightmap per map tile (z14 ≈ 7 m per sample), stitched to its neighbours. Worker-safe (no DOM).

import { cachedFetch } from './cache.js';
import { lonLatToTile, tileToLonLat } from './tilemath.js';

const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const SKIRT = 15; // meters: vertical strip on tile edges hides cracks between neighbouring heightmaps

const MARGIN = 8; // extra samples around the tile (≈ 50 m): bridges and buildings crossing its edge
const NO_DATA = -12000; // meters: deeper than any sea
const MIN_ZOOM = 8; // coarsest level worth filling holes from
const DITCH = 2; // pixels either side of a whole degree that may be too low, see fillDitches
const KEEP = 24; // decoded heightmaps kept per worker (each tile also needs its eight neighbours)
const decoded = new Map(); // "z/x/y" -> Promise<Float32Array(N*N) of meters (row 0 = north edge) | null>

function fetchPixels(z, x, y) {
  const n = 2 ** z;
  if (y < 0 || y >= n) return Promise.resolve(null);
  const key = `${z}/${((x % n) + n) % n}/${y}`;
  let p = decoded.get(key);
  if (!p) p = decodePixels(key).then((hm) => (hm || decoded.delete(key), hm)); // retry failures next time
  decoded.delete(key);
  decoded.set(key, p); // most recently used last
  if (decoded.size > KEEP) decoded.delete(decoded.keys().next().value);
  return p;
}

async function decodePixels(key) {
  try {
    const [z, x, y] = key.split('/');
    const res = await cachedFetch(DEM_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y));
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const N = bmp.width;
    const cv = new OffscreenCanvas(N, N);
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0);
    bmp.close();
    const px = g.getImageData(0, 0, N, N).data;
    const hm = new Float32Array(N * N);
    const holes = [];
    for (let i = 0; i < N * N; i++) {
      // Terrarium: height = R*256 + G + B/256 - 32768. Clamp the sea floor to sea level.
      const h = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
      if (h < NO_DATA) holes.push(i);
      hm[i] = Math.max(0, h);
    }
    const filled = holes.length ? await fillHoles(hm, holes, N, +z, +x, +y) : hm;
    if (filled) fillDitches(filled, N, +z, +x, +y);
    return filled;
  } catch {
    return null;
  }
}

/** Fills pixels without data (some tiles have nothing else) from the next coarser zoom level. Null if that has none either. */
async function fillHoles(hm, holes, N, z, x, y) {
  const coarse = z > MIN_ZOOM ? await fetchPixels(z - 1, x >> 1, y >> 1) : null;
  if (coarse?.length !== hm.length) return holes.length < hm.length ? hm : null;
  for (const i of holes) {
    const u = Math.min(N - 1, Math.max(0, ((x & 1) * N + (i % N) + 0.5) / 2 - 0.5));
    const v = Math.min(N - 1, Math.max(0, ((y & 1) * N + Math.floor(i / N) + 0.5) / 2 - 0.5));
    const [a, b] = [Math.min(N - 2, Math.floor(u)), Math.min(N - 2, Math.floor(v))];
    const [fu, fv] = [u - a, v - b];
    const at = (j) => coarse[j * N + a] * (1 - fu) + coarse[j * N + a + 1] * fu;
    hm[i] = at(b) * (1 - fv) + at(b + 1) * fv;
  }
  return hm;
}

/**
 * Where the pieces the elevation data was made of meet, on some whole degrees, it has ditches: a pixel or two wide, a quarter of the
 * height deep or more, straight across the country. Levels those that run through a heightmap.
 */
function fillDitches(hm, N, z, x, y) {
  const lines = [];
  const { lon: west, lat: north } = tileToLonLat(x, y, z);
  const { lon: east, lat: south } = tileToLonLat(x + 1, y + 1, z);
  const [padX, padY] = [((east - west) * DITCH) / N, ((north - south) * DITCH) / N]; // it may lie on the next tile's edge
  for (let lon = Math.ceil(west - padX); lon <= east + padX; lon++) lines.push([Math.floor((lonLatToTile(lon, north, z)[0] - x) * N), 1, N]);
  for (let lat = Math.ceil(south - padY); lat <= north + padY; lat++) lines.push([Math.floor((lonLatToTile(west, lat, z)[1] - y) * N), N, 1]);
  for (const [at, across, along] of lines) {
    const [from, to] = [Math.max(0, at - DITCH), Math.min(N - 1, at + DITCH - 1)];
    if (from > to) continue;
    const level = (i, k) => {
      const [a, b] = [from - 1, to + 1].map((q) => (q < 0 || q >= N ? null : hm[q * across + i * along]));
      if (a === null || b === null) return a ?? b;
      return a + ((b - a) * (k - from + 1)) / (to - from + 2);
    };
    let low = 0;
    for (let i = 0; i < N; i++) {
      for (let k = from; k <= to; k++) {
        const h = level(i, k);
        if (h - hm[k * across + i * along] <= Math.max(0.3, h * 0.1)) continue;
        low++;
        break;
      }
    }
    if (low < N / 2) continue; // just the lie of the land
    for (let i = 0; i < N; i++) for (let k = from; k <= to; k++) hm[k * across + i * along] = level(i, k);
  }
}

/**
 * Heights of a tile, or null when unavailable: { grid, wide }. `grid` has (N+1)² samples spanning the
 * tile corner to corner; `wide` has MARGIN more on every side. Pixels are areas, so a corner is the
 * mean of the four pixels around it, across tile borders too: neighbouring tiles agree on their edge.
 */
export async function fetchHeightmap(z, x, y) {
  const around = await Promise.all([-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => fetchPixels(z, x + dx, y + dy))));
  const own = around[4];
  if (!own) return null;
  const N = Math.round(Math.sqrt(own.length));
  const pixel = (i, j) => {
    const tx = i < 0 ? 0 : i >= N ? 2 : 1;
    const ty = j < 0 ? 0 : j >= N ? 2 : 1;
    const hm = around[ty * 3 + tx];
    if (hm?.length === own.length) return hm[(j - (ty - 1) * N) * N + i - (tx - 1) * N];
    return own[Math.min(N - 1, Math.max(0, j)) * N + Math.min(N - 1, Math.max(0, i))];
  };
  const W = N + 1 + 2 * MARGIN;
  const wide = new Float32Array(W * W);
  for (let j = 0; j < W; j++) {
    for (let i = 0; i < W; i++) {
      const [a, b] = [i - MARGIN, j - MARGIN];
      wide[j * W + i] = (pixel(a - 1, b - 1) + pixel(a, b - 1) + pixel(a - 1, b) + pixel(a, b)) / 4;
    }
  }
  const grid = new Float32Array((N + 1) ** 2);
  for (let j = 0; j <= N; j++) grid.set(wide.subarray((j + MARGIN) * W + MARGIN, (j + MARGIN) * W + MARGIN + N + 1), j * (N + 1));
  return { grid, wide };
}

/** (east, north) => meters, between the pixel centres of a W × H image covering the bounds. */
function pixelSampler(pixel, W, H, { minE, maxE, minN, maxN }) {
  return (e, n) => {
    const u = Math.min(W - 1, Math.max(0, ((e - minE) / (maxE - minE)) * W - 0.5));
    const v = Math.min(H - 1, Math.max(0, ((maxN - n) / (maxN - minN)) * H - 0.5));
    const [i, j] = [Math.min(W - 2, Math.floor(u)), Math.min(H - 2, Math.floor(v))];
    const [fu, fv] = [u - i, v - j];
    return (pixel(i, j) * (1 - fu) + pixel(i + 1, j) * fu) * (1 - fv) + (pixel(i, j + 1) * (1 - fu) + pixel(i + 1, j + 1) * fu) * fv;
  };
}

/**
 * Raw heights over two adjacent tiles, the same whichever of them asks: (east, north) => meters, or
 * null when unavailable. a, b: { x, y, bounds }, west or north one first.
 */
export async function pairHeights(z, a, b) {
  const maps = await Promise.all([a, b].map((t) => fetchPixels(z, t.x, t.y)));
  if (!maps[0] || maps[0].length !== maps[1]?.length) return null;
  const N = Math.round(Math.sqrt(maps[0].length));
  const beside = a.y === b.y;
  const pixel = (i, j) => (beside ? maps[i >= N ? 1 : 0][j * N + (i % N)] : maps[j >= N ? 1 : 0][(j % N) * N + i]);
  return pixelSampler(pixel, beside ? 2 * N : N, beside ? N : 2 * N, { minE: a.bounds.minE, maxN: a.bounds.maxN, maxE: b.bounds.maxE, minN: b.bounds.minN });
}

/** Raw heights over a tile and the eight around it, which agree with what those tiles see: (east, north) => meters, or null. */
export async function wideHeights(z, x, y, { minE, maxE, minN, maxN }) {
  const maps = await Promise.all([-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => fetchPixels(z, x + dx, y + dy))));
  const own = maps[4];
  if (!own) return null;
  const N = Math.round(Math.sqrt(own.length));
  const pixel = (i, j) => {
    const hm = maps[Math.floor(j / N) * 3 + Math.floor(i / N)];
    if (hm?.length === own.length) return hm[(j % N) * N + (i % N)];
    return own[Math.min(N - 1, Math.max(0, j - N)) * N + Math.min(N - 1, Math.max(0, i - N))];
  };
  const [w, h] = [maxE - minE, maxN - minN];
  return pixelSampler(pixel, 3 * N, 3 * N, { minE: minE - w, maxE: maxE + w, minN: minN - h, maxN: maxN + h });
}

const BED = 0.8; // meters the lake/river bed is drawn below the water
const BIG = 200; // samples of open water that give a lake its level

/**
 * Levels the water in the heightmap: elevation data blurs shores, so water drawn on it would climb
 * the banks. polys: [{ rings: [[{ x, y }]], still }] in tile units (0..extent), `still` = lake or sea,
 * `sea` = that one, at height 0.
 * Rivers take the lowest height nearby. Every step looks at most 4 samples away: that much of the
 * neighbours' water is in the tile, so both sides of a tile edge agree.
 * Changes heights.grid / wide and returns { surface, bed }: `wide` samples of the water surface, and
 * `grid` samples for the terrain mesh, dug out below the water.
 */
export function levelWater(heights, polys, extent) {
  const { grid, wide } = heights;
  const N = Math.round(Math.sqrt(grid.length));
  const W = Math.round(Math.sqrt(wide.length));
  const unit = extent / (N - 1);
  const wet = new Uint8Array(W * W);
  const flat = new Float32Array(W * W).fill(NaN);
  for (const { rings, still, sea } of polys) {
    const own = [];
    for (let j = 0; j < W; j++) {
      const y = (j - MARGIN) * unit + 0.01; // never exactly on a vertex
      const xs = [];
      for (const r of rings) {
        for (let i = 0, k = r.length - 1; i < r.length; k = i++) {
          if (r[i].y > y !== r[k].y > y) xs.push(r[i].x + ((y - r[i].y) / (r[k].y - r[i].y)) * (r[k].x - r[i].x));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let i = Math.max(0, Math.ceil(xs[k] / unit + MARGIN)); i <= Math.min(W - 1, xs[k + 1] / unit + MARGIN); i++) own.push(j * W + i);
      }
    }
    for (const k of own) wet[k] = 1;
    if (sea) for (const k of own) flat[k] = 0;
    else if (still && own.length > BIG) {
      const sorted = own.map((k) => wide[k]).sort((a, b) => a - b);
      const level = sorted[own.length >> 1];
      // One that goes on into the next tile isn't all known here: the other tile only finds the same level if it's a clear one.
      const cut = own.some((k) => [k % W, Math.floor(k / W)].some((i) => i <= MARGIN || i >= W - 1 - MARGIN));
      if (cut && sorted.filter((h) => Math.abs(h - level) < 0.3).length < own.length / 3) continue;
      for (const k of own) flat[k] = level;
    }
  }
  /** fn(sample) for the wet samples within r of k. */
  const around = (k, r, fn) => {
    const [ci, cj] = [k % W, Math.floor(k / W)];
    for (let j = Math.max(0, cj - r); j <= Math.min(W - 1, cj + r); j++) {
      for (let i = Math.max(0, ci - r); i <= Math.min(W - 1, ci + r); i++) if (wet[j * W + i]) fn(j * W + i);
    }
  };
  const mean = (from, k) => {
    let [sum, n] = [0, 0];
    around(k, 1, (q) => ([sum, n] = [sum + from[q], n + 1]));
    return n ? sum / n : null;
  };
  const low = new Float32Array(W * W);
  for (let k = 0; k < W * W; k++) {
    if (!wet[k]) continue;
    low[k] = Infinity;
    around(k, 2, (q) => (low[k] = Math.min(low[k], wide[q])));
  }
  const level = new Float32Array(W * W);
  for (let k = 0; k < W * W; k++) if (wet[k]) level[k] = Number.isNaN(flat[k]) ? mean(low, k) : flat[k];
  const surface = new Float32Array(wide);
  const ground = new Float32Array(wide);
  for (let k = 0; k < W * W; k++) {
    if (wet[k]) {
      surface[k] = wide[k] = level[k];
      ground[k] = level[k] - BED;
      continue;
    }
    const shore = mean(level, k); // the water plane runs on under the bank, which never lies below it
    if (shore === null) continue;
    surface[k] = shore;
    ground[k] = wide[k] = Math.max(wide[k], shore + 0.1);
  }
  const bed = new Float32Array(grid.length);
  for (let j = 0; j < N; j++) {
    const at = (j + MARGIN) * W + MARGIN;
    grid.set(wide.subarray(at, at + N), j * N);
    bed.set(ground.subarray(at, at + N), j * N);
  }
  return { surface, bed };
}

/** Bounds covered by the `wide` samples of a tile. */
export function wideBounds({ minE, maxE, minN, maxN }, { grid }) {
  const cells = Math.round(Math.sqrt(grid.length)) - 1;
  const de = ((maxE - minE) / cells) * MARGIN;
  const dn = ((maxN - minN) / cells) * MARGIN;
  return { minE: minE - de, maxE: maxE + de, minN: minN - dn, maxN: maxN + dn };
}

/** Height lookup in local east/north meters, on the same triangles the terrain mesh is drawn with. */
export function makeHeightSampler(hm, { minE, maxE, minN, maxN }) {
  if (!hm) return () => 0;
  const N = Math.round(Math.sqrt(hm.length));
  const sx = (N - 1) / (maxE - minE);
  const sy = (N - 1) / (maxN - minN);
  return (e, n) => {
    const u = Math.min(N - 1, Math.max(0, (e - minE) * sx));
    const v = Math.min(N - 1, Math.max(0, (maxN - n) * sy));
    const i = Math.min(N - 2, Math.floor(u));
    const j = Math.min(N - 2, Math.floor(v));
    const fu = u - i;
    const fv = v - j;
    const a = hm[j * N + i];
    const b = hm[j * N + i + 1];
    const c = hm[(j + 1) * N + i];
    const d = hm[(j + 1) * N + i + 1];
    return fu + fv <= 1 ? a + (b - a) * fu + (c - a) * fv : d + (c - d) * (1 - fu) + (b - d) * (1 - fv);
  };
}

/** Indexed grid mesh (world coords) with smooth normals and edge skirts. */
export function buildTerrainMesh(hm, { minE, maxE, minN, maxN }) {
  const N = Math.round(Math.sqrt(hm.length));
  const cw = (maxE - minE) / (N - 1);
  const ch = (maxN - minN) / (N - 1);
  const H = (i, j) => hm[Math.min(N - 1, Math.max(0, j)) * N + Math.min(N - 1, Math.max(0, i))];

  const verts = N * N + 4 * N; // grid + skirt bottoms
  const pos = new Float32Array(verts * 3);
  const normal = new Float32Array(verts * 3);
  const index = [];

  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const k = (j * N + i) * 3;
      pos[k] = minE + i * cw;
      pos[k + 1] = H(i, j);
      pos[k + 2] = -(maxN - j * ch);
      // World z grows with j (southward).
      const dx = (H(i + 1, j) - H(i - 1, j)) / (2 * cw);
      const dz = (H(i, j + 1) - H(i, j - 1)) / (2 * ch);
      const len = Math.hypot(dx, 1, dz);
      normal[k] = -dx / len;
      normal[k + 1] = 1 / len;
      normal[k + 2] = -dz / len;
    }
  }
  for (let j = 0; j < N - 1; j++) {
    for (let i = 0; i < N - 1; i++) {
      const a = j * N + i;
      const b = a + N;
      const c = a + 1;
      const d = b + 1;
      index.push(a, b, c, c, b, d);
    }
  }

  // Skirts: for each edge, a strip hanging SKIRT meters below the edge vertices.
  const edges = [
    Array.from({ length: N }, (_, i) => i), // north
    Array.from({ length: N }, (_, i) => (N - 1) * N + i), // south
    Array.from({ length: N }, (_, j) => j * N), // west
    Array.from({ length: N }, (_, j) => j * N + N - 1), // east
  ];
  let next = N * N;
  for (const edge of edges) {
    const start = next;
    for (const v of edge) {
      const k = next * 3;
      pos[k] = pos[v * 3];
      pos[k + 1] = pos[v * 3 + 1] - SKIRT;
      pos[k + 2] = pos[v * 3 + 2];
      normal.set(normal.subarray(v * 3, v * 3 + 3), k);
      next++;
    }
    for (let t = 0; t < edge.length - 1; t++) index.push(edge[t], start + t, edge[t + 1], edge[t + 1], start + t, start + t + 1);
  }

  return { pos, normal, index: new Uint32Array(index) };
}
