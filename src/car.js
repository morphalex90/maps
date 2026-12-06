import * as THREE from 'three';
import { closestOnSegment } from './geo.js';
import { Exhaust, makeNosFlame } from './exhaust.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { build3000GT } from './carModel.js';

// Vehicle model: single-track ("bicycle") model with non-linear tyres, load transfer, a friction
// circle per axle, ABS brakes, a handbrake that locks the rear wheels, aero drag, rolling resistance
// and gravity on slopes. Tuned to a 1994–99 Mitsubishi 3000GT VR-4: 3.0 twin-turbo V6 (320 hp,
// 427 N·m), Getrag 6-speed (shifted automatically here), full-time AWD, active four-wheel steering.
// Body frame: x forward, y left; yaw rate r > 0 turns left (heading increases).

const G = 9.81;
const ROAD_LIFT = 0.22; // roads are drawn this far above the terrain
const STEP = 1 / 120; // fixed physics step (s)

// Chassis: 1,725 kg, 2,470 mm wheelbase, ~60/40 front/rear weight
const MASS = 1725; // kg
const INERTIA = 2750; // yaw inertia, kg·m²
const CG_FRONT = 0.99; // CG to front axle (m)
const CG_REAR = 1.48; // CG to rear axle (m)
const WHEELBASE = CG_FRONT + CG_REAR;
const CG_HEIGHT = 0.5;
const WHEEL_R = 0.327; // 245/40ZR18
const TRACK = 1.56;

// Tyres: simplified Pacejka "magic formula", peak grip near 7° of slip
const MU_FRONT = 1.02; // dry asphalt, 245-section performance tyres
const MU_REAR = 1.1; // a little more rear grip + stiffer rear tyres = mild understeer, like road cars
const MU_SLIDE = 0.75; // locked / sliding wheel
const TYRE_B_FRONT = 12; // with C = 1.25: peak grip at ~8° of slip
const TYRE_B_REAR = 15; // ~6.5°
const TYRE_C = 1.25; // gentle fall-off past the peak (sliding tyres keep ~92% grip)
const ESC_SLIP = 0.07; // rad of rear slip before stability control cuts power
const PEAK_SLIP = 0.04; // rad: steering lock at speed lets the car just reach the grip limit
const LOW_SPEED = 3; // m/s: slip angles are computed against at least this speed (stability)

// Drivetrain: Getrag 6-speed (USDM 1994–99 ratios), 3.872 final drive, AWD
const GEARS = [3.266, 1.904, 1.241, 0.918, 0.733, 0.589];
const REVERSE_GEAR = 3.153;
const FINAL_DRIVE = 3.872;
const DRIVE_EFF = 0.82; // AWD drivetrain losses
const FRONT_SPLIT = 0.45; // share of drive torque to the front axle (viscous centre diff)
const IDLE_RPM = 750;
const REDLINE = 7000;
const UPSHIFT_RPM = 6600;
const DOWNSHIFT_RPM = 3000;
const SHIFT_TIME = 0.22; // s without drive torque while shifting
const TOP_SPEED = 250 / 3.6; // electronically limited
const TOP_REVERSE = 40 / 3.6;
// 6G72 twin-turbo at full boost: 427 N·m at 2,500 rpm, 320 hp (239 kW) at 6,000 rpm.
const TORQUE_CURVE = [[0, 260], [1000, 290], [2000, 380], [2500, 427], [4500, 420], [5500, 400], [6000, 380], [7000, 310]];
const BOOST_SHARE = 0.4; // part of that torque that needs the turbos spooled up
const SPOOL_TIME = 0.45; // s for the turbos to build boost

// Resistances and brakes
const DRAG = 0.5 * 1.2 * 0.33 * 1.95; // ½ρ·Cd·A (Cd 0.33)
const ROLLING = 0.013;
const BRAKE_FORCE = MASS * G * 1.3; // more than grip allows: ABS limits it
const BRAKE_FRONT = 0.7; // brake bias (nose-heavy car)
const HANDBRAKE_FORCE = 0.5 * MASS * G;

