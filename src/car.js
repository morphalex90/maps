import * as THREE from 'three';
import { closestOnSegment } from './geo.js';
import { Exhaust, makeNosFlame } from './exhaust.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CARS } from './cars.js';

// Vehicle model: single-track ("bicycle") model with non-linear tyres, load transfer, a friction
// circle per axle, ABS brakes, a handbrake that locks the rear wheels, aero drag, rolling resistance
// and gravity on slopes; RWD / FWD / AWD drivetrains with an automatic gearbox, turbo spool, active
// rear steering. Each car's numbers (mass, gearing, engine, tyres, …) come from its spec in cars.js.
// Body frame: x forward, y left; yaw rate r > 0 turns left (heading increases).

const G = 9.81;
const ROAD_LIFT = 0.22; // roads are drawn this far above the terrain
const STEP = 1 / 120; // fixed physics step (s)


// Tyres: simplified Pacejka "magic formula", peak grip near 7° of slip
const MU_SLIDE = 0.75; // locked / sliding wheel
const TYRE_B_FRONT = 12; // with C = 1.25: peak grip at ~8° of slip
const TYRE_B_REAR = 15; // ~6.5°
const TYRE_C = 1.25; // gentle fall-off past the peak (sliding tyres keep ~92% grip)
const SLIDE_RATIO = 0.8; // a spinning tyre keeps this share of its peak grip
const ESC_SLIP = 0.07; // rad of rear slip before stability control cuts power
const ESC_YAW_MARGIN = 0.05; // rad/s of yaw overshoot stability control tolerates...
const ESC_BETA = 0.1; // ...and rad of body slip against the turn (oversteer)
const TRACTION_SHARE = 0.85; // share of an axle's grip traction control lets the drive use
const PEAK_SLIP = 0.04; // rad: steering lock at speed lets the car just reach the grip limit
const ABS_MAX_LAT = 0.8; // front ABS gives cornering at most this share of grip: brakes keep >= 60%
const ABS_REAR_MARGIN = 1.15; // rear ABS frees this much more cornering share than the front
const LOW_SPEED = 3; // m/s: slip angles are computed against at least this speed (stability)
// Low speeds: tyre slip is ill-defined, so up to this speed the car settles (at YAW_RESPONSE per s)
// on the path of a rolling car: yaw from the steering geometry, rear axle not slipping sideways.
const LOW_SPEED_BLEND_TO = 9;
const YAW_RESPONSE = 9;

// Drivetrain (shared); per-car gearing, engine and layout live in cars.js
const SHIFT_TIME = 0.22; // s without drive torque while shifting
const LIFT_THROTTLE = 0.05; // below this the engine brakes the car
const ENGINE_BRAKE_SHARE = 0.18; // engine braking torque as a share of peak torque, scaled by revs
// Pulling away the clutch slips: launch revs (share of redline at full throttle), share of the
// wheel-driven revs added on top until it bites, and the flywheel's rev time constant (s).
const LAUNCH_REV_SHARE = 0.2;
const CLUTCH_SLIP_SHARE = 0.5;
const REV_INERTIA = 0.15;

// Resistances and brakes
const ROLLING = 0.013;

// Steering (keyboard): smoothed, with less lock at speed like a real driver would use
const REAR_STEER_FROM = 50 / 3.6; // ...above this speed
const STEER_SPEED = 2.6; // rad/s towards the target
const STEER_RETURN = 4.5; // rad/s back to centre

// Suspension (visual body motion)
const PITCH_PER_G = 0.05; // rad of dive/squat per g
const ROLL_PER_G = 0.07; // rad of body roll per g
const MAX_LEAN_G = 1.2; // cornering load the body roll tops out at
const SPRING = 60;
const DAMPING = 11;

// NOS (nitrous): a short burst of extra power that also lifts the speed limiter
const NOS_POWER = 1.7; // engine torque multiplier while boosting
const NOS_DURATION = 5; // s of boost in a full bottle
const NOS_REFILL = 25; // s to refill an empty bottle
const NOS_REFILL_DELAY = 1.5; // s after use before it starts refilling

