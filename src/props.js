// Low-poly street props, rendered as one InstancedMesh per type per tile.
// Models use vertex colours, so all props share a single material.
// Local frame: origin on the ground, +X along the road, +Z away from the road, +Y up.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { textRects } from './trafficSigns.js';

const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
const cyl = (rTop, rBottom, h, x, y, z, seg = 8) => new THREE.CylinderGeometry(rTop, rBottom, h, seg).translate(x, y, z);

/** Merges [geometry, colour] parts into one non-indexed geometry with a colour attribute. */
function model(parts) {
  const geos = parts.map(([g, hex]) => {
    const geo = g.index ? g.toNonIndexed() : g;
    geo.deleteAttribute('uv');
    const c = new THREE.Color(hex);
    const colors = new Float32Array(geo.attributes.position.count * 3);
    for (let i = 0; i < colors.length; i += 3) colors.set([c.r, c.g, c.b], i);
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    return geo;
  });
  const merged = mergeGeometries(geos);
  merged.computeBoundingSphere();
  return merged;
}

const POLE = '#4a4e54';

// Traffic signs face drivers going along +X. Their faces are drawn as seen by them: u to the right, v up.
const SIGN_Y = 2.45;
const [RED, BLUE, WHITE] = ['#c1121f', '#1f4fa3', '#f4f4f0'];
/** A flat shape on layer k of a sign's face. */
const face = (geo, k, y = SIGN_Y) => geo.translate(0, 0, 0.05 + k * 0.012).rotateY(-Math.PI / 2).translate(0, y, 0);
const disc = (r, n = 24, start = 0) => new THREE.CircleGeometry(r, n, start);
const poly = (pts) => new THREE.ShapeGeometry(new THREE.Shape(pts.map(([u, v]) => new THREE.Vector2(u, v))));
const rect = (u0, v0, u1, v1) => poly([[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
/** Pole, grey back of the outline and the coloured layers [geometry, colour] on top of each other. */
const trafficSign = (outline, layers) =>
  model([
    [cyl(0.035, 0.035, SIGN_Y + 1.1, 0, (SIGN_Y - 0.9) / 2, 0, 6), '#8a8d90'], // sunk into slopes
    [outline().rotateY(Math.PI / 2).translate(0.045, SIGN_Y, 0), '#8a8d90'],
    ...layers.map(([geo, colour], k) => [face(geo, k), colour]),
  ]);
const pedestrian = () => [
  disc(0.045, 10).translate(0.01, 0.13, 0),
  poly([[-0.03, -0.04], [0.03, -0.04], [0.04, 0.08], [-0.03, 0.08]]),
  poly([[-0.03, -0.03], [0.01, -0.03], [-0.07, -0.2], [-0.11, -0.2]]),
  poly([[-0.01, -0.03], [0.03, -0.03], [0.1, -0.2], [0.06, -0.2]]),
  poly([[0.03, 0.07], [0.12, -0.01], [0.1, -0.03], [0.03, 0.03]]),
];

const MODELS = {
  stopSign: () => {
    const octagon = (r) => disc(r, 8, Math.PI / 8);
    const text = textRects('STOP', 0.62, 0.27).map((q) => rect(...q));
    return trafficSign(() => octagon(0.45), [[octagon(0.45), WHITE], [octagon(0.42), RED], [mergeGeometries(text), WHITE]]);
  },
  yieldSign: () => {
    const triangle = (r) => disc(r, 3, Math.PI / 6);
    return trafficSign(() => triangle(0.55), [[triangle(0.55), RED], [triangle(0.34), WHITE]]);
  },
  noEntrySign: () => trafficSign(() => disc(0.38), [[disc(0.38), WHITE], [disc(0.36), RED], [rect(-0.26, -0.06, 0.26, 0.06), WHITE]]),
  oneWaySign: () =>
    trafficSign(() => rect(-0.33, -0.33, 0.33, 0.33), [
      [rect(-0.33, -0.33, 0.33, 0.33), WHITE],
      [rect(-0.31, -0.31, 0.31, 0.31), BLUE],
      [poly([[-0.06, -0.24], [0.06, -0.24], [0.06, 0.04], [0.17, 0.04], [0, 0.25], [-0.17, 0.04], [-0.06, 0.04]]), WHITE],
    ]),
  crossingSign: () =>
    trafficSign(() => rect(-0.35, -0.35, 0.35, 0.35), [
      [rect(-0.35, -0.35, 0.35, 0.35), WHITE],
      [rect(-0.33, -0.33, 0.33, 0.33), BLUE],
      [poly([[-0.3, -0.24], [0.3, -0.24], [0, 0.28]]), WHITE],
      [mergeGeometries(pedestrian()).translate(0, -0.03, 0), '#16181a'],
    ]),
  crossingSignUS: () =>
    trafficSign(() => disc(0.5, 4), [[disc(0.5, 4), '#16181a'], [disc(0.47, 4), '#f2c230'], [mergeGeometries(pedestrian()).scale(1.3, 1.3, 1), '#16181a']]),
  lamp: () =>
    model([
      [cyl(0.07, 0.1, 7, 0, 3.5, 0), POLE],
      [box(1.6, 0.08, 0.08, 0.8, 6.9, 0), POLE],
      [box(0.6, 0.14, 0.3, 1.5, 6.82, 0), '#fff2c0'],
    ]),
  tree: () =>
    model([
      [cyl(0.15, 0.22, 2.8, 0, 1.4, 0, 6), '#5a4632'],
      [new THREE.IcosahedronGeometry(2.2, 1).translate(0, 4.4, 0), '#5f8f3e'],
      [new THREE.IcosahedronGeometry(1.5, 1).translate(0.9, 5.5, 0.5), '#6c9c47'],
    ]),
  conifer: () =>
    model([
      [cyl(0.15, 0.2, 1.6, 0, 0.8, 0, 6), '#5a4632'],
      [new THREE.ConeGeometry(1.8, 6, 7).translate(0, 4.4, 0), '#3f6b3a'],
    ]),
  busStop: () =>
    model([
      [box(3.4, 0.12, 1.7, 0, 2.5, 0.15), '#7d8a94'],
      [box(3.4, 2.2, 0.05, 0, 1.25, 0.95), '#bcd3de'],
      [box(0.08, 2.5, 0.08, -1.65, 1.25, 0.95), POLE],
      [box(0.08, 2.5, 0.08, 1.65, 1.25, 0.95), POLE],
      [box(2.2, 0.08, 0.4, 0, 0.45, 0.7), '#6b4a2e'],
      [cyl(0.04, 0.04, 2.8, 2.2, 1.4, -0.2, 6), POLE],
      [box(0.5, 0.5, 0.04, 2.2, 2.6, -0.2), '#f2c230'],
    ]),
  tramStop: () =>
    model([
      [cyl(0.04, 0.04, 2.8, 0, 1.4, 0, 6), POLE],
      [box(0.5, 0.6, 0.04, 0, 2.55, 0), '#2e7d32'],
    ]),
  metro: () =>
    model([
      [cyl(0.06, 0.06, 3.2, 0, 1.6, 0, 6), POLE],
      [box(0.7, 0.7, 0.7, 0, 3.4, 0), '#c62828'],
    ]),
  fountain: () =>
    model([
      [box(0.7, 0.06, 0.7, 0, 0.03, 0), '#2b2b2b'],
      [cyl(0.17, 0.22, 1.0, 0, 0.5, 0, 10), '#2f4536'],
      [box(0.06, 0.06, 0.25, 0, 0.85, -0.15), '#2f4536'],
    ]),
  bin: () => model([[cyl(0.25, 0.22, 0.9, 0, 0.45, 0, 10), '#2f4f3a']]),
  recycling: () =>
    model([
      [box(1.1, 1.3, 1.1, -1.2, 0.65, 0), '#3f7d3a'],
      [box(1.1, 1.3, 1.1, 0, 0.65, 0), '#2f5f9a'],
      [box(1.1, 1.3, 1.1, 1.2, 0.65, 0), '#d9a82a'],
    ]),
  bollard: () => model([[cyl(0.1, 0.11, 0.9, 0, 0.45, 0), '#3d3f42']]),
  barrier: () =>
    model([
      [box(0.3, 1.0, 0.3, 0, 0.5, 0), '#c9c9c9'],
      [box(3.5, 0.08, 0.08, 1.75, 0.95, 0), '#d33a2c'],
    ]),
  parkingSign: () =>
    model([
      [cyl(0.04, 0.04, 2.6, 0, 1.3, 0, 6), POLE],
      [box(0.6, 0.6, 0.04, 0, 2.4, 0), '#1f4fa3'],
    ]),
  bikeRack: () =>
    model(
      [0, 1, 2, 3].flatMap((k) => {
        const x = -1.2 + k * 0.8;
        return [
          [box(0.05, 0.8, 0.05, x, 0.4, -0.3), '#8a8d90'],
          [box(0.05, 0.8, 0.05, x, 0.4, 0.3), '#8a8d90'],
          [box(0.05, 0.05, 0.65, x, 0.8, 0), '#8a8d90'],
        ];
      }),
    ),
  phone: () =>
    model([
      [box(1, 2.3, 1, 0, 1.15, 0), '#3c5a7a'],
      [box(0.8, 1.4, 0.02, 0, 1.3, -0.51), '#a9c6d8'],
    ]),
  fuel: () =>
    model([
      [box(12, 0.6, 8, 0, 5.0, 0), '#e6e6e6'],
      [box(12.1, 0.3, 8.1, 0, 4.6, 0), '#c62828'],
      [box(0.4, 4.7, 0.4, -4, 2.35, 0), '#d0d0d0'],
      [box(0.4, 4.7, 0.4, 4, 2.35, 0), '#d0d0d0'],
      [box(0.8, 1.6, 0.5, -2.5, 0.8, 0), '#d6d6d6'],
      [box(0.8, 1.6, 0.5, 2.5, 0.8, 0), '#d6d6d6'],
    ]),
  // Body is white so the per-instance colour becomes the paint; windows/wheels stay dark.
  parkedCar: () =>
    model([
      [box(4.2, 0.75, 1.8, 0, 0.62, 0), '#ffffff'],
      [box(2.3, 0.62, 1.66, -0.25, 1.3, 0), '#ffffff'],
      [box(2.32, 0.46, 1.68, -0.25, 1.3, 0), '#2a3038'],
      [box(0.04, 0.14, 0.3, 2.1, 0.7, 0.6), '#fff4c8'],
      [box(0.04, 0.14, 0.3, 2.1, 0.7, -0.6), '#fff4c8'],
      ...[[1.35, 0.82], [1.35, -0.82], [-1.35, 0.82], [-1.35, -0.82]].map(([x, z]) => [box(0.66, 0.6, 0.24, x, 0.32, z), '#1c1c1c']),
    ]),
  pillar: () => model([[box(1.2, 1, 1.4, 0, 0.5, 0), '#a9a6a0']]), // scaled vertically to the deck
  trafficLight: () =>
    model([
      [cyl(0.08, 0.08, 4.2, 0, 2.1, 0, 6), '#3d3f42'],
      [box(0.35, 1.0, 0.3, 0, 3.9, 0), '#1b1b1b'],
      ...[-1, 1].flatMap((s) => [
        [box(0.2, 0.2, 0.04, 0, 4.25, 0.16 * s), '#e53935'],
        [box(0.2, 0.2, 0.04, 0, 3.9, 0.16 * s), '#ffb300'],
        [box(0.2, 0.2, 0.04, 0, 3.55, 0.16 * s), '#43a047'],
      ]),
    ]),
};

const CAST_SHADOW = new Set(['tree', 'conifer', 'busStop', 'fuel', 'pillar', 'recycling', 'phone', 'parkedCar']);
const CAR_PAINT = ['#d8d8d8', '#f2f2f2', '#1d1d1f', '#5a5e63', '#8d939a', '#7a1414', '#1f3a6b', '#2f4f3a', '#b8a888', '#c23b22', '#3d6fa8'].map((c) => new THREE.Color(c));
const TINTED = new Set(['tree', 'conifer']); // per-instance colour variation

const geometries = new Map();
const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 });

/**
 * props: { type: Float32Array [x, y, z, rotY, scale, scaleY, pitch, roll] * count } (world coordinates).
 * Returns { group, dispose }.
 */
export function buildProps(props) {
  const group = new THREE.Group();
  const meshes = [];
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  const euler = new THREE.Euler();
  const tint = new THREE.Color();

  for (const [type, arr] of Object.entries(props)) {
    const count = arr.length / 8;
    if (!count || !MODELS[type]) continue;
    if (!geometries.has(type)) geometries.set(type, MODELS[type]());
    const mesh = new THREE.InstancedMesh(geometries.get(type), material, count);
    for (let i = 0; i < count; i++) {
      const o = i * 8;
      pos.set(arr[o], arr[o + 1], arr[o + 2]);
      // Yaw, then tilt in the prop's own frame: pitch lifts local +X, roll lowers local +Z (right side).
      q.setFromEuler(euler.set(arr[o + 7], arr[o + 3], arr[o + 6], 'YZX'));
      scl.set(arr[o + 4], arr[o + 4] * arr[o + 5], arr[o + 4]);
      mesh.setMatrixAt(i, m.compose(pos, q, scl));
      if (type === 'parkedCar') {
        const h = Math.abs(Math.sin(arr[o] * 12.9898 + arr[o + 2] * 78.233) * 43758.5453) % 1;
        mesh.setColorAt(i, CAR_PAINT[Math.floor(h * CAR_PAINT.length)]);
      } else if (TINTED.has(type)) {
        const h = Math.abs(Math.sin(arr[o] * 12.9898 + arr[o + 2] * 78.233));
        mesh.setColorAt(i, tint.setRGB(0.8 + h * 0.3, 0.85 + h * 0.25, 0.75 + (1 - h) * 0.3));
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = CAST_SHADOW.has(type);
    mesh.receiveShadow = true;
    group.add(mesh);
    meshes.push(mesh);
  }
  return { group, dispose: () => meshes.forEach((mesh) => mesh.dispose()) };
}
