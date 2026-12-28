// Web Worker: decodes one OpenMapTiles vector tile (OpenFreeMap) and builds everything the main
// thread needs: mesh arrays, collision segments, street names, labels, sign spots and a minimap image.
import { Color } from 'three';
import { makeProjection, signedArea, pointInRing } from './geo.js';
import { tileToLonLat, tileBounds } from './tilemath.js';
import { Mesher, addWalls, addRibbon, addEndCap, fillPolygon, densify, offsetLine, polylineLengths, gaps, COLORS, hash01 } from './meshing.js';
import { PALETTES, POI_KIND, ZONE_KIND, classify, regionAt, pitchedRoof, pick } from './buildingStyle.js';
import { placeSigns } from './signPlacement.js';
import { fetchHeightmap, wideHeights, levelWater, wideBounds, makeHeightSampler, buildTerrainMesh } from './terrain.js';
import {
  Occupancy, addRoadMarkings, addZebra, addRunwayMarkings, addTrack, addBridgeStructure, roadProfile, profileSampler, addRoadSkirts,
  placeLamps, placeAvenueTrees, placeAreaTrees, furnitureType, placeFurniture, placeParkingLots, placeKerbParking,
} from './streetDetail.js';
import { LineIndex, segDist, fitWidth, avoidWalls, onOtherRoad, surfaceUnder, crossingLevels, sinkCrossings, slopeAlong, solveBridges, spreadRaises, raisedStreets, shareSags } from './roadNetwork.js';
import { ROAD_WIDTH, PATH_WIDTH, TUNNEL_H, classifyLine, splitAtEdges, splitSelf, clipLine, lerp } from './roadLines.js';
import { decodeTile, keepTile, openTunnels, tunnelId } from './neighbours.js';
import { addVertices, solveSeams, valuesAt, wideNetwork, joinNetwork } from './seams.js';
import { easeGrades } from './grades.js';
import { planTunnels, Trenches } from './underpass.js';
import { packSolid } from './solids.js';
import { addGuardRails } from './guardRails.js';
import { addTrafficSigns, findRoundabouts, drivesLeft, isNorthAmerica } from './trafficSigns.js';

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
const LIFT = {
  farmland: 0.05, wetland: 0.05, sand: 0.05, rock: 0.05, ice: 0.05, water: 0.07, park: 0.08, wood: 0.08,
  apron: 0.1, pitch: 0.14, plaza: 0.14, poolside: 0.19, pool: 0.24, taxiway: 0.16, foot: 0.18, runway: 0.19, road: 0.22,
};
const LANDCOVER_KIND = { wood: 'wood', grass: 'park', farmland: 'farmland', wetland: 'wetland', sand: 'sand', rock: 'rock', ice: 'ice' };
const WATERWAY_WIDTH = { river: 10, canal: 6, stream: 2.5, drain: 1.5, ditch: 1 };
const AEROWAY_WIDTH = { runway: 45, taxiway: 18 };
const NEAR = 150; // meters: cells of buildings that hint at each other's height
const SELF_JOIN = 3; // tile units within which a line's end lies on another part of it
const REACH = 2; // cells
const CORNER = 0.3; // meters past a building's corner at which the middle of a road still counts as hitting it
const PASSAGE_H = 4.2; // headroom of archways through buildings
const ROAD_CLEAR = 1.7; // half the width kept free of obstacles along every road
const LOW_CLEAR = 1.5; // meters above a road from which something over it isn't in the way of the car
const PASSAGE_MAX = 250; // meters; longer "tunnels" without a layer run below ground
const TILE_BUFFER = 64; // tile units of neighbouring tiles' geometry included past the edge
const AREA_MAX_EDGE = 12; // split area triangles so they follow terrain

self.onmessage = async ({ data }) => {
  try {
    const { result, transfer } = await buildTile(data);
    self.postMessage({ id: data.id, result }, transfer);
  } catch (err) {
    self.postMessage({ id: data.id, error: String(err?.stack ?? err) });
  }
};

