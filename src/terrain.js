// Terrain elevation from the public AWS Terrain Tiles (Terrarium PNG encoding, Mapzen/Tilezen).
// One 256×256 heightmap per map tile (z14 ≈ 7 m per sample). Worker-safe (no DOM).

import { cachedFetch } from './cache.js';

const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const SKIRT = 15; // meters: vertical strip on tile edges hides cracks between neighbouring heightmaps

/** Returns Float32Array(N*N) of meters (row 0 = north edge), or null when unavailable. */
export async function fetchHeightmap(z, x, y) {
  try {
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

/** Bilinear height lookup in local east/north meters. Samples span the tile corner to corner. */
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
    return (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv;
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
