// Web Worker: decodes one OpenMapTiles vector tile (OpenFreeMap) and builds everything the main
// thread needs: mesh arrays, collision segments, street names, labels, sign spots and a minimap image.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { Color } from 'three';
import { makeProjection, signedArea } from './geo.js';
import { tileToLonLat, tileBounds } from './tilemath.js';
import { Mesher, addWalls, addRibbon, fillPolygon, COLORS, hash01 } from './meshing.js';
import { PALETTES, POI_KIND, INDUSTRIAL_LANDUSE, COMMERCIAL_LANDUSE, classify, orientedBox, addHipRoof, pick } from './buildingStyle.js';
import { placeSigns } from './signPlacement.js';
import { fetchHeightmap, makeHeightSampler, buildTerrainMesh } from './terrain.js';

// OpenMapTiles transportation class -> road width (m). Missing = not drawn.
const ROAD_WIDTH = {
  motorway: 14, trunk: 12, primary: 10, secondary: 9, tertiary: 8,
  minor: 6, service: 4, track: 3, busway: 6, raceway: 8,
};
const PATH_WIDTH = { pedestrian: 5, footway: 2, cycleway: 2, steps: 2, path: 1.6, bridleway: 2 };
const NO_SPAWN = new Set(['service', 'track', 'raceway']);
const LABEL_SPACING = 150;
const SHOP_FLOOR_H = 4.2; // ground-floor shop band height
const POI_CELL = 25;

// Height above the terrain for draped layers (meters), stacked so they don't z-fight.
const LIFT = { water: 0.08, park: 0.1, wood: 0.1, plaza: 0.14, foot: 0.18, road: 0.22 };
const AREA_MAX_EDGE = 12; // split area triangles so they follow terrain

self.onmessage = async ({ data }) => {
  try {
    const { result, transfer } = await buildTile(data);
    self.postMessage({ id: data.id, result }, transfer);
  } catch (err) {
    self.postMessage({ id: data.id, error: String(err?.stack ?? err) });
  }
};

