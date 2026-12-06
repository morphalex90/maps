import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import R34_BODY from './r34body.json';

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

// --- Volkswagen Golf Mk4 GTI (3-door) ------------------------------------------------------
// Proportions taken from a side photo scaled to the real 2,511 mm wheelbase: tall arched roof, short
// sloping hood, rounded nose, steeply raked tailgate, thick C-pillar with a curved quarter window,
// tumblehome greenhouse. Twin-lens headlights, slatted grille, body-coloured bumpers with the rear
// plate in the bumper, black rub strips, roof antenna. Reflex silver.

const clamp01 = (t) => Math.max(0, Math.min(1, t));

/** Smooth curve through (z, y) control points, sampled into n segments. */
function spline(points, n) {
  const c = new THREE.CatmullRomCurve3(points.map(([z, y]) => new THREE.Vector3(z, y, 0)), false, 'centripetal');
  return c.getPoints(n).map((p) => [p.x, p.y]);
}

/** Extruded side profile whose half width is reshaped by halfWidth(y, z) (plan-view rounding,
 *  tumblehome), with smooth normals. */
function sculpt(points, width, bevel, material, halfWidth, subdivide = 0) {
  const mesh = extrude(points, width, bevel, material);
  let g = mesh.geometry;
  if (subdivide) {
    // The side caps are a few long triangles spanning the whole flank: split them (midpoints, so
    // neighbours stay crack-free) to give the shaping below vertices to work with inside the panel.
    const src = g.attributes.position.array;
    const out = [];
    const tri = (a, b, c, n) => {
      if (n === 0) return out.push(...a, ...b, ...c);
      const m = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2];
      const ab = m(a, b);
      const bc = m(b, c);
      const ca = m(c, a);
      tri(a, ab, ca, n - 1);
      tri(ab, b, bc, n - 1);
      tri(ca, bc, c, n - 1);
      tri(ab, bc, ca, n - 1);
    };
    for (const grp of g.groups) {
      const end = Math.min(grp.start + grp.count, src.length / 3);
      for (let v = grp.start; v < end; v += 3) {
        const P = (k) => [src[(v + k) * 3], src[(v + k) * 3 + 1], src[(v + k) * 3 + 2]];
        tri(P(0), P(1), P(2), grp.materialIndex === 0 ? subdivide : 0);
      }
    }
    g.dispose();
    g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  }
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) pos.setX(i, (pos.getX(i) * halfWidth(pos.getY(i), pos.getZ(i))) / (width / 2));
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  mesh.geometry = mergeVertices(g, 1e-4);
  mesh.geometry.clearGroups();
  g.dispose();
  mesh.geometry.computeVertexNormals();
  return mesh;
}

/** Flat polygon in (u, v) bent onto the body with to(u, v) -> Vector3 (windows, trim). */
function skin(points, to, material) {
  const g = new THREE.ShapeGeometry(new THREE.Shape(points.map(([u, v]) => new THREE.Vector2(u, v))));
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const p = to(pos.getX(i), pos.getY(i));
    pos.setXYZ(i, p.x, p.y, p.z);
  }
  g.computeVertexNormals();
  return new THREE.Mesh(g, material);
}

/** z where a contour (list of (z, y)) crosses height y: the front-most (dir 1) or rear-most (dir -1). */
function contourZ(contour, y, dir) {
  let best = null;
  for (let i = 1; i < contour.length; i++) {
    const [z0, y0] = contour[i - 1];
    const [z1, y1] = contour[i];
    if ((y - y0) * (y - y1) > 0 || y0 === y1) continue;
    const z = z0 + ((y - y0) / (y1 - y0)) * (z1 - z0);
    if (best == null || z * dir > best * dir) best = z;
  }
  return best;
}

/** Group placed on the nose/tail at height y, tilted to the surface: local +z faces outwards. */
function onFace(contour, y, dir, x, out) {
  const z = contourZ(contour, y, dir);
  const slope = (contourZ(contour, y + 0.02, dir) - contourZ(contour, y - 0.02, dir)) / 0.04; // dz/dy
  const g = new THREE.Group();
  g.position.set(x, y, z + dir * out);
  g.rotation.y = dir > 0 ? 0 : Math.PI;
  g.rotation.x = Math.atan(slope); // lean with the surface
  return g;
}

function at(mesh, x, y, z) {
  mesh.position.set(x, y, z);
  return mesh;
}

function disc(r, material, depth = 0.02, seg = 24) {
  return new THREE.Mesh(new THREE.CylinderGeometry(r, r, depth, seg).rotateX(Math.PI / 2), material);
}

