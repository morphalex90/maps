// Geometry helpers. Local coordinates are [east, north] in meters from the world origin.
// World (three.js) mapping: x = east, z = -north, y = up.

const M_PER_DEG_LAT = 110540;
const M_PER_DEG_LON = 111320;

export function makeProjection(lat0, lon0) {
  const k = Math.cos((lat0 * Math.PI) / 180) * M_PER_DEG_LON;
  return {
    project: ({ lat, lon }) => [(lon - lon0) * k, (lat - lat0) * M_PER_DEG_LAT],
    unproject: (east, north) => ({ lat: lat0 + north / M_PER_DEG_LAT, lon: lon0 + east / k }),
  };
}

/** Positive = counter-clockwise (in east/north space). */
export function signedArea(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % n];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

export function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function closestOnSegment(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  let t = len2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return [ax + dx * t, az + dz * t];
}