async function buildTile({ z, x, y, buffer, origin }) {
  const heightmap = await fetchHeightmap(z, x, y); // null -> flat
  const { project } = makeProjection(origin.lat, origin.lon);
  const bounds = tileBounds(x, y, project, z);
  const heightAt = makeHeightSampler(heightmap, bounds);
  const lifted = (dy) => (e, n) => heightAt(e, n) + dy;
  const terrain = heightmap ? buildTerrainMesh(heightmap, bounds) : null;
  const tile = buffer ? new VectorTile(new PbfReader(new Uint8Array(buffer))) : null; // null: empty tile

  const walls = new Mesher(); // apartments, houses, landmarks
  const shopWalls = new Mesher();
  const glassWalls = new Mesher();
  const industrialWalls = new Mesher();
  const roofs = new Mesher();
  const roads = new Mesher();
  const areas = new Mesher();
  const collision = [];
  const map = { buildings: [], roads: [], areas: [] }; // minimap primitives
  const named = []; // { name, width, foot, pts }
  let spawn = null;
  let buildings = 0;

  const layer = (name) => tile?.layers[name];
  const each = (name, fn) => {
    const l = layer(name);
    if (!l) return;
    const toLocal = (p) => project(tileToLonLat(x + p.x / l.extent, y + p.y / l.extent, z));
    for (let i = 0; i < l.length; i++) fn(l.feature(i), l.extent, toLocal);
  };

  // --- Areas: water, green, pedestrian squares -------------------------------------------
  const addArea = (f, E, toLocal, kind) => {
    for (const poly of polygons(f, E, toLocal)) {
      fillPolygon(areas, poly, lifted(LIFT[kind]), COLORS[kind], AREA_MAX_EDGE);
      map.areas.push({ poly, kind });
    }
  };
  each('landcover', (f, E, toLocal) => {
    const cls = f.properties.class;
    if (cls === 'grass' || cls === 'farmland') addArea(f, E, toLocal, 'park');
    else if (cls === 'wood') addArea(f, E, toLocal, 'wood');
  });
  each('water', (f, E, toLocal) => {
    if (f.properties.class !== 'swimming_pool') addArea(f, E, toLocal, 'water');
  });

  // --- Roads ---------------------------------------------------------------------------
  each('transportation', (f, E, toLocal) => {
    const { class: cls, subclass, brunnel, ramp } = f.properties;
    if (brunnel === 'tunnel') return;
    if (f.type === 3) {
      if (cls === 'path' && subclass === 'pedestrian') addArea(f, E, toLocal, 'plaza');
      return;
    }
    const foot = cls === 'path';
    let width = foot ? PATH_WIDTH[subclass] : ROAD_WIDTH[cls];
    if (!width) return;
    if (ramp) width *= 0.7;
    for (const pts of lines(f, E, toLocal)) {
      addRibbon(roads, pts, width, lifted(foot ? LIFT.foot : LIFT.road), foot ? COLORS.foot : COLORS.road);
      map.roads.push({ pts, width, foot });
      if (!foot && !NO_SPAWN.has(cls)) {
        for (const p of pts) {
          const d = Math.hypot(p[0], p[1]);
          if (!spawn || d < spawn.d) spawn = { x: p[0], z: -p[1], d };
        }
      }
    }
  });

  // --- Buildings -------------------------------------------------------------------------
  // POIs bucketed on a grid, so each building can find the ones inside its footprint.
  const poiGrid = new Map();
  each('poi', (f, E, toLocal) => {
    if (f.type !== 1) return;
    const { class: cls, subclass } = f.properties;
    const kind = Object.keys(POI_KIND).find((k) => POI_KIND[k].has(cls));
    if (!kind || subclass === 'viewpoint') return;
    for (const pt of f.loadGeometry().flat()) {
      const p = toLocal(pt);
      const key = `${Math.floor(p[0] / POI_CELL)},${Math.floor(p[1] / POI_CELL)}`;
      if (!poiGrid.has(key)) poiGrid.set(key, []);
      poiGrid.get(key).push({ p, kind });
    }
  });
  const poisIn = (outer) => {
    const kinds = new Set();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [e, n] of outer) {
      x0 = Math.min(x0, e); x1 = Math.max(x1, e); y0 = Math.min(y0, n); y1 = Math.max(y1, n);
    }
    for (let cx = Math.floor(x0 / POI_CELL); cx <= Math.floor(x1 / POI_CELL); cx++) {
      for (let cy = Math.floor(y0 / POI_CELL); cy <= Math.floor(y1 / POI_CELL); cy++) {
        for (const { p, kind } of poiGrid.get(`${cx},${cy}`) ?? []) {
          if (!kinds.has(kind) && p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1 && pointInRing(p, outer)) kinds.add(kind);
        }
      }
    }
    return kinds;
  };

  // Industrial / commercial land-use zones, tested against building centroids.
  const zones = [];
  each('landuse', (f, E, toLocal) => {
    const cls = f.properties.class;
    const kind = INDUSTRIAL_LANDUSE.has(cls) ? 'industrial' : COMMERCIAL_LANDUSE.has(cls) ? 'commercial' : null;
    if (kind) for (const poly of polygons(f, E, toLocal)) zones.push({ outer: poly.outer, kind });
  });
  const zoneAt = (pt) => zones.find((z) => pointInRing(pt, z.outer))?.kind ?? null;

  // Outlines of multi-part buildings (hidden; drawn via their parts) that are landmarks:
  // their parts inherit the landmark look even when the POI isn't inside that specific part.
  const landmarkOutlines = [];
  each('building', (f, E, toLocal) => {
    if (!f.properties.hide_3d) return;
    for (const poly of polygons(f, E, toLocal)) if (poisIn(poly.outer).has('landmark')) landmarkOutlines.push(poly.outer);
  });

  each('building', (f, E, toLocal) => {
    const p = f.properties;
    if (p.hide_3d) return; // outline of a building drawn via its parts
    const min = Math.max(0, p.render_min_height ?? 0);
    const tagged = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(p.colour ?? '') ? new Color(p.colour) : null;
    for (const poly of polygons(f, E, toLocal)) {
      const seed = Math.round(poly.outer[0][0] * 7 + poly.outer[0][1] * 13);
      const area = Math.abs(signedArea(poly.outer)) - poly.holes.reduce((s, r) => s + Math.abs(signedArea(r)), 0);
      let h = p.render_height ?? 5;
      // OpenMapTiles uses exactly 5 m when OSM has no height/levels: guess from the footprint size.
      if (h === 5 && min === 0) h = guessHeight(area, seed);
      if (h <= min + 0.5) h = min + 0.5;
      let cx = 0, cy = 0;
      for (const [e, n] of poly.outer) { cx += e; cy += n; }
      const centroid = [cx / poly.outer.length, cy / poly.outer.length];
      const box = !poly.holes.length && poly.outer.length <= 10 && area <= 320 ? orientedBox(poly.outer) : null;
      const rect = box && area / (4 * box.hu * box.hv) > 0.85 ? box : null;
      const pois = poisIn(poly.outer);
      if (area < 20 || landmarkOutlines.some((o) => pointInRing(centroid, o))) pois.add('landmark'); // columns, kiosks, landmark parts
      const style = classify({ h, min, area, pois, landuse: zoneAt(centroid), rect, seed });

      // Sit on the lowest ground point under the footprint; uphill walls just go into the slope.
      let base = Infinity;
      for (const [e, n] of poly.outer) base = Math.min(base, heightAt(e, n));
      const bottom = base + min;
      const top = base + h;
      const rings = [poly.outer, ...poly.holes];
      // Whole floors: snap the window grid so the top floor isn't cut in half.
      const floors = (from, to, target) => (to - from) / Math.max(1, Math.round((to - from) / target));

      let roof = pick(PALETTES.flatRoof, seed + 3);
      if (style === 'landmark') {
        const wall = tagged ?? PALETTES.stone[0];
        roof = wall.clone().multiplyScalar(0.8);
        addWalls(walls, rings, bottom, top, wall, { plain: true });
      } else if (style === 'glass') {
        addWalls(glassWalls, rings, bottom, top, tagged ?? pick(PALETTES.glass, seed + 1), { uSpacing: 3, floorH: floors(bottom, top, 3.8) });
      } else if (style === 'industrial') {
        addWalls(industrialWalls, rings, bottom, top, tagged ?? pick(PALETTES.industrial, seed + 1), { uSpacing: 8, floorH: top - bottom });
      } else if (style === 'shop') {
        const wall = tagged ?? pick(PALETTES.plaster, seed + 1);
        const split = bottom + SHOP_FLOOR_H;
        addWalls(shopWalls, rings, bottom, split, wall, { uSpacing: 6, floorH: SHOP_FLOOR_H });
        addWalls(walls, rings, split, top, wall, { floorH: floors(split, top, 3.3), vOrigin: split });
      } else {
        addWalls(walls, rings, bottom, top, tagged ?? pick(PALETTES.plaster, seed + 1), { floorH: floors(bottom, top, 3.1) });
      }

      if (style === 'house') {
        addHipRoof(roofs, rect, top, pick(PALETTES.pitchedRoof, seed + 4));
      } else {
        fillPolygon(roofs, poly, top, roof);
      }
      if (min > 0.5) fillPolygon(roofs, poly, bottom, roof); // underside (roof material is double-sided)

      map.buildings.push(poly.outer);
      if (min < 2) {
        for (const ring of rings) {
          for (let i = 0; i < ring.length; i++) {
            const a = ring[i];
            const b = ring[(i + 1) % ring.length];
            collision.push(a[0], -a[1], b[0], -b[1]);
          }
        }
      }
      buildings++;
    }
  });

  // --- Street names: HUD lookup, floating labels, signposts --------------------------------
  const nameList = [];
  const nameIndex = new Map();
  const nameSegs = [];
  const nameIdx = [];
  const labelCandidates = [];
  each('transportation_name', (f, E, toLocal) => {
    const { name, class: cls, subclass } = f.properties;
    if (!name) return;
    const foot = cls === 'path';
    const width = foot ? PATH_WIDTH[subclass] ?? 2 : ROAD_WIDTH[cls] ?? 6;
    if (!nameIndex.has(name)) nameIndex.set(name, nameList.push(name) - 1);
    const ni = nameIndex.get(name);
    for (const pts of lines(f, E, toLocal)) {
      for (let i = 0; i < pts.length - 1; i++) {
        nameSegs.push(pts[i][0], -pts[i][1], pts[i + 1][0], -pts[i + 1][1]);
        nameIdx.push(ni);
      }
      labelCandidates.push(labelSpot(name, pts, heightAt));
      if (!foot || subclass === 'pedestrian') named.push({ name, width, pts });
    }
  });

  return finish();

  function finish() {
    const meshes = {
      walls: walls.finish(),
      shopWalls: shopWalls.finish(),
      glassWalls: glassWalls.finish(),
      industrialWalls: industrialWalls.finish(),
      roofs: roofs.finish(),
      roads: roads.finish(),
      areas: areas.finish(),
    };
    const collisionArr = new Float32Array(collision);
    const nameSegArr = new Float32Array(nameSegs);
    const nameIdxArr = new Uint32Array(nameIdx);
    const minimap = drawMinimap(map, bounds);

    const transfer = [collisionArr.buffer, nameSegArr.buffer, nameIdxArr.buffer];
    for (const m of Object.values(meshes)) transfer.push(m.pos.buffer, m.normal.buffer, m.uv.buffer, m.col.buffer);
    if (terrain) transfer.push(terrain.pos.buffer, terrain.normal.buffer, terrain.index.buffer);
    if (heightmap) transfer.push(heightmap.buffer);
    if (minimap) transfer.push(minimap.bitmap);

    return {
      transfer,
      result: {
        bounds,
        meshes,
        terrain,
        heightmap,
        collision: collisionArr,
        names: { segs: nameSegArr, idx: nameIdxArr, list: nameList },
        labels: dedupeLabels(labelCandidates),
        signs: placeSigns(named),
        spawn,
        minimap,
        stats: { buildings },
      },
    };
  }
}