async function buildTile({ z, x, y, buffer, origin, tileUrl }) {
  const heights = await fetchHeightmap(z, x, y); // null -> flat
  const heightmap = heights?.grid ?? null;
  const { project } = makeProjection(origin.lat, origin.lon);
  const region = regionAt(origin);
  const bounds = tileBounds(x, y, project, z);
  const tile = decodeTile(buffer); // null: empty tile
  keepTile(z, x, y, tile);
  const water = heights ? levelWater(heights, waterRings(tile), tile?.layers.water?.extent ?? 4096) : null;
  const heightAt = heights ? makeHeightSampler(heights.wide, wideBounds(bounds, heights)) : () => 0;
  const lifted = (dy) => (e, n) => heightAt(e, n) + dy;
  const waterAt = water ? makeHeightSampler(water.surface, wideBounds(bounds, heights)) : heightAt;
  let terrain = heightmap ? buildTerrainMesh(water.bed, bounds) : null;

  const walls = new Mesher(); // apartments, houses, landmarks
  const shopWalls = new Mesher();
  const glassWalls = new Mesher();
  const industrialWalls = new Mesher();
  const roofs = new Mesher();
  const roads = new Mesher();
  const markings = new Mesher();
  const areas = new Mesher();
  const waters = new Mesher();
  const collision = []; // walls: ax, az, bx, bz, bottom y, top y
  const buildingWalls = []; // the same, of buildings
  const solids = []; // the volumes inside those walls, see solids.js
  const trenchWalls = []; // the same, from half a meter below the trench floor
  const bridges = []; // deck segments for the car: ax, az, ya, bx, bz, yb, halfWidth, line id
  const surfaces = []; // road segments on the ground, same layout (smoothed road height)
  let lineId = 0; // groups the car's deck segments by road line
  const map = { buildings: [], roads: [], areas: [], water: [] }; // minimap primitives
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
  const addBox = (p, rot, hx, hz, height = 2) => {
    const y = heightAt(p[0], p[1]);
    const c = Math.cos(rot);
    const sn = Math.sin(rot);
    const pts = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]].map(([u, v]) => [p[0] + c * u + sn * v, p[1] + sn * u - c * v]);
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      collision.push(a[0], -a[1], b[0], -b[1], y - 1, y + height);
    }
    packSolid(solids, { rings: [pts], bottom: y - 1, top: y + height, landable: false });
  };

  const layer = (name) => tile?.layers[name];
  const toLocalIn = (l) => (p) => project(tileToLonLat(x + p.x / l.extent, y + p.y / l.extent, z));
  const each = (name, fn) => {
    const l = layer(name);
    if (!l) return;
    const toLocal = toLocalIn(l);
    for (let i = 0; i < l.length; i++) fn(l.feature(i), l.extent, toLocal);
  };

  // --- Areas: water, green, pedestrian squares -------------------------------------------
  // Green and paved areas overlap in the data. They are painted over each other in this order and don't
  // hide each other by depth (see world.js): paved ones last, among natural ones small over large.
  const PAINT = ['poolside', 'pool', 'apron', 'pitch', 'plaza', 'taxiway', 'runway'];
  const paints = []; // { kind, size (m2), draw }
  const treeAreas = [];
  const addArea = (f, E, toLocal, kind) => {
    for (const poly of polygons(f, E, toLocal)) {
      if (kind === 'water') fillPolygon(waters, poly, (e, n) => waterAt(e, n) + LIFT.water, COLORS.water, AREA_MAX_EDGE);
      else {
        const draw = () => fillPolygon(areas, poly, lifted(LIFT[kind]), COLORS[kind], AREA_MAX_EDGE);
        paints.push({ kind, size: Math.abs(signedArea(poly.outer)), draw });
      }
      map.areas.push({ poly, kind });
      if (kind === 'wood' || kind === 'park') treeAreas.push({ poly, kind });
    }
  };
  each('landcover', (f, E, toLocal) => {
    const { class: cls, subclass } = f.properties;
    const kind = LANDCOVER_KIND[cls];
    if (!kind) return;
    // Only parks/gardens get trees; plain lawns, meadows and fields stay open.
    const before = treeAreas.length;
    addArea(f, E, toLocal, kind);
    if (kind === 'park' && subclass !== 'park' && subclass !== 'garden') treeAreas.length = before;
  });
  each('landuse', (f, E, toLocal) => {
    const { class: cls } = f.properties;
    if (cls === 'pitch' || cls === 'track') addArea(f, E, toLocal, 'pitch');
    else if (cls === 'cemetery') addArea(f, E, toLocal, 'park');
  });
  const waterPolys = [];
  each('water', (f, E, toLocal) => {
    if (f.properties.brunnel === 'tunnel') return;
    if (f.properties.class === 'swimming_pool') {
      const before = map.areas.length;
      addArea(f, E, toLocal, 'pool');
      // Paved surround; also keeps trees and lamps out of the water.
      for (const { poly } of map.areas.slice(before)) {
        const edge = [...poly.outer, poly.outer[0]];
        paints.push({ kind: 'poolside', size: 0, draw: () => addRibbon(areas, edge, 3, lifted(LIFT.poolside), COLORS.poolside) });
        occ.addRoad(edge, 1.5);
        occ.addBuilding(poly.outer);
      }
      return;
    }
    const before = map.areas.length;
    addArea(f, E, toLocal, 'water');
    for (const a of map.areas.slice(before)) waterPolys.push(a.poly.outer);
  });
  // Rivers and canals mapped as lines only (wide ones usually have a water polygon too).
  each('waterway', (f, E, toLocal) => {
    const { class: cls, brunnel } = f.properties;
    const width = WATERWAY_WIDTH[cls];
    if (!width || f.type !== 2 || brunnel === 'tunnel') return;
    for (const pts of lines(f, E, toLocal)) {
      const m = pts[pts.length >> 1];
      const mid = pts.length === 2 ? [(pts[0][0] + m[0]) / 2, (pts[0][1] + m[1]) / 2] : m;
      if (waterPolys.some((w) => pointInRing(mid, w))) continue;
      addRibbon(waters, pts, width, lifted(LIFT.water), COLORS.water);
      map.water.push({ pts, width });
    }
  });

  // --- Airports --------------------------------------------------------------------------------
  const zones = []; // { outer, kind }: land use around buildings
  each('aeroway', (f, E, toLocal) => {
    const cls = f.properties.class;
    if (f.type === 3) {
      if (cls === 'aerodrome') for (const poly of polygons(f, E, toLocal)) zones.push({ outer: poly.outer, kind: 'airport' });
      const kind = cls === 'apron' || cls === 'helipad' ? 'apron' : AEROWAY_WIDTH[cls] ? cls : null;
      if (kind) addArea(f, E, toLocal, kind);
      return;
    }
    const width = AEROWAY_WIDTH[cls];
    if (!width || f.type !== 2) return;
    for (const raw of lines(f, E, toLocal)) {
      const prof = roadProfile(raw, heightAt, width / 2, LIFT[cls]);
      addRibbon(roads, prof.pts, width, prof.at, COLORS[cls]);
      addRunwayMarkings(markings, prof.pts, cls, width, (e, n) => prof.at(e, n) + 0.025);
      for (let i = 0; i < prof.pts.length - 1; i++) {
        const [a, b] = [prof.pts[i], prof.pts[i + 1]];
        surfaces.push(a[0], -a[1], prof.y[i] - LIFT[cls], b[0], -b[1], prof.y[i + 1] - LIFT[cls], width / 2, ++lineId);
      }
      occ.addRoad(prof.pts, width / 2);
      map.roads.push({ pts: raw, width, foot: false });
    }
  });

  // --- Building footprints (drawn further down; roads need to know where the walls are) --------
  const footprints = []; // { outer, holes, props, seed, cut, whole }
  const outlines = []; // hidden outlines of buildings that are drawn via their parts
  each('building', (f, E, toLocal) => {
    for (const fp of buildingRings(f, E, x, y)) {
      const local = { ...fp, outer: fp.outer.map(toLocal), holes: fp.holes.map((h) => h.map(toLocal)), props: f.properties };
      if (signedArea(local.outer) < 0) local.outer.reverse();
      for (const h of local.holes) if (signedArea(h) > 0) h.reverse();
      Object.assign(local, ringBox(local.outer));
      if (f.properties.hide_3d) outlines.push(Object.assign(local, { parts: [] }));
      else if (fp.mine) footprints.push(local);
    }
  });
  const walled = new LineIndex(); // walls at street level
  for (const b of footprints) {
    if ((b.props.render_min_height ?? 0) < 3) for (const ring of [b.outer, ...b.holes]) walled.add([...ring, ring[0]], null);
  }

  // --- Roads, rails, bridges -----------------------------------------------------------------
  const carRoads = []; // { pts, width, cls, oneway, bridge, seed }
  const footways = [];
  const aisles = [];
  const items = []; // every line to draw, cut to the tile
  const bridgeLines = [];
  const groundLines = []; // car roads and railways on the ground: { pts, keys }
  const groundKeys = new Set(); // tile vertices of lines on the ground: where bridges come down
  const tunnels = []; // car tunnels
  const addItems = (base, raw, E, toLocal, more) => {
    const inner = (q) => q.x > 0 && q.y > 0 && q.x < E && q.y < E;
    for (const piece of clipLine(raw, E).flatMap((p) => (base.bridge || base.tunnel ? [p] : splitSelf(p, SELF_JOIN)))) {
      if (piece.length < 2) continue;
      const pts = piece.map(toLocal);
      const item = { ...base, ...more, pts, caps: [inner(piece[0]), inner(piece[piece.length - 1])] };
      if (!base.bridge && !base.foot) {
        item.source = { pts: [...pts], keys: piece.map((q) => q.x * 65536 + q.y), raw: piece, rail: base.rail, cls: base.cls, width: base.width, open: [], edges: [] };
        if (base.tunnel) Object.assign(item.source, { tunnel: true, layer: base.layer, layered: base.layer < 0, item });
        (base.tunnel ? tunnels : groundLines).push(item.source);
      }
      if (!item.source?.tunnel) items.push(item);
    }
  };
  each('transportation', (f, E, toLocal) => {
    const { class: cls, subclass, brunnel, oneway, ramp, layer: lyr } = f.properties;
    if (f.type === 3) {
      if (lyr < 0 || brunnel === 'tunnel') return;
      if ((cls === 'path' && (subclass === 'pedestrian' || subclass === 'platform' || subclass === 'footway')) || cls === 'pier') addArea(f, E, toLocal, 'plaza');
      return;
    }
    const type = f.type === 2 ? classifyLine(f.properties) : null;
    if (!type) return;
    const { width, rail, foot, bridge, aisle, kind } = type;
    const lift = rail ? (subclass === 'tram' ? LIFT.road : LIFT.foot) : foot ? LIFT.foot : LIFT.road;
    const common = {
      cls, subclass, width, lift, rail, bridge, aisle, foot, layer: lyr, oneway: oneway ?? 0, ramp: !!ramp,
      level: bridge ? Math.max(1, lyr ?? 1) : 0, minorAccess: cls === 'service' || cls === 'track',
    };
    for (const raw of f.loadGeometry()) {
      if (raw.length < 2) continue;
      const tunnel = type.tunnel && !openTunnels(tile).has(tunnelId(raw));
      const base = { ...common, tunnel };
      const keys = raw.map((q) => q.x * 65536 + q.y);
      let deck = null;
      if (bridge) {
        const beyond = (q) => q.x <= -TILE_BUFFER || q.y <= -TILE_BUFFER || q.x >= E + TILE_BUFFER || q.y >= E + TILE_BUFFER;
        const { line, crossings } = splitAtEdges(raw, E);
        deck = {
          pts: line.map(toLocal), keys: line.map((q) => q.x * 65536 + q.y), layer: lyr, kind, width, lift,
          extent: E, cls, open: [beyond(raw[0]), beyond(raw[raw.length - 1])], edges: crossings.map((i) => ({ i, at: line[i] })),
        };
        bridgeLines.push(deck);
      } else if (!tunnel || foot || !(lyr < 0)) for (const k of keys) groundKeys.add(k);
      addItems(base, raw, E, toLocal, { deck, passage: tunnel });
    }
  });
  dropDeckPavements(bridgeLines, items);
  const crossed = crossingLevels(groundLines, bridgeLines, items.filter((r) => r.foot && !r.bridge && !r.passage && r.width >= PATH_WIDTH.pedestrian));
  const inland = ([e, n]) => Math.min(e - bounds.minE, bounds.maxE - e, n - bounds.minN, bounds.maxN - n);
  const network = await wideNetwork({ z, x, y, tileUrl, project }, { ground: groundLines, tunnels, bridges: bridgeLines });
  const wideAt = (await wideHeights(z, x, y, bounds)) ?? heightAt;
  // Streets on steep slopes get a course of their own. Bridges end on it, not on the river bank below it, and tunnels too.
  const eased = easeGrades([...network.ground, ...network.bridges, ...network.far], wideAt, { inland, bounds });
  joinNetwork(network, isPassage);
  const seams = heights ? await solveSeams({ z, x, y, tile, tileUrl, project, streetAt: eased?.near }, bridgeLines) : { landings: [], raises: [], dips: [] };
  const [landingUp, raisedTo] = [valuesAt(seams.landings), valuesAt(seams.raises)];
  // Twice: some bridges cross a street that is built up to reach another one.
  let landings = solveBridges(bridgeLines, groundKeys, heightAt, crossed, inland, undefined, landingUp);
  const builtUpStreets = spreadRaises(landings, groundLines, raisedTo);
  if (builtUpStreets.size) landings = solveBridges(bridgeLines, groundKeys, heightAt, crossed, inland, raisedStreets(groundLines, builtUpStreets, landings), landingUp);

  // Tunnels run below whatever crosses them, and the roads leading there down in open trenches.
  for (const l of bridgeLines) for (const k of [l.keys[0], l.keys[l.keys.length - 1]]) network.level.add(k);
  const tileOf = ([e, n]) => `${e < bounds.minE ? -1 : e > bounds.maxE ? 1 : 0},${n < bounds.minN ? -1 : n > bounds.maxN ? 1 : 0}`;
  const plan = planTunnels({ ...network, tunnels: network.tunnels.filter((t) => !t.passage && !(t.cls === 'service' && !t.crossed)) }, wideAt, tileOf, eased?.at);
  const lifts = new Map(); // "e,n" -> meters a bridge's end comes up (or down) that way
  if (eased) {
    for (const [k, v] of landings) {
      const by = plan.sag.has(k) ? 0 : (eased.at(k) ?? NaN) - (v.y - v.raise);
      if (Math.abs(by) > 0.3) lifts.set(v.at, by);
    }
    if (bridgeLines.length) {
      const streets = spreadRaises(landings, groundLines, raisedTo);
      landings = solveBridges(bridgeLines, groundKeys, heightAt, crossed, inland, raisedStreets(groundLines, streets, landings, eased), (p) => {
        const [up, lift] = [landingUp(p) ?? 0, lifts.get(`${p}`) ?? 0];
        return up + lift;
      });
      for (const v of landings.values()) v.raise = Math.max(0, v.raise - (lifts.get(v.at) ?? 0));
    }
  }
  const raises = spreadRaises(landings, groundLines, raisedTo);
  const landingAt = new Map([...landings.values()].map((v) => [v.at, v.y]));
  // Where they still differ, the streets come to meet the bridges.
  const ends = groundLines.flatMap((l) => (l.rail ? [] : l.keys.flatMap((key, i) => (landings.has(key) && !plan.sag.has(key) ? [{ key, p: l.pts[i], y: landings.get(key).y - landings.get(key).raise }] : []))));
  const offsetOf = eased?.meeting(ends) ?? null;
  const dips = sinkCrossings(bridgeLines, groundLines, { heightAt, raises, level: network.level, reachable: (p, d) => inland(p) > d, offsetOf });
  const seamDip = valuesAt(seams.dips, (v) => v?.[0] ?? -1);
  if (seams.dips.length) {
    addVertices(groundLines, seams.dips.map(([p]) => p));
    for (const l of groundLines) if (!l.rail) l.keys.forEach((k, i) => (seamDip(l.pts[i])?.[0] ?? 0) > (dips.get(k)?.[0] ?? 0) && dips.set(k, seamDip(l.pts[i])));
  }
  for (const [k, v] of dips) {
    if (v[0] > (plan.sag.get(k)?.[0] ?? 0)) plan.sag.set(k, v);
  }
  shareSags(groundLines, plan.sag, { level: network.level, reachable: (p, d) => inland(p) > d });
  for (const [at, h] of plan.portals) landingAt.set(at, h);
  for (const t of tunnels) {
    if (plan.tunnels.has(t)) items.push(Object.assign(t.item, { passage: false, level: -1, underpass: plan.tunnels.get(t) }));
    else if (!t.layered && polylineLengths(t.pts).at(-1) <= PASSAGE_MAX) items.push(t.item);
  }
  /** How far an item is lifted by an embankment (or sunk, negative) along its course; null = not at all. */
  const raiseOf = ({ source, dipAt }) => {
    const up = source ? slopeAlong(source, raises) : null;
    return dipAt ? (e, n) => (up?.(e, n) ?? 0) - dipAt(e, n) : up;
  };

  const mapped = new LineIndex();
  const carItems = items.filter((r) => !r.foot && !r.rail);
  for (const r of carItems) mapped.add(r.pts, r);
  const fitted = carItems.map((r) => (r.aisle ? r.width : fitWidth(r, mapped, walled)));
  for (const r of items) r.fullWidth = r.width;
  carItems.forEach((r, i) => (r.width = fitted[i]));
  // Houses standing on the edge of a street push it aside, except where something hangs on its exact course.
  const stays = new Set([...landingAt.keys(), ...plan.portals.keys()]);
  const isStreet = (r) => !r.rail && !r.bridge && !r.underpass && !r.passage;
  for (const r of items) if (!isStreet(r)) for (const p of r.pts) stays.add(`${p}`);
  for (const r of carItems) r.nudge = isStreet(r) && !r.aisle;
  const streetsFirst = carItems.filter((r) => r.nudge).sort((a, b) => b.width - a.width);
  avoidWalls(streetsFirst, items.filter((r) => isStreet(r) && !r.nudge), walled, (p) => stays.has(`${p}`) || inland(p) < 12);
  const roundabouts = findRoundabouts(carItems.filter((r) => isStreet(r) && !r.minorAccess && !r.aisle), drivesLeft(origin));
  for (const [r, way] of roundabouts) r.oneway = way;
  const roadIndex = new LineIndex();
  for (const r of carItems) roadIndex.add(r.pts, r);

  // Widest first: narrower roads then join the surface of the road they meet.
  items.sort((a, b) => a.foot - b.foot || b.width - a.width);
  const profiled = new LineIndex();
  const passages = new LineIndex();
  const passageLines = [];
  const trenches = new Trenches();
  // Ground-level lines beside a trench, cut where they would hang over it.
  const cutRoads = new Mesher();
  const cutMarkings = new Mesher();
  const hanging = []; // their pieces to drive on (see surfaces)
  for (const r of items) {
    r.dipAt = r.bridge ? r.deck.sagAt : r.source && !r.rail && !r.underpass ? slopeAlong(r.source, plan.sag) : null;
    r.offsetAt = r.source && !r.rail && !r.underpass && !r.passage ? offsetOf?.(r.source, r.pts, r.width / 2, r.caps) ?? null : null;
    const { dipAt, offsetAt } = r;
    r.sagAt = offsetAt ? (e, n) => (dipAt?.(e, n) ?? 0) - offsetAt(e, n) : dipAt; // meters below ground, if any
    if (offsetAt && !dipAt && !r.pts.some((p) => offsetAt(...p) < 0)) r.sagAt = null;
  }
  const crossing = new LineIndex(); // whatever may pass over a tunnel's mouth
  for (const r of items) if (!r.bridge && !r.sagAt && !r.underpass && !r.passage) crossing.add(r.pts, r);
  const inner = coverCrossings(items, plan.portals, crossing);
  for (const r of items) {
    if (!r.sagAt && !r.underpass) continue;
    const ends = [r.pts[0], r.pts[r.pts.length - 1]].map((p) => plan.portals.has(`${p}`));
    const closed = [r.pts[0], r.pts[r.pts.length - 1]].map((p) => !!r.underpass && plan.closed.has(`${p}`));
    const floor = (e, n) => r.yAt(e, n) - r.lift;
    const [c0, c1] = r.covers ?? [0, 0];
    if (c0) trenches.add(cutLine(r.pts, 0, c0), r.width, floor, null, [false, true]);
    if (c1) trenches.add(cutLine(r.pts, c1, Infinity), r.width, floor, null, [true, false]);
    const mouths = r.underpass ? [r.pts[0], r.pts[r.pts.length - 1]].map((p, i) => ends[i] && !inner.has(`${p}`)) : ends;
    trenches.add(r.covers ? cutLine(r.pts, c0, c1 || Infinity) : r.pts, r.width, floor, r.sagAt, mouths, closed);
    if (r.sagAt) [r.pts[0], r.pts[r.pts.length - 1]].forEach((p, i) => !ends[i] && r.sagAt(...p) > 0.1 && trenches.addEnd(p, r.width));
  }
  const beyondEdge = 12; // meters that a road and its walls may reach across the tile's edge
  const ours = new Set(groundLines);
  for (const l of trenches.empty ? [] : network.ground) {
    if (l.rail || ours.has(l) || !l.pts.some((p) => inland(p) > -beyondEdge)) continue;
    const [dip, off] = [slopeAlong(l, plan.sag), offsetOf?.(l)];
    if (!dip && !off) continue;
    const sag = (e, n) => (dip?.(e, n) ?? 0) - (off?.(e, n) ?? 0);
    trenches.addForeign(l.pts, l.width, (e, n) => wideAt(e, n) - sag(e, n), sag);
  }
  /** Height of the road that a line joins at p (null = none); one that only passes a road in a trench stays up, one in a trench or beside an embankment down. */
  const pinFor = (r, p) => {
    if (r.rail) return null;
    const own = heightAt(p[0], p[1]) + (raiseOf(r)?.(p[0], p[1]) ?? 0) + (r.offsetAt?.(p[0], p[1]) ?? 0);
    const joins = (s, across, along) => Math.hypot(across, along) < 0.3 || Math.hypot(across, along - s.len) < 0.3;
    const over = new Set();
    profiled.near(p, 8, (s, across, along) => {
      if (over.has(s.data) || (!s.data.sagAt && !s.data.raised && !r.dipAt)) return;
      const above = s.data.exactY(p[0], p[1]) - own;
      if ((s.data.sagAt && above < -1.5) || ((r.dipAt || !s.data.sagAt) && above > 1.5)) over.add(s.data);
    });
    if (over.size) profiled.near(p, 8, (s, across, along) => joins(s, across, along) && over.delete(s.data));
    return surfaceUnder(p, profiled, over);
  };
  const drawUnderpass = (r) => {
    const { cls, width, oneway, lift } = r;
    const pts = densify(r.pts, 3);
    r.yAt = (e, n) => r.underpass(e, n) + lift;
    addRibbon(roads, pts, width, r.yAt, COLORS.road);
    addRibbon(roads, pts, width + 0.6, (e, n) => r.yAt(e, n) - 0.06, COLORS.kerb);
    addRoadMarkings(markings, pts, { cls, width, oneway }, (e, n) => r.yAt(e, n) + 0.025, () => true);
    map.roads.push({ pts, width, foot: false });
    for (let i = 0; i < pts.length - 1; i++) {
      const [[ax, an], [bx, bn]] = [pts[i], pts[i + 1]];
      surfaces.push(ax, -an, r.underpass(ax, an), bx, -bn, r.underpass(bx, bn), width / 2, -lineId); // negative: covered
    }
  };
  for (const l of network.beside) occ.addRoad(l.pts, l.width / 2); // parked cars and trees may reach over the tile's edge
  for (const l of network.beside) passages.add(l.pts, { half: l.width / 2 + 0.4, road: {} }, l.width);
  for (const r of items) if (r.underpass) passages.add(r.pts, { half: r.width / 2 + 0.4, road: r }, r.width);
  const capEnds = (r, mesh, pts, yAt, color) => {
    for (const [end, p, q] of [[0, pts[0], pts[1]], [1, pts[pts.length - 1], pts[pts.length - 2]]]) {
      const len = Math.hypot(p[0] - q[0], p[1] - q[1]);
      if (r.caps[end] && len > 1e-6) addEndCap(mesh, p, [(p[0] - q[0]) / len, (p[1] - q[1]) / len], r.width / 2, yAt(p[0], p[1]), color);
    }
  };
  for (const r of items) {
    const { cls, subclass, width, lift, rail, foot, bridge, aisle, oneway, passage } = r;
    lineId++;
    if (r.underpass) {
      drawUnderpass(r);
      continue;
    }
    const pts = densify(r.pts, 6);
    const hangs = !bridge && !r.sagAt && !trenches.empty && trenches.touches(pts, width / 2);
    const mesh = hangs ? cutRoads : roads;
    const ground = bridge ? null : roadProfile(r.pts, heightAt, width / 2, lift, (p) => landingAt.get(`${p}`) ?? pinFor(r, p), raiseOf(r), { ends: r.caps.map((c) => !c), halfW: r.fullWidth / 2 }, r.offsetAt);
    const yAt = bridge ? r.deck.deckAt : ground.at;
    r.yAt = yAt;
    if (ground) r.exactY = ground.exact;
    if (ground && r.source) r.raised = r.source.keys.some((k) => raises.has(k));
    if (ground) {
      if (!rail) {
        // The car drives on the smoothed road surface, not the raw terrain.
        const gy = ground.y;
        const s = r.covers ? polylineLengths(ground.pts) : null;
        const covered = (i) => s && (s[i] < r.covers[0] - 0.1 || (r.covers[1] && s[i + 1] > r.covers[1] + 0.1));
        for (let i = 0; i < ground.pts.length - 1; i++) {
          const [a, b] = [ground.pts[i], ground.pts[i + 1]];
          const piece = [a[0], -a[1], gy[i] - lift, b[0], -b[1], gy[i + 1] - lift, width / 2, covered(i) ? -lineId : lineId];
          if (hangs) hanging.push(piece);
          else surfaces.push(...piece);
        }
      }
      // Ground lines are level across their width: where the slope falls away, a retaining wall.
      if (!passage) addRoadSkirts(mesh, ground.pts, width, ground.at, heightAt);
    }
    if (passage || (ground && !rail && (!foot || subclass === 'pedestrian'))) {
      // Any street running into a building goes through it, tagged as a passage or not.
      passages.add(passage ? extend(r.pts, 0.8) : r.pts, { half: width / 2 + 0.4, road: r }, width);
      passageLines.push(r);
    }
    if (rail) {
      addTrack(mesh, pts, yAt, subclass !== 'tram'); // trams run embedded in the street
    } else {
      const color = foot ? COLORS.foot : COLORS.road;
      addRibbon(mesh, pts, width, yAt, color);
      if (r.sagAt) addRibbon(roads, pts, width + 0.6, (e, n) => yAt(e, n) - 0.06, COLORS.kerb);
      if (!bridge) capEnds(r, mesh, pts, yAt, color);
      map.roads.push({ pts, width, foot });
      if (ground) profiled.add(ground.pts, r, width / 2);
      if (!foot) {
        const seed = Math.round(pts[0][0] * 3 + pts[0][1] * 5);
        r.road = { pts, width, cls, oneway, bridge: bridge || passage, seed, yAt };
        carRoads.push(r.road);
        if (aisle && !bridge && !passage) aisles.push(r.road);
        addRoadMarkings(hangs ? cutMarkings : markings, pts, { cls, width, oneway }, (e, n) => yAt(e, n) + 0.025, (p) => !onOtherRoad(p, r, roadIndex, 0.2));
      } else if (!passage && (subclass === 'footway' || subclass === 'cycleway')) {
        footways.push(pts);
      }
    }
    if (bridge) {
      const deck = pts.map((p) => yAt(p[0], p[1]));
      const under = pts.map((p) => heightAt(p[0], p[1]));
      addBridgeStructure(roads, { pts, deckAt: yAt }, width);
      let since = 10;
      for (let i = 0; i < pts.length - 1; i++) {
        const [ax, an] = pts[i];
        const [bx, bn] = pts[i + 1];
        bridges.push(ax, -an, deck[i] - lift, bx, -bn, deck[i + 1] - lift, width / 2, lineId);
        since += Math.hypot(bx - ax, bn - an);
        const clear = deck[i] - under[i];
        // No pillars standing on a road below.
        if (since >= 22 && clear > 3 && !onOtherRoad(pts[i], { level: 0 }, roadIndex, -1)) {
          addProp('pillar', pts[i], Math.atan2(bn - an, bx - ax), 1, clear - 0.9, under[i]);
          since = 0;
        }
      }
    }
    if (bridge) occ.addDeck(pts, width / 2, (e, n) => yAt(e, n) - heightAt(e, n));
    // Props stay off every road/rail/path surface (bridges don't block the ground below).
    if (!bridge) occ.addRoad(pts, width / 2, foot || rail ? null : { width, bridge, road: r.road });

    if (!foot && !rail && !bridge && !passage && !r.sagAt && !NO_SPAWN.has(cls)) {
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

  paints.sort((a, b) => PAINT.indexOf(a.kind) - PAINT.indexOf(b.kind) || b.size - a.size);
  for (const p of paints) p.draw();

  if (!trenches.empty) {
    for (const m of [areas, waters, cutRoads, cutMarkings]) trenches.cutMesher(m);
    if (terrain) terrain = trenches.cutTerrain(terrain);
    for (const [ax, az, ay, bx, bz, by, ...rest] of hanging) {
      // What's left of a piece, in steps of a meter.
      const n = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az)));
      const at = (t) => [ax + (bx - ax) * t, az + (bz - az) * t, ay + (by - ay) * t];
      let from = 0;
      for (let i = 0; i <= n; i++) {
        const [px, pz, py] = at(Math.min(1, (i + 0.5) / n));
        if (i < n && !trenches.isOpen([px, -pz], py - 0.1)) continue;
        if (i > from) surfaces.push(...at(from / n), ...at(i / n), ...rest);
        from = i + 1;
      }
    }
    roads.append(cutRoads);
    markings.append(cutMarkings);
    const streetAbove = (p, floor) => {
      let low = Infinity;
      profiled.near(p, 8, (s, across, along) => {
        if (s.data.foot || segDist(s, across, along) > s.data.width / 2 + 0.5) return;
        const y = s.data.exactY(p[0], p[1]) - s.data.lift;
        if (y > floor + 2.5) low = Math.min(low, y - 0.5);
      });
      return low;
    };
    trenches.addWalls(roofs, heightAt, COLORS.kerb, (a, b, bottom, top) => trenchWalls.push(a[0], -a[1], b[0], -b[1], bottom, top), streetAbove);
  }

  /** Stretches [t0, t1, road height, road, does its middle go through?] of wall a-b that a passage goes through. */
  const archways = (a, b, base = null) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 0.3) return [];
    const out = [];
    const seen = new Set();
    for (let s = 0; s <= len; s += 10) {
      const p = [a[0] + (dx * s) / len, a[1] + (dy * s) / len];
      passages.near(p, 10, (seg) => {
        if (seen.has(seg)) return;
        seen.add(seg);
        const { road } = seg.data;
        if (road.underpass && !(base < road.underpass(...p) + TUNNEL_H)) return; // passes well below
        const cross = (dx * seg.dir[1] - dy * seg.dir[0]) / len; // sine of the angle between them
        if (Math.abs(cross) < 0.12) return;
        const wx = seg.a[0] - a[0];
        const wy = seg.a[1] - a[1];
        const u = (wx * seg.dir[1] - wy * seg.dir[0]) / cross; // along the wall
        const v = (wx * dy - wy * dx) / (len * cross); // along the passage
        const half = seg.data.half / Math.abs(cross);
        if (v < 0 || v > seg.len || u + half <= 0 || u - half >= len) return;
        const at = [seg.a[0] + seg.dir[0] * v, seg.a[1] + seg.dir[1] * v];
        const y = road.yAt && !road.underpass ? road.yAt(...at) - road.lift : heightAt(...at);
        out.push([Math.max(0, (u - half) / len), Math.min(1, (u + half) / len), y, road, u >= -CORNER && u <= len + CORNER]);
      });
    }
    return out;
  };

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
      const p = toLocal(pt);
      // Tiles repeat their neighbours' POIs in a wide buffer: furniture is only placed from our own,
      // or it'd float (terrain sampled past the edge) and miss the roads it should be moved off.
      const ours = pt.x >= 0 && pt.y >= 0 && pt.x <= E && pt.y <= E;
      if (furn && ours) furniture.push({ type: furn, p });
      if (!kind) continue;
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

  each('landuse', (f, E, toLocal) => {
    const kind = ZONE_KIND[f.properties.class];
    if (kind) for (const poly of polygons(f, E, toLocal)) zones.push({ outer: poly.outer, kind });
  });
  // The smallest zone wins: a school inside a commercial district is a school.
  for (const zn of zones) Object.assign(zn, ringBox(zn.outer), { size: Math.abs(signedArea(zn.outer)) });
  zones.sort((a, b) => a.size - b.size);
  const zoneAt = (p) =>
    zones.find((zn) => p[0] >= zn.x0 && p[0] <= zn.x1 && p[1] >= zn.y0 && p[1] <= zn.y1 && pointInRing(p, zn.outer))?.kind ?? null;

  // Parts of one building share its data (style, colours, ground level), so they look like one.
  for (const b of footprints) {
    b.at = innerPoint(b);
    b.parent = outlines.find((o) => inFootprint(b.at, o)) ?? null;
    b.parent?.parts.push(b);
  }
  // An outline is hidden on the promise that its parts replace it, but many are only partly
  // modelled: draw the outline too where its parts leave a hole.
  for (const o of outlines) {
    if (!o.mine || !(partCoverage(o) < 0.85)) continue;
    const low = o.parts.filter((b) => (b.props.render_min_height ?? 0) < 3).map((b) => b.props.render_height ?? 5);
    const tagged = o.props.render_height ?? 5;
    footprints.push({ ...o, at: innerPoint(o), parent: o, fill: true, props: { ...o.props, render_min_height: 0, render_height: Math.min(tagged, ...low) } });
  }

  // Parts left floating where the one below isn't mapped (belfries, lanterns) reach down to it.
  for (const o of outlines) {
    for (const b of o.parts) {
      const min = b.props.render_min_height ?? 0;
      if (min < 3) continue;
      const below = o.parts.filter((q) => q !== b && (q.props.render_min_height ?? 0) < min && inFootprint(b.at, q)).map((q) => q.props.render_height ?? 5);
      if (below.length && Math.max(...below) < min - 0.3) b.props = { ...b.props, render_min_height: Math.max(...below) };
    }
  }

  const decks = new LineIndex();
  for (let i = 0; i < bridges.length; i += 8) {
    const [ax, az, ya, bx, bz, yb, half] = bridges.slice(i, i + 7);
    decks.add([[ax, -az], [bx, -bz]], { ya, yb, half }, half);
  }
  const builtUp = new Occupancy();
  for (const b of footprints) builtUp.addBuilding(b.outer);
  // Buildings with a known height, to estimate the others from.
  const known = new Map(); // "x,y" cell -> [{ at, h, area, round, corners }]
  const cellOf = (v) => Math.floor(v / NEAR);
  for (const b of footprints) {
    const { render_height: h = 5, render_min_height: min = 0 } = b.props;
    const area = footprintArea(b);
    if (h === 5 || min > 0 || b.parent || area < 45) continue;
    const k = `${cellOf(b.at[0])},${cellOf(b.at[1])}`;
    if (!known.has(k)) known.set(k, []);
    known.get(k).push({ at: b.at, h, area, round: roundness(b, area), corners: b.outer.map(String) });
  }

  for (const b of footprints) drawBuilding(b);
  passageLines.forEach(addPassageLining);

  /** Share of a hidden outline covered by building parts. */
  function partCoverage(o) {
    const parts = footprints.filter((b) => !b.fill && b.x0 <= o.x1 && b.x1 >= o.x0 && b.y0 <= o.y1 && b.y1 >= o.y0);
    let all = 0;
    let covered = 0;
    for (let i = 0; i < 14; i++) {
      for (let j = 0; j < 14; j++) {
        const p = [o.x0 + ((i + 0.5) / 14) * (o.x1 - o.x0), o.y0 + ((j + 0.5) / 14) * (o.y1 - o.y0)];
        if (!inFootprint(p, o)) continue;
        all++;
        if (parts.some((b) => inFootprint(p, b))) covered++;
      }
    }
    return all ? covered / all : 1;
  }

  /** Height for a building without one: like nearby buildings of a similar size, else by its size. */
  function likelyHeight(b, area) {
    const p = b.at ?? innerPoint(b);
    if (area < 45) return guessHeight(area, b.seed); // sheds and garages
    const near = [];
    const corners = new Set(b.outer.map(String));
    const round = roundness(b, area);
    for (let x = cellOf(p[0]) - REACH; x <= cellOf(p[0]) + REACH; x++) {
      for (let y = cellOf(p[1]) - REACH; y <= cellOf(p[1]) + REACH; y++) {
        for (const q of known.get(`${x},${y}`) ?? []) {
          const d = Math.hypot(q.at[0] - p[0], q.at[1] - p[1]);
          if (d > REACH * NEAR) continue;
          const alike = (Math.log(q.area / area) / 0.7) ** 2 + ((q.round - round) / 0.3) ** 2;
          near.push([q.h, Math.exp(-alike - d / 60) * (q.corners.some((k) => corners.has(k)) ? 3 : 1)]);
        }
      }
    }
    if (near.length >= 3) {
      // The median of those most like it: close by, of similar size and shape, best of all next door.
      const best = near.sort((q, r) => r[1] - q[1]).slice(0, 15).sort((q, r) => q[0] - r[0]);
      let left = best.reduce((sum, q) => sum + q[1], 0) / 2;
      const middle = best.find((q) => (left -= q[1]) <= 0);
      if (middle) return middle[0];
    }
    // Town blocks stand taller than detached buildings of the same size.
    return guessHeight(area, b.seed) + (area >= 80 && occupied(p) > 0.3 ? 5 : 0);
  }

  /** Height of the lowest bridge deck above a building that lies mostly below bridges, else Infinity. */
  function deckOver(b) {
    let [all, below, low] = [0, 0, Infinity];
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) {
        const p = [b.x0 + ((i + 0.5) / 6) * (b.x1 - b.x0), b.y0 + ((j + 0.5) / 6) * (b.y1 - b.y0)];
        if (!inFootprint(p, b)) continue;
        all++;
        let deck = Infinity;
        decks.near(p, 8, (s, across, along) => {
          if (across < s.data.half && along >= 0 && along <= s.len) deck = Math.min(deck, s.data.ya + ((s.data.yb - s.data.ya) * along) / s.len);
        });
        if (deck < Infinity) below++;
        low = Math.min(low, deck);
      }
    }
    return below > all * 0.4 ? low : Infinity;
  }

  /** Share of the ground around p covered by buildings. */
  function occupied(p) {
    let hit = 0;
    for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) if (builtUp.inBuilding([p[0] + i * 18, p[1] + j * 18])) hit++;
    return hit / 49;
  }

  /** What a whole building (parts included) is: { style, seed, base }. */
  function describe(b) {
    if (b.info) return b.info;
    const p = b.props;
    const area = footprintArea(b);
    const min = Math.max(0, p.render_min_height ?? 0);
    let h = p.render_height ?? 5;
    // OpenMapTiles uses exactly 5 m when OSM has no height/levels: guess from the footprint size
    // (a split building's area is unknown, but it's big).
    const guessed = h === 5 && min === 0;
    if (guessed) h = b.cut ? guessHeight(2000, b.seed) : likelyHeight(b, area);
    const inside = poisInside(b.outer);
    const pois = new Set(inside.map((q) => q.kind));
    const colour = tagColour(p.colour);
    // Lowest ground under the footprint; uphill walls just go into the slope.
    const base = b.outer.reduce((lo, [e, n]) => Math.min(lo, heightAt(e, n)), Infinity);
    // Shops in the arches of a viaduct stay below its tracks.
    if (guessed) h = Math.min(h, Math.max(3, deckOver(b) - 1 - base));
    // Typical height of a building made of parts: one tower doesn't turn a palace into a skyscraper.
    let typical = h;
    if (b.parts?.length) {
      const sizes = b.parts.map(footprintArea);
      typical = b.parts.reduce((sum, q, i) => sum + (q.props.render_height ?? 5) * sizes[i], 0) / sizes.reduce((x1, x2) => x1 + x2, 0);
    }
    const style = classify({ h: typical, min, area, pois, zone: zoneAt(innerPoint(b)), colour, region, seed: b.seed });
    return (b.info = { style, seed: b.seed, base, h, min, area, colour, inside });
  }

  function drawBuilding(b) {
    const own = describe(b);
    const whole = b.parent ? describe(b.parent) : own;
    const { base, seed } = whole;
    let { style } = whole;
    const { area, min, inside } = own;
    const h = Math.max(own.h, min + 0.5);
    // A part can be too small or too high up for the look of the whole building.
    if (b.parent && area < 25) style = 'plain';
    else if (style === 'shop' && (min > 1 || h - min < 4)) style = 'apartment';
    else if (style === 'house' && b.parent) style = 'apartment';
    const colour = own.colour ?? whole.colour;
    // Outlines drawn behind their parts are pulled in a little, or the shared walls would flicker.
    const outer = b.fill ? inset(b.outer, 0.08) : b.outer;
    const rings = [outer, ...b.holes];
    const bottom = base + min;
    const top = base + h;

    // Pitched roofs start below the tagged height, which includes the roof.
    const pitchable = !region.flat && !b.parent && !b.cut && !b.holes.length && min === 0 && area >= 30 && area <= 1500
      && (style === 'house' || (region.pitched && h <= 24 && (style === 'apartment' || style === 'shop' || style === 'landmark')));
    const pitched = pitchable ? pitchedRoof(outer) : null;
    const eave = pitched ? Math.max(bottom + Math.min(h, Math.max(2.5, h * 0.55)), top - pitched.rise) : top;

    const arches = new Map(); // wall -> its archways
    let sill = bottom; // of the highest archway: on a slope the street can lie above the building's foot
    if (min < PASSAGE_H) {
      const found = rings.flatMap((ring) => ring.map((p, i) => [p, archways(p, ring[(i + 1) % ring.length], bottom).filter((o) => o[2] < eave && o[2] + PASSAGE_H > bottom)]));
      // A house standing on the edge of a street mapped too wide keeps its corner.
      const through = new Set(found.flatMap(([, list]) => list.filter((o) => o[4]).map((o) => o[3])));
      for (const [p, all] of found) {
        const list = all.filter((o) => through.has(o[3]));
        if (list.length) arches.set(p, list);
        for (const o of list) sill = Math.max(sill, o[2]);
      }
    }
    const openings = arches.size ? (a) => arches.get(a) : null;
    const openTop = eave - sill < PASSAGE_H + 0.8 ? eave : sill + PASSAGE_H;
    const wall = (mesh, from, to, color, opts) => addWalls(mesh, rings, from, to, color, { openings, openTop, ...opts });
    // Whole floors: snap the window grid so the top floor isn't cut in half.
    const floors = (from, to, target) => (to - from) / Math.max(1, Math.round((to - from) / target));

    const plaster = colour ?? pick(PALETTES.plaster, seed + 1);
const tiles = region.slate ? PALETTES.slateRoof : PALETTES.pitchedRoof;
    const tiled = region.pitched && h <= 26 && area < 2500 && (style === 'apartment' || style === 'shop') && hash01(seed + 6) < 0.8;
    let roof = pick(tiled ? tiles : PALETTES.flatRoof, seed + 3);
    if (style === 'landmark' || style === 'plain' || style === 'tower') {
      const c = colour ?? pick(style === 'tower' ? PALETTES.brick : style === 'plain' ? PALETTES.plaster : PALETTES.stone, seed + 1);
      roof = c.clone().multiplyScalar(0.8);
      wall(walls, bottom, eave, c, { plain: true });
    } else if (style === 'civic') {
      wall(walls, bottom, eave, colour ?? pick(PALETTES.stone, seed + 1), { uSpacing: 5, floorH: floors(bottom, eave, 4.2) });
    } else if (style === 'glass') {
      wall(glassWalls, bottom, eave, colour ?? pick(PALETTES.glass, seed + 1), { uSpacing: 3, floorH: floors(bottom, eave, 3.8) });
    } else if (style === 'industrial') {
      wall(industrialWalls, bottom, eave, colour ?? pick(PALETTES.industrial, seed + 1), { uSpacing: 8, floorH: eave - bottom });
    } else if (style === 'shop') {
      const split = Math.min(eave, bottom + SHOP_FLOOR_H);
      wall(shopWalls, bottom, split, plaster, { uSpacing: 6, floorH: split - bottom });
      if (eave - split > 0.3) wall(walls, split, eave, plaster, { floorH: floors(split, eave, 3.3), vOrigin: split });
      addShopSigns(b.outer, inside, bottom);
    } else {
      wall(walls, bottom, eave, plaster, { floorH: floors(bottom, eave, 3.1) });
    }

    const roofFrom = roofs.pos.length;
    if (pitched) pitched.add(roofs, eave, style === 'landmark' && colour ? roof : pick(tiles, seed + 4));
    else fillPolygon(roofs, { outer, holes: b.holes }, top, roof);
    const roofShape = pitched ? roofs.pos.slice(roofFrom) : [];
    if (min > 0.5) fillPolygon(roofs, b, bottom, roof); // underside (roof material is double-sided)

    map.buildings.push(b.outer);
    if (min < 2) occ.addBuilding(b.outer);
    for (const ring of rings) {
      ring.forEach((p, i) => {
        const q = ring[(i + 1) % ring.length];
        const arch = arches.get(p);
        const wallFrom = arch ? openTop : bottom;
        if (eave > wallFrom) buildingWalls.push(p[0], -p[1], q[0], -q[1], wallFrom, eave);
        for (const [t0, t1] of arch ? gaps(arch) : []) {
          buildingWalls.push(p[0] + (q[0] - p[0]) * t0, -(p[1] + (q[1] - p[1]) * t0), p[0] + (q[0] - p[0]) * t1, -(p[1] + (q[1] - p[1]) * t1), bottom, openTop);
        }
      });
    }
    packSolid(solids, { rings, bottom, top: eave, roof: roofShape });
    buildings++;
  }

  /** Is p within the archway of a street other than `own`? */
  function inPassage(p, own) {
    let hit = false;
    passages.near(p, 6, (s, across, along) => (hit ||= s.data.road !== own && !s.data.road.underpass && along > -0.5 && along < s.len + 0.5 && across < s.data.half - 0.1));
    return hit;
  }

  /** Side walls and ceiling of a passage, where it runs inside a building. */
  function addPassageLining(r) {
    const pts = densify(r.pts, 2);
    const half = r.width / 2 + 0.4;
    const color = PALETTES.plaster[4];
    for (let i = 0; i < pts.length - 1; i++) {
      const [a, b] = [pts[i], pts[i + 1]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 0.05 || !occ.inBuilding([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])) continue;
      const n = [(-(b[1] - a[1]) / len) * half, ((b[0] - a[0]) / len) * half];
      const y0 = Math.min(r.yAt(a[0], a[1]), r.yAt(b[0], b[1]));
      const top = y0 + PASSAGE_H;
      const L = [[a[0] + n[0], a[1] + n[1]], [b[0] + n[0], b[1] + n[1]]];
      const R = [[a[0] - n[0], a[1] - n[1]], [b[0] - n[0], b[1] - n[1]]];
      const quad = (p, q, u, v) => { // corners in order; the roof material is double-sided
        for (const [e, y, m] of [p, q, u, p, u, v]) roofs.vert(e, y, m, 0, 0, color);
      };
      // A street that ends inside gets a back wall.
      const back = [];
      if (i === 0 && !r.passage && r.caps[0]) back.push([L[0], R[0]]);
      if (i === pts.length - 2 && !r.passage && r.caps[1]) back.push([L[1], R[1]]);
      for (const [p, q] of [L, R, ...back]) {
        // Another street joins here, or this one bends.
        if ([0, 0.25, 0.5, 0.75, 1].some((t) => inPassage([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t], back.some((w) => w[0] === p) ? r : null))) continue;
        quad([p[0], y0 - 0.5, p[1]], [q[0], y0 - 0.5, q[1]], [q[0], top, q[1]], [p[0], top, p[1]]);
        collision.push(p[0], -p[1], q[0], -q[1], y0 - 1, top);
      }
      quad([L[0][0], top, L[0][1]], [L[1][0], top, L[1][1]], [R[1][0], top, R[1][1]], [R[0][0], top, R[0][1]]);
    }
  }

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
  // Streets that pass over or under each other don't meet.
  const apart = ({ e, n }) => {
    const heights = [];
    roadIndex.near([e, n], 3, ({ data: r, len }, across, along) => {
      if (across < 3 && along > -1 && along < len + 1) heights.push(r.yAt(e, n));
    });
    return Math.max(...heights) - Math.min(...heights) > 2.5;
  };
  // A pole inside a building or on a road moves to another corner of the junction, or further out, or the sign is dropped.
  const standsFree = (q) => !occ.inBuilding(q) && !occ.onCarRoad(q, 0.3);
  const signs = placeSigns(named).filter((s) => {
    if (apart(s)) return false;
    const [u, v] = [s.pe - s.e, s.pn - s.n];
    const corners = [[u, v], [-u, -v], [-v, u], [v, -u]];
    const spot = [1, 1.4, 1.9].flatMap((k) => corners.map((c) => [c[0] * k, c[1] * k])).find(([du, dv]) => standsFree([s.e + du, s.n + dv]));
    if (spot) [s.pe, s.pn] = [s.e + spot[0], s.n + spot[1]];
    return spot;
  });
  for (const s of signs) occ.addPoint([s.pe, s.pn], 0.5);

  // --- Street detail ---------------------------------------------------------------------------
  // Traffic lights where two major streets cross: on the corner opposite the street-name sign.
  const lit = [];
  for (const s of signs) {
    if (s.wA < 8 || s.wB < 8) continue;
    const q = [2 * s.e - s.pe, 2 * s.n - s.pn];
    const beside = [1.2, -1.2].map((d) => [s.pe + s.dA[0] * d, s.pn + s.dA[1] * d]).find(standsFree);
    if (beside || standsFree(q)) lit.push([s.e, s.n]);
    if (standsFree(q)) addProp('trafficLight', q, Math.atan2(s.dA[1], s.dA[0]));
    if (beside) addProp('trafficLight', beside, Math.atan2(s.dB[1], s.dB[0]));
  }

  // Zebra crossings where footways cross car roads.
  const crossings = [];
  const zebras = [];
  // A footway carrying on from the end of a street doesn't cross it.
  const roadEnds = ({ foot, info }) => {
    const { pts } = info.road;
    return [[pts[0], pts[1]], [pts.at(-1), pts.at(-2)]].some(([p, q]) => {
      if (Math.hypot(p[0] - foot[0], p[1] - foot[1]) > 3) return false;
      const len = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1;
      return !occ.onCarRoad([p[0] + ((p[0] - q[0]) / len) * 3, p[1] + ((p[1] - q[1]) / len) * 3]);
    });
  };
  for (const fw of footways) {
    for (let i = 0; i < fw.length - 1 && crossings.length < MAX_CROSSINGS; i++) {
      const mid = [(fw[i][0] + fw[i + 1][0]) / 2, (fw[i][1] + fw[i + 1][1]) / 2];
      const road = occ.nearestRoad(mid, 12);
      if (!road?.info?.road || road.info.bridge || road.dist > road.halfW) continue; // footway segment must lie on a car road
      if (roadEnds(road)) continue;
      if (crossings.some((c) => Math.hypot(c[0] - road.foot[0], c[1] - road.foot[1]) < 10)) continue;
      crossings.push(road.foot);
      zebras.push({ p: road.foot, dir: road.dir, width: road.info.width });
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
  // Traffic signs with their lines, before parked cars and lamps take the kerb.
  const streets = carItems.filter((r) => isStreet(r) && r.road && !r.minorAccess && !r.aisle);
  const streetIndex = new LineIndex();
  for (const r of streets) streetIndex.add(r.pts, r);
  addTrafficSigns(markings, streets, {
    index: streetIndex, rings: roundabouts, lit, zebras, left: drivesLeft(origin), america: isNorthAmerica(origin),
    usable: (p, r) => !(r.sagAt?.(p[0], p[1]) > 0.1) && (trenches.empty || !trenches.isOpen(p, r.yAt(p[0], p[1]) - 0.1)) && !onOtherRoad(p, r, streetIndex, 0),
    addSign: (type, q, d, r) => {
      if (!standsFree(q) || occ.nearPoint(q, 0.6)) return false;
      const ground = heightAt(q[0], q[1]);
      addProp(type, q, Math.atan2(d[1], d[0]), 1, 1, r.yAt ? Math.max(ground, r.yAt(q[0], q[1]) - r.lift) : ground);
      occ.addPoint(q, 0.05);
      return true;
    },
  });
  // Parking: car-park stalls along parking aisles, then kerbside bays on residential streets.
  // Parked cars sit on the street slope: height, pitch and roll from the ground under the wheels.
  // yAt: surface height incl. lift (kerb bays: the street's profile; car parks: the terrain).
  const addCar = (p, d, yAt = lifted(LIFT.road)) => {
    if ([-2, 0, 2].some((u) => [-0.8, 0.8].some((v) => occ.onCarRoad([p[0] + d[0] * u - d[1] * v, p[1] + d[1] * u + d[0] * v])))) return;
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

  // Guard rails: open at junctions, not beside trenches (they have parapets).
  const inTheWay = new LineIndex();
  const guarded = [];
  for (const r of items) {
    if (r.bridge || r.underpass) continue;
    inTheWay.add(r.pts, r, r.width / 2 + 4);
    if (r.road && !r.passage) guarded.push(r);
  }
  for (const l of network.beside) inTheWay.add(l.pts, l, l.width / 2 + 4);
  const railPosts = addGuardRails(roofs, guarded, {
    lines: inTheWay, occ, heightAt,
    blocked: (p, y, r) => r.sagAt?.(p[0], p[1]) > 0.1 || (!trenches.empty && trenches.isOpen(p, y - 0.1)),
    addWall: (a, b, bottom, top) => collision.push(a[0], -a[1], b[0], -b[1], bottom, top),
  });

  placeLamps(carRoads, occ, addProp, MAX_LAMPS);
  placeAvenueTrees(carRoads, occ, addProp, MAX_TREES / 3);
  for (const p of railPosts) occ.addPoint(p, 0.3);
  let trees = props.tree ? props.tree.length / PROP_STRIDE : 0;
  for (const { poly, kind } of treeAreas) trees += placeAreaTrees(poly, kind, occ, addProp, Math.max(0, MAX_TREES - trees));
  for (const type of ['tree', 'conifer']) {
    const arr = props[type] ?? [];
    for (let o = 0; o < arr.length; o += PROP_STRIDE) addBox([arr[o], -arr[o + 2]], 0, 0.3, 0.3, 5);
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
      waters: waters.finish(),
    };
    // Buildings on the tile's edge may stand on streets of the next one.
    const nearby = network.beside.flatMap(({ pts, width }) => pts.slice(1).flatMap((b, i) => {
      const a = pts[i];
      return [a[0], -a[1], heightAt(a[0], a[1]), b[0], -b[1], heightAt(b[0], b[1]), width / 2, 0];
    }));
    const streets = surfaces.concat(nearby);
    // Bridges lead through buildings too, but not through what stands on the ground.
    const collisionArr = new Float32Array(clearRoads(collision, streets).concat(clearRoads(buildingWalls, streets.concat(bridges)), clearRoads(trenchWalls, surfaces, 1.7)));
    const solidArr = new Float32Array(solids);
    const bridgeArr = new Float32Array(bridges);
    const surfaceArr = new Float32Array(surfaces);
    const nameSegArr = new Float32Array(nameSegs);
    const nameIdxArr = new Uint32Array(nameIdx);
    const propArrs = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, new Float32Array(v)]));
    const minimap = drawMinimap(map, bounds);

    const transfer = [collisionArr.buffer, solidArr.buffer, bridgeArr.buffer, surfaceArr.buffer, nameSegArr.buffer, nameIdxArr.buffer];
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
        solids: solidArr,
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

