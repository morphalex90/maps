// Terrain elevation from the public AWS Terrain Tiles (Terrarium PNG encoding, Mapzen/Tilezen).
// One 256×256 heightmap per map tile (z14 ≈ 7 m per sample), stitched to its neighbours. Worker-safe (no DOM).

import { cachedFetch } from './cache.js';

const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const SKIRT = 15; // meters: vertical strip on tile edges hides cracks between neighbouring heightmaps

const MARGIN = 8; // extra samples around the tile (≈ 50 m): bridges and buildings crossing its edge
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
    for (let i = 0; i < N * N; i++) {
      // Terrarium: height = R*256 + G + B/256 - 32768. Clamp the sea floor to sea level.
      hm[i] = Math.max(0, px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768);
    }
    return hm;
  } catch {
    return null;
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