// Steering (keyboard): smoothed, with less lock at speed like a real driver would use
const MAX_STEER = 0.55; // rad at the wheels, parking speed
const REAR_STEER_MAX = (1.5 * Math.PI) / 180; // active 4WS: rear wheels steer up to 1.5° with the fronts
const REAR_STEER_FROM = 50 / 3.6; // ...above this speed
const STEER_SPEED = 2.6; // rad/s towards the target
const STEER_RETURN = 4.5; // rad/s back to centre

// Suspension (visual body motion)
const PITCH_PER_G = 0.05; // rad of dive/squat per g
const ROLL_PER_G = 0.07; // rad of body roll per g
const SPRING = 60;
const DAMPING = 11;

// NOS (nitrous): a short burst of extra power that also lifts the speed limiter
const NOS_POWER = 1.7; // engine torque multiplier while boosting
const NOS_TOP_SPEED = 285 / 3.6;
const NOS_DURATION = 5; // s of boost in a full bottle
const NOS_REFILL = 25; // s to refill an empty bottle
const NOS_REFILL_DELAY = 1.5; // s after use before it starts refilling

// Collision: two circles along the body (front and rear half)
const HIT_RADIUS = 0.95;
const HIT_OFFSETS = [0.95, -1.55];
const RESTITUTION = 0.25;
const SUSPENSION_TRAVEL = 0.12; // m the wheels can drop before they leave the road

export class Car {
  position = new THREE.Vector3();
  heading = 0; // world yaw; forward = (sin h, 0, cos h)
  vx = 0; // forward speed (m/s, body frame)
  vy = 0; // lateral speed (left +)
  yawRate = 0;
  steer = 0; // road-wheel angle (rad, left +)
  throttle = 0;
  brake = 0;
  gear = 1; // 1..6, -1 = reverse
  spool = 0; // turbo boost 0..1
  rearSteer = 0;
  rpm = IDLE_RPM;
  shiftTimer = 0;
  groundPitch = 0; // slope under the car (nose up +)
  groundRoll = 0; // left side up +
  ax = 0; // body-frame accelerations, for the suspension
  ay = 0;
  bodyPitch = 0;
  bodyPitchVel = 0;
  bodyRoll = 0;
  bodyRollVel = 0;
  accumulator = 0;
  nos = 1; // bottle level 0..1
  nosActive = false;
  nosIdle = 0; // s since NOS was last used
  handbrakeLocked = false;
  vz = 0; // vertical speed (m/s, world up)
  airborne = false; // beyond suspension travel: no tyre grip
  flying = false;
  airPitch = 0;
  airRoll = 0;
  airTime = 0;
  landingImpact = 0;
  lastGear = 1;

  constructor() {
    this.object = new THREE.Group(); // follows the ground
    this.object.rotation.order = 'YXZ'; // heading, then pitch, then roll
    this.body = new THREE.Group(); // sprung mass: leans on the suspension
    this.object.add(this.body);

    const tire = new THREE.MeshStandardMaterial({ color: '#141414', roughness: 0.9 });
    const model = build3000GT({ frontAxle: CG_FRONT, rearAxle: CG_REAR, wheelR: WHEEL_R });
    this.body.add(model.group);
    this.brakeLightMat = model.brakeLightMat;
    this.pipes = model.pipes;

    // Wheels: a pivot (steering, around Y) holding the wheel (spinning, around X): tyre with tread
    // blocks and a five-spoke alloy rim on the outer face, so the rotation is visible.
    this.wheels = [];
    this.frontPivots = [];
    const parts = wheelParts();
    const rimMat = new THREE.MeshStandardMaterial({ color: '#c9ccd1', roughness: 0.3, metalness: 0.85 });
    const darkMat = new THREE.MeshStandardMaterial({ color: '#2b2d31', roughness: 0.7, metalness: 0.3 });
    for (const [x, z] of [[-TRACK / 2, CG_FRONT], [TRACK / 2, CG_FRONT], [-TRACK / 2, -CG_REAR], [TRACK / 2, -CG_REAR]]) {
      const pivot = new THREE.Group();
      pivot.position.set(x, WHEEL_R, z);
      const w = new THREE.Group();
      w.add(new THREE.Mesh(parts.tyre, tire), new THREE.Mesh(parts.rim, rimMat), new THREE.Mesh(parts.dark, darkMat));
      if (x < 0) w.children.forEach((m) => (m.rotation.y = Math.PI)); // rim faces outwards on both sides
      w.rear = z < 0;
      pivot.add(w);
      this.object.add(pivot);
      this.wheels.push(w);
      if (z > 0) this.frontPivots.push(pivot);
      else (this.rearPivots ??= []).push(pivot);
    }
    // Exhaust: twin tailpipes on the body, smoke particles in the world, NOS flames at the pipes.
    this.flames = this.pipes.map((p) => {
      const f = makeNosFlame();
      f.position.copy(p);
      this.body.add(f);
      return f;
    });
    this.exhaust = new Exhaust(); // add exhaust.object to the scene

    for (const w of this.wheels) w.traverse((o) => (o.castShadow = o.isMesh));
    for (const f of this.flames) f.traverse((o) => (o.castShadow = false));
  }

