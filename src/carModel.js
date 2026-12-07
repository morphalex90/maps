import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import GOLF from './golf.json';
import R34 from './r34.json';

// Low-poly car bodies: a side profile extruded across the width (with wheel arches), a glass
// greenhouse, and boxes for lights, intakes, wings and trim. Car frame: x right, y up, z forward;
// z = 0 is the centre of mass (front axle at +frontAxle, rear axle at -rearAxle).
// Each builder returns { group, brakeLightMat, pipes } (pipes = tailpipe exits, car frame).

// 1994–99 Mitsubishi 3000GT VR-4: long low wedge, big rear hatch, fixed projector headlights,
// full-width tail lights, rear wing, side ducts, hood vents.

const WIDTH = 1.84;
const PAINT = '#b3121b'; // deep red

/**
 * Returns { group, brakeLightMat, pipes } where pipes are tailpipe exit positions (car frame).
 * frontAxle / rearAxle: distances from the centre of mass (m); wheelR: wheel radius.
 */
export function build3000GT({ frontAxle, rearAxle, wheelR }) {
  const group = new THREE.Group();
  const paint = new THREE.MeshPhysicalMaterial({ color: PAINT, roughness: 0.32, metalness: 0.35, clearcoat: 1, clearcoatRoughness: 0.08 });
  const glass = new THREE.MeshPhysicalMaterial({ color: '#141b24', roughness: 0.05, metalness: 0.2, clearcoat: 1 });
  const black = new THREE.MeshStandardMaterial({ color: '#141414', roughness: 0.6 });
  const trim = new THREE.MeshStandardMaterial({ color: '#2a2b2e', roughness: 0.5, metalness: 0.3 });
  const lampMat = new THREE.MeshStandardMaterial({ color: '#f4f6ff', emissive: '#8a8f99', roughness: 0.1, metalness: 0.4 });
  const amber = new THREE.MeshStandardMaterial({ color: '#ff9e2c', emissive: '#4a2a00' });
  const brakeLightMat = new THREE.MeshStandardMaterial({ color: '#c0161a', emissive: '#000000', roughness: 0.15 });
  const chrome = new THREE.MeshStandardMaterial({ color: '#c3c6cc', roughness: 0.2, metalness: 0.95 });

  const F = frontAxle;
  const Rr = rearAxle;
  const front = F + 1.0; // front bumper (1.0 m overhang)
  const rear = -(Rr + 1.1); // rear bumper (1.1 m overhang)
  const archR = wheelR + 0.08;
  const archY = wheelR;

  // --- Lower body: side profile (z, y) extruded across the width, with wheel arches.
  const arch = (c, from, to) => {
    const pts = [];
    for (let i = 0; i <= 10; i++) {
      const t = from + ((to - from) * i) / 10;
      pts.push([c + Math.cos(t) * archR, archY + Math.sin(t) * archR]);
    }
    return pts;
  };
  const sill = 0.17;
  const profile = [
    [front - 0.12, sill],
    [front, 0.26], // chin
    [front + 0.03, 0.42], // nose
    [front - 0.1, 0.6], // hood leading edge
    [F + 0.25, 0.7],
    [F - 0.37, 0.79], // cowl
    [-0.3, 0.83],
    [-Rr, 0.88],
    [rear + 0.25, 0.92], // deck lip
    [rear, 0.86],
    [rear - 0.02, 0.56], // tail
    [rear + 0.08, 0.25],
    [rear + 0.2, sill],
    [-Rr - archR, sill],
    ...arch(-Rr, Math.PI, 0).map(([z, y]) => [z, Math.max(y, sill)]),
    [-Rr + archR, sill],
    [F - archR, sill],
    ...arch(F, Math.PI, 0).map(([z, y]) => [z, Math.max(y, sill)]),
    [F + archR, sill],
  ];
  group.add(extrude(profile, WIDTH, 0.06, paint));

  // --- Greenhouse: narrower (tumblehome), all glass, with a painted roof panel.
  const cabin = [
    [F - 0.37, 0.785], // windshield base
    [-0.12, 1.2], // windshield top
    [-0.85, 1.215], // roof rear
    [rear + 0.32, 0.93], // long rear hatch glass
    [rear + 0.32, 0.86],
    [F - 0.37, 0.76],
  ];
  group.add(extrude(cabin, 1.4, 0.05, glass));
  const roof = [
    [-0.18, 1.2],
    [-0.12, 1.232],
    [-0.83, 1.245],
    [-0.9, 1.215],
  ];
  group.add(extrude(roof, 1.32, 0.03, paint));
  // A-pillars and the hatch frame in body colour.
  // Along the windshield edge: from its base (F - 0.37, 0.785) up to the roof (-0.12, 1.2).
  const pz0 = F - 0.37;
  const pLen = Math.hypot(pz0 + 0.12, 1.2 - 0.785);
  for (const s of [-1, 1]) {
    const pillar = box(0.07, 0.05, pLen, paint, s * 0.7, (0.785 + 1.2) / 2 + 0.03, (pz0 - 0.12) / 2);
    pillar.rotation.x = Math.atan2(1.2 - 0.785, pz0 + 0.12); // front end down
    group.add(pillar);
  }

  // --- Front: fixed projector headlights under clear covers, intake, fog and indicator lamps.
  for (const s of [-1, 1]) {
    const head = box(0.46, 0.05, 0.26, lampMat, s * 0.56, 0.665, front - 0.22);
    head.rotation.x = 0.28; // follows the sloping nose
    head.rotation.y = s * -0.12;
    group.add(head);
    group.add(box(0.2, 0.08, 0.04, lampMat, s * 0.62, 0.32, front + 0.065));
    group.add(box(0.14, 0.05, 0.05, amber, s * 0.8, 0.45, front + 0.04));
  }
  group.add(box(1.0, 0.12, 0.05, black, 0, 0.32, front + 0.065)); // lower intake
  group.add(box(0.7, 0.04, 0.05, black, 0, 0.47, front + 0.08)); // grille slot
  for (const s of [-1, 1]) group.add(box(0.28, 0.02, 0.42, black, s * 0.32, 0.765, F + 0.05)); // twin hood vents

  // --- Rear: full-width tail light bar, black centre panel, plate, wing, twin exhaust.
  group.add(box(1.74, 0.13, 0.04, brakeLightMat, 0, 0.74, rear - 0.065));
  group.add(box(0.62, 0.134, 0.045, black, 0, 0.74, rear - 0.07));
  group.add(box(0.52, 0.12, 0.02, new THREE.MeshStandardMaterial({ color: '#e9e9e2' }), 0, 0.47, rear - 0.07));
  group.add(box(1.7, 0.1, 0.05, trim, 0, 0.28, rear - 0.02)); // rear valance
  const wing = box(1.64, 0.035, 0.3, paint, 0, 1.05, rear + 0.2);
  wing.rotation.x = -0.08;
  group.add(wing);
  for (const s of [-1, 1]) group.add(box(0.05, 0.13, 0.2, paint, s * 0.64, 0.98, rear + 0.2));
  const pipes = [];
  for (const s of [-1, 1]) {
    const p = new THREE.Vector3(s * 0.62, 0.25, rear - 0.1);
    const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.3, 14, 1, true).rotateX(Math.PI / 2), chrome);
    tip.position.set(p.x, p.y, p.z + 0.13);
    const hole = new THREE.Mesh(new THREE.CircleGeometry(0.05, 14).rotateY(Math.PI), black);
    hole.position.set(p.x, p.y, p.z + 0.03);
    group.add(tip, hole);
    pipes.push(p);
  }

  // --- Sides: ducts ahead of the rear wheels, black skirts, mirrors, door handles.
  for (const s of [-1, 1]) {
    const x = s * (WIDTH / 2 + 0.012);
    group.add(box(0.02, 0.13, 0.4, black, x, 0.55, -Rr + archR + 0.35)); // side duct
    group.add(box(0.02, 0.08, F + Rr - 2 * archR - 0.1, trim, x, 0.21, (F - Rr) / 2)); // skirt
    group.add(box(0.02, 0.025, 0.16, trim, x, 0.74, -0.55)); // door handle
    const mirror = box(0.16, 0.1, 0.2, paint, s * 0.98, 0.9, F - 0.55);
    group.add(mirror, box(0.1, 0.03, 0.06, paint, s * 0.9, 0.86, F - 0.52));
  }

  // --- Dark wheel wells (seen through the arches).
  for (const z of [F, -Rr]) group.add(box(WIDTH - 0.08, 0.48, archR * 2 - 0.06, black, 0, archY + 0.12, z));

  group.traverse((o) => {
    if (o.isMesh) o.castShadow = true;
  });
  return { group, brakeLightMat, pipes, length: front - rear };
}