const STILL_WATER = new Set(['lake', 'ocean', 'pond', 'dock']);

/** Water polygons in tile units, uncut (they reach into the buffer): [{ rings, still, sea }]. */
function waterRings(tile) {
  const l = tile?.layers.water;
  const out = [];
  for (let i = 0; i < (l?.length ?? 0); i++) {
    const f = l.feature(i);
    const { class: cls, brunnel } = f.properties;
    if (f.type !== 3 || cls === 'swimming_pool' || brunnel === 'tunnel') continue;
    // One entry per polygon: separate lakes in one feature have their own levels.
    for (const raw of f.loadGeometry()) {
      let area = 0;
      for (let a = 0, b = raw.length - 1; a < raw.length; b = a++) area += (raw[b].x - raw[a].x) * (raw[b].y + raw[a].y);
      if (area > 0) out.push({ rings: [raw], still: STILL_WATER.has(cls), sea: cls === 'ocean' });
      else out[out.length - 1]?.rings.push(raw);
    }
  }
  return out;
}

/** Leaves out footbridges that run along a road bridge within its width: its pavement, mapped on its own. */
function dropDeckPavements(bridgeLines, items) {
  const decks = new LineIndex();
  for (const l of bridgeLines) if (l.kind === 'road') decks.add(l.pts, l);
  if (!decks.cells.size) return;
  const dropped = new Set();
  for (const l of bridgeLines) {
    if (l.kind !== 'foot') continue;
    const pts = densify(l.pts, 5);
    const on = pts.filter((p) => {
      let hit = false;
      decks.near(p, 8, (s, across, along) => (hit ||= (s.data.layer ?? 1) === (l.layer ?? 1) && segDist(s, across, along) < s.data.width / 2));
      return hit;
    });
    if (on.length > pts.length * 0.7) dropped.add(l);
  }
  if (!dropped.size) return;
  const keep = (list, deckOf) => list.splice(0, list.length, ...list.filter((v) => !dropped.has(deckOf(v))));
  keep(bridgeLines, (l) => l);
  keep(items, (r) => r.deck);
}

