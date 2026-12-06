// Finds where differently named streets meet (pure math, runs in the tile worker).
// Vector tiles don't share node ids between ways, so we intersect segments geometrically.

const CELL = 24;
const PAIR_SPACING = 40; // meters: one sign per street pair in this radius (dual carriageways, etc.)
const T_TOLERANCE = 2; // meters a line may stop short of another and still count as meeting it (T-junctions)

/**
 * lines: [{ name, width, pts: [[east, north]...] }]
 * Returns [{ e, n, pe, pn, nameA, nameB, dA, dB, wA, wB }]: crossing point, pole position (corner),
 * unit directions dA/dB along each street and their widths.
 */
export function placeSigns(lines) {
  const segs = [];
  for (const l of lines) {
    for (let i = 0; i < l.pts.length - 1; i++) {
      const a = l.pts[i];
      const b = l.pts[i + 1];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len > 0.01) segs.push({ a, b, len, line: l });
    }
  }

  const grid = new Map();
  segs.forEach((s, idx) => {
    const x0 = Math.floor((Math.min(s.a[0], s.b[0]) - T_TOLERANCE) / CELL);
    const x1 = Math.floor((Math.max(s.a[0], s.b[0]) + T_TOLERANCE) / CELL);
    const y0 = Math.floor((Math.min(s.a[1], s.b[1]) - T_TOLERANCE) / CELL);
    const y1 = Math.floor((Math.max(s.a[1], s.b[1]) + T_TOLERANCE) / CELL);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const k = `${x},${y}`;
        let list = grid.get(k);
        if (!list) grid.set(k, (list = []));
        list.push(idx);
      }
    }
  });

  const signs = [];
  const byPair = new Map();
  const tested = new Set();
  for (const list of grid.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const s = segs[list[i]];
        const t = segs[list[j]];
        if (s.line.name === t.line.name) continue;
        const key = list[i] < list[j] ? list[i] * 1e7 + list[j] : list[j] * 1e7 + list[i];
        if (tested.has(key)) continue;
        tested.add(key);
        const p = intersect(s, t);
        if (!p) continue;

        const pair = [s.line.name, t.line.name].sort().join('|');
        const seen = byPair.get(pair) ?? [];
        if (seen.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < PAIR_SPACING)) continue;
        seen.push(p);
        byPair.set(pair, seen);

        // Wider street gets the top plate.
        const [A, B] = s.line.width >= t.line.width ? [s, t] : [t, s];
        const dA = unit(A);
        const dB = unit(B);
        const [pe, pn] = corner(p, dA, dB, Math.max(A.line.width, B.line.width));
        signs.push({
          e: p[0],
          n: p[1],
          pe,
          pn,
          nameA: A.line.name,
          nameB: B.line.name,
          dA,
          dB,
          wA: A.line.width,
          wB: B.line.width,
        });
      }
    }
  }
  return signs;
}

/** Pole position on a corner between the two streets (bisector of their directions). */
function corner(p, dA, dB, width) {
  let bx = dA[0] + dB[0];
  let by = dA[1] + dB[1];
  let len = Math.hypot(bx, by);
  if (len < 0.2) [bx, by, len] = [-dA[1], dA[0], 1]; // nearly straight: go sideways
  const cos = dA[0] * dB[0] + dA[1] * dB[1];
  const sinHalf = Math.sqrt(Math.max(0, (1 - cos) / 2));
  const off = Math.min(14, (width / 2 + 1.2) / Math.max(sinHalf, 0.35));
  return [p[0] + (bx / len) * off, p[1] + (by / len) * off];
}

function unit(s) {
  return [(s.b[0] - s.a[0]) / s.len, (s.b[1] - s.a[1]) / s.len];
}

/** Segment intersection, allowing T_TOLERANCE overshoot at the ends. */
function intersect(s, t) {
  const rx = s.b[0] - s.a[0];
  const ry = s.b[1] - s.a[1];
  const qx = t.b[0] - t.a[0];
  const qy = t.b[1] - t.a[1];
  const den = rx * qy - ry * qx;
  if (Math.abs(den) < 1e-9 * s.len * t.len + 1e-12) return null; // parallel
  const wx = t.a[0] - s.a[0];
  const wy = t.a[1] - s.a[1];
  const u = (wx * qy - wy * qx) / den;
  const v = (wx * ry - wy * rx) / den;
  const tu = T_TOLERANCE / s.len;
  const tv = T_TOLERANCE / t.len;
  if (u < -tu || u > 1 + tu || v < -tv || v > 1 + tv) return null;
  // Reject shallow crossings (merging carriageways), which aren't real corners.
  const sin = Math.abs(den) / (s.len * t.len);
  if (sin < 0.3) return null;
  return [s.a[0] + rx * u, s.a[1] + ry * u];
}
