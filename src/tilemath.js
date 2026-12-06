// Web Mercator tile math (slippy map tiles).
export const TILE_ZOOM = 14; // OpenFreeMap / OpenMapTiles max zoom: full detail

export function lonLatToTile(lon, lat, z = TILE_ZOOM) {
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  return [((lon + 180) / 360) * n, ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n];
}

export function tileToLonLat(x, y, z = TILE_ZOOM) {
  const n = 2 ** z;
  return {
    lon: (x / n) * 360 - 180,
    lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI,
  };
}

/** Tile rectangle in local [east, north] meters (axis-aligned under our equirectangular projection). */
export function tileBounds(tx, ty, project, z = TILE_ZOOM) {
  const [minE, maxN] = project(tileToLonLat(tx, ty, z));
  const [maxE, minN] = project(tileToLonLat(tx + 1, ty + 1, z));
  return { minE, maxE, minN, maxN };
}