/**
 * Does a tunnel lead through a building at street level? That's what those without a layer do, unless
 * they are long or pass below a road or railway on the ground. Sets t.crossed.
 */
function isPassage(t, ground) {
  t.length = polylineLengths(t.pts).at(-1);
  const crossed = (ground.crossed ??= crossingLevels(ground, []));
  const pts = densify(t.pts, 4);
  t.crossed = t.length <= PASSAGE_MAX && pts.some((p, i) => {
    if (i < 2 || i > pts.length - 3) return false;
    const [a, b] = [pts[i - 1], pts[i + 1]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return crossed(p, [(b[0] - a[0]) / len, (b[1] - a[1]) / len], 1) !== null;
  });
  return !t.layered && !t.crossed && t.length <= PASSAGE_MAX;
}

const COVER_MAX = 16; // meters
const COVER_DEPTH = 3.9; // meters below ground from which a road can be covered

/**
 * Streets often cross a tunnel right at its mouth, and their edge would hang over the ramp: the tunnel
 * then starts a bit further out. Sets item.covers = [covered up to, covered from (0 = not)] in meters
 * along the ramps, and returns the portals ("e,n") that end up inside.
 */
function coverCrossings(items, portals, crossing) {
  const inner = new Set();
  const ramps = new Map(); // portal -> ramps leading there
  for (const r of items) {
    if (!r.sagAt || r.bridge) continue;
    [r.pts[0], r.pts[r.pts.length - 1]].forEach((p, end) => {
      if (portals.has(`${p}`)) (ramps.get(`${p}`) ?? ramps.set(`${p}`, []).get(`${p}`)).push({ r, end });
    });
  }
  for (const [portal, list] of ramps) {
    if (list.length > 1) continue;
    const [{ r, end }] = list;
    const L = polylineLengths(r.pts).at(-1);
    let cover = 0;
    for (let s = 0; s <= Math.min(COVER_MAX, L / 2 - 1); s += 1) {
      const p = cutLine(r.pts, end ? L - s : s, Infinity)[0];
      if (r.sagAt(...p) < COVER_DEPTH) break;
      crossing.near(p, 8, (seg, across, along) => {
        if (segDist(seg, across, along) < seg.data.width / 2 + 0.6) cover = s + 1;
      });
    }
    if (!cover) continue;
    r.covers ??= [0, 0];
    r.covers[end] = end ? L - cover : cover;
    inner.add(portal);
  }
  return inner;
}

/** The part of a polyline between two distances from its start. */
function cutLine(pts, from, to) {
  const s = polylineLengths(pts);
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const len = s[i] - s[i - 1];
    if (len < 1e-9 || s[i] < from || s[i - 1] > to) continue;
    const at = (d) => [0, 1].map((k) => pts[i - 1][k] + ((pts[i][k] - pts[i - 1][k]) * (d - s[i - 1])) / len);
    if (!out.length) out.push(s[i - 1] >= from ? pts[i - 1] : at(from));
    out.push(s[i] <= to ? pts[i] : at(to));
  }
  return out;
}