/** Side profile [(z, y)...] extruded symmetrically across the car (x), with rounded edges. */
function extrude(points, width, bevel, material) {
  const shape = new THREE.Shape(points.map(([z, y]) => new THREE.Vector2(z, y)));
  const depth = Math.max(0.01, width - 2 * bevel);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel * 0.8,
    bevelSegments: 3,
    curveSegments: 4,
  });
  // Shape x -> car z, extrusion -> car x (centred).
  geo.rotateY(-Math.PI / 2);
  geo.translate(depth / 2, 0, 0);
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, material);
}

function box(w, h, d, material, x, y, z) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  m.position.set(x, y, z);
  return m;
}

// --- Shared helpers ---------------------------------------------------------------------------

function materials(paintColor) {
  return {
    paint: new THREE.MeshPhysicalMaterial({ color: paintColor, roughness: 0.32, metalness: 0.35, clearcoat: 1, clearcoatRoughness: 0.08 }),
    glass: new THREE.MeshPhysicalMaterial({ color: '#141b24', roughness: 0.05, metalness: 0.2, clearcoat: 1 }),
    black: new THREE.MeshStandardMaterial({ color: '#141414', roughness: 0.6 }),
    trim: new THREE.MeshStandardMaterial({ color: '#2a2b2e', roughness: 0.5, metalness: 0.3 }),
    lamp: new THREE.MeshStandardMaterial({ color: '#f4f6ff', emissive: '#8a8f99', roughness: 0.1, metalness: 0.4 }),
    amber: new THREE.MeshStandardMaterial({ color: '#ff9e2c', emissive: '#4a2a00' }),
    brake: new THREE.MeshStandardMaterial({ color: '#c0161a', emissive: '#000000', roughness: 0.15 }),
    chrome: new THREE.MeshStandardMaterial({ color: '#c3c6cc', roughness: 0.2, metalness: 0.95 }),
    white: new THREE.MeshStandardMaterial({ color: '#e9e9e2' }),
  };
}

