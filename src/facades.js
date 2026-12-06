// Procedural façade textures. Each texture is one repeating bay of one floor, drawn in near-white
// so the per-building vertex colour tints it. Canvas top = top of the floor (textures use flipY).
import * as THREE from 'three';

function canvasTexture(w, h, draw) {
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  draw(cv.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/** Apartment window with frame, sill and lintel. Corner (0,0) stays plain: used for landmark walls. */
const apartment = () =>
  canvasTexture(64, 64, (g) => {
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, 64, 64);
    g.fillStyle = '#e4ddd2'; // lintel
    g.fillRect(17, 12, 30, 3);
    g.fillStyle = '#f2eee8'; // frame
    g.fillRect(19, 15, 26, 34);
    g.fillStyle = '#3a4656'; // glass
    g.fillRect(21, 17, 22, 30);
    g.fillStyle = '#56657a'; // upper pane reflection
    g.fillRect(21, 17, 22, 9);
    g.fillStyle = '#f2eee8'; // mullion
    g.fillRect(31, 17, 2, 30);
    g.fillStyle = '#d8d2c8'; // sill
    g.fillRect(16, 49, 32, 3);
  });

/** Shop front: sign band on top, large display window and a door. */
const shop = () =>
  canvasTexture(128, 96, (g) => {
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, 128, 96);
    g.fillStyle = '#5c5a57'; // sign band / awning shadow
    g.fillRect(4, 6, 120, 14);
    g.fillStyle = '#efe9df';
    g.fillRect(4, 24, 120, 72);
    g.fillStyle = '#26303b'; // display glass
    g.fillRect(8, 26, 78, 62);
    g.fillStyle = '#3c4a5a';
    g.fillRect(8, 26, 78, 18);
    g.fillStyle = '#4a3a2e'; // door
    g.fillRect(94, 30, 26, 66);
    g.fillStyle = '#26303b';
    g.fillRect(98, 34, 18, 30);
  });

/** Glass curtain wall: tinted panes, thin mullions, darker spandrel at floor level. */
const glass = () =>
  canvasTexture(64, 64, (g) => {
    g.fillStyle = '#d4e0e8';
    g.fillRect(0, 0, 64, 64);
    const grad = g.createLinearGradient(0, 0, 64, 64);
    grad.addColorStop(0, '#e6eef3');
    grad.addColorStop(1, '#b8c8d3');
    g.fillStyle = grad;
    g.fillRect(2, 2, 60, 50);
    g.fillStyle = '#7d8a94'; // spandrel
    g.fillRect(0, 54, 64, 10);
    g.fillStyle = '#5f6b74'; // mullions
    g.fillRect(0, 0, 2, 64);
    g.fillRect(0, 52, 64, 2);
  });

/** Industrial cladding: corrugated panels with a high clerestory window strip. Spans the whole wall height. */
const industrial = () =>
  canvasTexture(128, 128, (g) => {
    g.fillStyle = '#eeeeee';
    g.fillRect(0, 0, 128, 128);
    g.fillStyle = '#d2d2d2';
    for (let x = 0; x < 128; x += 8) g.fillRect(x, 0, 3, 128);
    g.fillStyle = '#3d4753'; // window strip near the top
    g.fillRect(0, 22, 128, 14);
    g.fillStyle = '#c4c4c4';
    for (let x = 0; x < 128; x += 32) g.fillRect(x, 22, 3, 14);
    g.fillStyle = '#9a9a9a'; // plinth
    g.fillRect(0, 118, 128, 10);
  });

export function makeFacadeMaterials() {
  const mat = (map, extra = {}) => new THREE.MeshStandardMaterial({ vertexColors: true, map, roughness: 0.85, ...extra });
  return {
    walls: mat(apartment()),
    shopWalls: mat(shop()),
    glassWalls: mat(glass(), { roughness: 0.25, metalness: 0.15 }),
    industrialWalls: mat(industrial(), { roughness: 0.6, metalness: 0.1 }),
  };
}