/**
 * Opens walls and other obstacles (stride 6) where the middle of a road (surfaces, stride 8) runs through
 * them, up to headroom: whatever the map says, a mapped road is passable. Dead ends may stop at a wall.
 * Below a road more than `drop` above a wall's foot the wall stays: it belongs to a road further down.
 */
function clearRoads(walls, roads, drop = Infinity) {
  const index = new LineIndex();
  const ends = new Map();
  const key = (e, z) => `${e.toFixed(1)},${z.toFixed(1)}`;
  for (let i = 0; i < roads.length; i += 8) {
    const [ax, az, ya, bx, bz, yb, half] = roads.slice(i, i + 7);
    if (half < 1.5) continue;
    index.add([[ax, az], [bx, bz]], { ya, yb }, 0.5);
    for (const k of [key(ax, az), key(bx, bz)]) ends.set(k, (ends.get(k) ?? 0) + 1);
  }
  const out = [];
  for (let i = 0; i < walls.length; i += 6) {
    const [ax, az, bx, bz, bottom, top] = walls.slice(i, i + 6);
    const [dx, dz] = [bx - ax, bz - az];
    const len = Math.hypot(dx, dz);
    const at = (t) => [ax + dx * t, az + dz * t];
    const open = [];
    let over = bottom;
    const seen = new Set();
    for (let s = 0; s <= len + 9.9 && len > 1e-6; s += 10) {
      const t = Math.min(1, s / len);
      index.near([ax + dx * t, az + dz * t], 5.1, (seg) => {
        if (seen.has(seg)) return;
        seen.add(seg);
        const cross = (dx * seg.dir[1] - dz * seg.dir[0]) / len;
        if (Math.abs(cross) < 0.01) return;
        const [wx, wz] = [seg.a[0] - ax, seg.a[1] - az];
        const u = (wx * seg.dir[1] - wz * seg.dir[0]) / cross; // along the wall
        const v = (wx * dz - wz * dx) / (len * cross); // along the road
        if (v < -0.05 || v > seg.len + 0.05 || u < -CORNER || u > len + CORNER) return; // may be right at a bend
        const y = seg.data.ya + ((seg.data.yb - seg.data.ya) * v) / seg.len;
        const parapet = y - bottom > drop; // of a road below this one
        if (y > top - 0.2 || y + LOW_CLEAR < bottom) return;
        if ((v < 1.5 && ends.get(key(...seg.a)) < 2) || (v > seg.len - 1.5 && ends.get(key(...seg.b)) < 2)) return;
        const half = Math.min(20, ROAD_CLEAR / Math.abs(cross));
        const gap = [Math.max(0, (u - half) / len), Math.min(1, (u + half) / len)];
        open.push(gap);
        if (parapet && gap[1] > gap[0]) out.push(...at(gap[0]), ...at(gap[1]), bottom, y - 0.3);
        over = Math.max(over, y + PASSAGE_H);
      });
    }
    for (const [t0, t1] of open.length ? gaps(open) : [[0, 1]]) out.push(...at(t0), ...at(t1), bottom, top);
    if (open.length && top > over) out.push(ax, az, bx, bz, over, top);
  }
  return out;
}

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