/** Points over a wheel arch (z, y), clipped to the sill. */
function archPoints(c, archR, archY, sill) {
  const pts = [];
  for (let i = 0; i <= 10; i++) {
    const t = Math.PI - (Math.PI * i) / 10;
    pts.push([c + Math.cos(t) * archR, Math.max(sill, archY + Math.sin(t) * archR)]);
  }
  return pts;
}

/** Profile bottom from the rear bumper to the front bumper, cut out over both axles. */
function underside(rearZ, frontZ, F, Rr, archR, archY, sill) {
  return [
    [rearZ, sill],
    ...archPoints(-Rr, archR, archY, sill),
    ...archPoints(F, archR, archY, sill),
    [frontZ, sill],
  ];
}

/** Side profile extruded as a thin slab centred at x (for pillars and panels on one side). */
function slab(points, thickness, x, material) {
  const m = extrude(points, thickness, Math.min(0.01, thickness / 4), material);
  m.position.x = x;
  return m;
}

function tailpipe(group, M, x, y, z, r = 0.05) {
  const tip = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 0.3, 14, 1, true).rotateX(Math.PI / 2), M.chrome);
  tip.position.set(x, y, z + 0.13);
  const hole = new THREE.Mesh(new THREE.CircleGeometry(r * 0.9, 14).rotateY(Math.PI), M.black);
  hole.position.set(x, y, z + 0.03);
  group.add(tip, hole);
  return new THREE.Vector3(x, y, z);
}