// --- Geometry decoding + clipping ---------------------------------------------------------

/** MVT polygon feature -> [{ outer, holes }] clipped to the tile, outer CCW / holes CW (east/north). */
function polygons(f, E, toLocal) {
  const out = [];
  let current = null;
  for (const raw of f.loadGeometry()) {
    // MVT: exterior rings have positive area with this formula (y points down).
    let area = 0;
    for (let i = 0, j = raw.length - 1; i < raw.length; j = i++) area += (raw[j].x - raw[i].x) * (raw[j].y + raw[i].y);
    const clipped = cleanRing(clipRing(raw, E));
    if (area > 0) {
      current = clipped ? { outer: clipped.map(toLocal), holes: [] } : null;
      if (current) out.push(current);
    } else if (current && clipped) {
      current.holes.push(clipped.map(toLocal));
    }
  }
  for (const p of out) {
    if (signedArea(p.outer) < 0) p.outer.reverse();
    for (const h of p.holes) if (signedArea(h) > 0) h.reverse();
  }
  return out;
}

/** MVT line feature -> polylines (local coords) clipped to the tile. */
function lines(f, E, toLocal) {
  const out = [];
  for (const raw of f.loadGeometry()) {
    for (const piece of clipLine(raw, E)) if (piece.length >= 2) out.push(piece.map(toLocal));
  }
  return out;
}