/**
 * Building footprints of a feature in tile units. Buildings on a tile edge aren't cut in half: the
 * tile holding the larger share draws the whole building and the other skips it. Both work that out
 * from the shared buffer; only buildings reaching past the buffer on both sides are split.
 * Returns [{ outer, holes, mine, seed, cut }].
 */
function buildingRings(f, E, tx, ty) {
  const out = [];
  let current = null;
  for (const raw of f.loadGeometry()) {
    let area = 0;
    for (let i = 0, j = raw.length - 1; i < raw.length; j = i++) area += (raw[j].x - raw[i].x) * (raw[j].y + raw[i].y);
    if (area > 0) {
      let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
      for (const p of raw) [x0, x1, y0, y1] = [Math.min(x0, p.x), Math.max(x1, p.x), Math.min(y0, p.y), Math.max(y1, p.y)];
      const own = [edgeShare(x0, x1, E), edgeShare(y0, y1, E)];
      const mine = own[0] !== 'skip' && own[1] !== 'skip';
      const clip = [own[0] === 'cut', own[1] === 'cut'];
      const ring = cleanRing(clipRing(raw, E, clip));
      const cut = clip[0] || clip[1];
      // Both halves of a split building must look alike: seed them from where they meet the edge.
      const edge = !cut ? raw[0] : raw.reduce((best, p) => {
        const d = (q) => Math.min(clip[0] ? Math.min(Math.abs(q.x), Math.abs(q.x - E)) : Infinity, clip[1] ? Math.min(Math.abs(q.y), Math.abs(q.y - E)) : Infinity);
        return d(p) < d(best) ? p : best;
      });
      current = ring ? { outer: ring, holes: [], mine, cut, clip, seed: ((tx * E + edge.x) * 7 + (ty * E + edge.y) * 13) % 1e6 } : null;
      if (current) out.push(current);
    } else if (current) {
      const hole = cleanRing(clipRing(raw, E, current.clip));
      if (hole) current.holes.push(hole);
    }
  }
  return out;
}

