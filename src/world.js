import * as THREE from 'three';
import { makeProjection, closestOnSegment } from './geo.js';
import { SegmentGrid } from './grid.js';
import { SolidGrid } from './solids.js';
import { TUNNEL_H } from './roadLines.js';
import { TILE_ZOOM, lonLatToTile } from './tilemath.js';
import { buildSignMeshes, buildShopSigns } from './signs.js';
import { buildProps } from './props.js';
import { makeHeightSampler } from './terrain.js';
import { makeFacadeMaterials } from './facades.js';
import { cachedFetch } from './cache.js';

// Streams OpenFreeMap vector tiles (OpenMapTiles schema, z14 ≈ 1.5–2.4 km per tile) around the car.
const TILEJSON = 'https://tiles.openfreemap.org/planet';
const LOAD_DIST = 600; // load tiles within this many meters of the car
const UNLOAD_DIST = 1500; // drop tiles farther than this
const WORKERS = Math.min(4, Math.max(2, (navigator.hardwareConcurrency ?? 4) >> 1));
const START_DIST = 150; // tiles within this many meters of the origin are needed before driving off

const LANE_BLEND = 1.2; // meters inside a road's edge over which it takes over from a lower one
const REACH_BLEND = 0.6; // the same below the height out of reach for the car
const BEND_BLEND = 1.5; // meters by which another stretch of a line may be farther away and still count, on the inside of a bend
const EDGE_BLEND = 1.5; // meters past a road's edge over which its surface eases into the terrain
const ORDER = { ground: -4, terrain: -3, areas: -2, waters: -1 }; // of drawing; everything else after them
const JOINT = 1; // meters by which two lines may differ in height near their common end
const STEP_UP = 1.2; // meters above the car up to which a surface still carries it
const BODY = [0.3, 1.1]; // meters above its wheels between which the car can be inside something
const PASSAGE_H = 4.2; // headroom of streets through buildings (as in tileWorker.js)
const PASSAGE_CLEAR = 1.7; // half the width kept free along a street that only cuts a building's corner
const HIGH_DECK = 4; // meters above the ground from which a bridge is clear of everything standing there
const TRENCH = 1; // meters below the terrain from which a road lies in a trench

/** Height of overlapping roads (see streetAt): the highest one, fading into the next below it towards its edges and past its end. */
function surfaceOf(lanes, currentY) {
  if (lanes.length === 1) return lanes[0].y;
  lanes.sort((a, b) => b.y - a.y);
  // Where one ends well above the others the car stays on it.
  const going = lanes.find((v) => v.past === 1);
  let left = 1;
  let [sum, weight] = [0, 0];
  for (const { y, inside, past } of lanes) {
    if (weight && y < Math.min(lanes[0].y, currentY) - STEP_UP) break; // passes below
    const w = left * inside * (going && y > going.y + JOINT ? 1 : past);
    sum += w * y;
    weight += w;
    left = Math.max(1e-6, left - w);
  }
  return sum / weight;
}

export class World {
  labels = [];
  onChange = () => {};

