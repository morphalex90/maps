// Web Worker: decodes one OpenMapTiles vector tile (OpenFreeMap) and builds everything the main
// thread needs: mesh arrays, collision segments, street names, labels, sign spots and a minimap image.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { Color } from 'three';
import { makeProjection, signedArea, pointInRing } from './geo.js';
import { tileToLonLat, tileBounds } from './tilemath.js';
import { Mesher, addWalls, addRibbon, fillPolygon, densify, COLORS, hash01 } from './meshing.js';
import { PALETTES, POI_KIND, INDUSTRIAL_LANDUSE, COMMERCIAL_LANDUSE, classify, orientedBox, addHipRoof, pick } from './buildingStyle.js';
import { placeSigns } from './signPlacement.js';
import { fetchHeightmap, makeHeightSampler, buildTerrainMesh } from './terrain.js';
import {
  Occupancy, addRoadMarkings, addZebra, addTrack, bridgeProfile, addBridgeStructure, roadProfile, addRoadSkirts,
  placeLamps, placeAvenueTrees, placeAreaTrees, furnitureType, placeFurniture, placeParkingLots, placeKerbParking,
} from './streetDetail.js';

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
// Per-tile budgets keep dense city tiles fast.
const MAX_LAMPS = 6000;
const MAX_TREES = 9000;
const MAX_CROSSINGS = 800;
const MAX_SHOP_SIGNS = 1500;
const MAX_PARKED = 3000;
const PROP_STRIDE = 8;
// Furniture that blocks the car: half-extents along / across the road.
const FURNITURE_COLLISION = { busStop: [1.7, 0.9], bollard: [0.15, 0.15], phone: [0.5, 0.5], recycling: [1.8, 0.6] };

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
  const markings = new Mesher();
  const areas = new Mesher();
  const collision = [];
  const bridges = []; // deck segments for the car: ax, az, ya, bx, bz, yb, halfWidth, line id
  const surfaces = []; // road segments on the ground, same layout (smoothed road height)
  let lineId = 0; // groups the car's deck segments by road line
  const map = { buildings: [], roads: [], areas: [] }; // minimap primitives
  const named = []; // { name, width, foot, pts }
  const occ = new Occupancy();
  const props = {};
  const shopSigns = [];
  let spawn = null;
  let buildings = 0;

  // Per instance: x, y, z, rotY, scale, scaleY, pitch (about local Z), roll (about local X).
  const addProp = (type, p, rot = 0, scale = 1, scaleY = 1, y = heightAt(p[0], p[1]), pitch = 0, roll = 0) => {
    (props[type] ??= []).push(p[0], y, -p[1], rot, scale, scaleY, pitch, roll);
  };
  /** Collision square/box (world segments) around a prop. */
  const addBox = (p, rot, hx, hz) => {
    const c = Math.cos(rot);
    const sn = Math.sin(rot);
    const pts = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]].map(([u, v]) => [p[0] + c * u + sn * v, p[1] + sn * u - c * v]);
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      collision.push(a[0], -a[1], b[0], -b[1]);
    }
  };

  const layer = (name) => tile?.layers[name];
  const each = (name, fn) => {
    const l = layer(name);
    if (!l) return;
    const toLocal = (p) => project(tileToLonLat(x + p.x / l.extent, y + p.y / l.extent, z));
    for (let i = 0; i < l.length; i++) fn(l.feature(i), l.extent, toLocal);
  };

  // --- Areas: water, green, pedestrian squares -------------------------------------------
  const treeAreas = [];
  const addArea = (f, E, toLocal, kind) => {
    for (const poly of polygons(f, E, toLocal)) {
      fillPolygon(areas, poly, lifted(LIFT[kind]), COLORS[kind], AREA_MAX_EDGE);
      map.areas.push({ poly, kind });
      if (kind === 'wood' || kind === 'park') treeAreas.push({ poly, kind });
    }
  };
  each('landcover', (f, E, toLocal) => {
    const { class: cls, subclass } = f.properties;
    if (cls === 'wood') addArea(f, E, toLocal, 'wood');
    else if (cls === 'grass' || cls === 'farmland') {
      // Only parks/gardens get trees; plain lawns, meadows and fields stay open.
      const before = treeAreas.length;
      addArea(f, E, toLocal, 'park');
      if (subclass !== 'park' && subclass !== 'garden') treeAreas.length = before;
    }
  });
  each('water', (f, E, toLocal) => {
    if (f.properties.class !== 'swimming_pool') addArea(f, E, toLocal, 'water');
  });

  // --- Roads, rails, bridges -----------------------------------------------------------------
  const carRoads = []; // { pts, width, cls, oneway, bridge, seed }
  const footways = [];
  const aisles = [];
  each('transportation', (f, E, toLocal) => {
    const { class: cls, subclass, brunnel, ramp, oneway, layer: lyr, service } = f.properties;
    if (brunnel === 'tunnel') return;
    if (f.type === 3) {
      if (cls === 'path' && subclass === 'pedestrian') addArea(f, E, toLocal, 'plaza');
      return;
    }
    const bridge = brunnel === 'bridge';
    const rail = cls === 'rail' || (cls === 'transit' && subclass !== 'subway');
    const foot = cls === 'path';
    let width = rail ? 3.4 : foot ? PATH_WIDTH[subclass] : ROAD_WIDTH[cls];
    if (!width) return;
    if (ramp) width *= 0.7;
    const aisle = cls === 'service' && service === 'parking_aisle';
    if (aisle) width = 5;
    const lift = rail ? (subclass === 'tram' ? LIFT.road : LIFT.foot) : foot ? LIFT.foot : LIFT.road;

    for (const raw of lines(f, E, toLocal)) {
      const pts = densify(raw, 6);
      lineId++;
      let road = null;
      const profile = bridge ? bridgeProfile(pts, heightAt, lyr, lift) : null;
      const ground = profile ? null : roadProfile(pts, heightAt, width / 2, lift);
      const yAt = profile ? profile.deckAt : ground.at;
      if (ground && !rail) {
        // The car drives on the smoothed road surface, not the raw terrain.
        const gy = ground.y;
        for (let i = 0; i < ground.pts.length - 1; i++) {
          const [a, b] = [ground.pts[i], ground.pts[i + 1]];
          surfaces.push(a[0], -a[1], gy[i] - lift, b[0], -b[1], gy[i + 1] - lift, width / 2, lineId);
        }
      }

      // Ground lines are level across their width: where the slope falls away, a retaining wall.
      if (ground) addRoadSkirts(roads, ground.pts, width, ground.at, heightAt);
      if (rail) {
        addTrack(roads, pts, yAt, subclass !== 'tram'); // trams run embedded in the street
      } else {
        addRibbon(roads, pts, width, yAt, foot ? COLORS.foot : COLORS.road);
        map.roads.push({ pts, width, foot });
        if (!foot) {
          const seed = Math.round(pts[0][0] * 3 + pts[0][1] * 5);
          road = { pts, width, cls, oneway: oneway ?? 0, bridge, seed, yAt };
          carRoads.push(road);
          if (aisle && !bridge) aisles.push(road);
          addRoadMarkings(markings, pts, { cls, width, oneway }, (e, n) => yAt(e, n) + 0.025);
        } else if (subclass === 'footway' || subclass === 'cycleway') {
          footways.push(pts);
        }
      }
      if (profile) {
        addBridgeStructure(roads, profile, width);
        const { deck, ground } = profile;
        let since = 10;
        for (let i = 0; i < pts.length - 1; i++) {
          const [ax, an] = pts[i];
          const [bx, bn] = pts[i + 1];
          bridges.push(ax, -an, deck[i] - lift, bx, -bn, deck[i + 1] - lift, width / 2, lineId);
          since += Math.hypot(bx - ax, bn - an);
          const clear = deck[i] - ground[i];
          if (since >= 22 && clear > 3 && i > 1 && i < pts.length - 3) {
            addProp('pillar', pts[i], Math.atan2(bn - an, bx - ax), 1, clear - 0.9, ground[i]);
            since = 0;
          }
        }
      }
      // Props stay off every road/rail/path surface (bridges don't block the ground below).
      if (!bridge) occ.addRoad(pts, width / 2, foot ? null : { width, bridge, road });

      if (!foot && !rail && !bridge && !NO_SPAWN.has(cls)) {
        pts.forEach((p, i) => {
          const d = Math.hypot(p[0], p[1]);
          if (spawn && d >= spawn.d) return;
          // Face along the road (the way closer to north), not into a kerb or wall.
          const a = pts[Math.max(0, i - 1)];
          const b = pts[Math.min(pts.length - 1, i + 1)];
          let heading = Math.atan2(b[0] - a[0], -(b[1] - a[1])); // car forward = (sin h, cos h) in x/z
          if (Math.cos(heading - Math.PI) < 0) heading += Math.PI;
          spawn = { x: p[0], z: -p[1], d, heading };
        });
      }
    }
  });

  // --- Buildings -------------------------------------------------------------------------
  // POIs: building hints on a grid (kinds + shop names), and street furniture.
  const poiGrid = new Map();
  const furniture = [];
  each('poi', (f, E, toLocal) => {
    if (f.type !== 1) return;
    const { class: cls, subclass, name } = f.properties;
    const kind = Object.keys(POI_KIND).find((k) => POI_KIND[k].has(cls));
    const furn = furnitureType(cls, subclass);
    for (const pt of f.loadGeometry().flat()) {
      // Tiles repeat their neighbours' POIs in a wide buffer: keep only our own, or they'd float
      // (terrain sampled past the edge) and miss the roads they should be moved off.
      if (pt.x < 0 || pt.y < 0 || pt.x > E || pt.y > E) continue;
      const p = toLocal(pt);
      if (furn) furniture.push({ type: furn, p });
      if (!kind || subclass === 'viewpoint') continue;
      const key = `${Math.floor(p[0] / POI_CELL)},${Math.floor(p[1] / POI_CELL)}`;
      if (!poiGrid.has(key)) poiGrid.set(key, []);
      poiGrid.get(key).push({ p, kind, name: kind === 'shop' ? name : null });
    }
  });
  /** POIs inside a footprint. */
  const poisInside = (outer) => {
    const found = [];
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [e, n] of outer) {
      x0 = Math.min(x0, e); x1 = Math.max(x1, e); y0 = Math.min(y0, n); y1 = Math.max(y1, n);
    }
    for (let cx = Math.floor(x0 / POI_CELL); cx <= Math.floor(x1 / POI_CELL); cx++) {
      for (let cy = Math.floor(y0 / POI_CELL); cy <= Math.floor(y1 / POI_CELL); cy++) {
        for (const poi of poiGrid.get(`${cx},${cy}`) ?? []) {
          const { p } = poi;
          if (p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1 && pointInRing(p, outer)) found.push(poi);
        }
      }
    }
    return found;
  };

  // Industrial / commercial land-use zones, tested against building centroids.
  const zones = [];
  each('landuse', (f, E, toLocal) => {
    const cls = f.properties.class;
    const kind = INDUSTRIAL_LANDUSE.has(cls) ? 'industrial' : COMMERCIAL_LANDUSE.has(cls) ? 'commercial' : null;
    if (kind) for (const poly of polygons(f, E, toLocal)) zones.push({ outer: poly.outer, kind });
  });
  const zoneAt = (pt) => zones.find((zn) => pointInRing(pt, zn.outer))?.kind ?? null;

  // Outlines of multi-part buildings (hidden; drawn via their parts) that are landmarks:
  // their parts inherit the landmark look even when the POI isn't inside that specific part.
  const landmarkOutlines = [];
  each('building', (f, E, toLocal) => {
    if (!f.properties.hide_3d) return;
    for (const poly of polygons(f, E, toLocal)) {
      if (poisInside(poly.outer).some((q) => q.kind === 'landmark')) landmarkOutlines.push(poly.outer);
    }
  });

  each('building', (f, E, toLocal) => {
    const p = f.properties;
    if (p.hide_3d) return; // outline of a building drawn via its parts
    const min = Math.max(0, p.render_min_height ?? 0);
    const tagged = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(p.colour ?? '') ? new Color(p.colour) : null;
    for (const poly of polygons(f, E, toLocal)) {
      const seed = Math.round(poly.outer[0][0] * 7 + poly.outer[0][1] * 13);
      const area = Math.abs(signedArea(poly.outer)) - poly.holes.reduce((sum, r) => sum + Math.abs(signedArea(r)), 0);
      let h = p.render_height ?? 5;
      // OpenMapTiles uses exactly 5 m when OSM has no height/levels: guess from the footprint size.
      if (h === 5 && min === 0) h = guessHeight(area, seed);
      if (h <= min + 0.5) h = min + 0.5;
      let cx = 0, cy = 0;
      for (const [e, n] of poly.outer) { cx += e; cy += n; }
      const centroid = [cx / poly.outer.length, cy / poly.outer.length];
      const box = !poly.holes.length && poly.outer.length <= 10 && area <= 320 ? orientedBox(poly.outer) : null;
      const rect = box && area / (4 * box.hu * box.hv) > 0.85 ? box : null;
      const inside = poisInside(poly.outer);
      const pois = new Set(inside.map((q) => q.kind));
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
        addShopSigns(poly.outer, inside, bottom);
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
        occ.addBuilding(poly.outer);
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

  /** Name boards on the façade nearest to each named shop inside the building. */
  function addShopSigns(outer, inside, bottom) {
    const placed = [];
    for (const { p, kind, name } of inside) {
      if (kind !== 'shop' || !name || shopSigns.length >= MAX_SHOP_SIGNS) continue;
      let best = null;
      for (let i = 0; i < outer.length; i++) {
        const a = outer[i];
        const b = outer[(i + 1) % outer.length];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const len = Math.hypot(dx, dy);
        if (len < 2.5) continue;
        const t = Math.max(0.15, Math.min(0.85, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (len * len)));
        const q = [a[0] + dx * t, a[1] + dy * t];
        const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
        if (!best || d < best.d) best = { d, q, dir: [dx / len, dy / len] };
      }
      if (!best) continue;
      // Outward normal of a CCW ring edge is to its right.
      const out = [best.dir[1], -best.dir[0]];
      const e = best.q[0] + out[0] * 0.08;
      const n = best.q[1] + out[1] * 0.08;
      if (placed.some((s) => Math.hypot(s[0] - e, s[1] - n) < 4)) continue;
      placed.push([e, n]);
      shopSigns.push({ e, n, y: bottom + SHOP_FLOOR_H - 0.55, dir: best.dir, name: name.slice(0, 40) });
    }
  }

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
  const signs = placeSigns(named);
  for (const s of signs) occ.addPoint([s.pe, s.pn], 0.5);

  // --- Street detail ---------------------------------------------------------------------------
  // Traffic lights where two major streets cross: on the corner opposite the street-name sign.
  for (const s of signs) {
    if (s.wA < 8 || s.wB < 8) continue;
    const q = [2 * s.e - s.pe, 2 * s.n - s.pn];
    if (occ.inBuilding(q)) continue;
    addProp('trafficLight', q, Math.atan2(s.dA[1], s.dA[0]));
    addProp('trafficLight', [s.pe + s.dA[0] * 1.2, s.pn + s.dA[1] * 1.2], Math.atan2(s.dB[1], s.dB[0]));
  }

  // Zebra crossings where footways cross car roads.
  const crossings = [];
  for (const fw of footways) {
    for (let i = 0; i < fw.length - 1 && crossings.length < MAX_CROSSINGS; i++) {
      const mid = [(fw[i][0] + fw[i + 1][0]) / 2, (fw[i][1] + fw[i + 1][1]) / 2];
      const road = occ.nearestRoad(mid, 12);
      if (!road?.info?.road || road.info.bridge || road.dist > road.halfW) continue; // footway segment must lie on a car road
      if (crossings.some((c) => Math.hypot(c[0] - road.foot[0], c[1] - road.foot[1]) < 10)) continue;
      crossings.push(road.foot);
      occ.addPoint(road.foot, road.info.width / 2 + 1.5); // keeps parking bays off the crossing
      const ry = road.info.road.yAt;
      addZebra(markings, road.foot, road.dir, road.info.width, (e, n) => ry(e, n) + 0.03);
    }
  }

  // Street furniture from real POIs first (they claim their spot), then generated lamps and trees.
  for (const item of furniture) {
    if (!placeFurniture(item, occ, addProp)) continue;
    const box = FURNITURE_COLLISION[item.type];
    if (box) {
      const arr = props[item.type];
      const o = arr.length - PROP_STRIDE;
      addBox([arr[o], -arr[o + 2]], arr[o + 3], box[0], box[1]);
    }
  }
  // Parking: car-park stalls along parking aisles, then kerbside bays on residential streets.
  // Parked cars sit on the street slope: height, pitch and roll from the ground under the wheels.
  // yAt: surface height incl. lift (kerb bays: the street's profile; car parks: the terrain).
  const addCar = (p, d, yAt = lifted(LIFT.road)) => {
    const rot = Math.atan2(d[1], d[0]);
    const at = (u, v) => yAt(p[0] + d[0] * u + d[1] * v, p[1] + d[1] * u - d[0] * v); // v = to the right
    const hf = at(1.35, 0);
    const hb = at(-1.35, 0);
    const hr = at(0, 0.82);
    const hl = at(0, -0.82);
    const y = (hf + hb + hl + hr) / 4;
    addProp('parkedCar', p, rot, 1, 1, y, Math.atan2(hf - hb, 2.7), Math.atan2(hl - hr, 1.64));
    addBox(p, rot, 2.1, 0.9);
  };
  const markY = lifted(LIFT.road + 0.03);
  let parked = placeParkingLots(aisles, occ, markings, markY, addCar, MAX_PARKED);
  parked += placeKerbParking(carRoads, occ, roads, markings, COLORS.road, addCar, MAX_PARKED - parked, heightAt);

  placeLamps(carRoads, occ, addProp, MAX_LAMPS);
  placeAvenueTrees(carRoads, occ, addProp, MAX_TREES / 3);
  let trees = props.tree ? props.tree.length / PROP_STRIDE : 0;
  for (const { poly, kind } of treeAreas) trees += placeAreaTrees(poly, kind, occ, addProp, Math.max(0, MAX_TREES - trees));
  for (const type of ['tree', 'conifer']) {
    const arr = props[type] ?? [];
    for (let o = 0; o < arr.length; o += PROP_STRIDE) addBox([arr[o], -arr[o + 2]], 0, 0.3, 0.3);
  }

  return finish();

  function finish() {
    const meshes = {
      walls: walls.finish(),
      shopWalls: shopWalls.finish(),
      glassWalls: glassWalls.finish(),
      industrialWalls: industrialWalls.finish(),
      roofs: roofs.finish(),
      roads: roads.finish(),
      markings: markings.finish(),
      areas: areas.finish(),
    };
    const collisionArr = new Float32Array(collision);
    const bridgeArr = new Float32Array(bridges);
    const surfaceArr = new Float32Array(surfaces);
    const nameSegArr = new Float32Array(nameSegs);
    const nameIdxArr = new Uint32Array(nameIdx);
    const propArrs = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, new Float32Array(v)]));
    const minimap = drawMinimap(map, bounds);

    const transfer = [collisionArr.buffer, bridgeArr.buffer, surfaceArr.buffer, nameSegArr.buffer, nameIdxArr.buffer];
    for (const m of Object.values(meshes)) transfer.push(m.pos.buffer, m.normal.buffer, m.uv.buffer, m.col.buffer);
    for (const a of Object.values(propArrs)) transfer.push(a.buffer);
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
        bridges: bridgeArr,
        surfaces: surfaceArr,
        props: propArrs,
        shopSigns,
        names: { segs: nameSegArr, idx: nameIdxArr, list: nameList },
        labels: dedupeLabels(labelCandidates),
        signs,
        spawn,
        minimap,
        stats: { buildings, props: Object.fromEntries(Object.entries(propArrs).map(([k, v]) => [k, v.length / PROP_STRIDE])) },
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