  /** Signed forward speed (m/s). */
  get speed() {
    return this.vx;
  }

  place(x, z, heading, y = 0) {
    this.position.set(x, y + ROAD_LIFT, z);
    this.heading = heading;
    this.vx = this.vy = this.yawRate = this.steer = 0;
    this.gear = 1;
    this.shiftTimer = 0;
    this.bodyPitch = this.bodyRoll = this.bodyPitchVel = this.bodyRollVel = 0;
    this.nos = 1;
    this.nosActive = false;
    this.spool = 0;
    this.vz = 0;
    this.airborne = false;
    this.flying = false;
    this.lastTarget = undefined;
    this.sync();
  }

  update(dt, input, world) {
    this.accumulator = Math.min(this.accumulator + dt, 0.1);
    while (this.accumulator >= STEP) {
      this.step(STEP, input, world);
      this.accumulator -= STEP;
    }
    this.suspension(dt);
    for (const w of this.wheels) {
      if (w.rear && this.handbrakeLocked) continue; // locked by the handbrake
      w.rotation.x += (this.vx * dt) / WHEEL_R;
    }
    for (const p of this.frontPivots) p.rotation.y = this.steer;
    for (const p of this.rearPivots) p.rotation.y = this.rearSteer;
    this.brakeLightMat.emissive.setHex(this.brake > 0.05 || input.handbrake ? 0xff1a1a : 0x000000);
    this.sync();
    this.updateExhaust(dt);
  }

  /** Smoke from the tailpipe (more under load, a puff on each shift) and the NOS flame. */
  updateExhaust(dt) {
    this.object.updateMatrixWorld(true);
    const sh = Math.sin(this.heading);
    const ch = Math.cos(this.heading);
    _v3.set(sh * this.vx + ch * this.vy, 0, ch * this.vx - sh * this.vy);
    const load = this.throttle * (0.4 + 0.6 * Math.min(1, this.rpm / REDLINE));
    const shifted = this.gear !== this.lastGear && this.throttle > 0.3;
    this.lastGear = this.gear;
    const share = 1 / this.pipes.length;
    for (const pipe of this.pipes) {
      const origin = this.body.localToWorld(_v1.copy(pipe));
      const back = this.body.localToWorld(_v2.copy(pipe).setZ(pipe.z - 1)).sub(origin).normalize();
      if (shifted) this.exhaust.emit(1, 4, origin, back, 3, _v3, { opacity: 0.45, grow: 1.4, color: 0x8c8c8c });
      if (this.nosActive) {
        this.exhaust.emit(dt, 40 * share, origin, back, 8, _v3, { opacity: 0.14, grow: 1.2, color: 0xd6e2f5 });
      } else {
        this.exhaust.emit(dt, (8 + 55 * load) * share, origin, back, 1.5 + 4 * load, _v3, { opacity: 0.12 + 0.28 * load, color: 0xb4b4b4 });
      }
    }
    this.exhaust.update(dt);

    for (const flame of this.flames) {
      flame.visible = this.nosActive;
      if (this.nosActive) flame.scale.set(1 + Math.random() * 0.2, 1 + Math.random() * 0.2, 0.8 + Math.random() * 0.5);
    }
  }

