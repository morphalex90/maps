import * as THREE from 'three';

// Low-poly body in the style of a 1994–99 Mitsubishi 3000GT VR-4: long low wedge, glass
// greenhouse with a big rear hatch, fixed projector headlights, full-width tail lights, rear
// wing, side ducts and hood vents. Car frame: x right, y up, z forward; z = 0 is the centre of
// mass (front axle at +frontAxle, rear axle at -rearAxle).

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
