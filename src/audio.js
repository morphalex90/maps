// Car sounds synthesised with Web Audio (no sound files): engine, intake, wind, tyre screech, NOS hiss.
// Browsers only allow audio after a user gesture, so start() is called on the first key press.

export class CarAudio {
  muted = false;
  ctx = null;

  /** Creates the audio graph (call from a user gesture). Safe to call repeatedly. */
  start() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = (this.ctx = new AC());
    this.master = gain(ctx, this.muted ? 0 : 0.55);
    // Gentle compression so everything summed never clips.
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    this.master.connect(comp).connect(ctx.destination);

    // --- Engine: firing-frequency sawtooth + detuned saw + sub square, soft-clipped and low-passed.
    this.engineGain = gain(ctx, 0);
    this.engineFilter = ctx.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.Q.value = 2.5;
    const shaper = ctx.createWaveShaper();
    shaper.curve = softClip(2.2);
    shaper.connect(this.engineFilter).connect(this.engineGain).connect(this.master);
    this.oscs = [
      osc(ctx, 'sawtooth', 1, 0.5, shaper),
      osc(ctx, 'sawtooth', 1.012, 0.35, shaper), // slight detune: uneven, "mechanical" beat
      osc(ctx, 'square', 0.5, 0.45, shaper), // half-order rumble
      osc(ctx, 'triangle', 2, 0.15, shaper), // upper harmonic
    ];

    // --- Noise sources (one shared looping buffer).
    const noise = noiseBuffer(ctx);
    this.intake = filteredNoise(ctx, noise, 'bandpass', 900, 0.9, this.master);
    this.wind = filteredNoise(ctx, noise, 'lowpass', 500, 0.5, this.master);
    this.screech = filteredNoise(ctx, noise, 'bandpass', 1300, 9, this.master);
    this.hiss = filteredNoise(ctx, noise, 'highpass', 3500, 0.7, this.master);
    // Screech has a tonal squeal on top of the noise.
    this.squealGain = gain(ctx, 0);
    this.squeal = osc(ctx, 'triangle', 1, 1, this.squealGain);
    this.squeal.frequency.value = 1050;
    this.squealGain.connect(this.master);

    // Turbo: a whistle that rises with boost, and the blow-off valve when lifting off boost.
    this.whistleGain = gain(ctx, 0);
    this.whistle = osc(ctx, 'sine', 1, 1, this.whistleGain);
    this.whistleGain.connect(this.master);
    this.blowoff = filteredNoise(ctx, noise, 'bandpass', 2400, 1.2, this.master);
    this.lastSpool = 0;

