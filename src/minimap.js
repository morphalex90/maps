// Rotating circular minimap. Each loaded tile ships a pre-rendered image (drawn in the tile worker);
// each frame we draw the ones around the car, rotated so the car always points up.

const GROUND = '#e6e1d6';

// Zoom levels = diameter shown on the minimap, in meters.
const ZOOM_LEVELS = [120, 200, 320, 500, 800, 1200];
const DEFAULT_ZOOM = 2;

export class Minimap {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tiles = []; // [{ bitmap, bounds: { minE, maxE, minN, maxN } }]
    this.zoomIndex = DEFAULT_ZOOM;
    this.textWidths = new Map(); // label width cache (font is fixed)
    this.view = ZOOM_LEVELS[DEFAULT_ZOOM]; // animated toward the target level
    this.resize();
  }

  setTiles(tiles) {
    this.tiles = tiles;
  }

  /** dir = +1 zooms in, -1 zooms out. Returns false when already at the limit. */
  zoom(dir) {
    const next = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, this.zoomIndex - dir));
    if (next === this.zoomIndex) return false;
    this.zoomIndex = next;
    return true;
  }

  get canZoomIn() {
    return this.zoomIndex > 0;
  }

  get canZoomOut() {
    return this.zoomIndex < ZOOM_LEVELS.length - 1;
  }

  resize() {
    const dpr = Math.min(devicePixelRatio, 2);
    const css = this.canvas.clientWidth;
    this.canvas.width = this.canvas.height = Math.round(css * dpr);
    this.dpr = dpr;
  }

  /** x/z = car world position, heading = car heading, labels = [{ name, x, z }] in world x/z. */
  draw(x, z, heading, labels) {
    const { ctx, dpr } = this;
    const W = this.canvas.width;
    const r = W / 2;
    const target = ZOOM_LEVELS[this.zoomIndex];
    this.view += (target - this.view) * 0.2;
    if (Math.abs(target - this.view) < 0.5) this.view = target;
    const k = W / this.view; // screen px per meter
    const a = heading - Math.PI; // rotation that makes the car's forward point up
    const cos = Math.cos(a);
    const sin = Math.sin(a);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, W);
    ctx.save();
    ctx.beginPath();
    ctx.arc(r, r, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = GROUND;
    ctx.fillRect(0, 0, W, W);

    // Draw in world units: x = east, z = south. A tile image's top edge is its north (z = -maxN).
    ctx.translate(r, r);
    ctx.rotate(a);
    ctx.scale(k, k);
    ctx.translate(-x, -z);
    const reach = this.view * 0.75;
    for (const { bitmap, bounds: b } of this.tiles) {
      if (b.maxE < x - reach || b.minE > x + reach || -b.minN < z - reach || -b.maxN > z + reach) continue;
      ctx.drawImage(bitmap, b.minE, -b.maxN, b.maxE - b.minE, b.maxN - b.minN);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    // Street names, kept upright.
    ctx.font = `600 ${Math.round(10 * dpr)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3 * dpr;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.fillStyle = '#3b3f46';
    const maxD = this.view / 2;
    const lineH = 12 * dpr;
    // [x0, y0, x1, y1] boxes; starts with the player arrow. Labels come longest-street first, so main roads win.
    const placed = [[r - 10 * dpr, r - 11 * dpr, r + 10 * dpr, r + 9 * dpr]];
    for (const l of labels) {
      const dx = l.x - x;
      const dz = l.z - z;
      if (dx * dx + dz * dz > maxD * maxD) continue;
      const px = r + (dx * cos - dz * sin) * k;
      const py = r + (dx * sin + dz * cos) * k;
      // Skip names that would poke out of the circle.
      let w = this.textWidths.get(l.name);
      if (w === undefined) this.textWidths.set(l.name, (w = ctx.measureText(l.name).width));
      const half = w / 2;
      const ox = Math.abs(px - r) + half;
      const oy = Math.abs(py - r) + 6 * dpr;
      if (ox * ox + oy * oy > (r - 4 * dpr) ** 2) continue;
      // Skip names that would overlap one already drawn.
      const box = [px - half - 3 * dpr, py - lineH / 2, px + half + 3 * dpr, py + lineH / 2];
      if (placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
      placed.push(box);
      ctx.strokeText(l.name, px, py);
      ctx.fillText(l.name, px, py);
    }

    // Player arrow.
    const s = 7 * dpr;
    ctx.beginPath();
    ctx.moveTo(r, r - s * 1.3);
    ctx.lineTo(r + s, r + s);
    ctx.lineTo(r, r + s * 0.4);
    ctx.lineTo(r - s, r + s);
    ctx.closePath();
    ctx.fillStyle = '#d7262f';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2 * dpr;
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // North marker on the rim. World north = -z; rotated into minimap space.
    const nx = r + sin * (r - 11 * dpr);
    const ny = r - cos * (r - 11 * dpr);
    ctx.beginPath();
    ctx.arc(nx, ny, 8 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = '#23272e';
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${Math.round(10 * dpr)}px system-ui, sans-serif`;
    // Center on the glyph's actual ink bounds; 'middle' baseline centers the em box, so caps sit low.
    ctx.textBaseline = 'alphabetic';
    const m = ctx.measureText('N');
    const gx = nx + (m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2;
    const gy = ny + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
    ctx.fillText('N', gx, gy);
    ctx.textBaseline = 'middle';
  }
}
