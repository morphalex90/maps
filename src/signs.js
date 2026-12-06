import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Text signs: street-name signposts at intersections (spots from signPlacement.js) and shop name
// boards on shop fronts. All text of a tile lives in one canvas atlas, so each kind of sign renders
// in one or two draw calls.

const POLE_H = 3.6;
const PLATE_H = 0.45; // street plates: ~40% larger than real life so names read from the chase camera
const SHOP_H = 0.6;
const PLATE_D = 0.04;
const CELL_H = 40; // atlas row height in px
const PAD = 10;
const FONT = (px) => `700 ${px}px system-ui, sans-serif`;
const PLATE_GREEN = '#1f5a32';
const SHOP_COLORS = ['#7a1f1f', '#1f2f5c', '#1d1d1d', '#24563a', '#5c3a1f', '#6b2a5a', '#f1ead8'];

const POLE_MATERIAL = new THREE.MeshStandardMaterial({ color: '#5b6066', roughness: 0.5, metalness: 0.6 });

/**
 * spots: [{ pe, pn, nameA, nameB, dA, dB }] from placeSigns() (local east/north meters).
 * heightAt(east, north) gives the ground height for the pole base.
 * Returns { group, dispose } in world coordinates (x = east, z = -north).
 */
export function buildSignMeshes(spots, heightAt = () => 0) {
  const group = new THREE.Group();
  if (!spots.length) return { group, dispose() {} };

  const names = [...new Set(spots.flatMap((s) => [s.nameA, s.nameB]))];
  const atlas = buildAtlas(names.map((text) => ({ key: text, text, bg: PLATE_GREEN, fg: '#fff', border: '#fff' })), 2048);
  const poles = [];
  const plates = [];

  for (const { pe, pn, nameA, nameB, dA, dB } of spots) {
    const x = pe;
    const z = -pn;
    const base = heightAt(pe, pn);
    poles.push(new THREE.CylinderGeometry(0.05, 0.05, POLE_H + 1, 6).translate(x, base + (POLE_H - 1) / 2, z)); // 1 m sunk into slopes
    plates.push(plate(atlas, nameA, PLATE_H, x, base + POLE_H - 0.25, z, dA));
    plates.push(plate(atlas, nameB, PLATE_H, x, base + POLE_H - 0.25 - PLATE_H - 0.08, z, dB));
  }
  return assemble(group, [
    [poles, POLE_MATERIAL, false],
    [plates, new THREE.MeshStandardMaterial({ map: atlas.texture, roughness: 0.6 }), true],
  ], atlas);
}

/**
 * Shop name boards above shop fronts. spots: [{ e, n, y, dir: [east, north], name }]
 * (board centre on the façade, dir = along the wall).
 */
export function buildShopSigns(spots) {
  const group = new THREE.Group();
  if (!spots.length) return { group, dispose() {} };
  const colorOf = (name) => SHOP_COLORS[[...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % SHOP_COLORS.length];
  const entries = new Map();
  for (const s of spots) {
    const bg = colorOf(s.name);
    const light = bg === '#f1ead8';
    entries.set(s.name, { key: s.name, text: s.name, bg, fg: light ? '#2a2a2a' : '#f4ecd8', border: null });
  }
  const atlas = buildAtlas([...entries.values()], 4096);
  const boards = spots.map((s) => plate(atlas, s.name, SHOP_H, s.e, s.y, -s.n, s.dir));
  return assemble(group, [[boards, new THREE.MeshStandardMaterial({ map: atlas.texture, roughness: 0.7 }), true]], atlas);
}

function assemble(group, parts, atlas) {
  const meshes = [];
  for (const [geos, material, ownMaterial] of parts) {
    const mesh = new THREE.Mesh(mergeGeometries(geos), material);
    mesh.castShadow = true;
    mesh.userData.ownMaterial = ownMaterial;
    group.add(mesh);
    meshes.push(mesh);
    for (const g of geos) g.dispose();
  }
  return {
    group,
    dispose() {
      for (const m of meshes) {
        m.geometry.dispose();
        if (m.userData.ownMaterial) m.material.dispose();
      }
      atlas.texture.dispose();
    },
  };
}

/** Draws every entry once into a canvas; returns uv rects + width/height ratios. */
function buildAtlas(list, atlasW) {
  const cv = document.createElement('canvas');
  const g = cv.getContext('2d');
  let x = 0;
  let row = 0;
  const layout = list.map((it) => {
    let size = 26;
    g.font = FONT(size);
    let w = g.measureText(it.text).width;
    const maxW = atlasW - 2 * PAD - 4;
    if (w > maxW) {
      size *= maxW / w;
      w = maxW;
    }
    const cellW = Math.ceil(w + 2 * PAD) + 2;
    if (x + cellW > atlasW) [x, row] = [0, row + 1];
    const placed = { ...it, size, x, row, cellW };
    x += cellW + 2;
    return placed;
  });

  cv.width = atlasW;
  cv.height = (row + 1) * CELL_H;
  const H = cv.height;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const entries = new Map();
  for (const it of layout) {
    const y = it.row * CELL_H;
    g.fillStyle = it.bg;
    g.fillRect(it.x, y, it.cellW, CELL_H);
    if (it.border) {
      g.strokeStyle = it.border;
      g.lineWidth = 2;
      g.strokeRect(it.x + 3, y + 3, it.cellW - 6, CELL_H - 6);
    }
    g.fillStyle = it.fg;
    g.font = FONT(it.size);
    g.fillText(it.text, it.x + it.cellW / 2, y + CELL_H / 2 + 1);
    entries.set(it.key, {
      u0: (it.x + 1) / atlasW,
      u1: (it.x + it.cellW - 1) / atlasW,
      v0: 1 - (y + CELL_H - 1) / H, // canvas is flipped on upload (flipY)
      v1: 1 - (y + 1) / H,
      edge: [(it.x + 1.5) / atlasW, 1 - (y + 1.5) / H], // a background texel for the plate edges
      ratio: it.cellW / CELL_H,
    });
  }

  const texture = new THREE.CanvasTexture(cv);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.generateMipmaps = false; // avoid bleeding between packed names
  texture.minFilter = THREE.LinearFilter;
  return { texture, entries };
}

/** A text plate with its long side along dir ([east, north]), readable from both faces. */
function plate(atlas, key, height, x, y, z, dir) {
  const e = atlas.entries.get(key);
  const geo = new THREE.BoxGeometry(e.ratio * height, height, PLATE_D);
  const uv = geo.attributes.uv;
  // BoxGeometry face order: +x, -x, +y, -y, +z, -z (4 vertices each). Text goes on ±z.
  for (let v = 0; v < uv.count; v++) {
    if (v >= 16) uv.setXY(v, e.u0 + uv.getX(v) * (e.u1 - e.u0), e.v0 + uv.getY(v) * (e.v1 - e.v0));
    else uv.setXY(v, e.edge[0], e.edge[1]);
  }
  // Local +x along dir: world direction is (east, -north) => angle atan2(north, east).
  geo.rotateY(Math.atan2(dir[1], dir[0]));
  geo.translate(x, y, z);
  return geo;
}