function sides(group, M, { width, F, Rr, archR, mirrorZ, mirrorY, handleZ, handleY, skirtY = 0.22 }) {
  for (const s of [-1, 1]) {
    const x = s * (width / 2 + 0.012);
    group.add(box(0.02, 0.08, F + Rr - 2 * archR - 0.1, M.trim, x, skirtY, (F - Rr) / 2)); // skirt
    group.add(box(0.02, 0.025, 0.16, M.trim, x, handleY, handleZ)); // door handle
    group.add(box(0.16, 0.1, 0.2, M.paint, s * (width / 2 + 0.07), mirrorY, mirrorZ));
    group.add(box(0.1, 0.03, 0.06, M.paint, s * (width / 2), mirrorY - 0.04, mirrorZ + 0.03));
  }
}

function wells(group, M, width, F, Rr, archR, archY) {
  for (const z of [F, -Rr]) group.add(box(width - 0.08, 0.48, archR * 2 - 0.06, M.black, 0, archY + 0.12, z));
}

function finishGroup(group) {
  group.traverse((o) => {
    if (o.isMesh) o.castShadow = true;
  });
  return group;
}

function at(mesh, x, y, z) {
  mesh.position.set(x, y, z);
  return mesh;
}

function disc(r, material, depth = 0.02, seg = 24) {
  return new THREE.Mesh(new THREE.CylinderGeometry(r, r, depth, seg).rotateX(Math.PI / 2), material);
}

// --- Nissan Skyline GT-R R34 -----------------------------------------------------------------
// Square, muscular coupé: deep front bumper with a big intake, angular headlights, flared fenders,
// short rear deck with a tall rear wing, four round tail lights, single big tailpipe. Bayside blue.
//
// Everything that has to follow the body surface is baked offline (tools/r34/bake.py) into r34.json,
// so building the car is just copying arrays:
//  - N / stations: the body as a loft of cross-sections (N + 1 points per half section, bottom
//    centre round to top centre, mm), with the wheel wells cut in (`w` = index range of the well
//    wall and ceiling, coloured black). Baked for axles at +1.2 / -1.465 and wheelR 0.327.
//  - parts: meshes already draped onto that loft (glass and frames, headlights, intakes, shut
//    lines...), keyed by material, positions in mm.
//  - anchors: surface points [x, y, z, nx, ny, nz] where the small pieces below are mounted.
// The Golf (golf.json, tools/golf/bake.py) uses the same format.

/** BufferGeometry from mm positions and an index. */
function bakedGeometry(p, i) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(Float32Array.from(p, (v) => v / 1000), 3));
  g.setIndex(i);
  g.computeVertexNormals();
  return g;
}

/** Merges every mesh under group sharing a material into one mesh (fewer draw calls). */
function mergeByMaterial(group) {
  group.updateMatrixWorld(true);
  const inv = group.matrixWorld.clone().invert();
  const byMat = new Map();
  group.traverse((o) => {
    if (!o.isMesh) return;
    let g = o.geometry.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color') g.deleteAttribute(k);
    if (!g.index) g.setIndex([...Array(g.attributes.position.count).keys()]);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!byMat.has(o.material)) byMat.set(o.material, []);
    byMat.get(o.material).push(g);
  });
  const out = new THREE.Group();
  for (const [mat, geos] of byMat) {
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos);
    out.add(new THREE.Mesh(merged, mat));
  }
  group.traverse((o) => o.geometry?.dispose());
  return out;
}