  step(h, input, world) {
    this.controls(h, input);
    const { vx, vy, yawRate: r } = this;
    const speed = Math.hypot(vx, vy);

    // --- Axle loads with longitudinal weight transfer (from last step's acceleration) ---
    const transfer = (MASS * this.ax * CG_HEIGHT) / WHEELBASE;
    // In the air the tyres carry no load: no grip, drive, brakes or steering.
    const onGround = !this.airborne;
    const contact = onGround ? 1 : 0;
    const loadF = contact * Math.max(0, (MASS * G * CG_REAR) / WHEELBASE - transfer);
    const loadR = contact * Math.max(0, (MASS * G * CG_FRONT) / WHEELBASE + transfer);

    // --- Longitudinal forces ---
    const dir = Math.abs(vx) > 0.05 ? Math.sign(vx) : 0;
    // NOS: needs throttle in a forward gear; drains while held, refills after a pause.
    this.nosActive = !!input.nos && this.nos > 0 && this.gear > 0 && this.throttle > 0.5;
    if (this.nosActive) {
      this.nos = Math.max(0, this.nos - h / NOS_DURATION);
      this.nosIdle = 0;
    } else if ((this.nosIdle += h) > NOS_REFILL_DELAY) {
      this.nos = Math.min(1, this.nos + h / NOS_REFILL);
    }
    // Full-time AWD: torque split front/rear, each axle held just under its grip (traction control);
    // stability control eases the power when the rear starts to slide (off with the handbrake).
    const drive = this.driveForce(vx, h);
    const rearSlip = Math.abs(Math.atan2(vy - CG_REAR * r, Math.max(Math.abs(vx), LOW_SPEED)));
    let esc = 1;
    if (!input.handbrake && rearSlip > ESC_SLIP) esc = Math.max(0.2, 1 - (rearSlip - ESC_SLIP) * 8);
    const clamp = (f, lim) => Math.max(-lim, Math.min(lim, f));
    // Torque the front can't use goes rearwards and vice versa (viscous coupling), within grip.
    const limF = MU_FRONT * loadF * 0.85 * esc;
    const limR = MU_REAR * loadR * 0.85 * esc;
    let driveF = clamp(drive * FRONT_SPLIT, limF);
    let driveR = clamp(drive - driveF, limR);
    driveF = clamp(drive - driveR, limF);
    // Brakes oppose motion; ABS keeps each axle just below its grip limit so the car still steers.
    let brakeF = this.brake * BRAKE_FORCE * BRAKE_FRONT;
    let brakeR = this.brake * BRAKE_FORCE * (1 - BRAKE_FRONT);
    brakeF = Math.min(brakeF, MU_FRONT * loadF * 0.97);
    brakeR = Math.min(brakeR, MU_REAR * loadR * 0.97);
    // Don't let brakes reverse the car within one step.
    const stopForce = (Math.abs(vx) * MASS) / h;
    const totalBrake = brakeF + brakeR;
    if (totalBrake > stopForce) {
      brakeF *= stopForce / totalBrake;
      brakeR *= stopForce / totalBrake;
    }
    let fxF = driveF - dir * brakeF;
    let fxR = driveR - dir * brakeR;

    // --- Tyre lateral forces (in each wheel's frame) ---
    const tyre = (vLong, vLat, load, fx, mu, stiffness) => {
      const slip = Math.atan2(vLat, Math.max(Math.abs(vLong), LOW_SPEED));
      const limit = mu * load;
      const fxClamped = Math.max(-limit, Math.min(limit, fx));
      const latLimit = Math.sqrt(Math.max(0, limit * limit - fxClamped * fxClamped)); // friction circle
      return { fy: -latLimit * Math.sin(TYRE_C * Math.atan(stiffness * slip)), fx: fxClamped };
    };

    // Front: wheel velocity rotated into the steered wheel frame.
    const cs = Math.cos(this.steer);
    const sn = Math.sin(this.steer);
    const fvx = vx;
    const fvy = vy + CG_FRONT * r;
    const front = tyre(fvx * cs + fvy * sn, -fvx * sn + fvy * cs, loadF, fxF, MU_FRONT, TYRE_B_FRONT);
    const FxF = front.fx * cs - front.fy * sn;
    const FyF = front.fx * sn + front.fy * cs;

    // Rear: handbrake locks the wheels; a locked tyre slides, its force opposing the patch velocity.
    const rvx = vx;
    const rvy = vy - CG_REAR * r;
    let FxR;
    let FyR;
    this.handbrakeLocked = !!input.handbrake && Math.abs(vx) > 0.5;
    if (this.handbrakeLocked) {
      const v = Math.hypot(rvx, rvy) || 1;
      const f = Math.min(MU_SLIDE * loadR, HANDBRAKE_FORCE, (v * MASS * 0.5) / h);
      FxR = (-rvx / v) * f;
      FyR = (-rvy / v) * f;
    } else {
      // Active 4WS: at speed the rear wheels steer a little with the fronts (calmer lane changes).
      const rc = Math.cos(this.rearSteer);
      const rs = Math.sin(this.rearSteer);
      const rear = tyre(rvx * rc + rvy * rs, -rvx * rs + rvy * rc, loadR, fxR, MU_REAR, TYRE_B_REAR);
      FxR = rear.fx * rc - rear.fy * rs;
      FyR = rear.fx * rs + rear.fy * rc;
    }

    // --- Resistances and gravity on slopes ---
    const drag = DRAG * speed;
    let Fx = FxF + FxR - drag * vx - contact * ROLLING * MASS * G * Math.tanh(vx * 2);
    let Fy = FyF + FyR - drag * vy;
    Fx -= contact * MASS * G * Math.sin(this.groundPitch);
    Fy -= contact * MASS * G * Math.sin(this.groundRoll);

    // --- Integrate (body frame, so include the rotating-frame terms) ---
    this.ax = Fx / MASS;
    this.ay = Fy / MASS;
    let nvx = vx + (this.ax + r * vy) * h;
    let nvy = vy + (this.ay - r * vx) * h;
    let nr = r + ((CG_FRONT * FyF - CG_REAR * FyR) / INERTIA) * h;
    if (!onGround) nr *= Math.exp(-0.3 * h); // a spinning car keeps spinning in the air (slight air damping)

    // Parking speeds: tyre slip is ill-defined, so blend to rolling without sliding.
    const kin = Math.min(1, Math.abs(nvx) / LOW_SPEED);
    if (kin < 1 && !input.handbrake && onGround) {
      const rKin = (nvx * Math.tan(this.steer)) / WHEELBASE;
      nr = nr * kin + rKin * (1 - kin);
      nvy *= kin;
    }
    // Stopped with no throttle: stay put (the brakes / rolling resistance hold the car).
    if (onGround && Math.abs(nvx) < 0.05 && this.throttle < 0.01 && Math.abs(this.groundPitch) < 0.25) nvx = 0;

    this.vx = nvx;
    this.vy = nvy;
    this.yawRate = nr;
    this.heading += nr * h;

    // --- Move in world space and resolve collisions ---
    const sh = Math.sin(this.heading);
    const ch = Math.cos(this.heading);
    // forward = (sin h, cos h), left = (cos h, -sin h)
    this.position.x += (sh * this.vx + ch * this.vy) * h;
    this.position.z += (ch * this.vx - sh * this.vy) * h;
    this.collide(world);
    this.vertical(h, world);
  }

