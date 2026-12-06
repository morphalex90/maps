import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Street-name signposts at intersections of differently named streets (spots come from signPlacement.js).
// All plate text lives in one canvas atlas, so every sign renders in 2 draw calls (poles + plates).

const POLE_H = 3.6;
const PLATE_H = 0.45; // ~40% larger than real life so names read from the chase camera
const PLATE_D = 0.04;
const CELL_H = 40; // atlas row height in px
const ATLAS_W = 2048;
const PAD = 10;
const FONT = (px) => `700 ${px}px system-ui, sans-serif`;
const PLATE_GREEN = '#1f5a32';

const POLE_MATERIAL = new THREE.MeshStandardMaterial({ color: '#5b6066', roughness: 0.5, metalness: 0.6 });

/**
 * spots: [{ e, n, nameA, nameB, dA, dB, wA, wB }] from placeSigns() (local east/north meters).
 * heightAt(east, north) gives the ground height for the pole base.
 * Returns { group, dispose } with the signposts in world coordinates (x = east, z = -north).
 */
export function buildSignMeshes(spots, heightAt = () => 0) {
  const group = new THREE.Group();
  if (!spots.length) return { group, dispose() {} };

  const atlas = buildAtlas([...new Set(spots.flatMap((s) => [s.nameA, s.nameB]))]);
  const poles = [];
  const plates = [];

  for (const { e, n, nameA, nameB, dA, dB, wA, wB } of spots) {
    // Put the pole on a corner between the two streets (bisector of their directions).
    let bx = dA[0] + dB[0];
    let by = dA[1] + dB[1];
    let len = Math.hypot(bx, by);
    if (len < 0.2) [bx, by, len] = [-dA[1], dA[0], 1]; // nearly straight: go sideways
    const cos = dA[0] * dB[0] + dA[1] * dB[1];
    const sinHalf = Math.sqrt(Math.max(0, (1 - cos) / 2));
    const off = Math.min(14, (Math.max(wA, wB) / 2 + 1.2) / Math.max(sinHalf, 0.35));
    const x = e + (bx / len) * off;
    const z = -(n + (by / len) * off);

    const base = heightAt(x, -z);
    poles.push(new THREE.CylinderGeometry(0.05, 0.05, POLE_H + 1, 6).translate(x, base + (POLE_H - 1) / 2, z)); // 1 m sunk into slopes
    plates.push(plate(atlas, nameA, x, base + POLE_H - 0.25, z, dA));
    plates.push(plate(atlas, nameB, x, base + POLE_H - 0.25 - PLATE_H - 0.08, z, dB));
  }

  const plateMaterial = new THREE.MeshStandardMaterial({ map: atlas.texture, roughness: 0.6 });
  const meshes = [
    new THREE.Mesh(mergeGeometries(poles), POLE_MATERIAL),
    new THREE.Mesh(mergeGeometries(plates), plateMaterial),
  ];
  for (const m of meshes) {
    m.castShadow = true;
    group.add(m);
  }
  for (const g of [...poles, ...plates]) g.dispose();
  return {
    group,
    dispose() {
      for (const m of meshes) m.geometry.dispose();
      plateMaterial.dispose();
      atlas.texture.dispose();
    },
  };
}

/** Draws every name once into a canvas; returns uv rects + plate widths. */
function buildAtlas(names) {
  const cv = document.createElement('canvas');
  const g = cv.getContext('2d');
  const entries = new Map();
  let x = 0;
  let row = 1; // row 0 holds the plain green used for plate edges
  const layout = names.map((name) => {
    let size = 26;
    g.font = FONT(size);
    let w = g.measureText(name).width;
    const maxW = ATLAS_W - 2 * PAD - 4;
    if (w > maxW) {
      size *= maxW / w;
      w = maxW;
    }
    const cellW = Math.ceil(w + 2 * PAD) + 2;
    if (x + cellW > ATLAS_W) [x, row] = [0, row + 1];
    const item = { name, size, x, row, cellW };
    x += cellW + 2;
    return item;
  });

  cv.width = ATLAS_W;
  cv.height = (row + 1) * CELL_H;
  g.fillStyle = PLATE_GREEN;
  g.fillRect(0, 0, 64, CELL_H);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const H = cv.height;
  for (const it of layout) {
    const y = it.row * CELL_H;
    g.fillStyle = PLATE_GREEN;
    g.fillRect(it.x, y, it.cellW, CELL_H);
    g.strokeStyle = '#fff';
    g.lineWidth = 2;
    g.strokeRect(it.x + 3, y + 3, it.cellW - 6, CELL_H - 6);
    g.fillStyle = '#fff';
    g.font = FONT(it.size);
    g.fillText(it.name, it.x + it.cellW / 2, y + CELL_H / 2 + 1);
    entries.set(it.name, {
      u0: (it.x + 1) / ATLAS_W,
      u1: (it.x + it.cellW - 1) / ATLAS_W,
      v0: 1 - (y + CELL_H - 1) / H, // canvas is flipped on upload (flipY)
      v1: 1 - (y + 1) / H,
      width: (it.cellW / CELL_H) * PLATE_H,
    });
  }

  const texture = new THREE.CanvasTexture(cv);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.generateMipmaps = false; // avoid bleeding between packed names
  texture.minFilter = THREE.LinearFilter;
  return { texture, entries, plain: [32 / ATLAS_W, 1 - CELL_H / 2 / H] };
}

/** A name blade parallel to its street, readable from both sides. */
function plate(atlas, name, x, y, z, dir) {
  const e = atlas.entries.get(name);
  const geo = new THREE.BoxGeometry(e.width, PLATE_H, PLATE_D);
  const uv = geo.attributes.uv;
  // BoxGeometry face order: +x, -x, +y, -y, +z, -z (4 vertices each). Text goes on ±z.
  for (let v = 0; v < uv.count; v++) {
    if (v >= 16) {
      uv.setXY(v, e.u0 + uv.getX(v) * (e.u1 - e.u0), e.v0 + uv.getY(v) * (e.v1 - e.v0));
    } else {
      uv.setXY(v, atlas.plain[0], atlas.plain[1]);
    }
  }
  // Local +x along the street: world direction is (east, -north) => angle atan2(north, east).
  geo.rotateY(Math.atan2(dir[1], dir[0]));
  geo.translate(x, y, z);
  return geo;
}