/** The baked body loft (stations, wells coloured black) as one mesh in a vertex-coloured copy of paint. */
function loftBody({ N, stations }, paint) {
  const ring = 2 * (N + 1);
  const pos = [];
  const col = [];
  for (const st of stations) {
    const [w0, w1] = st.w ?? [Infinity, -Infinity];
    const c = (i) => (i >= w0 && i <= w1 ? 0.02 : 1);
    for (let i = 0; i <= N; i++) pos.push(st.x[i] / 1000, st.y[i] / 1000, st.z), col.push(c(i), c(i), c(i));
    for (let i = N; i >= 0; i--) pos.push(-st.x[i] / 1000, st.y[i] / 1000, st.z), col.push(c(i), c(i), c(i));
  }
  const idx = [];
  for (let s = 0; s < stations.length - 1; s++) {
    for (let j = 0; j < ring - 1; j++) {
      const a = s * ring + j;
      idx.push(a, a + ring, a + 1, a + 1, a + ring, a + ring + 1);
    }
  }
  // Close the nose and tail with a fan round the end section's centre.
  for (const [s, flip] of [[0, false], [stations.length - 1, true]]) {
    const ctr = [0, 0, 0];
    for (let j = 0; j < ring; j++) for (let k = 0; k < 3; k++) ctr[k] += pos[3 * (s * ring + j) + k] / ring;
    const ci = pos.length / 3;
    pos.push(...ctr);
    col.push(1, 1, 1);
    for (let j = 0; j < ring - 1; j++) {
      const a = s * ring + j;
      idx.push(...(flip ? [ci, a + 1, a] : [ci, a, a + 1]));
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setIndex(idx);
  const body = mergeVertices(geo, 1e-4); // joins the duplicated centre-line points
  body.computeVertexNormals();
  const shellMat = paint.clone();
  shellMat.vertexColors = true;
  return new THREE.Mesh(body, shellMat);
}

/** mount(name, out): group on a baked anchor, local +z along the surface normal, lifted `out` off it. */
function mounter(group, anchors) {
  return (name, out = 0.004) => {
    const [x, y, z, nx, ny, nz] = anchors[name];
    const g = new THREE.Group();
    g.position.set(x + nx * out, y + ny * out, z + nz * out);
    g.lookAt(g.position.x + nx, g.position.y + ny, g.position.z + nz);
    group.add(g);
    return g;
  };
}

export function buildR34() {
  const group = new THREE.Group();
  const M = materials('#1d5fbf');
  M.paint.metalness = 0.45;
  const glass = new THREE.MeshPhysicalMaterial({ color: '#1c2630', roughness: 0.06, metalness: 0.5, clearcoat: 1, side: THREE.DoubleSide });
  const frame = new THREE.MeshStandardMaterial({ color: '#0d0e10', roughness: 0.5, side: THREE.DoubleSide });
  const trim = new THREE.MeshStandardMaterial({ color: '#1a1b1e', roughness: 0.6 });
  const lens = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.03, transparent: true, opacity: 0.18, clearcoat: 1, side: THREE.DoubleSide, depthWrite: false });
  const housing = new THREE.MeshStandardMaterial({ color: '#b9c0c9', roughness: 0.15, metalness: 0.85, emissive: '#26292e', side: THREE.DoubleSide });
  const bowlMat = new THREE.MeshStandardMaterial({ color: '#e3e8ee', roughness: 0.1, metalness: 0.6, emissive: '#3c4047' });
  const pillRim = new THREE.MeshStandardMaterial({ color: '#6c727b', roughness: 0.2, metalness: 0.9 });
  const fog = new THREE.MeshStandardMaterial({ color: '#c9c3b8', roughness: 0.2, metalness: 0.3, emissive: '#3a3630' });
  const ringMat = new THREE.MeshStandardMaterial({ color: '#7a0d10' });

  group.add(loftBody(R34, M.paint));

  // --- Draped parts -------------------------------------------------------------------------------
  const partMat = { frame, glass, housing, lens, black: M.black, trim, fog };
  for (const [k, { p, i }] of Object.entries(R34.parts)) group.add(new THREE.Mesh(bakedGeometry(p, i), partMat[k]));
  const mount = mounter(group, R34.anchors);
  const pill = (w, h, r) => {
    const sh = new THREE.Shape();
    sh.moveTo(-w / 2 + r, -h / 2);
    sh.lineTo(w / 2 - r, -h / 2);
    sh.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
    sh.lineTo(w / 2, h / 2 - r);
    sh.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2);
    sh.lineTo(-w / 2 + r, h / 2);
    sh.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r);
    sh.lineTo(-w / 2, -h / 2 + r);
    sh.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2);
    return sh;
  };

  // --- Front: projector pairs in the headlights, badge, plate on the intake ---------------------
  for (const side of 'RL') {
    for (const [k, w, h] of [[0, 0.12, 0.1], [1, 0.14, 0.105]]) {
      const u = mount(`proj${k}${side}`, 0.012);
      const bowl = new THREE.Mesh(new THREE.ShapeGeometry(pill(w - 0.014, h - 0.014, 0.034), 4), bowlMat);
      bowl.position.z = 0.003;
      u.add(new THREE.Mesh(new THREE.ShapeGeometry(pill(w, h, 0.04), 4), pillRim), bowl, at(disc(0.016, M.lamp, 0.01, 12), 0, 0, 0.008));
    }
  }
  mount('badgeF', 0.012).add(disc(0.042, M.chrome, 0.012, 16), at(disc(0.032, M.brake, 0.012, 16), 0, 0, 0.004));
  mount('plateF', 0.01).add(box(0.33, 0.165, 0.008, M.white, 0, 0, 0.004), box(0.35, 0.18, 0.006, M.black, 0, 0, 0));

  // --- Rear: four round lights, reversing / fog lamps, badge, plate, tailpipe, wing ------------------
  for (const side of 'RL') {
    for (const [k, r, inner] of [['O', 0.094, false], ['I', 0.072, true]]) {
      const l = mount(`tail${k}${side}`);
      l.add(disc(r + 0.016, M.black, 0.02, 20), at(disc(r, M.brake, 0.02, 20), 0, 0, 0.006));
      l.add(at(new THREE.Mesh(new THREE.TorusGeometry(r * 0.55, 0.007, 4, 16), ringMat), 0, 0, 0.018));
      if (inner) l.add(at(disc(r * 0.42, M.amber, 0.01, 12), 0, 0, 0.018));
    }
    mount(`rev${side}`).add(box(0.1, 0.04, 0.01, side === 'R' ? M.lamp : M.brake, 0, 0, 0));
  }
  mount('badgeR').add(disc(0.04, M.chrome, 0.012, 16));
  mount('third').add(box(0.16, 0.016, 0.008, M.brake, 0, 0, 0));
  mount('plateR', 0.008).add(box(0.33, 0.165, 0.01, M.white, 0, 0, 0));
  const [px, py, pz] = R34.anchors.pipe;
  const pipes = [tailpipe(group, M, px, py, pz - 0.05, 0.05)];

  // Wing (side profiles traced off the reference): cambered blade with an upswept tail between
  // two end plates, on two tapered pylons standing on the deck.
  /** Side profile [(z, y)] extruded w across the car, centred on x. */
  const fin = (pts, w, x, material) => {
    const g = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: w, bevelEnabled: false, curveSegments: 1 });
    g.translate(0, 0, -w / 2);
    g.rotateY(-Math.PI / 2);
    g.translate(x, 0, 0);
    return new THREE.Mesh(g, material);
  };
  const blade = [
    [-2.098, 1.18], [-2.1, 1.167], [-2.109, 1.157], [-2.122, 1.146], [-2.15, 1.137], [-2.19, 1.134], [-2.232, 1.137],
    [-2.272, 1.146], [-2.306, 1.16], [-2.341, 1.181], [-2.364, 1.198], [-2.372, 1.215], [-2.366, 1.229], [-2.352, 1.234],
    [-2.23, 1.216], [-2.113, 1.199], [-2.102, 1.192],
  ];
  const endPlate = [
    [-2.035, 1.18], [-2.043, 1.157], [-2.083, 1.143], [-2.146, 1.127], [-2.217, 1.119], [-2.298, 1.118], [-2.342, 1.126],
    [-2.371, 1.141], [-2.386, 1.164], [-2.392, 1.195], [-2.386, 1.221], [-2.364, 1.244], [-2.333, 1.249], [-2.054, 1.199], [-2.04, 1.194],
  ];
  group.add(fin(blade, 1.32, 0, M.paint));
  for (const side of 'RL') {
    const s = side === 'R' ? 1 : -1;
    const deck = R34.anchors[`pylon${side}`][1] - 0.01; // sunk a little into the deck
    const pylon = [[-2.31, deck], [-2.05, deck], [-2.05, deck + 0.02], [-2.09, 1.04], [-2.14, 1.14], [-2.29, 1.14], [-2.29, 1.04], [-2.31, deck + 0.03]];
    group.add(fin(endPlate, 0.012, s * 0.665, M.paint), fin(pylon, 0.06, s * 0.419, M.paint));
  }

  // --- Flanks: handles, side markers, mirrors ---------------------------------------------------
  for (const side of 'RL') {
    const s = side === 'R' ? 1 : -1;
    mount(`handle${side}`, 0.006).add(box(0.15, 0.03, 0.02, trim, 0, 0, 0));
    mount(`markA${side}`).add(box(0.06, 0.028, 0.008, M.amber, 0, 0, 0));
    mount(`markB${side}`).add(box(0.06, 0.028, 0.008, M.amber, 0, 0, 0));
    const mirror = new THREE.Group();
    mirror.position.set(s * 0.86, 0.995, 0.34);
    const shell = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), M.paint);
    shell.scale.set(0.1, 0.05, 0.11);
    mirror.add(shell, box(0.08, 0.03, 0.1, M.black, -s * 0.08, -0.012, 0.02));
    group.add(mirror);
  }

  return { group: finishGroup(mergeByMaterial(group)), brakeLightMat: M.brake, pipes, rimColor: '#80848c' };
}

