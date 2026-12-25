// Solid volumes the car can hit and stand on: whole buildings (with courtyards, undersides and pitched
// roofs) and the boxes around trees, parked cars and the like. The tile worker packs them into one flat
// array, the main thread looks them up by position.
// Coordinates are world x/z; per solid the array holds:
//   size, landable (1 = has a roof to stand on), bottom, top (of its walls), x0, z0, x1, z1,
//   ring count, then per ring: point count, x, z, …; triangle count, then per roof triangle 3 × x, y, z.
const HEAD = 9;

/** Appends one solid: rings = [outer, ...holes] of [east, north], roof = flat array of world triangles (none: flat at top). */
export function packSolid(out, { rings, bottom, top, roof = [], landable = true }) {
  const start = out.length;
  let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [e, n] of rings[0]) [x0, z0, x1, z1] = [Math.min(x0, e), Math.min(z0, -n), Math.max(x1, e), Math.max(z1, -n)];
  out.push(0, landable ? 1 : 0, bottom, top, x0, z0, x1, z1, rings.length);
  for (const ring of rings) {
    out.push(ring.length);
    for (const [e, n] of ring) out.push(e, -n);
  }
  out.push(roof.length / 9);
  for (const v of roof) out.push(v);
  out[start] = out.length - start;
}

export class SolidGrid {
  constructor(data, cell = 16) {
    this.data = data;
    this.cell = cell;
    this.cells = new Map(); // column -> row -> offsets
    for (let o = 0; o < data.length; o += data[o]) {
      const [x0, z0, x1, z1] = [4, 5, 6, 7].map((i) => Math.floor(data[o + i] / cell));
      for (let x = x0; x <= x1; x++) {
        let column = this.cells.get(x);
        if (!column) this.cells.set(x, (column = new Map()));
        for (let z = z0; z <= z1; z++) {
          const list = column.get(z);
          if (list) list.push(o);
          else column.set(z, [o]);
        }
      }
    }
  }

  /** fn(solid) for every solid whose footprint contains x/z; solid = { grid, o, bottom, top (there), landable }. */
  at(x, z, fn) {
    const list = this.cells.get(Math.floor(x / this.cell))?.get(Math.floor(z / this.cell));
    if (!list) return;
    const d = this.data;
    for (const o of list) {
      if (x < d[o + 4] || z < d[o + 5] || x > d[o + 6] || z > d[o + 7] || !this.contains(o, x, z)) continue;
      fn({ grid: this, o, bottom: d[o + 2], top: this.#topAt(o, x, z), landable: d[o + 1] === 1 });
    }
  }

  /** Is x/z within the footprint, and not in one of its courtyards? */
  contains(o, x, z) {
    const d = this.data;
    let inside = false; // every ring crossed flips it, so holes come out empty
    let p = o + HEAD;
    for (let r = d[o + 8]; r > 0; r--) {
      const n = d[p++];
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const [xi, zi, xj, zj] = [d[p + 2 * i], d[p + 2 * i + 1], d[p + 2 * j], d[p + 2 * j + 1]];
        if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
      }
      p += 2 * n;
    }
    return inside;
  }

  /** Roof height at a point within the footprint. */
  #topAt(o, x, z) {
    const d = this.data;
    let p = o + HEAD;
    for (let r = d[o + 8]; r > 0; r--) p += 1 + 2 * d[p];
    let top = d[o + 3];
    for (let n = d[p++]; n > 0; n--, p += 9) {
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = d.subarray(p, p + 9);
      const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(det) < 1e-9) continue;
      const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
      const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
      if (u < -1e-4 || v < -1e-4 || u + v > 1 + 1e-4) continue;
      top = Math.max(top, u * ay + v * by + (1 - u - v) * cy);
    }
    return top;
  }
}