/** Height for buildings without height data: small footprints are houses, big ones are blocks. */
function guessHeight(area, seed) {
  const [lo, hi] = area < 150 ? [3.5, 7] : area < 400 ? [6, 10] : area < 1500 ? [9, 16] : [10, 20];
  return lo + hash01(seed) * (hi - lo);
}

function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function cleanRing(ring) {
  const out = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) out.push(p);
  }
  if (out.length > 1 && out[0].x === out[out.length - 1].x && out[0].y === out[out.length - 1].y) out.pop();
  return out.length >= 3 ? out : null;
}

/** Sutherland–Hodgman clip of a ring to the square [0, E]. Keeps neighbouring tiles from overlapping. */
function clipRing(ring, E) {
  let pts = ring;
  const edges = [
    [(p) => p.x >= 0, (a, b) => lerp(a, b, (0 - a.x) / (b.x - a.x))],
    [(p) => p.x <= E, (a, b) => lerp(a, b, (E - a.x) / (b.x - a.x))],
    [(p) => p.y >= 0, (a, b) => lerp(a, b, (0 - a.y) / (b.y - a.y))],
    [(p) => p.y <= E, (a, b) => lerp(a, b, (E - a.y) / (b.y - a.y))],
  ];
  for (const [inside, cut] of edges) {
    if (!pts.length) break;
    const next = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const ia = inside(a);
      const ib = inside(b);
      if (ia) next.push(a);
      if (ia !== ib) next.push(cut(a, b));
    }
    pts = next;
  }
  return pts;
}

