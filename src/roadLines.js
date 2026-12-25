// Decoding of the vector tiles' road lines (tile units, y down), shared by the tile builder and by
// the seams it solves together with a neighbouring tile.

// OpenMapTiles transportation class -> road width (m). Missing = not drawn.
export const ROAD_WIDTH = {
  motorway: 14, trunk: 12, primary: 10, secondary: 9, tertiary: 8,
  minor: 6, service: 3.6, track: 3, busway: 6, raceway: 8,
};
export const PATH_WIDTH = { pedestrian: 5, footway: 2, cycleway: 2, steps: 2, path: 1.6, bridleway: 2 };

export const TUNNEL_H = 4.5; // meters from a tunnel's road surface to its ceiling

/**
 * What a `transportation` line is, or null when nothing is drawn for it. Car tunnels are kept, whether
 * they run below ground or through a building; everything else underground is not, nor are the levels of a car park.
 */
export function classifyLine({ class: cls, subclass, brunnel, ramp, layer, service, indoor }) {
  const rail = cls === 'rail' || (cls === 'transit' && subclass !== 'subway');
  const foot = cls === 'path' || cls === 'pier';
  const tunnel = brunnel === 'tunnel';
  let width = rail ? 3.4 : cls === 'pier' ? 3 : foot ? PATH_WIDTH[subclass] : ROAD_WIDTH[cls];
  if (!width || indoor || (tunnel && rail) || (foot && layer < 0)) return null;
  const aisle = cls === 'service' && service === 'parking_aisle';
  if (aisle && layer) return null; // car parks with several levels: they'd all lie on top of each other
  if (aisle) width = 5;
  else if (ramp) width *= 0.7;
  return { width, rail, foot, tunnel, aisle, bridge: brunnel === 'bridge', kind: rail ? 'rail' : foot ? 'foot' : 'road' };
}

const onEdge = (q, E) => q.x >= 0 && q.y >= 0 && q.x <= E && q.y <= E && (q.x === 0 || q.y === 0 || q.x === E || q.y === E);

/** Line with a vertex added wherever it crosses the tile's edge: { line, crossings: indices }, also where it starts or ends on it. */
export function splitAtEdges(raw, E) {
  const line = [raw[0]];
  const crossings = onEdge(raw[0], E) ? [0] : [];
  for (let i = 1; i < raw.length; i++) {
    const [a, b] = [raw[i - 1], raw[i]];
    const cuts = [];
    for (const [k, v] of [['x', 0], ['x', E], ['y', 0], ['y', E]]) {
      if ((a[k] - v) * (b[k] - v) >= 0) continue;
      const q = lerp(a, b, (v - a[k]) / (b[k] - a[k]));
      const other = k === 'x' ? q.y : q.x;
      if (other >= 0 && other <= E) cuts.push([(v - a[k]) / (b[k] - a[k]), q]);
    }
    for (const [, q] of cuts.sort((p, r) => p[0] - r[0])) crossings.push(line.push(q) - 1);
    line.push(b);
    if (onEdge(b, E)) crossings.push(line.length - 1);
  }
  return { line, crossings };
}

/** Liang–Barsky clip of a polyline to the square [0, E]; returns the inside pieces. */
export function clipLine(line, E) {
  const pieces = [];
  let cur = null;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let t0 = 0;
    let t1 = 1;
    let ok = true;
    for (const [p, q] of [[-dx, a.x], [dx, E - a.x], [-dy, a.y], [dy, E - a.y]]) {
      if (p === 0) {
        if (q < 0) ok = false;
      } else {
        const r = q / p;
        if (p < 0) t0 = Math.max(t0, r);
        else t1 = Math.min(t1, r);
      }
    }
    if (!ok || t0 >= t1) { // outside, or only touching the edge
      cur = null;
      continue;
    }
    const pa = t0 > 0 ? lerp(a, b, t0) : a;
    const pb = t1 < 1 ? lerp(a, b, t1) : b;
    if (!cur || t0 > 0) {
      cur = [pa];
      pieces.push(cur);
    }
    cur.push(pb);
    if (t1 < 1) cur = null;
  }
  return pieces;
}

export function lerp(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/**
 * A line that ends on its own course (a cul-de-sac's loop) is cut there, so the two parts meet at a
 * vertex. Returns its parts.
 */
export function splitSelf(line, tolerance) {
  const last = line.length - 1;
  for (const [end, from, to] of [[line[0], 2, last], [line[last], 1, last - 2]]) {
    for (let i = from; i <= to; i++) {
      const [a, b] = [line[i - 1], line[i]];
      const [dx, dy] = [b.x - a.x, b.y - a.y];
      const len = Math.hypot(dx, dy);
      const along = ((end.x - a.x) * dx + (end.y - a.y) * dy) / (len || 1);
      const across = Math.abs((end.x - a.x) * dy - (end.y - a.y) * dx) / (len || 1);
      if (across > tolerance || along < 0 || along > len) continue;
      // At one of its vertices, or in between.
      const near = along < tolerance ? i - 1 : along > len - tolerance ? i : null;
      const before = line.slice(0, near ?? i);
      const after = line.slice(near === null ? i : near + 1);
      if ((end === line[0] ? before : after).length < 2) continue; // just the next corner
      return [[...before, end], [end, ...after]].filter((p) => p.length > 1);
    }
  }
  return [line];
}