  constructor(scene, origin) {
    this.scene = scene;
    this.origin = origin;
    this.proj = makeProjection(origin.lat, origin.lon);
    this.chunks = new Map(); // "x/y" -> chunk ({ loading: true } while in flight)
    this.materials = makeMaterials();

    this.jobs = new Map();
    this.jobId = 0;
    this.workers = Array.from({ length: WORKERS }, () => {
      const w = new Worker(new URL('./tileWorker.js', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }) => {
        const job = this.jobs.get(data.id);
        this.jobs.delete(data.id);
        if (data.error) job.reject(new Error(data.error));
        else job.resolve(data.result);
      };
      return w;
    });

    // Endless ground plane that follows the car.
    this.ground = new THREE.Mesh(
      new THREE.PlaneGeometry(6000, 6000).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: '#9a9a8a', roughness: 1 }),
    );
    this.ground.receiveShadow = true;
    this.ground.renderOrder = ORDER.ground;
    scene.add(this.ground);
  }

  /** Loads the tiles around the origin. Resolves once the player can spawn. */
  async init(onStatus) {
    const res = await cachedFetch(TILEJSON, { networkFirst: true }); // tile URLs are versioned; refresh when online
    if (!res.ok) throw new Error(`Tile service error ${res.status}`);
    this.tileUrl = (await res.json()).tiles[0];

    // The rest of the surroundings follows while the player is already driving.
    const keys = this.tilesNear(0, 0, START_DIST);
    let done = 0;
    onStatus(`Loading map tiles… 0/${keys.length}`);
    await Promise.all(keys.map((k) => this.load(k).then(() => onStatus(`Loading map tiles… ${++done}/${keys.length}`))));

    let best = null;
    for (const c of this.chunks.values()) if (c.spawn && (!best || c.spawn.d < best.d)) best = c.spawn;
    this.spawn = best ? { x: best.x, z: best.z, heading: best.heading } : { x: 0, z: 0 };
    this.update(this.spawn.x, this.spawn.z);
  }

  /** Call periodically with the car position: streams tiles in and out. */
  update(x, z) {
    // Fallback ground below every loaded tile's terrain (in hills a valley can drop far below the
    // car), only visible where tiles haven't loaded yet.
    this.lastHeight = this.heightAt(x, z);
    let floor = this.lastHeight;
    for (const c of this.chunks.values()) if (c.minHeight !== undefined) floor = Math.min(floor, c.minHeight);
    this.ground.position.set(x, floor - 40, z);
    for (const k of this.tilesNear(x, z, LOAD_DIST)) {
      if (!this.chunks.has(k)) this.load(k).catch((err) => console.warn(`Tile ${k} failed:`, err));
    }
    for (const [k, c] of this.chunks) {
      if (c.bounds && rectDistance(c.bounds, x, -z) > UNLOAD_DIST) this.unload(k);
    }
  }

  /** Tile keys whose area intersects the square (x, z) ± dist. */
  tilesNear(x, z, dist) {
    const { unproject } = this.proj;
    const sw = unproject(x - dist, -z - dist);
    const ne = unproject(x + dist, -z + dist);
    const [x0, y1] = lonLatToTile(sw.lon, sw.lat);
    const [x1, y0] = lonLatToTile(ne.lon, ne.lat);
    const keys = [];
    for (let tx = Math.floor(x0); tx <= Math.floor(x1); tx++) {
      for (let ty = Math.floor(y0); ty <= Math.floor(y1); ty++) keys.push(`${tx}/${ty}`);
    }
    return keys;
  }

  async load(key) {
    const marker = { loading: true };
    this.chunks.set(key, marker);
    const [tx, ty] = key.split('/').map(Number);
    const url = this.tileUrl.replace('{z}', TILE_ZOOM).replace('{x}', tx).replace('{y}', ty);

    let buffer = null;
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await cachedFetch(url);
        if (r.status === 204 || r.status === 404) break; // empty tile (open sea, etc.)
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        buffer = await r.arrayBuffer();
        break;
      } catch (err) {
        if (attempt >= 2) {
          if (this.chunks.get(key) === marker) this.chunks.delete(key); // allow a later retry
          throw err;
        }
        await new Promise((ok) => setTimeout(ok, 1000 * (attempt + 1)));
      }
    }

    if (!buffer?.byteLength) buffer = null;
    // The worker also fetches the terrain heightmap, so empty tiles (sea) still get ground.
    const result = await this.run({ z: TILE_ZOOM, x: tx, y: ty, buffer, origin: this.origin, tileUrl: this.tileUrl }, buffer ? [buffer] : []);
    if (this.chunks.get(key) !== marker) {
      result.minimap?.bitmap.close(); // unloaded while we were working
      return;
    }
    this.chunks.set(key, this.buildChunk(result));
    this.changed();
  }

  run(msg, transfer) {
    const id = ++this.jobId;
    const worker = this.workers[id % this.workers.length];
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      worker.postMessage({ id, ...msg }, transfer);
    });
  }

  buildChunk(r) {
    const group = new THREE.Group();
    const heightAt = makeHeightSampler(r.heightmap, r.bounds);
    if (r.terrain) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(r.terrain.pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(r.terrain.normal, 3));
      geo.setIndex(new THREE.BufferAttribute(r.terrain.index, 1));
      geo.computeBoundingSphere();
      const mesh = new THREE.Mesh(geo, this.materials.terrain);
      mesh.receiveShadow = true;
      mesh.renderOrder = ORDER.terrain;
      group.add(mesh);
    }
    const layers = [
      ['areas', false], ['waters', false], ['roads', false], ['markings', false], ['roofs', true],
      ['walls', true], ['shopWalls', true], ['glassWalls', true], ['industrialWalls', true],
    ];
    for (const [name, cast] of layers) {
      const m = r.meshes[name];
      if (!m.pos.length) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(m.pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(m.normal, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(m.uv, 2));
      geo.setAttribute('color', new THREE.BufferAttribute(m.col, 3));
      geo.computeBoundingSphere();
      const mesh = new THREE.Mesh(geo, this.materials[name]);
      mesh.receiveShadow = true;
      mesh.castShadow = cast;
      mesh.renderOrder = ORDER[name] ?? 0;
      group.add(mesh);
    }
    const signs = buildSignMeshes(r.signs, heightAt);
    group.add(signs.group);
    const shopSigns = buildShopSigns(r.shopSigns);
    group.add(shopSigns.group);
    const props = buildProps(r.props);
    group.add(props.group);
    this.scene.add(group);

    // Bridge decks: the car drives on them instead of the terrain below.
    const bridgeGrid = new SegmentGrid(16);
    const b = r.bridges;
    for (let i = 0; i < b.length; i += 8) {
      bridgeGrid.add(b[i], b[i + 1], b[i + 3], b[i + 4], { ya: b[i + 2], yb: b[i + 5], halfW: b[i + 6], id: b[i + 7] });
    }

    // Roads on the ground: smoothed and level across, so the car follows them, not the raw terrain.
    const surfaceGrid = new SegmentGrid(16);
    const sf = r.surfaces;
    for (let i = 0; i < sf.length; i += 8) {
      surfaceGrid.add(sf[i], sf[i + 1], sf[i + 3], sf[i + 4], { ya: sf[i + 2], yb: sf[i + 5], halfW: sf[i + 6], id: sf[i + 7] });
    }

    const buildingGrid = new SegmentGrid(16);
    const c = r.collision;
    for (let i = 0; i < c.length; i += 6) buildingGrid.add(c[i], c[i + 1], c[i + 2], c[i + 3], { bottom: c[i + 4], top: c[i + 5] });
    const roadGrid = new SegmentGrid(16);
    const { segs, idx, list } = r.names;
    for (let i = 0, j = 0; i < segs.length; i += 4, j++) {
      roadGrid.add(segs[i], segs[i + 1], segs[i + 2], segs[i + 3], list[idx[j]]);
    }

    return {
      group,
      signs,
      shopSigns,
      props,
      bridgeGrid,
      surfaceGrid,
      heightAt,
      minHeight: r.heightmap ? r.heightmap.reduce((m, h) => Math.min(m, h), Infinity) : undefined,
      buildingGrid,
      solids: new SolidGrid(r.solids),
      roadGrid,
      bounds: r.bounds,
      labels: r.labels,
      spawn: r.spawn,
      minimap: r.minimap ? { bitmap: r.minimap.bitmap, bounds: r.bounds } : null,
      buildings: r.stats.buildings,
      stats: r.stats,
    };
  }

  unload(key) {
    const c = this.chunks.get(key);
    this.chunks.delete(key);
    if (!c?.group) return;
    this.scene.remove(c.group);
    for (const m of c.group.children) m.geometry?.dispose();
    c.signs.dispose();
    c.shopSigns.dispose();
    c.props.dispose();
    c.minimap?.bitmap.close();
    this.changed();
  }

  changed() {
    this.labels = [];
    for (const c of this.chunks.values()) if (c.labels) this.labels.push(...c.labels);
    this.labels.sort((a, b) => b.len - a.len); // long streets first: they win minimap label space
    this.onChange();
  }

  /** Terrain height (m) at world x/z, from whichever loaded tile contains the point. */
  heightAt(x, z) {
    const e = x;
    const n = -z;
    for (const c of this.chunks.values()) {
      const b = c.bounds;
      if (c.heightAt && e >= b.minE && e <= b.maxE && n >= b.minN && n <= b.maxN) return c.heightAt(e, n);
    }
    return this.lastHeight ?? 0;
  }

  /**
   * Surface the car drives on: a road's smoothed surface (else the terrain), or a bridge deck when
   * the car is on (or just below) it. currentY lets the car pass under bridges instead of popping
   * up onto them. Continuous: past its edge a road eases into the terrain over EDGE_BLEND meters,
   * and among overlapping roads the highest counts, but it takes over gradually from its edge, so the car
   * never meets a step between surfaces.
   * Roofs carry a car that comes from above; without currentY they don't count.
   */
  groundAt(x, z, currentY = Infinity) {
    const street = this.streetAt(x, z, currentY);
    if (currentY === Infinity) return street;
    let roof = street;
    this.#solidsAt(x, z, (s) => {
      if (!s.landable || s.top <= roof || s.top > currentY + STEP_UP) return;
      // Not while the car is on the street below it, nor while it's on one that leads down into it: on a slope a roof can be level with the street uphill.
      const floor = this.#passageAt(x, z, currentY, s);
      if (floor !== null && (s.top > currentY + BODY[0] || floor > currentY - BODY[0])) return;
      roof = s.top;
    });
    return roof;
  }

  /** groundAt without the roofs. */
  streetAt(x, z, currentY = Infinity) {
    const terrain = this.heightAt(x, z);
    const lanes = []; // every road here: { y, inside: how far from its edges and from being out of reach (0..1), past: the same from the end it has passed }
    let roof = -Infinity; // on the ground above a tunnel: the height of its ceiling
    let edge = -Infinity; // on the shoulder of a road: only counts off every road
    const inside = (d, halfW, y) => Math.max(1e-4, Math.min(1, (halfW - d) / LANE_BLEND, (currentY + STEP_UP - y) / REACH_BLEND));
    const past = (beyond) => (beyond ? Math.max(1e-4, 1 - beyond / LANE_BLEND) : 1);
    this.#decksAt('surfaceGrid', x, z, (deck, d, halfW, id, beyond) => {
      if (d > halfW + EDGE_BLEND) return;
      if (id < 0 && currentY > terrain - 2) {
        roof = Math.max(roof, deck + TUNNEL_H);
        return;
      }
      const t = Math.max(0, d - halfW) / EDGE_BLEND;
      const y = deck + (terrain - deck) * t;
      if (y > currentY + STEP_UP) return;
      if (t > 0) edge = Math.max(edge, y);
      else lanes.push({ y, inside: inside(d, halfW, y), past: past(beyond) });
    });
    this.#decksAt('bridgeGrid', x, z, (deck, d, halfW, id, beyond) => {
      if (d > halfW || deck > currentY + STEP_UP) return; // may lie in a cutting
      lanes.push({ y: deck, inside: inside(d, halfW, deck), past: past(beyond) });
    });
    const road = lanes.length ? surfaceOf(lanes, currentY) : edge;
    if (road < Math.min(roof, terrain - TRENCH, currentY - TRENCH)) return terrain; // not down the ramp in front of its mouth
    return road > -Infinity ? road : terrain;
  }

  /** Height of the tunnel ceiling above something at height y, Infinity in the open. */
  roofAt(x, z, y) {
    let roof = Infinity;
    this.#decksAt('surfaceGrid', x, z, (floor, d, halfW, id) => {
      if (id < 0 && d <= halfW + 0.3 && Math.abs(y - floor - TUNNEL_H / 2) < TUNNEL_H) roof = Math.min(roof, floor + TUNNEL_H);
    });
    return roof;
  }

  /**
   * Every deck line (bridge or road) near x/z: fn(height there, distance, halfWidth, id,
   * meters past the end of its nearest segment, the nearest point [x, z] on it). Each line
   * reports only its nearest segment: a neighbouring segment's clamped end must not count, or the
   * next vertex's height would apply up to halfW before it (a step at every vertex on a slope).
   */
  #decksAt(grid, x, z, fn) {
    for (const c of this.chunks.values()) {
      const near = new Map(); // line id -> its segments: [distance, height, halfW, meters past its end, nearest point, segment]
      c[grid]?.query(x, z, 12, (seg) => {
        const { ya, yb, halfW, id } = seg.data;
        const all = near.get(id);
        if (all?.some((v) => v[5] === seg)) return; // found in several cells
        const dx = seg.bx - seg.ax;
        const dz = seg.bz - seg.az;
        const len2 = dx * dx + dz * dz;
        const along = len2 > 0 ? ((x - seg.ax) * dx + (z - seg.az) * dz) / len2 : 0;
        const t = Math.max(0, Math.min(1, along));
        const foot = [seg.ax + dx * t, seg.az + dz * t];
        const stretch = [Math.hypot(x - foot[0], z - foot[1]), ya + (yb - ya) * t, halfW, Math.abs(along - t) * Math.sqrt(len2), foot, seg];
        if (all) all.push(stretch);
        else near.set(id, [stretch]);
      });
      for (const [id, all] of near) {
        let best = all[0];
        for (const v of all) if (v[0] < best[0]) best = v;
        const [d, y, halfW, beyond, foot] = best;
        // On the inside of a bend two stretches are equally near: from one to the other the height changes gradually.
        let [sum, weight] = [y, 1];
        for (const v of all) {
          const w = v === best ? 0 : Math.min(1 - (v[0] - d) / BEND_BLEND, 1 - v[3]);
          if (w > 0 && Math.abs(v[1] - y) < STEP_UP) [sum, weight] = [sum + w * v[1], weight + w];
        }
        fn(sum / weight, d, halfW, id, beyond, foot);
      }
    }
  }

  /** Is something at height y on a high bridge, clear of whatever stands on the ground there? */
  onHighDeck(x, z, y) {
    if (y < this.heightAt(x, z) + HIGH_DECK) return false;
    let on = false;
    this.#decksAt('bridgeGrid', x, z, (deck, d, halfW) => (on ||= d <= halfW && y > deck - 1 && y < deck + PASSAGE_H));
    return on;
  }

  /** Every building (or box around a prop) whose footprint contains x/z, see SolidGrid.at. */
  #solidsAt(x, z, fn) {
    for (const c of this.chunks.values()) c.solids?.at(x, z, fn);
  }

  /**
   * Height of the street or bridge that leads through a building at x/z, with something at height y on
   * it (or in the air above it, up to the ceiling); null if there is none.
   */
  #passageAt(x, z, y, solid) {
    let floor = null;
    const check = (high) => (deck, d, halfW, id, beyond, foot) => {
      if (y < deck - 1 || y > deck + PASSAGE_H || deck <= (floor ?? -Infinity)) return;
      // Its full width where it runs through the building, else what is kept clear of walls.
      const through = high ? deck > this.heightAt(x, z) + HIGH_DECK : solid.landable && solid.grid.contains(solid.o, foot[0], foot[1]);
      if (d <= (through ? halfW + (high ? 0 : 0.4) : Math.min(halfW, PASSAGE_CLEAR))) floor = deck;
    };
    this.#decksAt('surfaceGrid', x, z, check(false));
    this.#decksAt('bridgeGrid', x, z, check(true));
    return floor;
  }

  /** Is a car with its wheels at height y inside a building (or another solid, unless buildingsOnly) there? */
  insideSolid(x, z, y, buildingsOnly = false) {
    let inside = false;
    this.#solidsAt(x, z, (s) => {
      if (inside || (buildingsOnly && !s.landable) || y + BODY[1] < s.bottom || y > s.top - BODY[0]) return;
      if (this.#passageAt(x, z, y, s) === null) inside = true;
    });
    return inside;
  }

  /** How far (0..1) one can see from a towards b ({ x, y, z }) before a building is in the way. */
  viewTo(a, b) {
    const [dx, dy, dz] = [b.x - a.x, b.y - a.y, b.z - a.z];
    const steps = Math.ceil(Math.hypot(dx, dy, dz) / 0.4);
    for (let i = 1; i <= steps; i++) {
      const [x, y, z] = [a.x + (dx * i) / steps, a.y + (dy * i) / steps, a.z + (dz * i) / steps];
      let hit = false;
      this.#solidsAt(x, z, (s) => {
        if (hit || !s.landable || y < s.bottom || y > s.top) return;
        const floor = this.#passageAt(x, z, a.y, s);
        hit = floor === null || y > floor + PASSAGE_H;
      });
      if (hit) return (i - 1) / steps;
    }
    return 1;
  }

  /** Lowest ceiling above something at height y: a building's underside, a passage or a tunnel. */
  ceilingAt(x, z, y) {
    let ceiling = this.roofAt(x, z, y);
    if (ceiling < y + 1) ceiling = Infinity; // on the ground above the tunnel
    this.#solidsAt(x, z, (s) => {
      if (!s.landable || s.top < y + 1) return;
      let bottom = s.bottom;
      if (bottom < y + 1) {
        const floor = this.#passageAt(x, z, y, s);
        if (floor === null || floor + PASSAGE_H > s.top - BODY[0]) return;
        bottom = floor + PASSAGE_H;
      }
      ceiling = Math.min(ceiling, bottom);
    });
    return ceiling;
  }

  /** Collision query across loaded tiles (same interface as SegmentGrid). */
  query(x, z, r, fn) {
    for (const c of this.chunks.values()) c.buildingGrid?.query(x, z, r, fn);
  }

  /** Nearest spot on a street clear of buildings and other obstacles: { x, z, y, heading along it }, or null. */
  nearestRoad(x, z) {
    for (const reach of [40, 150, 500]) {
      let best = null;
      const near = (seg) => {
        const { ya, yb, halfW, id } = seg.data;
        const len = Math.hypot(seg.bx - seg.ax, seg.bz - seg.az);
        if (id < 0 || halfW < 1.5 || len < 1e-6) return;
        const [cx, cz] = closestOnSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz);
        const d = Math.hypot(x - cx, z - cz);
        if (d >= (best?.d ?? reach)) return;
        const y = ya + ((yb - ya) * Math.hypot(cx - seg.ax, cz - seg.az)) / len;
        let clear = !this.insideSolid(cx, cz, y);
        this.query(cx, cz, 2.5, (w) => {
          if (y < w.data.top - 0.2 && y + 1.2 > w.data.bottom && distanceTo(w, cx, cz) < 1.3) clear = false;
        });
        if (clear) best = { x: cx, z: cz, y, d, heading: Math.atan2(seg.bx - seg.ax, seg.bz - seg.az) };
      };
      for (const c of this.chunks.values()) c.surfaceGrid?.query(x, z, reach, near);
      if (best) return best;
    }
    return null;
  }

  nearestStreet(x, z, maxDist = 30) {
    let best = null;
    let bestD = maxDist;
    for (const c of this.chunks.values()) {
      c.roadGrid?.query(x, z, maxDist, (seg) => {
        const [cx, cz] = closestOnSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz);
        const d = Math.hypot(x - cx, z - cz);
        if (d < bestD) {
          bestD = d;
          best = seg.data;
        }
      });
    }
    return best;
  }

  minimapTiles() {
    return [...this.chunks.values()].filter((c) => c.minimap).map((c) => c.minimap);
  }

  get buildingCount() {
    let n = 0;
    for (const c of this.chunks.values()) n += c.buildings ?? 0;
    return n;
  }
}

function distanceTo(seg, x, z) {
  const [cx, cz] = closestOnSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz);
  return Math.hypot(x - cx, z - cz);
}

function rectDistance({ minE, maxE, minN, maxN }, e, n) {
  const dx = Math.max(minE - e, 0, e - maxE);
  const dy = Math.max(minN - n, 0, n - maxN);
  return Math.hypot(dx, dy);
}

function makeMaterials() {
  const flat = (factor) =>
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.95,
      polygonOffset: true,
      polygonOffsetFactor: factor,
      polygonOffsetUnits: factor,
    });
  return {
    terrain: new THREE.MeshStandardMaterial({ color: '#9a9a8a', roughness: 1, side: THREE.DoubleSide }),
    // Overlapping areas are painted in order, straight onto the terrain (drawn before them).
    areas: Object.assign(flat(-4), { depthWrite: false }),
    waters: flat(-1),
    roads: flat(-2),
    markings: flat(-3),
    ...makeFacadeMaterials(),
    roofs: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide }),
  };
}