  /**
   * Vertical motion: the car rides the surface while gravity can keep it there; when the road falls
   * away faster (a crest or ramp at speed) it flies a ballistic arc and lands on the suspension.
   */
  vertical(h, world) {
    const p = this.position;
    const ground = this.probeGround(world);
    const target = ground + ROAD_LIFT;
    const prevY = p.y;
    const wasAirborne = this.airborne;
    const wasFlying = this.flying;
    this.vz -= G * h;
    let y = prevY + this.vz * h;
    if (y <= target) {
      // Touching down / riding the road: vertical speed becomes the surface's, from the slope under
      // the wheelbase (like a real suspension, a step in the data reads as a short ramp, not a launch).
      const maxVz = Math.hypot(this.vx, this.vy) * 0.6 + 1;
      const slopeVz = this.vx * Math.tan(this.groundPitch) + this.vy * Math.tan(this.groundRoll);
      const surfaceVz = Math.max(-maxVz, Math.min(maxVz, slopeVz));
      const impact = surfaceVz - this.vz; // how hard the ground pushed back
      if (wasFlying && impact > 2) this.land(impact);
      this.vz = surfaceVz;
      y = target;
    }
    p.y = y;
    this.lastTarget = target;
    this.flying = y > target; // wheels off the surface at all
    // Suspension travel keeps the tyres on the road over small bumps.
    this.airborne = y - target > SUSPENSION_TRAVEL;
    if (this.airborne && !wasAirborne) {
      this.airPitch = this.groundPitch; // leaves the ramp at the ramp's angle
      this.airRoll = this.groundRoll;
      this.airTime = 0;
    }
    if (this.airborne) {
      this.airTime += h;
      // Nose drops slowly in flight (the heavier front and the springs pushing off the lip).
      this.airPitch = Math.max(-0.6, this.airPitch - 0.35 * h);
      this.airRoll *= 1 - 0.5 * h;
    }
  }