/** How a tile handles a footprint spanning lo..hi on one axis: 'own' (whole), 'skip' or 'cut'. */
function edgeShare(lo, hi, E) {
  if (hi <= 0 || lo >= E) return 'skip';
  if (lo >= 0 && hi <= E) return 'own';
  if (lo < 0 && hi > E) return 'cut';
  const inside = Math.min(TILE_BUFFER, lo < 0 ? hi : E - lo);
  const beyond = Math.min(TILE_BUFFER, lo < 0 ? -lo : hi - E);
  if (inside === beyond) return inside >= TILE_BUFFER ? 'cut' : lo < 0 ? 'skip' : 'own';
  return inside > beyond ? 'own' : 'skip';
}

function ringBox(ring) {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const [e, n] of ring) {
    b.x0 = Math.min(b.x0, e); b.x1 = Math.max(b.x1, e); b.y0 = Math.min(b.y0, n); b.y1 = Math.max(b.y1, n);
  }
  return b;
}

/** 1 for a circle, towards 0 for long or jagged footprints. */
const roundness = (b, area) => (4 * Math.PI * area) / polylineLengths([...b.outer, b.outer[0]]).at(-1) ** 2;
const footprintArea = (b) => Math.abs(signedArea(b.outer)) - b.holes.reduce((sum, r) => sum + Math.abs(signedArea(r)), 0);