// --- Volkswagen Golf Mk4 GTI (3-door) ------------------------------------------------------
// Tall arched roof, short sloping hood, rounded nose, steep tailgate, thick C-pillar with a curved
// quarter window. Twin round headlamps under one clear cover, barred grille with the badge between
// the lamps, three slatted intakes; tail lights wrapping round the corners (red / smoked / red),
// opener badge on the tailgate. Reflex silver.
//
// Body, glass, lamps, intakes and shut lines baked from a reference mesh (tools/golf/bake.py ->
// golf.json, same format as the R34) for axles at +0.95 / -1.56 and wheelR 0.316.

export function buildGolf4() {
  const group = new THREE.Group();
  const M = materials('#c4c7cb');
  M.paint.metalness = 0.5;
  const glass = new THREE.MeshPhysicalMaterial({ color: '#25313d', roughness: 0.06, metalness: 0.45, clearcoat: 1, side: THREE.DoubleSide });
  const frame = new THREE.MeshStandardMaterial({ color: '#0d0e10', roughness: 0.5, side: THREE.DoubleSide });
  const trim = new THREE.MeshStandardMaterial({ color: '#232427', roughness: 0.55, metalness: 0.2 });
  const lens = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.02, transparent: true, opacity: 0.16, clearcoat: 1, side: THREE.DoubleSide, depthWrite: false });
  const housing = new THREE.MeshStandardMaterial({ color: '#c3c9d1', roughness: 0.15, metalness: 0.85, emissive: '#2c3036', side: THREE.DoubleSide });
  const smoked = new THREE.MeshStandardMaterial({ color: '#3d0a0e', roughness: 0.15 });

  group.add(loftBody(GOLF, M.paint));
  const partMat = { frame, glass, housing, lens, black: M.black, trim, chrome: M.chrome, red: M.brake, smoked };
  for (const [k, { p, i }] of Object.entries(GOLF.parts)) group.add(new THREE.Mesh(bakedGeometry(p, i), partMat[k]));
  const mount = mounter(group, GOLF.anchors);

  /** Round VW badge facing +z: chrome disc, dark field, chrome ring and the V / W strokes. */
  const vw = (g, r) => {
    g.add(disc(r, M.chrome, 0.01), at(disc(r * 0.83, M.black, 0.01), 0, 0, 0.003));
    g.add(at(new THREE.Mesh(new THREE.TorusGeometry(r * 0.7, r * 0.08, 4, 24), M.chrome), 0, 0, 0.009));
    for (const [x, y, a] of [[-0.3, 0.12, 0.38], [0.3, 0.12, -0.38], [-0.16, -0.18, -0.45], [0.16, -0.18, 0.45]]) {
      g.add(box(r * 0.12, r * 1.0, 0.006, M.chrome, x * r, y * r, 0.009).rotateZ(a));
    }
  };

  // --- Front: twin round lamps (main beam outboard) and the indicator / fog pair behind the cover;
  // badge on the grille, plate on the bumper -------------------------------------------------------
  for (const side of 'RL') {
    for (const [k, r] of [[0, 0.058], [1, 0.052]]) {
      mount(`lamp${k}${side}`, 0.012).add(disc(r + 0.008, M.chrome, 0.01, 20), at(disc(r * 0.8, M.lamp, 0.01, 20), 0, 0, 0.004));
    }
    mount(`lamp2${side}`, 0.012).add(disc(0.022, M.amber, 0.01, 12));
    mount(`lamp3${side}`, 0.012).add(disc(0.022, M.lamp, 0.01, 12));
  }
  vw(mount('badgeF', 0.016), 0.05);
  mount('plateF', 0.006).add(box(0.52, 0.11, 0.008, M.white, 0, 0, 0.002), box(0.54, 0.125, 0.006, M.black, 0, 0, -0.002));

  // --- Rear: opener badge, third brake light, plate, wiper, tailpipe --------------------------------
  vw(mount('badgeR', 0.006), 0.05);
  mount('third', 0.006).add(box(0.24, 0.016, 0.01, M.brake, 0, 0, 0));
  mount('plateR', 0.006).add(box(0.52, 0.11, 0.008, M.white, 0, 0, 0));
  mount('wiper', 0.014).add(box(0.45, 0.014, 0.012, M.black, 0.06, 0.03, 0).rotateZ(0.25));
  const [px, py, pz] = GOLF.anchors.pipe;
  const pipes = [tailpipe(group, M, px, py, pz - 0.05, 0.04)];

  // --- Flanks: handles, side repeaters, fuel flap (right), mirrors; roof antenna --------------------
  for (const side of 'RL') {
    const s = side === 'R' ? 1 : -1;
    mount(`handle${side}`, 0.006).add(box(0.15, 0.035, 0.02, trim, 0, 0, 0));
    mount(`mark${side}`).add(box(0.05, 0.02, 0.008, M.amber, 0, 0, 0));
    const mirror = new THREE.Group();
    mirror.position.set(s * 0.885, 1.0, 0.31);
    const shell = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10), M.paint);
    shell.scale.set(0.1, 0.068, 0.07);
    const mg = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2).rotateX(-Math.PI / 2), M.glass);
    mg.scale.set(0.09, 0.058, 0.03);
    mg.position.z = -0.012;
    mirror.add(shell, mg, box(0.1, 0.04, 0.08, M.black, -s * 0.1, -0.05, 0.01));
    group.add(mirror);
  }
  const cap = mount('fuel', 0.003);
  cap.add(disc(0.075, M.paint, 0.008), new THREE.Mesh(new THREE.TorusGeometry(0.076, 0.004, 4, 24), M.black));
  const [ax, ay, az] = GOLF.anchors.antenna;
  const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.007, 0.4, 5), M.black);
  antenna.position.set(ax, ay + 0.2 * Math.cos(0.58), az - 0.2 * Math.sin(0.58));
  antenna.rotation.x = -0.58;
  group.add(antenna);

  return { group: finishGroup(mergeByMaterial(group)), brakeLightMat: M.brake, pipes };
}