  /** Landing: the springs compress (body kick), a hard landing scrubs some speed. */
  land(impact) {
    this.bodyPitchVel -= Math.min(impact, 12) * 0.1; // springs compress: the nose dips
    this.bodyRollVel += (Math.random() - 0.5) * Math.min(impact, 12) * 0.05;
    if (impact > 5) {
      this.vx *= 1 - Math.min(0.15, (impact - 5) * 0.02);
      this.vy *= 0.8;
    }
    this.landingImpact = impact; // read (and cleared) by the audio
  }

  /** Keyboard -> smoothed throttle, brake, steering and gear selection. */
  controls(h, input) {
    const moving = Math.abs(this.vx) > 0.8;
    // Forward key: accelerate (or brake when rolling backwards). Back key: brake, then reverse.
    let wantThrottle = 0;
    let wantBrake = 0;
    if (input.forward) {
      if (this.gear < 0 && moving) wantBrake = 1;
      else {
        if (this.gear < 0) this.gear = 1;
        wantThrottle = 1;
      }
    } else if (input.back) {
      if (this.gear > 0 && this.vx > 0.8) wantBrake = 1;
      else {
        this.gear = -1;
        wantThrottle = 0.7;
      }
    }
    if (!input.forward && !input.back && !moving && this.gear < 0) this.gear = 1;
    const ramp = (cur, target, up, down) => (target > cur ? Math.min(target, cur + up * h) : Math.max(target, cur - down * h));
    this.throttle = ramp(this.throttle, wantThrottle, 4, 8);
    this.brake = ramp(this.brake, wantBrake, 6, 10);

    // Steering lock shrinks with speed (a real driver uses small inputs on the motorway): full key
    // = the angle that just reaches the grip limit, so the car corners hard without ploughing.
    // The handbrake allows full lock for slides.
    const v = Math.abs(this.vx);
    const lock = input.handbrake ? MAX_STEER : Math.min(MAX_STEER, (WHEELBASE * MU_FRONT * G) / Math.max(v * v, 1) + PEAK_SLIP);
    const target = ((input.left ? 1 : 0) - (input.right ? 1 : 0)) * lock;
    const rate = target === 0 || Math.sign(target) !== Math.sign(this.steer) ? STEER_RETURN : STEER_SPEED;
    this.steer = ramp(this.steer, target, rate * (0.4 + 0.6 * lock / MAX_STEER), rate);
    const fade = Math.max(0, Math.min(1, (v - REAR_STEER_FROM) / 8));
    this.rearSteer = Math.max(-REAR_STEER_MAX, Math.min(REAR_STEER_MAX, this.steer * 0.25)) * fade;

    this.shift(h);
  }

  /** Automatic gearbox. */
  shift(h) {
    if (this.shiftTimer > 0) {
      this.shiftTimer -= h;
      return;
    }
    if (this.gear < 1) return;
    const rpmIn = (g) => (Math.abs(this.vx) / WHEEL_R) * GEARS[g - 1] * FINAL_DRIVE * (60 / (2 * Math.PI));
    // Shift points follow the throttle like a real automatic: early and smooth when cruising,
    // high revs at full throttle; kick-down when flooring it at low revs.
    const up = this.vx >= TOP_SPEED - 0.3 ? 3000 : 2400 + (UPSHIFT_RPM - 2400) * this.throttle;
    const down = 1300 + (DOWNSHIFT_RPM - 1300) * this.throttle;
    if (this.gear < GEARS.length && rpmIn(this.gear) > up) {
      this.gear++;
      this.shiftTimer = SHIFT_TIME;
    } else if (this.gear > 1 && rpmIn(this.gear) < down && rpmIn(this.gear - 1) < UPSHIFT_RPM - 600) {
      this.gear--;
      this.shiftTimer = SHIFT_TIME * 0.6;
    }
  }