const tagColour = (c) => (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c ?? '') ? new Color(c) : null);

/** CCW ring pulled in by d meters. */
function inset(ring, d) {
  const closed = offsetLine([ring[ring.length - 1], ...ring, ring[0]], d);
  return closed.slice(1, -1);
}

const inFootprint = (p, b) =>
  p[0] >= b.x0 && p[0] <= b.x1 && p[1] >= b.y0 && p[1] <= b.y1 && pointInRing(p, b.outer) && !b.holes.some((h) => pointInRing(p, h));

/** A point inside the footprint (the vertex average can fall outside L and U shapes). */
function innerPoint(b) {
  let [e, n] = [0, 0];
  for (const p of b.outer) [e, n] = [e + p[0] / b.outer.length, n + p[1] / b.outer.length];
  if (inFootprint([e, n], b)) return [e, n];
  for (let i = 1; i < 12; i++) {
    for (let j = 1; j < 12; j++) {
      const p = [b.x0 + ((b.x1 - b.x0) * i) / 12, b.y0 + ((b.y1 - b.y0) * j) / 12];
      if (inFootprint(p, b)) return p;
    }
  }
  return [e, n];
}

/** Polyline lengthened by d meters at both ends. */
function extend(pts, d) {
  const out = pts.map((p) => [...p]);
  for (const [i, j] of [[0, 1], [pts.length - 1, pts.length - 2]]) {
    const len = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]) || 1;
    out[i] = [pts[i][0] + ((pts[i][0] - pts[j][0]) / len) * d, pts[i][1] + ((pts[i][1] - pts[j][1]) / len) * d];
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
  const [lo, hi] = area < 45 ? [2.6, 3.2] : area < 150 ? [5, 8] : area < 400 ? [7, 11] : area < 1500 ? [9, 16] : [10, 20];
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
function clipRing(ring, E, axes = [true, true]) {
  let pts = ring;
  const edges = [
    [(p) => p.x >= 0, (a, b) => lerp(a, b, (0 - a.x) / (b.x - a.x))],
    [(p) => p.x <= E, (a, b) => lerp(a, b, (E - a.x) / (b.x - a.x))],
    [(p) => p.y >= 0, (a, b) => lerp(a, b, (0 - a.y) / (b.y - a.y))],
    [(p) => p.y <= E, (a, b) => lerp(a, b, (E - a.y) / (b.y - a.y))],
  ];
  for (const [i, [inside, cut]] of edges.entries()) {
    if (!axes[i >> 1]) continue;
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
  pool: '#6fd0e6',
  sand: '#e8ddb5',
  rock: '#cfcac0',
  ice: '#f0f5f8',
  farmland: '#dcdcb0',
  wetland: '#bcd0b4',
  pitch: '#a5cf95',
  apron: '#d6d6d6',
  taxiway: '#bdbdbd',
  runway: '#9a9a9a',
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
  for (const kind of ['farmland', 'wetland', 'sand', 'rock', 'ice', 'park', 'wood', 'pitch', 'water', 'pool', 'apron', 'taxiway', 'runway', 'plaza']) {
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
  const strokeLines = (list, color, extra) => {
    for (const r of list) {
      g.beginPath();
      g.moveTo(X(r.pts[0]), Y(r.pts[0]));
      for (let i = 1; i < r.pts.length; i++) g.lineTo(X(r.pts[i]), Y(r.pts[i]));
      g.lineWidth = Math.max(1, (r.width + extra) * S);
      g.strokeStyle = color;
      g.stroke();
    }
  };
  strokeLines(map.water, MAP_STYLE.water, 0);
  g.beginPath();
  map.buildings.forEach(ring);
  g.fillStyle = MAP_STYLE.building;
  g.fill();
  // Roads on top: buildings overhang passages and the edges of narrow streets.
  strokeLines(map.roads.filter((r) => r.foot), MAP_STYLE.foot, 0);
  const streets = map.roads.filter((r) => !r.foot);
  strokeLines(streets, MAP_STYLE.roadEdge, 3);
  strokeLines(streets, MAP_STYLE.road, 0);

  return { bitmap: cv.transferToImageBitmap() };
}