export function buildGolf4({ frontAxle: F, rearAxle: Rr, wheelR }) {
  const group = new THREE.Group();
  const M = materials('#c4c7cb');
  M.paint.metalness = 0.5;
  M.brake.side = THREE.DoubleSide;
  const glassS = new THREE.MeshPhysicalMaterial({ color: '#2c3946', roughness: 0.08, metalness: 0.4, clearcoat: 1, side: THREE.DoubleSide });
  const blackS = new THREE.MeshStandardMaterial({ color: '#0d0e10', roughness: 0.5, side: THREE.DoubleSide });
  const trimS = new THREE.MeshStandardMaterial({ color: '#6f7278', roughness: 0.5, metalness: 0.2, side: THREE.DoubleSide });
  const smoked = new THREE.MeshStandardMaterial({ color: '#3d0a0e', roughness: 0.15, side: THREE.DoubleSide });
  const clear = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.02, transparent: true, opacity: 0.18, clearcoat: 1 });
  const reflector = new THREE.MeshStandardMaterial({ color: '#d3d8df', roughness: 0.2, metalness: 0.3, emissive: '#2c3036', side: THREE.DoubleSide });
  const W = 1.735;
  const HW = W / 2;
  // Profile measured off a side photo of a 3-door Mk4, scaled by the 2,511 mm wheelbase (z values
  // assume the Golf spec: front axle +0.95, rear axle -1.56). Contours sit inside the bevel, which
  // adds OUT all round.
  const BEVEL = 0.06;
  const OUT = BEVEL * 0.8;
  const front = F + 0.675;
  const rear = -(Rr + 0.65);
  const archR = wheelR + 0.045;
  const archY = wheelR;
  const sill = 0.2;

  // Lower body: rear bumper, tail panel, waist, hood, nose, front bumper (rear -> front).
  const upper = [
    ...spline([[rear + 0.06, 0.25], [rear + 0.03, 0.38], [rear, 0.55], [rear + 0.03, 0.63], [rear + 0.09, 0.675], [rear + 0.1, 0.8], [rear + 0.1, 0.9], [rear + 0.145, 0.975]], 14),
    [-1.7, 0.93],
    [-0.8, 0.9],
    [0.45, 0.882],
    ...spline([[0.52, 0.885], [1.0, 0.83], [1.3, 0.755], [1.5, 0.68], [front - 0.06, 0.63], [front - 0.025, 0.56], [front, 0.46], [front - 0.015, 0.36], [front - 0.055, 0.25], [front - 0.1, 0.21]], 18),
  ];
  const lowerHW = (y, z) => {
    let f = 1;
    const tf = clamp01((z - 1.1) / (front - 1.1));
    f -= 0.11 * tf * tf; // rounded nose in plan view
    const tr = clamp01((-z - 1.75) / (-rear - 1.75));
    f -= 0.12 * tr * tr;
    const ts = clamp01((y - 0.68) / 0.3);
    f -= 0.08 * ts * ts; // shoulder rolls in towards the waist and hood
    f -= 0.03 * clamp01((0.36 - y) / 0.14); // tucked-in sills and bumper bottoms
    return HW * f;
  };
  const under = [
    [rear + 0.09, sill],
    [-Rr - archR, sill],
    ...archPoints(-Rr, archR, archY, sill),
    [-Rr + archR, sill],
    [F - archR, sill],
    ...archPoints(F, archR, archY, sill),
    [F + archR, sill],
    [front - 0.12, sill],
  ];
  group.add(sculpt([...under, ...upper.slice().reverse()], W, BEVEL, M.paint, lowerHW, 4));
  // Laid onto the flanks: a polygon in (z, y) following the body's side surface.
  const flank = (s, off = 0.004) => (z, y) => new THREE.Vector3(s * (lowerHW(y, z) + off), y, z);

  // Greenhouse (body colour), narrowing towards the roof; windows are laid on top of it.
  const ghHW = (y) => 0.79 - 0.17 * clamp01((y - 0.9) / 0.45);
  const WS = [[0.53, 0.895], [-0.04, 1.285]]; // windshield base, top
  const HATCH = [[rear + 0.15, 0.975], [-1.79, 1.285]]; // tailgate glass bottom, top
  const roofLine = spline([WS[1], [-0.25, 1.325], [-0.6, 1.348], [-1.2, 1.35], [-1.6, 1.33], [-1.74, 1.305], HATCH[1]], 16);
  group.add(sculpt([WS[0], ...roofLine, HATCH[0], [rear + 0.2, 0.86], [0.53, 0.86]], 1.58, 0.02, M.paint, (y) => ghHW(y)));

  // Side windows: black frame and B-pillar, door glass, and the 3-door's curved quarter glass.
  for (const s of [-1, 1]) {
    const onGH = (off) => (z, y) => new THREE.Vector3(s * (ghHW(y) + off), y, z);
    group.add(skin([[0.42, 0.86], [0.42, 0.885], [-0.16, 1.305], [-0.75, 1.322], [-1.0, 1.322], [-1.42, 1.312], ...spline([[-1.42, 1.312], [-1.52, 1.25], [-1.585, 1.1], [-1.615, 0.92]], 6).slice(1), [-1.615, 0.86]], onGH(0.022), blackS));
    group.add(skin([[0.3, 0.915], [-0.15, 1.28], [-0.7, 1.295], [-0.7, 0.915]], onGH(0.03), glassS));
    group.add(skin([[-0.8, 0.93], [-0.8, 1.295], [-1.38, 1.288], ...spline([[-1.38, 1.288], [-1.48, 1.24], [-1.545, 1.11], [-1.575, 0.95]], 6).slice(1)], onGH(0.03), glassS));
  }
  // Windshield and tailgate glass: quads on the sloped greenhouse faces, pushed out along their normal.
  const slopeSkin = ([[zb, yb], [zt, yt]], poly, off, material) => {
    const n = new THREE.Vector2(yt - yb, zb - zt).normalize(); // (z, y) normal
    if (n.y < 0) n.negate();
    return skin(poly, (u, t) => {
      const y = yb + (yt - yb) * t;
      return new THREE.Vector3(u * ghHW(y), y + n.y * off, zb + (zt - zb) * t + n.x * off);
    }, material);
  };
  group.add(slopeSkin(WS, [[-0.95, 0.02], [0.95, 0.02], [0.86, 0.97], [-0.86, 0.97]], 0.022, glassS));
  group.add(slopeSkin(HATCH, [[-0.88, 0.06], [0.88, 0.06], [0.8, 0.92], [-0.8, 0.92]], 0.022, glassS));
  const wiper = box(0.45, 0.015, 0.02, M.black, 0.08, 1.06, -2.03); // on the tailgate glass
  wiper.rotation.z = 0.25;
  group.add(wiper);
  const lipR = box(1.1, 0.03, 0.1, M.paint, 0, 1.3, -1.8); // roof spoiler over the tailgate
  lipR.rotation.x = -0.3;
  group.add(lipR);
  const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.007, 0.4, 5), M.black);
  antenna.position.set(0, 1.35 + 0.2 * Math.cos(0.58), -1.57 - 0.2 * Math.sin(0.58));
  antenna.rotation.x = -0.58;
  group.add(antenna);

  // Front (from straight-on photos): oval twin-lens headlights at the corners, a full-width grille
  // of four chrome bars with a big badge between them, a crease under the lights, plate, three
  // slatted intakes and a dark lower lip.
  const ellipse = (w, h, material) => {
    const sh = new THREE.Shape();
    sh.absellipse(0, 0, w / 2, h / 2, 0, Math.PI * 2);
    return new THREE.Mesh(new THREE.ShapeGeometry(sh, 24), material);
  };
  const slats = (grp, w, h, n) => {
    grp.add(box(w, h, 0.02, M.black, 0, 0, 0));
    for (let k = 1; k < n; k++) grp.add(box(w - 0.02, 0.008, 0.01, M.trim, 0, -h / 2 + (k * h) / n, 0.012));
  };
  const vw = (grp, r, z) => {
    // Round badge: chrome disc, dark field, chrome ring and the V/W strokes.
    grp.add(at(disc(r, M.chrome, 0.02), 0, 0, z), at(disc(r * 0.83, M.black, 0.02), 0, 0, z + 0.004));
    grp.add(at(new THREE.Mesh(new THREE.TorusGeometry(r * 0.7, r * 0.08, 4, 24), M.chrome), 0, 0, z + 0.016));
    for (const [x, y, a] of [[-0.3, 0.12, 0.38], [0.3, 0.12, -0.38], [-0.16, -0.18, -0.45], [0.16, -0.18, 0.45]]) {
      grp.add(box(r * 0.12, r * 1.0, 0.008, M.chrome, x * r, y * r, z + 0.016).rotateZ(a));
    }
  };
  for (const s of [-1, 1]) {
    const head = onFace(upper, 0.645, 1, s * 0.585, OUT + 0.02);
    head.rotation.x *= 0.6; // stands more upright than the nose: faces the road
    head.rotation.y = -s * 0.18; // follows the rounded corner
    head.add(at(ellipse(0.39, 0.195, M.black), 0, 0, -0.004)); // dark surround
    head.add(at(ellipse(0.37, 0.175, reflector), 0, 0, 0)); // chrome bowl
    head.add(at(disc(0.06, M.chrome), s * 0.085, 0.005, 0.01), at(disc(0.048, M.lamp), s * 0.085, 0.005, 0.016)); // main beam (outer)
    head.add(at(disc(0.052, M.chrome), -s * 0.085, 0.005, 0.01), at(disc(0.04, M.lamp), -s * 0.085, 0.005, 0.016)); // dipped (inner)
    head.add(at(disc(0.024, M.amber), 0, 0.035, 0.012), at(disc(0.022, M.lamp), 0, -0.04, 0.012)); // indicator, fog
    head.add(at(ellipse(0.37, 0.175, clear), 0, 0, 0.03));
    group.add(head);
    const side = onFace(upper, 0.33, 1, s * 0.555, OUT);
    slats(side, 0.27, 0.09, 4);
    group.add(side);
  }
  const grille = onFace(upper, 0.645, 1, 0, OUT + 0.012);
  grille.rotation.x *= 0.6;
  grille.add(box(0.8, 0.11, 0.02, M.black, 0, 0, 0));
  for (const y of [-0.042, -0.014, 0.014, 0.042]) grille.add(box(0.78, 0.012, 0.012, M.chrome, 0, y, 0.014));
  vw(grille, 0.072, 0.026);
  group.add(grille);
  const crease = onFace(upper, 0.555, 1, 0, OUT - 0.004);
  crease.add(box(1.45, 0.008, 0.02, M.black, 0, 0, 0));
  group.add(crease);
  const plate = onFace(upper, 0.45, 1, 0, OUT);
  plate.add(box(0.52, 0.11, 0.02, M.white, 0, 0, 0), box(0.54, 0.125, 0.012, M.black, 0, 0, -0.006));
  group.add(plate);
  const intake = onFace(upper, 0.33, 1, 0, OUT);
  slats(intake, 0.7, 0.1, 4);
  group.add(intake);
  const lip = onFace(upper, 0.24, 1, 0, OUT - 0.012);
  lip.add(box(1.45, 0.06, 0.03, M.trim, 0, 0, 0));
  group.add(lip);

  // Rear (from straight-on photos): three-tier tail lights (red / smoked / red) with a vertical
  // inner edge, wrapping onto the flanks; tailgate shut line round the badge and handle; plate in
  // a recess between two bumper strips; black valance.
  for (const s of [-1, 1]) {
    const tail = onFace(upper, 0.8, -1, s * 0.645, OUT + 0.005);
    tail.rotation.y += s * 0.12;
    tail.add(box(0.28, 0.065, 0.03, M.brake, 0, 0.072, 0));
    tail.add(box(0.28, 0.07, 0.03, smoked, 0, 0.004, 0));
    tail.add(box(0.28, 0.07, 0.03, M.brake, 0, -0.066, 0));
    group.add(tail);
    group.add(skin([[rear + 0.13, 0.7], [-1.93, 0.7], [-1.97, 0.85], [rear + 0.13, 0.85]], flank(s, 0.012), M.brake));
    group.add(skin([[rear + 0.13, 0.85], [-1.97, 0.85], [-1.99, 0.905], [rear + 0.13, 0.905]], flank(s, 0.012), smoked));
    group.add(skin([[rear + 0.05, 0.535], [-Rr - archR - 0.02, 0.535], [-Rr - archR - 0.02, 0.575], [rear + 0.05, 0.575]], flank(s, 0.012), trimS)); // bumper strip
    const strip = onFace(upper, 0.555, -1, s * 0.56, OUT);
    strip.rotation.y += s * 0.1;
    strip.add(box(0.38, 0.045, 0.03, trimS, 0, 0, 0));
    group.add(strip);
    const shut = onFace(upper, 0.79, -1, s * 0.515, OUT);
    shut.add(box(0.008, 0.25, 0.02, M.black, 0, 0, 0)); // tailgate edge beside the light
    group.add(shut);
    const name = onFace(upper, 0.83, -1, s * 0.33, OUT);
    name.add(box(0.12, 0.02, 0.01, M.chrome, 0, 0, 0)); // GOLF / GTI script
    group.add(name);
  }
  const gate = onFace(upper, 0.668, -1, 0, OUT - 0.003);
  gate.add(box(1.03, 0.008, 0.02, M.black, 0, 0, 0)); // tailgate bottom edge
  group.add(gate);
  const badge = onFace(upper, 0.83, -1, 0, OUT);
  vw(badge, 0.065, 0);
  group.add(badge);
  const handle = onFace(upper, 0.715, -1, 0, OUT);
  handle.add(box(0.15, 0.045, 0.02, M.chrome, 0, 0, 0), box(0.12, 0.025, 0.01, M.black, 0, 0, 0.011));
  group.add(handle);
  const plateR = onFace(upper, 0.5, -1, 0, OUT);
  plateR.add(box(0.52, 0.11, 0.02, M.white, 0, 0, 0), box(0.6, 0.15, 0.012, M.trim, 0, 0, -0.008));
  group.add(plateR);
  const valance = onFace(upper, 0.3, -1, 0, OUT);
  valance.add(box(1.5, 0.12, 0.03, M.black, 0, 0, 0));
  group.add(valance);
  const pipes = [tailpipe(group, M, -0.45, 0.21, rear + 0.04, 0.04)];

  // Flanks: rub strips, black rockers, door shut lines, pull handle, side repeater, mirrors; fuel cap
  // on the right (-x).
  const z0 = F - archR - 0.03;
  const z1 = -Rr + archR + 0.03;
  for (const s of [-1, 1]) {
    group.add(skin([[z1, 0.535], [z0, 0.535], [z0, 0.565], [z1, 0.565]], flank(s, 0.01), trimS));
    group.add(skin([[z1, 0.2], [z0, 0.2], [z0, 0.235], [z1, 0.235]], flank(s, 0.006), trimS)); // sill trim
    for (const z of [0.51, -0.74]) group.add(skin([[z - 0.004, 0.29], [z + 0.004, 0.29], [z + 0.004, 0.88], [z - 0.004, 0.88]], flank(s, 0.003), blackS));
    group.add(box(0.02, 0.03, 0.17, M.trim, s * (lowerHW(0.79, -0.6) + 0.01), 0.79, -0.6));
    group.add(box(0.012, 0.025, 0.055, M.amber, s * (lowerHW(0.756, 0.6) + 0.004), 0.756, 0.6));
    const mirror = new THREE.Group();
    mirror.position.set(s * (ghHW(0.93) + 0.1), 0.93, 0.3);
    const shell = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10), M.paint);
    shell.scale.set(0.11, 0.065, 0.07);
    shell.position.x = s * 0.04;
    const glass = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2).rotateX(-Math.PI / 2), M.glass);
    glass.scale.set(0.1, 0.056, 0.03);
    glass.position.set(s * 0.04, 0, -0.01);
    mirror.add(shell, glass, box(0.06, 0.05, 0.08, M.black, -s * 0.06, -0.02, 0.01));
    group.add(mirror);
  }
  const cap = disc(0.075, M.paint, 0.012);
  cap.rotation.y = Math.PI / 2;
  cap.position.set(-(lowerHW(0.845, -1.81) + 0.004), 0.845, -1.81);
  const capRing = new THREE.Mesh(new THREE.TorusGeometry(0.076, 0.004, 4, 24).rotateY(Math.PI / 2), M.black);
  capRing.position.copy(cap.position);
  group.add(cap, capRing);

  wells(group, M, W, F, Rr, archR, archY);
  return { group: finishGroup(group), brakeLightMat: M.brake, pipes };
}