  /** Engine force at the rear wheels for the current gear and throttle. */
  driveForce(vx, h) {
    // Turbos build boost while the throttle is held, and lose it when lifting.
    this.spool += ((this.throttle * Math.min(1, this.rpm / 3000)) - this.spool) * Math.min(1, h / SPOOL_TIME);
    const ratio = (this.gear < 0 ? REVERSE_GEAR : GEARS[this.gear - 1]) * FINAL_DRIVE;
    const wheelRpm = (Math.abs(vx) / WHEEL_R) * (60 / (2 * Math.PI));
    // Pulling away the clutch slips, so the engine revs above road speed until it bites.
    this.rpm = Math.max(IDLE_RPM + this.throttle * 2000, wheelRpm * ratio);
    if (this.shiftTimer > 0 || this.throttle <= 0) return 0;
    if (this.rpm >= REDLINE) return 0; // rev limiter
    if (this.gear < 0 && -vx > TOP_REVERSE) return 0;
    if (vx >= (this.nosActive ? NOS_TOP_SPEED : TOP_SPEED)) return 0; // speed limiter (NOS overrides it)
    const boost = this.nosActive ? NOS_POWER : 1;
    const torque = torqueAt(this.rpm) * (1 - BOOST_SHARE + BOOST_SHARE * this.spool);
    const force = (torque * ratio * DRIVE_EFF * this.throttle * boost) / WHEEL_R;
    return this.gear < 0 ? -force : force;
  }

  /** Sprung body: dives under braking, squats under power, leans in corners. */
  suspension(dt) {
    const targetPitch = (this.ax / G) * PITCH_PER_G; // accelerating: nose up
    const targetRoll = (-this.ay / G) * ROLL_PER_G; // turning left (ay > 0): body leans right
    const k = Math.min(dt, 0.05);
    this.bodyPitchVel += (SPRING * (targetPitch - this.bodyPitch) - DAMPING * this.bodyPitchVel) * k;
    this.bodyPitch += this.bodyPitchVel * k;
    this.bodyRollVel += (SPRING * (targetRoll - this.bodyRoll) - DAMPING * this.bodyRollVel) * k;
    this.bodyRoll += this.bodyRollVel * k;
    this.body.rotation.set(-this.bodyPitch, 0, this.bodyRoll, 'YXZ');
  }

  /** Ground (terrain or bridge deck) under the car from 4 probes; also the slope pitch/roll. */
  probeGround(world) {
    if (!world.groundAt) return this.position.y - ROAD_LIFT;
    const p = this.position;
    // Only surfaces at or below the car count (it can pass under bridges, not snap up onto them).
    const cur = p.y - ROAD_LIFT;
    const fx = Math.sin(this.heading);
    const fz = Math.cos(this.heading);
    const lx = fz; // car's left
    const lz = -fx;
    const hf = world.groundAt(p.x + fx * 1.6, p.z + fz * 1.6, cur);
    const hb = world.groundAt(p.x - fx * 1.6, p.z - fz * 1.6, cur);
    const hl = world.groundAt(p.x + lx * 0.9, p.z + lz * 0.9, cur);
    const hr = world.groundAt(p.x - lx * 0.9, p.z - lz * 0.9, cur);
    this.groundPitch = Math.atan2(hf - hb, 3.2);
    this.groundRoll = Math.atan2(hl - hr, 1.8);
    return (hf + hb + hl + hr) / 4;
  }

