import * as THREE from 'three';

const SHOW_WITHIN = 170; // meters
const FADE_FROM = 110;
const MAX_VISIBLE = 10;
const LABEL_HEIGHT = 0.045; // fraction of screen height (sizeAttenuation off)

const LIFT = 6; // meters above the road
const at = new THREE.Vector3();

const key = (l) => `${l.name}@${Math.round(l.x)},${Math.round(l.z)}`;

/** Floating street-name signs above roads near the player. Sprites are created lazily. */
export class StreetLabels {
  constructor(scene) {
    this.items = [];
    this.group = new THREE.Group();
    scene.add(this.group);
  }

  /** Replace the label set (tiles streamed in/out). Sprites of labels that remain are kept. */
  setItems(labels) {
    const old = new Map(this.items.map((it) => [key(it), it]));
    this.items = labels.map((l) => {
      const prev = old.get(key(l));
      old.delete(key(l));
      return prev ?? { ...l, sprite: null, d: 0 };
    });
    for (const it of old.values()) {
      if (!it.sprite) continue;
      this.group.remove(it.sprite);
      it.sprite.material.map.dispose();
      it.sprite.material.dispose();
    }
  }

  /** Reserves the label's place on screen, unless another one has it. */
  #claim(it, camera, taken) {
    const p = at.set(it.x, (it.y ?? 0) + LIFT, it.z).applyMatrix4(camera.matrixWorldInverse);
    if (p.z > 0) return false; // behind the camera
    p.applyMatrix4(camera.projectionMatrix);
    it.sprite ??= this.makeSprite(it);
    const [w, h] = [it.sprite.scale.x * camera.projectionMatrix.elements[0], it.sprite.scale.y * camera.projectionMatrix.elements[5]];
    if (taken.some((o) => Math.abs(o.x - p.x) < (o.w + w) / 2 && Math.abs(o.y - p.y) < (o.h + h) / 2)) return false;
    taken.push({ x: p.x, y: p.y, w, h });
    return true;
  }

  makeSprite(item) {
    const font = '700 40px system-ui, sans-serif';
    const cv = document.createElement('canvas');
    const g = cv.getContext('2d');
    g.font = font;
    const w = Math.ceil(g.measureText(item.name).width) + 36;
    const h = 60;
    cv.width = w;
    cv.height = h;
    g.font = font;
    g.fillStyle = 'rgba(28, 72, 42, 0.92)'; // street-sign green
    g.beginPath();
    g.roundRect(2, 2, w - 4, h - 4, 10);
    g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.9)';
    g.lineWidth = 3;
    g.stroke();
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(item.name, w / 2, h / 2 + 2);

    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, sizeAttenuation: false });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set((LABEL_HEIGHT * w) / h, LABEL_HEIGHT, 1);
    sprite.position.set(item.x, (item.y ?? 0) + LIFT, item.z);
    sprite.renderOrder = 10;
    sprite.visible = false;
    this.group.add(sprite);
    return sprite;
  }

  /** Shows the nearest labels that don't cover each other on screen. */
  update(x, z, camera) {
    const near = [];
    for (const it of this.items) {
      it.d = Math.hypot(it.x - x, it.z - z);
      if (it.d < SHOW_WITHIN) near.push(it);
      else if (it.sprite) it.sprite.visible = false;
    }
    // Those already shown go first, or they'd take turns.
    const rank = (it) => it.d - (it.sprite?.visible ? 20 : 0);
    near.sort((a, b) => rank(a) - rank(b));
    const taken = [];
    near.forEach((it) => {
      if (taken.length >= MAX_VISIBLE || !this.#claim(it, camera, taken)) {
        if (it.sprite) it.sprite.visible = false;
        return;
      }
      it.sprite.visible = true;
      it.sprite.material.opacity = 1 - Math.max(0, (it.d - FADE_FROM) / (SHOW_WITHIN - FADE_FROM));
    });
  }
}
