// Instrument cluster: rev counter dial with needle, N2O bar on the rim, gear, digital speed, odometer.
// Drawn on a small canvas; the odometer total is kept in localStorage.

const ODO_KEY = 'odometer-km';

export class Dashboard {
  constructor(canvas) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d');
    this.odo = parseFloat(localStorage.getItem(ODO_KEY)) || 0; // km
    this.saved = 0;
    this.last = null;
    this.needle = 0; // smoothed rpm
    this.resize();
    addEventListener('resize', () => this.resize());
    addEventListener('pagehide', () => this.save());
  }

  resize() {
    const css = this.canvas.clientWidth || 200;
    const dpr = Math.min(devicePixelRatio, 2);
    this.canvas.width = this.canvas.height = Math.round(css * dpr);
    this.scale = (css * dpr) / 200; // draw in a 200×200 space
  }

  /** Adds the distance driven since the last call (teleports such as respawn are ignored). */
  track(x, z) {
    if (this.last) {
      const d = Math.hypot(x - this.last[0], z - this.last[1]);
      if (d < 20) {
        this.odo += d / 1000;
      }
    }
    this.last = [x, z];
    if (this.odo - this.saved > 0.05) this.save();
  }

  save() {
    localStorage.setItem(ODO_KEY, this.odo.toFixed(3));
    this.saved = this.odo;
  }

  draw(dt, car) {
    const kmh = Math.abs(car.speed) * 3.6;
    // The needle shows revs (smoothed like a real gauge needle).
    this.needle += (car.rpm - this.needle) * Math.min(1, dt * 14);
    const REDLINE = car.spec.REDLINE;
    const MAX_RPM = (Math.ceil(REDLINE / 1000) + 1) * 1000; // dial ends one step past the redline
    const g = this.g;
    g.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    g.clearRect(0, 0, 200, 200);
    const cx = 104;
    const cy = 108;
    const R = 74; // tick ring
    // Tach sweep: 0 at the bottom, clockwise round the left and top, max at the right.
    const A0 = (100 * Math.PI) / 180;
    const SW = (250 * Math.PI) / 180;
    const ang = (rpm) => A0 + SW * Math.max(0, Math.min(1, rpm / MAX_RPM));
    const pt = (a, r) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];

    // Face: dark translucent disc with a soft rim.
    g.beginPath();
    g.arc(cx, cy, R + 10, 0, Math.PI * 2);
    const face = g.createRadialGradient(cx, cy, 8, cx, cy, R + 10);
    face.addColorStop(0, 'rgba(48,52,60,0.82)');
    face.addColorStop(0.75, 'rgba(22,24,30,0.82)');
    face.addColorStop(1, 'rgba(10,11,14,0.9)');
    g.fillStyle = face;
    g.fill();
    g.lineWidth = 1.5;
    g.strokeStyle = 'rgba(255,255,255,0.22)';
    g.stroke();

    // N2O: thick arc on the outer rim (left round to top-right), with a label tab at its end.
    const N0 = Math.PI; // 9 o'clock
    const N1 = (-38 * Math.PI) / 180; // towards 2 o'clock
    const nR = R + 16;
    g.lineCap = 'butt';
    g.lineWidth = 9;
    g.strokeStyle = 'rgba(8,24,34,0.75)';
    g.beginPath();
    g.arc(cx, cy, nR, N0, N1 + Math.PI * 2);
    g.stroke();
    if (car.nos > 0.005) {
      const end = N0 + (N1 + Math.PI * 2 - N0) * car.nos;
      const grad = g.createLinearGradient(cx - nR, cy, cx + nR, cy - nR);
      grad.addColorStop(0, '#0aa6d8');
      grad.addColorStop(1, car.nosActive ? '#d8f6ff' : '#2fd2ff');
      g.strokeStyle = grad;
      if (car.nosActive) {
        g.shadowColor = '#5fdcff';
        g.shadowBlur = 12;
      }
      g.beginPath();
      g.arc(cx, cy, nR, N0, end);
      g.stroke();
      g.shadowBlur = 0;
    }
    // Segment notches across the bar.
    g.strokeStyle = 'rgba(0,0,0,0.45)';
    g.lineWidth = 1;
    for (let k = 1; k < 20; k++) {
      const a = N0 + ((N1 + Math.PI * 2 - N0) * k) / 20;
      const [x0, y0] = pt(a, nR - 4.5);
      const [x1, y1] = pt(a, nR + 4.5);
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
    }
    // Label tab.
    g.save();
    const [tx, ty] = pt(N1 + 0.02, nR);
    g.translate(tx, ty);
    g.rotate(N1 + Math.PI / 2 + 0.25);
    g.fillStyle = car.nosActive ? '#d8f6ff' : '#2fd2ff';
    g.beginPath();
    g.roundRect(-2, -7, 26, 14, 3);
    g.fill();
    g.fillStyle = '#062433';
    g.font = 'italic 800 10px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('N2O', 11, 0.5);
    g.restore();

    // Redline band on the outer edge of the dial.
    g.lineWidth = 5;
    g.strokeStyle = '#e53935';
    g.beginPath();
    g.arc(cx, cy, R + 4, ang(REDLINE), ang(MAX_RPM));
    g.stroke();

    // Ticks: major every 1000 rpm, minor every 500; italic numerals inside.
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let r = 0; r <= MAX_RPM; r += 250) {
      const a = ang(r);
      const major = r % 1000 === 0;
      const half = r % 500 === 0;
      const len = major ? 11 : half ? 7 : 4;
      const [x0, y0] = pt(a, R + 2 - len);
      const [x1, y1] = pt(a, R + 2);
      g.strokeStyle = r >= REDLINE ? '#ff6b61' : 'rgba(255,255,255,0.9)';
      g.lineWidth = major ? 2.4 : 1.2;
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      if (major) {
        const [lx, ly] = pt(a, R - 21);
        g.fillStyle = r >= REDLINE ? '#ff6b61' : '#fff';
        g.font = 'italic 700 14px system-ui, sans-serif';
        g.fillText(String(r / 1000), lx, ly);
      }
    }

    // Gear with a drive/reverse triangle, big italic speed, units.
    const reverse = car.gear < 0;
    const gear = reverse ? 'R' : Math.abs(car.speed) < 0.3 && !car.throttle ? 'N' : String(car.gear);
    const shiftCue = !reverse && car.rpm > car.spec.UPSHIFT_RPM - 300; // time to shift up (blinks)
    g.fillStyle = reverse ? '#ff6b61' : shiftCue && Math.floor(performance.now() / 120) % 2 ? '#ffffff' : '#9be35a';
    g.beginPath();
    if (reverse) {
      g.moveTo(cx + 18, cy + 12); g.lineTo(cx + 28, cy + 12); g.lineTo(cx + 23, cy + 20);
    } else {
      g.moveTo(cx + 23, cy + 11); g.lineTo(cx + 29, cy + 20); g.lineTo(cx + 17, cy + 20);
    }
    g.fill();
    g.fillStyle = '#fff';
    g.font = 'italic 800 15px system-ui, sans-serif';
    g.textAlign = 'left';
    g.fillText(gear, cx + 36, cy + 16);
    g.textAlign = 'right';
    g.font = 'italic 800 30px system-ui, sans-serif';
    g.fillText(String(Math.round(kmh)), cx + 60, cy + 40);
    g.font = 'italic 600 10px system-ui, sans-serif';
    g.fillStyle = 'rgba(255,255,255,0.85)';
    g.fillText('KM/H', cx + 57, cy + 58);
    g.font = '600 7px ui-monospace, monospace';
    g.fillStyle = 'rgba(255,255,255,0.45)';
    g.fillText(`ODO ${this.odo.toFixed(1)} km`, cx + 57, cy + 68);
    if (!car.assists) {
      g.fillStyle = '#ffb02e'; // traction / stability control off warning
      g.fillText('TCS OFF', cx + 57, cy + 77);
    }

    // Needle: white, tapered, with a short tail; dark hub on top.
    const a = ang(this.needle);
    const [nx, ny] = pt(a, R - 6);
    const [bx, by] = pt(a + Math.PI, 12);
    const px = -Math.sin(a) * 2.6;
    const py = Math.cos(a) * 2.6;
    g.fillStyle = '#f4f4f4';
    g.shadowColor = 'rgba(0,0,0,0.6)';
    g.shadowBlur = 4;
    g.beginPath();
    g.moveTo(bx + px, by + py);
    g.lineTo(nx, ny);
    g.lineTo(bx - px, by - py);
    g.closePath();
    g.fill();
    g.shadowBlur = 0;
    g.beginPath();
    g.arc(cx, cy, 9, 0, Math.PI * 2);
    const hub = g.createRadialGradient(cx - 2, cy - 2, 1, cx, cy, 9);
    hub.addColorStop(0, '#5a5f68');
    hub.addColorStop(1, '#16181c');
    g.fillStyle = hub;
    g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.35)';
    g.lineWidth = 1;
    g.stroke();
  }
}