  /** Two circles along the body; on impact the velocity into the wall bounces back a little. */
  collide(world) {
    const sh = Math.sin(this.heading);
    const ch = Math.cos(this.heading);
    for (const off of HIT_OFFSETS) {
      const p = this.position;
      const cx = p.x + sh * off;
      const cz = p.z + ch * off;
      let nx = 0;
      let nz = 0;
      let depth = 0;
      world.query(cx, cz, HIT_RADIUS, (seg) => {
        const [qx, qz] = closestOnSegment(cx, cz, seg.ax, seg.az, seg.bx, seg.bz);
        const dx = cx - qx;
        const dz = cz - qz;
        const d = Math.hypot(dx, dz);
        if (d >= HIT_RADIUS || d < 1e-6) return;
        if (HIT_RADIUS - d > depth) {
          depth = HIT_RADIUS - d;
          nx = dx / d;
          nz = dz / d;
        }
      });
      if (!depth) continue;
      p.x += nx * depth;
      p.z += nz * depth;

      // Velocity of this point (world), split into normal and tangential parts.
      const lever = off; // along the body axis
      const lat = this.vy + this.yawRate * lever; // yaw adds sideways speed at the ends of the car
      const wx = sh * this.vx + ch * lat;
      const wz = ch * this.vx - sh * lat;
      const vn = wx * nx + wz * nz;
      if (vn >= 0) continue; // already separating
      // Impulse along the normal (point mass + rotation about the CG), plus scraping friction.
      const impulse = -(1 + RESTITUTION) * vn;
      const ix = nx * impulse;
      const iz = nz * impulse;
      const fwd = ix * sh + iz * ch;
      const left = ix * ch - iz * sh;
      const share = 0.6; // part of the impulse that changes linear velocity (rest spins the car)
      this.vx += fwd * share;
      this.vy += left * share;
      this.yawRate += ((left * lever) / (INERTIA / MASS)) * (1 - share) * 0.5;
      this.vx *= 0.97; // scraping along walls costs speed
      this.vy *= 0.9;
    }
  }

  sync() {
    this.object.position.copy(this.position);
    const pitch = this.airborne ? this.airPitch : this.groundPitch;
    const roll = this.airborne ? this.airRoll : this.groundRoll;
    this.object.rotation.set(-pitch, this.heading, roll);
  }
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

/** Wheel geometry around the X axis, rim on the +X face: { tyre, rim, dark } merged geometries. */
function wheelParts() {
  const R = WHEEL_R;
  const W = 0.245; // tyre width
  const alongX = (g) => g.rotateZ(Math.PI / 2);
  const spin = (g, a) => g.rotateX(a);
  // Tyre with tread blocks (they show the rotation in silhouette too).
  const tyre = [alongX(new THREE.CylinderGeometry(R - 0.015, R - 0.015, W, 24))];
  for (let k = 0; k < 28; k++) tyre.push(spin(new THREE.BoxGeometry(W * 0.8, 0.02, 0.035).translate(0, R - 0.017, 0), (k / 28) * Math.PI * 2)); // road tread
  // Alloy rim: lip ring, five spokes, hub with lug nuts.
  const face = W / 2 + 0.005;
  const rim = [alongX(new THREE.CylinderGeometry(0.23, 0.23, 0.04, 24, 1, true)).translate(face - 0.02, 0, 0)];
  rim.push(alongX(new THREE.TorusGeometry(0.22, 0.014, 6, 24)).rotateZ(-Math.PI / 2).rotateY(Math.PI / 2).translate(face, 0, 0));
  for (let k = 0; k < 5; k++) rim.push(spin(new THREE.BoxGeometry(0.035, 0.18, 0.075).translate(face, 0.12, 0), (k / 5) * Math.PI * 2));
  rim.push(alongX(new THREE.CylinderGeometry(0.05, 0.055, 0.05, 12)).translate(face, 0, 0));
  // Dark inner disc behind the spokes, lug nuts.
  const dark = [alongX(new THREE.CylinderGeometry(0.22, 0.22, 0.01, 24)).translate(face - 0.025, 0, 0)];
  for (let k = 0; k < 5; k++) dark.push(spin(new THREE.BoxGeometry(0.02, 0.018, 0.018).translate(face + 0.03, 0.03, 0), (k / 5 + 0.1) * Math.PI * 2));
  const merge = (list) => {
    const m = mergeGeometries(list.map((g) => (g.index ? g.toNonIndexed() : g)));
    list.forEach((g) => g.dispose());
    return m;
  };
  return { tyre: merge(tyre), rim: merge(rim), dark: merge(dark) };
}

function torqueAt(rpm) {
  for (let i = 1; i < TORQUE_CURVE.length; i++) {
    const [r1, t1] = TORQUE_CURVE[i];
    if (rpm <= r1) {
      const [r0, t0] = TORQUE_CURVE[i - 1];
      return t0 + ((t1 - t0) * (rpm - r0)) / (r1 - r0);
    }
  }
  return TORQUE_CURVE[TORQUE_CURVE.length - 1][1];
}