/** Liang–Barsky clip of a polyline to the square [0, E]; returns the inside pieces. */
function clipLine(line, E) {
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
    if (!ok || t0 > t1) {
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

function lerp(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

// --- Labels --------------------------------------------------------------------------------

/** Label anchor: midpoint of the polyline's longest segment (world x/z). */
function labelSpot(name, pts, heightAt) {
  let best = 0;
  let len = 0;
  let total = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    total += l;
    if (l > len) [best, len] = [i, l];
  }
  const [a, b] = [pts[best], pts[best + 1]];
  const e = (a[0] + b[0]) / 2;
  const n = (a[1] + b[1]) / 2;
  return { name, x: e, z: -n, y: heightAt(e, n), len: total };
}

/** One label per street name within LABEL_SPACING, longest pieces first (main roads win on the minimap). */
function dedupeLabels(candidates) {
  const kept = [];
  for (const c of candidates.sort((a, b) => b.len - a.len)) {
    if (!kept.some((k) => k.name === c.name && Math.hypot(k.x - c.x, k.z - c.z) < LABEL_SPACING)) {
      kept.push({ name: c.name, x: c.x, y: c.y, z: c.z, len: c.len });
    }
  }
  return kept;
}

// --- Minimap image ---------------------------------------------------------------------------

const MAP_STYLE = {
  ground: '#e6e1d6',
  building: '#c4bcac',
  plaza: '#efe9dc',
  park: '#b9d49c',
  wood: '#9fc283',
  water: '#9cc3e6',
  roadEdge: '#a9a192',
  road: '#ffffff',
  foot: '#f6f1e6',
};

function drawMinimap(map, { minE, maxE, minN, maxN }) {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const w = maxE - minE;
  const h = maxN - minN;
  const S = Math.min(1.25, 2560 / Math.max(w, h)); // px per meter
  const cv = new OffscreenCanvas(Math.ceil(w * S), Math.ceil(h * S));
  const g = cv.getContext('2d');
  const X = (p) => (p[0] - minE) * S;
  const Y = (p) => (maxN - p[1]) * S;
  const ring = (r) => {
    g.moveTo(X(r[0]), Y(r[0]));
    for (let i = 1; i < r.length; i++) g.lineTo(X(r[i]), Y(r[i]));
    g.closePath();
  };

  g.fillStyle = MAP_STYLE.ground;
  g.fillRect(0, 0, cv.width, cv.height);
  for (const kind of ['park', 'wood', 'water', 'plaza']) {
    g.beginPath();
    for (const a of map.areas) {
      if (a.kind !== kind) continue;
      ring(a.poly.outer);
      a.poly.holes.forEach(ring);
    }
    g.fillStyle = MAP_STYLE[kind];
    g.fill('evenodd');
  }
  g.lineCap = g.lineJoin = 'round';
  const strokeRoads = (foot, color, extra) => {
    for (const r of map.roads) {
      if (r.foot !== foot) continue;
      g.beginPath();
      g.moveTo(X(r.pts[0]), Y(r.pts[0]));
      for (let i = 1; i < r.pts.length; i++) g.lineTo(X(r.pts[i]), Y(r.pts[i]));
      g.lineWidth = Math.max(1, (r.width + extra) * S);
      g.strokeStyle = color;
      g.stroke();
    }
  };
  strokeRoads(true, MAP_STYLE.foot, 0);
  strokeRoads(false, MAP_STYLE.roadEdge, 3);
  strokeRoads(false, MAP_STYLE.road, 0);
  g.beginPath();
  map.buildings.forEach(ring);
  g.fillStyle = MAP_STYLE.building;
  g.fill();

  return { bitmap: cv.transferToImageBitmap() };
}