// --- Nissan Skyline GT-R R34 -----------------------------------------------------------------
// Square, muscular coupé: deep front bumper with a big intake, angular headlights, flared fenders,
// short rear deck with a tall rear wing, four round tail lights, single big tailpipe. Bayside blue.

/** Smooths an indexed geometry in place: posIters Laplacian passes on the positions (open edges
 *  stay put; with mask(x, y, z), only where it is true), then normals averaged with their neighbours
 *  nrmIters times. Returns the geometry. */
function relax(geo, posIters, nrmIters, mask = null) {
  const idx = geo.index.array;
  const n = geo.attributes.position.count;
  const nb = Array.from({ length: n }, () => new Set());
  const edges = new Map();
  for (let i = 0; i < idx.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = idx[i + k];
      const b = idx[i + ((k + 1) % 3)];
      nb[a].add(b);
      nb[b].add(a);
      const key = a < b ? a * n + b : b * n + a;
      edges.set(key, (edges.get(key) || 0) + 1);
    }
  }
  const fixed = new Uint8Array(n);
  for (const [key, c] of edges) {
    if (c === 1) {
      fixed[Math.floor(key / n)] = 1;
      fixed[key % n] = 1;
    }
  }
  const pos = geo.attributes.position;
  if (mask) for (let v = 0; v < n; v++) if (!mask(pos.getX(v), pos.getY(v), pos.getZ(v))) fixed[v] = 1;
  const average = (arr, skip) => {
    const out = arr.slice();
    for (let v = 0; v < n; v++) {
      if (skip && skip[v]) continue;
      let x = 0, y = 0, z = 0;
      for (const w of nb[v]) {
        x += arr[3 * w];
        y += arr[3 * w + 1];
        z += arr[3 * w + 2];
      }
      const k = nb[v].size || 1;
      out[3 * v] = 0.5 * arr[3 * v] + (0.5 * x) / k;
      out[3 * v + 1] = 0.5 * arr[3 * v + 1] + (0.5 * y) / k;
      out[3 * v + 2] = 0.5 * arr[3 * v + 2] + (0.5 * z) / k;
    }
    return out;
  };
  for (let i = 0; i < posIters; i++) pos.array.set(average(pos.array, fixed));
  geo.computeVertexNormals();
  const nrm = geo.attributes.normal;
  for (let i = 0; i < nrmIters; i++) nrm.array.set(average(nrm.array));
  const a = nrm.array;
  for (let i = 0; i < a.length; i += 3) {
    const l = Math.hypot(a[i], a[i + 1], a[i + 2]) || 1;
    a[i] /= l;
    a[i + 1] /= l;
    a[i + 2] /= l;
  }
  return geo;
}

