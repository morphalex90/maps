import * as THREE from 'three';
import { closestOnSegment } from './geo.js';

const MAX_SPEED = 150 / 3.6; // m/s
const AIR_DRAG = 0.004; // low enough that ACCEL still beats drag at MAX_SPEED
const MAX_REVERSE = -12;
const ACCEL = 14;
const BRAKE = 32;
const ROLL_DRAG = 3;
const STEER_RATE = 1.9;
const ROAD_LIFT = 0.22; // roads are drawn this far above the terrain

/** Arcade car. Model faces +Z; heading rotates around Y, forward = (sin h, 0, cos h). */
export class Car {
  radius = 1.9;
  speed = 0;
  heading = 0;
  pitch = 0;
  roll = 0;
  position = new THREE.Vector3();

  constructor() {
    this.object = new THREE.Group();
    this.object.rotation.order = 'YXZ'; // heading, then pitch, then roll
    const paint = new THREE.MeshStandardMaterial({ color: '#c8202a', roughness: 0.35, metalness: 0.4 });
    const glass = new THREE.MeshStandardMaterial({ color: '#1d2733', roughness: 0.1, metalness: 0.6 });
    const tire = new THREE.MeshStandardMaterial({ color: '#141414', roughness: 0.9 });

    const body = new THREE.Mesh(new THREE.BoxGeometry(2, 0.7, 4.4), paint);
    body.position.y = 0.75;
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.65, 2.2), glass);
    cabin.position.set(0, 1.42, -0.3);
    this.object.add(body, cabin);

    this.wheels = [];
    const wheelGeo = new THREE.CylinderGeometry(0.4, 0.4, 0.3, 14).rotateZ(Math.PI / 2);
    for (const [x, z] of [[-0.95, 1.4], [0.95, 1.4], [-0.95, -1.4], [0.95, -1.4]]) {
      const w = new THREE.Mesh(wheelGeo, tire);
      w.position.set(x, 0.4, z);
      this.wheels.push(w);
      this.object.add(w);
    }
    this.object.traverse((o) => {
      if (o.isMesh) o.castShadow = true;
    });
  }

  place(x, z, heading, y = 0) {
    this.position.set(x, y + ROAD_LIFT, z);
    this.heading = heading;
    this.speed = 0;
    this.sync();
  }

  update(dt, input, grid) {
    let s = this.speed;
    if (input.forward) s += (s < 0 ? BRAKE : ACCEL) * dt;
    else if (input.back) s -= (s > 0 ? BRAKE : ACCEL * 0.6) * dt;
    else s -= Math.sign(s) * Math.min(Math.abs(s), ROLL_DRAG * dt);
    if (input.handbrake) s -= Math.sign(s) * Math.min(Math.abs(s), BRAKE * 0.6 * dt);
    s -= s * Math.abs(s) * AIR_DRAG * dt;
    this.speed = Math.max(MAX_REVERSE, Math.min(MAX_SPEED, s));

    const steer = (input.left ? 1 : 0) - (input.right ? 1 : 0);
    const v = Math.abs(this.speed);
    const grip = Math.min(1, v / 6) / (1 + v / 35);
    this.heading += steer * STEER_RATE * grip * Math.sign(this.speed) * (input.handbrake ? 1.7 : 1) * dt;

    // Move in small substeps so fast cars can't tunnel through walls.
    const dist = this.speed * dt;
    const steps = Math.max(1, Math.ceil(Math.abs(dist) / 0.5));
    for (let i = 0; i < steps; i++) {
      this.position.x += Math.sin(this.heading) * (dist / steps);
      this.position.z += Math.cos(this.heading) * (dist / steps);
      this.collide(grid);
    }

    this.followGround(grid);
    for (const w of this.wheels) w.rotation.x += (this.speed * dt) / 0.4;
    this.sync();
  }

  /** Sit on the terrain or a bridge deck: height from 4 probes around the car, pitch/roll from their differences. */
  followGround(world) {
    if (!world.groundAt) return;
    const p = this.position;
    const cur = p.y - ROAD_LIFT; // lets the car drive under bridges without popping onto the deck
    const fx = Math.sin(this.heading);
    const fz = Math.cos(this.heading);
    const lx = fz; // car's left = local +X rotated by heading
    const lz = -fx;
    const hf = world.groundAt(p.x + fx * 1.6, p.z + fz * 1.6, cur);
    const hb = world.groundAt(p.x - fx * 1.6, p.z - fz * 1.6, cur);
    const hl = world.groundAt(p.x + lx * 0.9, p.z + lz * 0.9, cur);
    const hr = world.groundAt(p.x - lx * 0.9, p.z - lz * 0.9, cur);
    p.y = (hf + hb + hl + hr) / 4 + ROAD_LIFT;
    this.pitch = Math.atan2(hf - hb, 3.2);
    this.roll = Math.atan2(hl - hr, 1.8);
  }

  collide(grid) {
    const p = this.position;
    const r = this.radius;
    let crash = false;
    let scrape = false;
    grid.query(p.x, p.z, r, (seg) => {
      const [cx, cz] = closestOnSegment(p.x, p.z, seg.ax, seg.az, seg.bx, seg.bz);
      const dx = p.x - cx;
      const dz = p.z - cz;
      const d = Math.hypot(dx, dz);
      if (d >= r || d < 1e-6) return;
      const nx = dx / d;
      const nz = dz / d;
      p.x += nx * (r - d);
      p.z += nz * (r - d);
      const into = (Math.sin(this.heading) * nx + Math.cos(this.heading) * nz) * Math.sign(this.speed);
      if (into < -0.6 && Math.abs(this.speed) > 4) crash = true;
      else scrape = true;
    });
    if (crash) this.speed *= -0.25;
    else if (scrape) this.speed *= 0.985;
  }

  sync() {
    this.object.position.copy(this.position);
    this.object.rotation.set(-this.pitch, this.heading, this.roll);
  }
}