    this.rpm = 750;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) ctx.suspend();
      else ctx.resume();
    });
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.master) this.master.gain.setTargetAtTime(this.muted ? 0 : 0.55, this.ctx.currentTime, 0.05);
    return this.muted;
  }

  /** Call every frame with the car's state. */
  update(dt, car) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    const set = (param, value, tc = 0.04) => param.setTargetAtTime(value, t, tc);

    // Engine pitch follows rpm (smoothed a little: real revs don't jump).
    this.rpm += (car.rpm - this.rpm) * Math.min(1, dt * 18);
    const firing = (this.rpm / 60) * (car.spec.CYLINDERS / 2); // Hz
    const ratios = [1, 1.012, 0.5, 2];
    this.oscs.forEach((o, i) => set(o.frequency, firing * ratios[i], 0.02));
    const shifting = car.shiftTimer > 0;
    const load = shifting ? 0.15 : car.throttle;
    const revs = Math.min(1, this.rpm / (car.spec.REDLINE - 300));
    set(this.engineGain.gain, 0.14 + 0.22 * load + 0.1 * revs);
    set(this.engineFilter.frequency, 250 + 1800 * load * (0.4 + revs) + 500 * revs, 0.05);

    // Intake roar under load; wind grows with speed².
    const speed = Math.hypot(car.vx, car.vy);
    set(this.intake.gain.gain, 0.09 * load * (0.3 + revs));
    set(this.intake.filter.frequency, 600 + 1400 * revs);
    set(this.wind.gain.gain, Math.min(0.22, (speed / 42) ** 2 * 0.18));
    set(this.wind.filter.frequency, 300 + speed * 12);

    // Tyre screech from sideways sliding (either axle) or locked wheels (handbrake).
    const rearSlide = Math.abs(car.vy - car.spec.CG_REAR * car.yawRate);
    const cs = Math.cos(car.steer);
    const sn = Math.sin(car.steer);
    const frontSlide = Math.abs((car.vy + car.spec.CG_FRONT * car.yawRate) * cs - car.vx * sn);
    let slide = Math.max(rearSlide, frontSlide);
    if (car.handbrakeLocked) slide = Math.max(slide, Math.abs(car.vx));
    if (car.wheelspin) slide = Math.max(slide, 4); // spinning the driven wheels
    const skid = speed > 2 ? Math.max(0, Math.min(1, (slide - 1.2) / 4)) : 0;
    set(this.screech.gain.gain, 0.2 * skid, 0.03);
    set(this.squealGain.gain, 0.035 * skid, 0.03);
    set(this.squeal.frequency, 950 + 250 * skid + Math.sin(t * 23) * 40, 0.02);

    // Landing thump: a short low knock, louder for harder landings.
    if (car.landingImpact > 0) {
      this.thump(Math.min(1, car.landingImpact / 10));
      car.landingImpact = 0;
    }

    // Turbo whistle follows boost; a sudden drop in boost opens the blow-off valve ("pssh").
    const spool = car.spool ?? 0;
    set(this.whistleGain.gain, 0.018 * spool * spool);
    set(this.whistle.frequency, 1800 + 4200 * spool * (0.5 + revs * 0.5), 0.05);
    if (this.lastSpool - spool > 0.12 * dt * 60 && this.lastSpool > 0.55) {
      const g = this.blowoff.gain.gain;
      g.cancelScheduledValues(t);
      g.setValueAtTime(0.22 * this.lastSpool, t);
      g.exponentialRampToValueAtTime(0.001, t + 0.45);
      this.blowoff.filter.frequency.setValueAtTime(3200, t);
      this.blowoff.filter.frequency.exponentialRampToValueAtTime(1200, t + 0.45);
    }
    this.lastSpool = spool;

    // NOS hiss.
    set(this.hiss.gain.gain, car.nosActive ? 0.13 : 0, car.nosActive ? 0.02 : 0.15);
  }
}

CarAudio.prototype.thump = function (strength) {
  const ctx = this.ctx;
  const t = ctx.currentTime;
  const o = ctx.createOscillator();
  o.type = 'sine';
  o.frequency.setValueAtTime(90, t);
  o.frequency.exponentialRampToValueAtTime(38, t + 0.25);
  const g = gain(ctx, 0);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.9 * strength, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
  o.connect(g).connect(this.master);
  o.start(t);
  o.stop(t + 0.4);
};

function gain(ctx, value) {
  const g = ctx.createGain();
  g.gain.value = value;
  return g;
}

function osc(ctx, type, ratio, level, dest) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.value = 30 * ratio;
  const g = gain(ctx, level);
  o.connect(g).connect(dest);
  o.start();
  return o;
}

function noiseBuffer(ctx) {
  const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

function filteredNoise(ctx, buffer, type, freq, q, dest) {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.loop = true;
  src.playbackRate.value = 0.8 + Math.random() * 0.4; // decorrelate the noise layers
  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.value = freq;
  filter.Q.value = q;
  const g = gain(ctx, 0);
  src.connect(filter).connect(g).connect(dest);
  src.start();
  return { filter, gain: g };
}

function softClip(k) {
  const n = 1024;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / Math.tanh(k);
  }
  return curve;
}