export function buildR34({ frontAxle: F, rearAxle: Rr, wheelR }) {
  // Body lofted through cross-sections measured off a reference 3D model of the R34 GT-R (half
  // width at 41 heights per station, every ~3 cm along the car; wheels, mirrors and wing removed,
  // bottom lifted over the wheel arches). Details are then projected onto that surface.
  const group = new THREE.Group();
  const M = materials('#1d5fbf');
  M.paint.metalness = 0.45;
  M.brake.side = THREE.DoubleSide;
  const glass = new THREE.MeshPhysicalMaterial({ color: '#1c2630', roughness: 0.06, metalness: 0.5, clearcoat: 1, side: THREE.DoubleSide });
  const blackS = new THREE.MeshStandardMaterial({ color: '#0d0e10', roughness: 0.5, side: THREE.DoubleSide });
  const trim = new THREE.MeshStandardMaterial({ color: '#1a1b1e', roughness: 0.6 });
  const lensGlass = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.03, transparent: true, opacity: 0.18, clearcoat: 1, side: THREE.DoubleSide, depthWrite: false });
  const housing = new THREE.MeshStandardMaterial({ color: '#b9c0c9', roughness: 0.15, metalness: 0.85, emissive: '#26292e', side: THREE.DoubleSide });
  const bowlMat = new THREE.MeshStandardMaterial({ color: '#e3e8ee', roughness: 0.1, metalness: 0.6, emissive: '#3c4047', side: THREE.DoubleSide });
  const pillRim = new THREE.MeshStandardMaterial({ color: '#6c727b', roughness: 0.2, metalness: 0.9, side: THREE.DoubleSide });
  const fogMat = new THREE.MeshStandardMaterial({ color: '#c9c3b8', roughness: 0.2, metalness: 0.3, emissive: '#3a3630' });

  // --- Loft ---------------------------------------------------------------------------------------
  // Each station: N+1 points from the bottom centre up the right side to the top centre (mm).
  const { N, stations } = R34_BODY;
  const ring = 2 * (N + 1);
  const pos = [];
  // Door shut lines pressed in as 6 mm grooves (stations are 5 mm apart there): front edge leaning
  // back from z 0.603 at the sill to 0.553 under the window, rear edge at z -0.747.
  const groove = (x, y, z) => {
    if (x < 0.6 || y < 0.28 || y > 0.94) return x;
    const d = Math.min(Math.abs(z - (0.603 - ((y - 0.27) / 0.67) * 0.05)), Math.abs(z + 0.747));
    return x - 0.006 * Math.max(0, 1 - d / 0.0075);
  };
  for (const st of stations) {
    const xs = st.x.map((x, i) => groove(x / 1000, st.y[i] / 1000, st.z));
    for (let i = 0; i <= N; i++) pos.push(xs[i], st.y[i] / 1000, st.z);
    for (let i = N; i >= 0; i--) pos.push(-xs[i], st.y[i] / 1000, st.z);
  }
  const idx = [];
  for (let s = 0; s < stations.length - 1; s++) {
    for (let j = 0; j < ring - 1; j++) {
      const a = s * ring + j;
      const b = a + 1;
      idx.push(a, a + ring, b, b, a + ring, b + ring);
    }
  }
  const P = (k) => new THREE.Vector3(pos[3 * k], pos[3 * k + 1], pos[3 * k + 2]);
  for (const [s, flip] of [[0, false], [stations.length - 1, true]]) {
    const ctr = new THREE.Vector3();
    for (let j = 0; j < ring; j++) ctr.add(P(s * ring + j));
    ctr.multiplyScalar(1 / ring);
    const ci = pos.length / 3;
    pos.push(ctr.x, ctr.y, ctr.z);
    for (let j = 0; j < ring - 1; j++) {
      const a = s * ring + j;
      idx.push(...(flip ? [ci, a + 1, a] : [ci, a, a + 1]));
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  // mergeVertices joins the duplicated centre-line points; averaging the normals over neighbours
  // hides the shading streaks where the stations slice steep faces (bumper) at a shallow angle.
  // The lower nose and tail (bumper faces, sliced almost edge-on) also get their positions relaxed.
  // So do the flanks under the side windows, where the reference has no glass and the sections pick
  // up noise from the cabin.
  const lowEnds = (x, y, z) => (y < 0.36 && (z > 1.95 || z < -2.05)) || (y > 0.97 && y < 1.27 && z < 0.5 && z > -1.15);
  const body = relax(mergeVertices(geo, 1e-4), 20, 2, lowEnds);
  // The sections close over each wheel with a flat ceiling on the arch circle (radius wheelR + 0.05
  // round the hub): colour it black so the arch reads as a dark well, not body paint.
  const bp = body.attributes.position;
  const col = new Float32Array(bp.count * 3);
  const paintCol = M.paint.color;
  for (let i = 0; i < bp.count; i++) {
    const y = bp.getY(i);
    const z = bp.getZ(i);
    let well = false;
    for (const az of [F, -Rr]) {
      const dz = z - az;
      const ra = wheelR + 0.05;
      if (Math.abs(dz) < ra && Math.abs(y - (wheelR + Math.sqrt(ra * ra - dz * dz))) < 0.004) well = true;
    }
    const c = well ? [0.02, 0.02, 0.02] : [1, 1, 1];
    col.set(c, 3 * i);
  }
  body.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const shellMat = M.paint.clone();
  shellMat.vertexColors = true;
  shellMat.color = paintCol.clone();
  const shell = new THREE.Mesh(body, shellMat);
  group.add(shell);
  shell.updateMatrixWorld(true);

  // --- Surface helpers --------------------------------------------------------------------------
  const ray = new THREE.Raycaster();
  /** Point on the body hit by a ray towards dir, through (x, y, z) from far outside. */
  const hit = (x, y, z, dir) => {
    const d = new THREE.Vector3(...dir).normalize();
    ray.set(new THREE.Vector3(x, y, z).addScaledVector(d, -5), d);
    const h = ray.intersectObject(shell)[0];
    if (!h) return null;
    const n = h.face.normal.clone();
    if (n.dot(d) > 0) n.negate();
    return { p: h.point, n };
  };
  /** Group stuck onto the body at (x, y) seen from the front (dir 1) or rear (-1); local +z = out. */
  const onNose = (x, y, dir, out = 0.004) => {
    const h = hit(x, y, 0, [0, 0, -dir]);
    const g = new THREE.Group();
    if (!h) return g;
    g.position.copy(h.p).addScaledVector(h.n, out);
    g.lookAt(g.position.clone().add(h.n));
    return g;
  };
  /** Flat panel w wide centred at (x, y), facing straight forward (dir 1) or back (-1), placed at the
   *  outermost body point across its width so neither end sinks into a curved or ridged face. */
  const faceOn = (x, y, w, dir, out = 0.006) => {
    let z = null;
    for (let k = -2; k <= 2; k++) {
      const h = hit(x + (k * w) / 4, y, 0, [0, 0, -dir]);
      if (h && (z === null || h.p.z * dir > z * dir)) z = h.p.z;
    }
    const g = new THREE.Group();
    g.position.set(x, y, (z ?? 0) + dir * out);
    if (dir < 0) g.rotation.y = Math.PI;
    return g;
  };
  /** Group stuck onto the flank (side s) at (z, y); local +z = out. */
  const onSide = (s, z, y, out = 0.004) => {
    const h = hit(0, y, z, [-s, 0, 0]);
    const g = new THREE.Group();
    if (!h) return g;
    g.position.copy(h.p).addScaledVector(h.n, out);
    g.lookAt(g.position.clone().add(h.n));
    return g;
  };
  const poly = (pts, material) => new THREE.Mesh(new THREE.ShapeGeometry(new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, y)))), material);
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
  /** Patch draped over the body: rays from a centre point inside, swept over an angle range, at a
   *  height band per sweep fraction. Used for the wrap-round headlights. */
  const drape = (C, a0, a1, band, off, material, s) => {
    const cols = 26;
    const rows = 4;
    const grid = [];
    for (let i = 0; i <= cols; i++) {
      const t = i / cols;
      const th = a0 + (a1 - a0) * t;
      const dir = [-s * Math.sin(th), 0, -Math.cos(th)];
      const [b, tp] = band(t);
      grid.push(Array.from({ length: rows + 1 }, (_, j) => {
        const y = b + ((tp - b) * j) / rows;
        const h = hit(C.x, y, C.z, dir); // travels inwards from far outside
        return h ? h.p.clone().addScaledVector(h.n, off) : new THREE.Vector3(C.x, y, C.z);
      }));
    }
    const v = [];
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        const q = [grid[i][j], grid[i + 1][j], grid[i][j + 1], grid[i + 1][j + 1]];
        const tri = s > 0 ? [q[0], q[2], q[1], q[1], q[2], q[3]] : [q[0], q[1], q[2], q[1], q[3], q[2]];
        for (const p of tri) v.push(p.x, p.y, p.z);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    g.computeVertexNormals();
    return new THREE.Mesh(g, material);
  };
  // Hit test with the centre-out direction (rays travel inwards from far outside).
  const hitFromInside = (C, th, y, s) => hit(C.x, y, C.z, [-s * Math.sin(th), 0, -Math.cos(th)]);
  /** Flat outline (u, v) laid onto the body: subdivided, every vertex projected with project(u, v). */
  const drapeShape = (pts, project, off, material, levels = 4, relaxIters = 0) => {
    const flat = new THREE.ShapeGeometry(new THREE.Shape(pts.map(([u, v]) => new THREE.Vector2(u, v)))).toNonIndexed();
    let tris = [];
    const src = flat.attributes.position.array;
    for (let i = 0; i < src.length; i += 9) tris.push([[src[i], src[i + 1]], [src[i + 3], src[i + 4]], [src[i + 6], src[i + 7]]]);
    const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    for (let l = 0; l < levels; l++) {
      tris = tris.flatMap(([a, b, c]) => {
        const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
        return [[a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]];
      });
    }
    const v = [];
    for (const t of tris) {
      const q = t.map(([u, w]) => {
        const h = project(u, w);
        return h ? h.p.clone().addScaledVector(h.n, off) : null;
      });
      if (q.some((x) => !x)) continue;
      for (const p of q) v.push(p.x, p.y, p.z);
    }
    // Face outwards whatever the winding of the outline.
    const probe = project(pts[0][0] * 0.5 + pts[2][0] * 0.5, pts[0][1] * 0.5 + pts[2][1] * 0.5);
    if (probe && v.length) {
      const [a, b, c] = [0, 3, 6].map((i) => new THREE.Vector3(v[i], v[i + 1], v[i + 2]));
      if (b.sub(a).cross(c.sub(a)).dot(probe.n) < 0) {
        for (let i = 0; i < v.length; i += 9) for (let k = 0; k < 3; k++) [v[i + 3 + k], v[i + 6 + k]] = [v[i + 6 + k], v[i + 3 + k]];
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    return new THREE.Mesh(relax(mergeVertices(g, 1e-5), relaxIters, 2), material);
  };
  // Glass: windshield and rear window projected from above, side windows from the side, each on
  // a black frame slightly larger.
  const fromTop = (x, z) => hit(x, 0, z, [0, -1, 0]);
  const ws = [[-0.64, 0.64], [0.64, 0.64], [0.56, 0.1], [-0.56, 0.1]];
  const bw = [[-0.56, -1.1], [0.56, -1.1], [0.62, -1.68], [-0.62, -1.68]];
  const grow = (pts, k) => pts.map(([u, v]) => [u * (1 + k), v]);
  group.add(drapeShape(grow(ws, 0.04), fromTop, 0.004, blackS), drapeShape(ws, fromTop, 0.012, glass, 4, 6));
  group.add(drapeShape(grow(bw, 0.04), fromTop, 0.004, blackS), drapeShape(bw, fromTop, 0.012, glass, 4, 6));
  for (const s of [-1, 1]) {
    const fromSide = (z, y) => hit(0, y, z, [-s, 0, 0]);
    const frame = [[0.56, 0.93], [0.06, 1.29], [-0.57, 1.31], [-1.06, 1.3], [-1.22, 0.96]];
    const front = [[0.5, 0.955], [0.04, 1.27], [-0.55, 1.285], [-0.565, 0.955]];
    const rear = [[-0.64, 0.965], [-0.64, 1.285], [-1.03, 1.28], [-1.18, 0.975]];
    group.add(drapeShape(frame, fromSide, 0.004, blackS), drapeShape(front, fromSide, 0.012, glass, 4, 6), drapeShape(rear, fromSide, 0.012, glass, 4, 6));
  }

  // --- Front: headlights x 0.40-0.735, y 0.59-0.74, wrapping round the corner -------------------
  for (const s of [-1, 1]) {
    const C = new THREE.Vector3(s * 0.5, 0, 1.75);
    const a0 = Math.atan2(-0.1, 0.4); // inner end on the front face (x 0.40)
    const a1 = Math.atan2(0.5, 0.12); // tail on the wing
    const band = (grow) => (t) => {
      let bot = 0.592 - grow;
      const top = 0.742 + grow;
      bot += 0.05 * clamp01((0.1 - t) / 0.1); // angled inner end
      bot += 0.07 * clamp01((t - 0.6) / 0.4); // tapering tail
      return [bot, top];
    };
    group.add(drape(C, a0, a1, band(0.01), 0.005, blackS, s));
    group.add(drape(C, a0, a1, band(0), 0.009, housing, s));
    group.add(drape(C, a0, a1, band(0), 0.026, lensGlass, s));
    for (const [t, w, h] of [[0.14, 0.12, 0.105], [0.4, 0.15, 0.112]]) {
      const th = a0 + (a1 - a0) * t;
      const hh = hitFromInside(C, th, 0.667, s);
      if (!hh) continue;
      const unit = new THREE.Group();
      unit.position.copy(hh.p).addScaledVector(hh.n, 0.013);
      unit.lookAt(unit.position.clone().add(hh.n));
      const bowl = new THREE.Mesh(new THREE.ShapeGeometry(pill(w - 0.014, h - 0.014, 0.034), 6), bowlMat);
      bowl.position.z = 0.003;
      unit.add(new THREE.Mesh(new THREE.ShapeGeometry(pill(w, h, 0.04), 6), pillRim), bowl, at(disc(0.016, M.lamp, 0.01), 0, 0, 0.008));
      group.add(unit);
    }
    // Fog lamp slot, lower side intake, lip slot, side markers.
    // Corner pieces follow the rounded bumper: outlines projected onto it from the front.
    const fromFront = (x, y) => hit(x, y, 0, [0, 0, -1]);
    const rect = (x, y, w, h) => [[x - w / 2, y - h / 2], [x + w / 2, y - h / 2], [x + w / 2, y + h / 2], [x - w / 2, y + h / 2]];
    group.add(drapeShape(rect(s * 0.615, 0.473, 0.12, 0.05), fromFront, 0.004, blackS, 3));
    group.add(drapeShape(rect(s * 0.615, 0.473, 0.105, 0.038), fromFront, 0.008, fogMat, 3));
    group.add(drapeShape(rect(s * 0.56, 0.36, 0.2, 0.07), fromFront, 0.004, blackS, 3));
    group.add(drapeShape(rect(s * 0.55, 0.21, 0.26, 0.018), fromFront, 0.004, blackS, 3));
    for (const [z, y] of [[0.73, 0.71], [0.68, 0.44]]) {
      const mk = onSide(s, z, y, 0.004);
      mk.add(box(0.06, 0.028, 0.008, M.amber, 0, 0, 0));
      group.add(mk);
    }
  }
  // Grille and big lower intake sit in recesses carved in the loft (x +-0.33).
  const grille = faceOn(0, 0.615, 0.6, 1, 0.004);
  grille.add(box(0.62, 0.1, 0.01, M.black, 0, 0, 0));
  for (const y of [-0.028, 0, 0.028]) grille.add(box(0.6, 0.006, 0.008, trim, 0, y, 0.006));
  grille.add(at(disc(0.048, M.chrome, 0.012), 0, 0.005, 0.012), at(disc(0.036, M.brake, 0.012), 0, 0.005, 0.016));
  group.add(grille);
  const intake = faceOn(0, 0.41, 0.6, 1, 0.004);
  intake.add(box(0.62, 0.2, 0.01, M.black, 0, 0, 0));
  for (const y of [-0.075, -0.045, -0.015, 0.015, 0.045, 0.075]) intake.add(box(0.6, 0.006, 0.008, trim, 0, y, 0.006));
  intake.add(box(0.33, 0.1, 0.012, M.white, 0, -0.01, 0.012));
  group.add(intake);

  // --- Rear: four round lights on the tail panel, badge, plate, two pairs of tailpipes, wing -----
  for (const s of [-1, 1]) {
    for (const [x, r, inner] of [[0.68, 0.1, false], [0.45, 0.088, true]]) {
      const l = onNose(s * x, 0.82, -1, 0.004);
      l.add(disc(r + 0.014, M.black, 0.02), at(disc(r, M.brake, 0.02), 0, 0, 0.006));
      l.add(at(new THREE.Mesh(new THREE.TorusGeometry(r * 0.55, 0.007, 4, 20), new THREE.MeshStandardMaterial({ color: '#7a0d10' })), 0, 0, 0.018));
      if (inner) l.add(at(disc(r * 0.42, M.amber, 0.01), 0, 0, 0.018));
      group.add(l);
    }
    const lamp = onNose(s * 0.3, 0.5, -1, 0.004);
    lamp.add(box(0.1, 0.04, 0.01, s > 0 ? M.lamp : M.brake, 0, 0, 0));
    group.add(lamp);
  }
  const badge = onNose(0, 0.89, -1, 0.004);
  badge.add(disc(0.045, M.chrome, 0.012));
  group.add(badge);
  const third = onNose(0, 0.975, -1, 0.004);
  third.add(box(0.16, 0.018, 0.008, M.brake, 0, 0, 0));
  group.add(third);
  const plate = onNose(0, 0.475, -1, 0.006);
  plate.add(box(0.36, 0.15, 0.012, M.white, 0, 0, 0), box(0.39, 0.17, 0.008, M.black, 0, 0, -0.006));
  group.add(plate);
  const pipes = [];
  for (const x of [-0.565, -0.455, 0.455, 0.565]) {
    const h = hit(x, 0.32, 0, [0, 0, 1]); // rear surface behind the tip
    pipes.push(tailpipe(group, M, x, 0.32, (h ? h.p.z : -2.4) - 0.04, 0.042));
  }
  // Wing (side profiles traced off the reference): cambered blade with an upswept tail between
  // two end plates, on two tapered pylons with a stepped foot.
  /** Side profile [(z, y)] extruded w across the car, centred on x. */
  const fin = (pts, w, x, material) => {
    const g = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: w, bevelEnabled: false });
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
  group.add(fin(blade, 1.32, 0, M.paint));
  const endPlate = [
    [-2.035, 1.18], [-2.043, 1.157], [-2.083, 1.143], [-2.146, 1.127], [-2.217, 1.119], [-2.298, 1.118], [-2.342, 1.126],
    [-2.371, 1.141], [-2.386, 1.164], [-2.392, 1.195], [-2.386, 1.221], [-2.364, 1.244], [-2.333, 1.249], [-2.054, 1.199], [-2.04, 1.194],
  ];
  const pylon = [[-2.31, 0.985], [-2.05, 0.985], [-2.05, 1.005], [-2.09, 1.04], [-2.14, 1.14], [-2.29, 1.14], [-2.29, 1.04], [-2.31, 1.015]];
  const foot = [[-2.32, 0.98], [-2.04, 0.98], [-2.04, 1.0], [-2.32, 1.0]];
  for (const s of [-1, 1]) {
    group.add(fin(endPlate, 0.012, s * 0.665, M.paint));
    group.add(fin(pylon, 0.06, s * 0.419, M.paint), fin(foot, 0.1, s * 0.419, M.paint));
  }

  // --- Flanks: handles, mirrors ----------------------------------------------------------------
  for (const s of [-1, 1]) {
    // Door shut lines and the crease along the doors (thin dark strips laid onto the flank).
    const fromSide = (z, y) => hit(0, y, z, [-s, 0, 0]);
    const strip = (pts) => group.add(drapeShape(pts, fromSide, 0.002, blackS, 3));
    strip([[0.6, 0.27], [0.606, 0.27], [0.556, 0.94], [0.55, 0.94]]);
    strip([[-0.75, 0.27], [-0.744, 0.27], [-0.744, 0.95], [-0.75, 0.95]]);
    strip([[0.55, 0.27], [-0.75, 0.27], [-0.75, 0.276], [0.55, 0.276]]);
    strip([[0.62, 0.525], [-0.95, 0.528], [-0.95, 0.536], [0.62, 0.533]]);
    const handle = onSide(s, -0.57, 0.83, 0.006);
    handle.add(box(0.15, 0.03, 0.02, trim, 0, 0, 0));
    group.add(handle);
    const mirror = new THREE.Group();
    mirror.position.set(s * 0.86, 0.99, 0.29);
    const shellM = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10), M.paint);
    shellM.scale.set(0.1, 0.045, 0.11);
    mirror.add(shellM, box(0.08, 0.03, 0.1, M.black, -s * 0.08, -0.01, 0.02));
    group.add(mirror);
  }

  // Wheel arch liners: a black half-tube over each wheel inside the arch, closed by an inner wall.
  const linerMat = new THREE.MeshStandardMaterial({ color: '#0b0b0c', roughness: 0.9, side: THREE.DoubleSide });
  const r = wheelR + 0.04;
  const arc = Array.from({ length: 25 }, (_, i) => -0.12 + ((Math.PI + 0.24) * i) / 24);
  for (const zc of [F, -Rr]) {
    for (const s of [-1, 1]) {
      const v = [];
      const xin = zc === F ? 0.5 : 0.58; // front: clear of the tyre at full lock
      const P = (a, x) => [x, wheelR + r * Math.sin(a), zc + r * Math.cos(a)];
      for (let i = 0; i < arc.length - 1; i++) {
        const q = [P(arc[i], s * xin), P(arc[i + 1], s * xin), P(arc[i], s * 0.92), P(arc[i + 1], s * 0.92)];
        v.push(...q[0], ...q[1], ...q[2], ...q[1], ...q[3], ...q[2]);
      }
      const tube = new THREE.BufferGeometry();
      tube.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
      tube.computeVertexNormals();
      const wall = new THREE.Shape(arc.map((a) => new THREE.Vector2(r * Math.cos(a), r * Math.sin(a))));
      const wallMesh = new THREE.Mesh(new THREE.ShapeGeometry(wall), linerMat);
      wallMesh.rotation.y = Math.PI / 2;
      wallMesh.position.set(s * xin, wheelR, zc);
      group.add(new THREE.Mesh(tube, linerMat), wallMesh);
    }
  }
  return { group: finishGroup(group), brakeLightMat: M.brake, pipes, rimColor: '#80848c' };
}