// Collision: circles along the body (front, rear and in between, so nothing thin slips through)
const RESTITUTION = 0.25;
const WALL_FRICTION = 0.3; // Coulomb friction scraping along a wall
const BODY_H = 1.25; // meters
const EJECT_SPEED = 6; // m/s at which a part of the car that is inside something is pushed out
const EJECT_REACH = [3, 10, 30]; // meters around it within which the way out is looked for
const BELLY = 0.15; // meters the wheels can hang below what the car's middle rests on
const LEDGE = 1.1; // steeper than this (rise over run) it isn't a slope but an edge
const WEDGED = { reach: 1.5, time: 4, tries: 0.8 }; // not getting further than reach (m) for time (s) while pushing forwards and backwards for tries (s) each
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
  rpm = 800;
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
  assists = true; // traction + stability control
  wheelspin = false; // a driven axle past its grip (assists off)
  pedal = 0; // throttle the driver asks for (before smoothing)
  vz = 0; // vertical speed (m/s, world up)
  airborne = false; // beyond suspension travel: no tyre grip
  flying = false;
  airPitch = 0;
  airRoll = 0;
  airTime = 0;
  landingImpact = 0; // m/s, of this frame (cleared by the main loop)
  wallImpact = 0; // the same for walls
  lastGear = 1;
  wedge = null; // where it last got to, see unwedge()
  rescued = false; // was just put back on a street (cleared by the main loop)
  free = null; // last place outside every building: { x, z, heading }

  constructor(spec = CARS[0]) {
    this.object = new THREE.Group(); // follows the ground
    this.object.rotation.order = 'YXZ'; // heading, then pitch, then roll
    this.body = new THREE.Group(); // sprung mass: leans on the suspension
    this.object.add(this.body);
    this.exhaust = new Exhaust(); // add exhaust.object to the scene
    this.setSpec(spec);
  }

  /** Switches to another car (spec from cars.js): rebuilds body and wheels, keeps position and speed. */
  setSpec(spec) {
    this.spec = spec;
    const S = spec;
    // Remove the previous car's visuals.
    for (const o of [...this.body.children, ...(this.pivots ?? [])]) {
      o.removeFromParent();
      o.traverse((m) => {
        m.geometry?.dispose();
        if (m.material && !m.material.shared) m.material.dispose?.();
      });
    }

    const model = S.build({ frontAxle: S.CG_FRONT, rearAxle: S.CG_REAR, wheelR: S.WHEEL_R });
    this.body.add(model.group);
    this.brakeLightMat = model.brakeLightMat;
    this.pipes = model.pipes;

    // Wheels: a pivot (steering, around Y) holding the wheel (spinning, around X): tyre with tread
    // blocks and a five-spoke alloy rim on the outer face, so the rotation is visible.
    this.wheels = [];
    this.pivots = [];
    this.frontPivots = [];
    this.rearPivots = [];
    const parts = wheelParts(S.WHEEL_R, S.TYRE_W);
    const tire = new THREE.MeshStandardMaterial({ color: '#141414', roughness: 0.9 });
    const rimMat = new THREE.MeshStandardMaterial({ color: model.rimColor ?? '#c9ccd1', roughness: 0.3, metalness: 0.85 });
    const darkMat = new THREE.MeshStandardMaterial({ color: '#2b2d31', roughness: 0.7, metalness: 0.3 });
    for (const [x, z] of [[-S.TRACK / 2, S.CG_FRONT], [S.TRACK / 2, S.CG_FRONT], [-S.TRACK / 2, -S.CG_REAR], [S.TRACK / 2, -S.CG_REAR]]) {
      const pivot = new THREE.Group();
      pivot.position.set(x, S.WHEEL_R, z);
      const w = new THREE.Group();
      w.add(new THREE.Mesh(parts.tyre, tire), new THREE.Mesh(parts.rim, rimMat), new THREE.Mesh(parts.dark, darkMat));
      if (x < 0) w.children.forEach((m) => (m.rotation.y = Math.PI)); // rim faces outwards on both sides
      w.rear = z < 0;
      pivot.add(w);
      this.object.add(pivot);
      this.pivots.push(pivot);
      this.wheels.push(w);
      (z > 0 ? this.frontPivots : this.rearPivots).push(pivot);
    }
    // Exhaust: tailpipes on the body, smoke particles in the world, NOS flames at the pipes.
    this.flames = this.pipes.map((p) => {
      const f = makeNosFlame();
      f.position.copy(p);
      this.body.add(f);
      return f;
    });
    for (const w of this.wheels) w.traverse((o) => (o.castShadow = o.isMesh));
    for (const f of this.flames) f.traverse((o) => (o.castShadow = false));

    if (this.gear > S.GEARS.length) this.gear = S.GEARS.length;
    this.rpm = Math.max(this.rpm, S.IDLE_RPM);
    this.sync();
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
    this.ax = this.ay = 0;
    this.wheelspin = false;
    this.vz = 0;
    this.airborne = false;
    this.flying = false;
    this.lastTarget = undefined;
    this.free = this.wedge = null;
    this.sync();
  }

  update(dt, input, world) {
    const S = this.spec;
    this.accumulator = Math.min(this.accumulator + dt, 0.1);
    while (this.accumulator >= STEP) {
      this.step(STEP, input, world);
      this.accumulator -= STEP;
    }
    this.unwedge(dt, world);
    this.suspension(dt);
    for (const w of this.wheels) {
      if (w.rear && this.handbrakeLocked) continue; // locked by the handbrake
      w.rotation.x += (this.vx * dt) / S.WHEEL_R;
    }
    for (const p of this.frontPivots) p.rotation.y = this.steer;
    for (const p of this.rearPivots) p.rotation.y = this.rearSteer;
    this.brakeLightMat.emissive.setHex(this.brake > 0.05 || input.handbrake ? 0xff1a1a : 0x000000);
    this.sync();
    this.updateExhaust(dt);
  }

  /** Dropped into a light well or between two houses there may be no way out: back to the nearest street. */
  unwedge(dt, world) {
    const p = this.position;
    const w = this.wedge;
    if (!w || Math.hypot(p.x - w.x, p.y - w.y, p.z - w.z) > WEDGED.reach) {
      this.wedge = { x: p.x, y: p.y, z: p.z, time: 0, ahead: 0, back: 0 };
      return;
    }
    if (this.pedal < 0.3) return;
    w.time += dt;
    w[this.gear < 0 ? 'back' : 'ahead'] += dt;
    if (w.time < WEDGED.time || Math.min(w.ahead, w.back) < WEDGED.tries) return;
    const spot = world.nearestRoad?.(p.x, p.z);
    this.wedge = null;
    if (!spot) return;
    this.place(spot.x, spot.z, spot.heading, spot.y);
    this.rescued = true;
  }

  /** Smoke from the tailpipe (more under load, a puff on each shift) and the NOS flame. */
  updateExhaust(dt) {
    const S = this.spec;
    this.object.updateMatrixWorld(true);
    const sh = Math.sin(this.heading);
    const ch = Math.cos(this.heading);
    _v3.set(sh * this.vx + ch * this.vy, 0, ch * this.vx - sh * this.vy);
    const load = this.throttle * (0.4 + 0.6 * Math.min(1, this.rpm / S.REDLINE));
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
    const S = this.spec;
    this.controls(h, input);
    const { vx, vy, yawRate: r } = this;
    const speed = Math.hypot(vx, vy);

    // --- Axle loads: static split, downforce, longitudinal weight transfer (smoothed acceleration) ---
    const transfer = (S.MASS * this.ax * S.CG_HEIGHT) / S.WHEELBASE;
    const downforce = S.LIFT * speed * speed;
    // In the air the tyres carry no load: no grip, drive, brakes or steering.
    const onGround = !this.airborne;
    const contact = onGround ? 1 : 0;
    const loadF = contact * Math.max(0, (S.MASS * G * S.CG_REAR) / S.WHEELBASE - transfer + downforce * 0.45);
    const loadR = contact * Math.max(0, (S.MASS * G * S.CG_FRONT) / S.WHEELBASE + transfer + downforce * 0.55);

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
    // Drive split front/rear. With the assists on, traction control holds each axle just under its
    // grip and stability control eases the power when the rear starts to slide (not on the
    // handbrake); with them off, demand past the grip spins the tyres.
    const drive = this.driveForce(vx, h);
    const rearSlip = Math.abs(Math.atan2(vy - S.CG_REAR * r, Math.max(Math.abs(vx), LOW_SPEED)));
    let esc = 1;
    if (this.assists && !input.handbrake && rearSlip > ESC_SLIP) esc = Math.max(0.2, 1 - (rearSlip - ESC_SLIP) * 8);
    const gripF = S.MU_FRONT * loadF;
    const gripR = S.MU_REAR * loadR;
    let driveF = drive * S.FRONT_SPLIT;
    let driveR = drive - driveF;
    if (S.FRONT_SPLIT > 0 && S.FRONT_SPLIT < 1) {
      // AWD centre coupling: torque one axle can't use goes to the other.
      const excess = (f, lim) => (Math.abs(f) > lim ? f - Math.sign(f) * lim : 0);
      const spareF = excess(driveF, gripF);
      const spareR = excess(driveR, gripR);
      driveF += spareR - spareF;
      driveR += spareF - spareR;
    }
    if (this.assists) {
      const clamp = (f, lim) => Math.max(-lim, Math.min(lim, f));
      driveF = clamp(driveF, gripF * TRACTION_SHARE * esc);
      driveR = clamp(driveR, gripR * TRACTION_SHARE * esc);
    }
    // Brakes oppose motion. ABS keeps each axle under its grip limit and, like real ABS easing off
    // at peak slip, leaves the share of the friction circle the axle needs for cornering (from its
    // slip angle), so the car still turns under braking. Straight-line stops keep full strength.
    const cs = Math.cos(this.steer);
    const sn = Math.sin(this.steer);
    const fvx = vx;
    const fvy = vy + S.CG_FRONT * r;
    const rvx = vx;
    const rvy = vy - S.CG_REAR * r;
    const latUse = (vLong, vLat, B) => {
      const slip = Math.atan2(vLat, Math.max(Math.abs(vLong), LOW_SPEED));
      return Math.min(1, Math.abs(Math.sin(TYRE_C * Math.atan(B * slip))));
    };
    const latF = Math.min(ABS_MAX_LAT, latUse(fvx * cs + fvy * sn, -fvx * sn + fvy * cs, TYRE_B_FRONT));
    const rc0 = Math.cos(this.rearSteer);
    const rs0 = Math.sin(this.rearSteer);
    // Rear keeps a bigger cornering margin than the front and may give up braking entirely
    // (EBD-style): under braking the light rear axle would otherwise saturate first and spin the car.
    const latRaw = latUse(rvx * rc0 + rvy * rs0, -rvx * rs0 + rvy * rc0, TYRE_B_REAR);
    const latR = Math.min(0.97, ABS_REAR_MARGIN * Math.max(latF, latRaw));
    let brakeF = this.brake * S.BRAKE_FORCE * S.BRAKE_FRONT;
    let brakeR = this.brake * S.BRAKE_FORCE * (1 - S.BRAKE_FRONT);
    brakeF = Math.min(brakeF, gripF * 0.97 * Math.sqrt(1 - latF * latF));
    brakeR = Math.min(brakeR, gripR * 0.97 * Math.sqrt(1 - latR * latR));
    // Don't let brakes reverse the car within one step.
    const stopForce = (Math.abs(vx) * S.MASS) / h;
    const totalBrake = brakeF + brakeR;
    if (totalBrake > stopForce) {
      brakeF *= stopForce / totalBrake;
      brakeR *= stopForce / totalBrake;
    }
    let fxF = driveF - dir * brakeF;
    let fxR = driveR - dir * brakeR;

    // --- Tyre forces (in each wheel's frame) ---
    // Demand past the grip spins the tyre: it only holds its sliding friction, and the friction
    // circle leaves less for cornering (power oversteer / understeer).
    const tyre = (vLong, vLat, load, fx, mu, stiffness) => {
      const slip = Math.atan2(vLat, Math.max(Math.abs(vLong), LOW_SPEED));
      const limit = mu * load;
      const spinning = Math.abs(fx) > limit && limit > 0;
      const fxT = spinning ? Math.sign(fx) * limit * SLIDE_RATIO : Math.max(-limit, Math.min(limit, fx));
      const latLimit = Math.sqrt(Math.max(0, limit * limit - fxT * fxT)); // friction circle
      return { fy: -latLimit * Math.sin(TYRE_C * Math.atan(stiffness * slip)), fx: fxT, spinning };
    };

    // Front: wheel velocity rotated into the steered wheel frame.
    const front = tyre(fvx * cs + fvy * sn, -fvx * sn + fvy * cs, loadF, fxF, S.MU_FRONT, TYRE_B_FRONT);
    const FxF = front.fx * cs - front.fy * sn;
    const FyF = front.fx * sn + front.fy * cs;

    // Rear: handbrake locks the wheels; a locked tyre slides, its force opposing the patch velocity.
    let FxR;
    let FyR;
    let rearSpinning = false;
    this.handbrakeLocked = !!input.handbrake && Math.abs(vx) > 0.5;
    if (this.handbrakeLocked) {
      const v = Math.hypot(rvx, rvy) || 1;
      const f = Math.min(MU_SLIDE * loadR, S.HANDBRAKE_FORCE, (v * S.MASS * 0.5) / h);
      FxR = (-rvx / v) * f;
      FyR = (-rvy / v) * f;
    } else {
      // Active 4WS: at speed the rear wheels steer a little with the fronts (calmer lane changes).
      const rc = Math.cos(this.rearSteer);
      const rs = Math.sin(this.rearSteer);
      const rear = tyre(rvx * rc + rvy * rs, -rvx * rs + rvy * rc, loadR, fxR, S.MU_REAR, TYRE_B_REAR);
      FxR = rear.fx * rc - rear.fy * rs;
      FyR = rear.fx * rs + rear.fy * rc;
      rearSpinning = rear.spinning && driveR !== 0;
    }
    this.wheelspin = rearSpinning || (front.spinning && driveF !== 0);

    // --- Resistances and gravity on slopes ---
    const drag = S.DRAG * speed;
    let Fx = FxF + FxR - drag * vx - contact * ROLLING * S.MASS * G * Math.tanh(vx * 2);
    let Fy = FyF + FyR - drag * vy;
    Fx -= contact * S.MASS * G * Math.sin(this.groundPitch);
    Fy -= contact * S.MASS * G * Math.sin(this.groundRoll);

    // --- Integrate (body frame, so include the rotating-frame terms) ---
    const accelX = Fx / S.MASS;
    const accelY = Fy / S.MASS;
    let nvx = vx + (accelX + r * vy) * h;
    let nvy = vy + (accelY - r * vx) * h;
    let nr = r + ((S.CG_FRONT * FyF - S.CG_REAR * FyR) / S.INERTIA) * h;
    if (!onGround) nr *= Math.exp(-0.3 * h); // a spinning car keeps spinning in the air (slight air damping)

    // Stability control also brakes single wheels to pull the car back when it rotates faster than
    // the steering asks for (or than the tyres can carry), or the tail swings out against the turn.
    const v = Math.abs(nvx);
    const muLat = Math.min(S.MU_FRONT, S.MU_REAR) * (G + downforce / S.MASS);
    if (this.assists && !input.handbrake && onGround && v > LOW_SPEED) {
      const reachable = muLat / v;
      const asked = Math.max(-reachable, Math.min(reachable, (nvx * Math.tan(this.steer)) / S.WHEELBASE));
      const overshoot = Math.abs(nr) - Math.abs(asked) - ESC_YAW_MARGIN;
      const beta = Math.atan2(nvy, v);
      const betaExcess = beta * nr < 0 ? Math.abs(beta) - ESC_BETA : 0;
      const correction = Math.max(0, overshoot) + Math.max(0, betaExcess) * 2;
      if (correction > 0) nr -= Math.sign(nr) * Math.min(Math.abs(nr), correction * Math.min(1, 12 * h));
    }

    // Low speeds: settle on a rolling car's path (yaw from the steering geometry, capped by grip; the
    // rear axle not slipping sideways, so the CG drifts out by CG_REAR · yaw). Fully at parking
    // speeds, fading out by LOW_SPEED_BLEND_TO. Not on the handbrake or while spinning the wheels,
    // so slides and doughnuts still work.
    if (!input.handbrake && onGround) {
      const parking = 1 - Math.min(1, v / LOW_SPEED);
      const fade = this.wheelspin ? 0 : Math.max(0, Math.min(1, (LOW_SPEED_BLEND_TO - v) / (LOW_SPEED_BLEND_TO - LOW_SPEED)));
      const k = Math.max(parking, fade * (1 - Math.exp(-YAW_RESPONSE * h)));
      if (k > 0) {
        const rMax = muLat / Math.max(v, 1);
        const rRoll = Math.max(-rMax, Math.min(rMax, (nvx * (Math.tan(this.steer) - Math.tan(this.rearSteer))) / S.WHEELBASE));
        nr += (rRoll - nr) * k;
        nvy += (S.CG_REAR * rRoll - nvy) * k;
      }
    }

    // Low-passed accelerations feed load transfer and body motion, so they can't ring.
    const smoothing = Math.min(1, h * 25);
    this.ax += (accelX - this.ax) * smoothing;
    this.ay += (accelY - this.ay) * smoothing;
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
    const [ridePitch, rideRoll] = [this.groundPitch, this.groundRoll];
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
    // Bumping the roof against something above.
    if (y > prevY && world.ceilingAt) {
      const most = world.ceilingAt(p.x, p.z, prevY) - BODY_H;
      if (y > most) {
        y = Math.max(target, Math.min(prevY, most));
        if (this.vz > 2) this.landingImpact = Math.max(this.landingImpact, this.vz);
        this.vz = Math.min(0, this.vz);
      }
    }
    p.y = y;
    this.lastTarget = target;
    this.flying = y > target; // wheels off the surface at all
    // Suspension travel keeps the tyres on the road over small bumps.
    this.airborne = y - target > SUSPENSION_TRAVEL;
    if (this.airborne && !wasAirborne) {
      this.airPitch = ridePitch; // leaves the ramp at the ramp's angle
      this.airRoll = rideRoll;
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
    this.landingImpact = impact; // for sound and vibration
  }

  /**
   * Input -> smoothed throttle, brake, steering and gear selection. Keys are on / off; a controller
   * adds analog `throttle` and `brake` (0..1) and `steer` (-1..1, positive to the left).
   */
  controls(h, input) {
    const S = this.spec;
    const moving = Math.abs(this.vx) > 0.8;
    const gas = input.forward ? 1 : input.throttle ?? 0;
    const back = input.back ? 1 : input.brake ?? 0;
    // Forward: accelerate (or brake when rolling backwards). Back: brake, then reverse.
    let wantThrottle = 0;
    let wantBrake = 0;
    if (gas > 0) {
      if (this.gear < 0 && moving) wantBrake = gas;
      else {
        if (this.gear < 0) this.gear = 1;
        wantThrottle = gas;
        if (this.vx > 0.8) wantBrake = input.brake ?? 0; // both triggers: braking on the throttle
      }
    } else if (back > 0) {
      if (this.gear > 0 && this.vx > 0.8) wantBrake = back;
      else {
        this.gear = -1;
        wantThrottle = 0.7 * back;
      }
    }
    if (!gas && !back && !moving && this.gear < 0) this.gear = 1;
    const ramp = (cur, target, up, down) => (target > cur ? Math.min(target, cur + up * h) : Math.max(target, cur - down * h));
    this.pedal = wantThrottle;
    this.throttle = ramp(this.throttle, wantThrottle, 4, 8);
    this.brake = ramp(this.brake, wantBrake, 6, 10);

    // Steering lock shrinks with speed (a real driver uses small inputs on the motorway): full key
    // = the angle that just reaches the grip limit, so the car corners hard without ploughing.
    // The handbrake allows full lock for slides.
    const v = Math.abs(this.vx);
    const lock = input.handbrake ? S.MAX_STEER : Math.min(S.MAX_STEER, (S.WHEELBASE * S.MU_FRONT * G) / Math.max(v * v, 1) + PEAK_SLIP);
    const keys = (input.left ? 1 : 0) - (input.right ? 1 : 0);
    const target = (keys || (input.steer ?? 0)) * lock;
    const rate = target === 0 || Math.sign(target) !== Math.sign(this.steer) ? STEER_RETURN : STEER_SPEED;
    this.steer = ramp(this.steer, target, rate * (0.4 + 0.6 * lock / S.MAX_STEER), rate);
    const fade = Math.max(0, Math.min(1, (v - REAR_STEER_FROM) / 8));
    this.rearSteer = Math.max(-S.REAR_STEER_MAX, Math.min(S.REAR_STEER_MAX, this.steer * 0.25)) * fade;

    this.shift(h);
  }

  /** Automatic gearbox. */
  shift(h) {
    const S = this.spec;
    if (this.shiftTimer > 0) {
      this.shiftTimer -= h;
      return;
    }
    if (this.gear < 1) return;
    const rpmIn = (g) => (Math.abs(this.vx) / S.WHEEL_R) * S.GEARS[g - 1] * S.FINAL_DRIVE * (60 / (2 * Math.PI));
    // Shift points follow the throttle like a real automatic: early and smooth when cruising,
    // high revs at full throttle; kick-down when flooring it at low revs.
    const up = this.vx >= S.TOP_SPEED - 0.3 ? 3000 : 2400 + (S.UPSHIFT_RPM - 2400) * this.throttle;
    const down = 1300 + (S.DOWNSHIFT_RPM - 1300) * this.throttle;
    // Off the throttle (coasting, braking) it holds the gear for engine braking, only stepping up
    // to spare the limiter.
    const lifted = !this.pedal && rpmIn(this.gear) < S.REDLINE * 0.92;
    if (this.gear < S.GEARS.length && !lifted && rpmIn(this.gear) > up) {
      this.gear++;
      this.shiftTimer = SHIFT_TIME;
    } else if (this.gear > 1 && rpmIn(this.gear) < down && rpmIn(this.gear - 1) < S.UPSHIFT_RPM - 600) {
      this.gear--;
      this.shiftTimer = SHIFT_TIME * 0.6;
    }
  }

  /** Engine force at the driven wheels for the current gear and throttle (negative: engine braking). */
  driveForce(vx, h) {
    const S = this.spec;
    // Turbos build boost while the throttle is held, and lose it when lifting.
    this.spool += ((this.throttle * Math.min(1, this.rpm / 3000)) - this.spool) * Math.min(1, h / S.SPOOL_TIME);
    const ratio = (this.gear < 0 ? S.REVERSE_GEAR : S.GEARS[this.gear - 1]) * S.FINAL_DRIVE;
    const wheelRpm = (Math.abs(vx) / S.WHEEL_R) * (60 / (2 * Math.PI));
    const rpmFromWheels = wheelRpm * ratio;
    // Pulling away in first (or reverse) the clutch slips: the engine sits above road speed and
    // climbs with it until the clutch locks up. The flywheel gives the revs some inertia.
    const pullingAway = this.gear === 1 || this.gear < 0;
    const clutchRpm = pullingAway ? S.IDLE_RPM + this.throttle * S.REDLINE * LAUNCH_REV_SHARE + rpmFromWheels * CLUTCH_SLIP_SHARE : S.IDLE_RPM;
    const target = Math.min(S.REDLINE, Math.max(clutchRpm, rpmFromWheels));
    this.rpm = target > rpmFromWheels ? Math.max(rpmFromWheels, this.rpm + (target - this.rpm) * Math.min(1, h / REV_INERTIA)) : target;
    if (this.shiftTimer > 0) return 0;
    // Off the throttle in a forward gear the engine drags the car (stronger at high revs).
    if (this.throttle <= LIFT_THROTTLE) {
      if (Math.abs(vx) < 1 || this.gear < 0) return 0;
      return (-Math.sign(vx) * S.PEAK_TORQUE * ENGINE_BRAKE_SHARE * (this.rpm / S.REDLINE) * ratio * S.DRIVE_EFF) / S.WHEEL_R;
    }
    if (rpmFromWheels >= S.REDLINE) return 0; // rev limiter
    if (this.gear < 0 && -vx > S.TOP_REVERSE) return 0;
    if (vx >= (this.nosActive ? S.NOS_TOP_SPEED : S.TOP_SPEED)) return 0; // speed limiter (NOS overrides it)
    const boost = this.nosActive ? NOS_POWER : 1;
    const torque = torqueAt(S.TORQUE_CURVE, this.rpm) * (1 - S.BOOST_SHARE + S.BOOST_SHARE * this.spool);
    const force = (torque * ratio * S.DRIVE_EFF * this.throttle * boost) / S.WHEEL_R;
    return this.gear < 0 ? -force : force;
  }

  /** Sprung body: dives under braking, squats under power, leans in corners. */
  suspension(dt) {
    const targetPitch = (this.ax / G) * PITCH_PER_G; // accelerating: nose up
    const targetRoll = Math.max(-MAX_LEAN_G, Math.min(MAX_LEAN_G, -this.ay / G)) * ROLL_PER_G; // turning left (ay > 0): body leans right
    const k = Math.min(dt, 0.05);
    this.bodyPitchVel += (SPRING * (targetPitch - this.bodyPitch) - DAMPING * this.bodyPitchVel) * k;
    this.bodyPitch += this.bodyPitchVel * k;
    this.bodyRollVel += (SPRING * (targetRoll - this.bodyRoll) - DAMPING * this.bodyRollVel) * k;
    this.bodyRoll += this.bodyRollVel * k;
    this.body.rotation.set(-this.bodyPitch, 0, this.bodyRoll, 'YXZ');
  }

  /** Ground (terrain, bridge deck or roof) under the car from 5 probes; also the slope pitch/roll. */
  probeGround(world) {
    if (!world.groundAt) return this.position.y - ROAD_LIFT;
    const p = this.position;
    // Only surfaces at or below the car count (it can pass under bridges, not snap up onto them).
    const cur = p.y - ROAD_LIFT;
    const fx = Math.sin(this.heading);
    const fz = Math.cos(this.heading);
    const lx = fz; // car's left
    const lz = -fx;
    let hf = world.groundAt(p.x + fx * 1.6, p.z + fz * 1.6, cur);
    let hb = world.groundAt(p.x - fx * 1.6, p.z - fz * 1.6, cur);
    let hl = world.groundAt(p.x + lx * 0.9, p.z + lz * 0.9, cur);
    let hr = world.groundAt(p.x - lx * 0.9, p.z - lz * 0.9, cur);
    // Its middle decides whether the car stands on something. It bridges narrow gaps, and wheels that
    // hang over an edge (or face one) don't tilt it.
    const middle = world.groundAt(p.x, p.z, cur);
    const across = (a, b, reach) => (Math.min(a, b) > middle + LEDGE * reach ? (a + b) / 2 : middle);
    const h = Math.max(across(hf, hb, 1.6), across(hl, hr, 0.9));
    const level = (a, b, reach) => {
      const [offA, offB] = [a, b].map((v) => Math.abs(v - h) > LEDGE * reach);
      if (offA && offB) return [h, h];
      return offA ? [2 * h - b, b] : offB ? [a, 2 * h - a] : [a, b];
    };
    [hf, hb] = level(hf, hb, 1.6);
    [hl, hr] = level(hl, hr, 0.9);
    this.groundPitch = Math.atan2(hf - hb, 3.2);
    this.groundRoll = Math.atan2(hl - hr, 1.8);
    return Math.max((hf + hb + hl + hr) / 4, h - BELLY); // on a ridge it rests on its floor
  }

  /** Three circles along the body; on impact the velocity into the wall bounces back a little. */
  collide(world) {
    const S = this.spec;
    const p = this.position;
    for (const off of [...S.HIT_OFFSETS, (S.HIT_OFFSETS[0] + S.HIT_OFFSETS[1]) / 2]) {
      const cx = p.x + Math.sin(this.heading) * off;
      const cz = p.z + Math.cos(this.heading) * off;
      if (world.onHighDeck?.(cx, cz, p.y)) continue; // nothing on the ground reaches up here
      const inside = world.insideSolid?.(cx, cz, p.y);
      const hit = inside ? this.wayOut(world, cx, cz) : this.nearestWall(world, cx, cz, S.HIT_RADIUS);
      if (!hit) continue;
      const { nx, nz } = hit;
      // As far as it came in this step, or slowly when it was already in there (coming down beside a wall).
      const most = (EJECT_SPEED + (inside ? 0 : Math.hypot(this.vx, this.vy) + Math.abs(this.yawRate * off))) * STEP;
      const depth = Math.min(most, inside ? hit.d + S.HIT_RADIUS : S.HIT_RADIUS - hit.d);
      p.x += nx * depth;
      p.z += nz * depth;
      this.wallImpulse(off, nx, nz);
    }
    this.stayOutside(world);
  }

  /** Nearest wall at the car's height within r of a point: { d, nx, nz (towards the point), qx, qz }, or null. */
  nearestWall(world, x, z, r, accept = null) {
    const y = this.position.y;
    let best = null;
    world.query(x, z, r, (seg) => {
      if (seg.data && (y > seg.data.top - 0.2 || y + 1.2 < seg.data.bottom)) return; // passing above or below it
      const [qx, qz] = closestOnSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const d = Math.hypot(x - qx, z - qz);
      if (d >= (best?.d ?? r) || d < 1e-6) return;
      const wall = { d, nx: (x - qx) / d, nz: (z - qz) / d, qx, qz };
      if (!accept || accept(wall)) best = wall;
    });
    return best;
  }

  /** From inside a building: the nearest wall with free space behind it, its normal pointing there. */
  wayOut(world, x, z) {
    for (const r of EJECT_REACH) {
      const wall = this.nearestWall(world, x, z, r, (w) => !world.insideSolid(w.qx - w.nx * 0.3, w.qz - w.nz * 0.3, this.position.y));
      if (wall) return { d: wall.d, nx: -wall.nx, nz: -wall.nz };
    }
    return null;
  }

  /** The car's middle never enters a building: whatever got it there, it goes back to where it was free. */
  stayOutside(world) {
    if (!world.insideSolid) return;
    const p = this.position;
    if (!world.insideSolid(p.x, p.z, p.y, true)) {
      this.free = { x: p.x, z: p.z, heading: this.heading };
      return;
    }
    const f = this.free;
    if (!f || world.insideSolid(f.x, f.z, p.y, true)) return; // a building appeared around it: collide() pushes it out
    [p.x, p.z, this.heading] = [f.x, f.z, f.heading];
    this.vx *= -RESTITUTION;
    this.vy *= -RESTITUTION;
    this.yawRate = 0;
  }

  /**
   * Impulse at a contact point `offset` m along the car's axis against a wall with world normal
   * (nx, nz): cancels the closing speed with a little rebound, Coulomb friction scrapes along the
   * wall (never reversing the slide), and whatever lands off the centre of mass turns into yaw.
   */
  wallImpulse(offset, nx, nz) {
    const S = this.spec;
    const sh = Math.sin(this.heading);
    const ch = Math.cos(this.heading);
    // Normal and tangent in the body frame (x forward, y left).
    const nF = nx * sh + nz * ch;
    const nL = nx * ch - nz * sh;
    const tF = -nL;
    const tL = nF;
    // Velocity of the contact point (yaw adds sideways speed at the ends of the car).
    const pF = this.vx;
    const pL = this.vy + this.yawRate * offset;
    const closing = pF * nF + pL * nL;
    if (closing >= 0) return; // already separating
    this.wallImpact = Math.max(this.wallImpact, -closing); // for vibration
    const normalLever = offset * nL;
    const jn = (-(1 + RESTITUTION) * closing) / (1 / S.MASS + (normalLever * normalLever) / S.INERTIA);
    const sliding = pF * tF + pL * tL;
    const tangentLever = offset * tL;
    const tangentMass = 1 / (1 / S.MASS + (tangentLever * tangentLever) / S.INERTIA);
    const jt = -Math.sign(sliding) * Math.min(WALL_FRICTION * jn, Math.abs(sliding) * tangentMass);
    const iF = nF * jn + tF * jt;
    const iL = nL * jn + tL * jt;
    this.vx += iF / S.MASS;
    this.vy += iL / S.MASS;
    this.yawRate += (offset * iL) / S.INERTIA;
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
function wheelParts(R, W) {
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

function torqueAt(curve, rpm) {
  for (let i = 1; i < curve.length; i++) {
    const [r1, t1] = curve[i];
    if (rpm <= r1) {
      const [r0, t0] = curve[i - 1];
      return t0 + ((t1 - t0) * (rpm - r0)) / (r1 - r0);
    }
  }
  return curve[curve.length - 1][1];
}
