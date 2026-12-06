// Uniform spatial hash of 2D line segments (world x/z) for fast nearby lookups.
export class SegmentGrid {
  constructor(cell = 16) {
    this.cell = cell;
    this.cells = new Map();
  }

  add(ax, az, bx, bz, data = null) {
    const seg = { ax, az, bx, bz, data };
    const c = this.cell;
    const x0 = Math.floor(Math.min(ax, bx) / c);
    const x1 = Math.floor(Math.max(ax, bx) / c);
    const z0 = Math.floor(Math.min(az, bz) / c);
    const z1 = Math.floor(Math.max(az, bz) / c);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const key = `${ix},${iz}`;
        let list = this.cells.get(key);
        if (!list) this.cells.set(key, (list = []));
        list.push(seg);
      }
    }
  }

  /** Calls fn(seg) for every segment in cells overlapping the square x±r, z±r (may repeat). */
  query(x, z, r, fn) {
    const c = this.cell;
    for (let ix = Math.floor((x - r) / c); ix <= Math.floor((x + r) / c); ix++) {
      for (let iz = Math.floor((z - r) / c); iz <= Math.floor((z + r) / c); iz++) {
        const list = this.cells.get(`${ix},${iz}`);
        if (list) for (const seg of list) fn(seg);
      }
    }
  }
}
