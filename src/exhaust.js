import * as THREE from 'three';

// Exhaust smoke: a pool of soft round particles in world space, drawn as one THREE.Points.
// Each puff leaves the tailpipe backwards, inherits some of the car's motion, rises, grows and fades.

const MAX = 220;
const LIFE = [1.1, 2.2]; // seconds (random range)

const vertexShader = /* glsl */ `
  attribute float size;
  attribute float alpha;
  attribute vec3 tint;
  varying float vAlpha;
  varying vec3 vTint;
  uniform float scale;
  #include <fog_pars_vertex>
  void main() {
    vAlpha = alpha;
    vTint = tint;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = size * scale / -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;
const fragmentShader = /* glsl */ `
  varying float vAlpha;
  varying vec3 vTint;
  #include <fog_pars_fragment>
  void main() {
    vec2 d = gl_PointCoord - 0.5;
    float r = length(d) * 2.0;
    float soft = smoothstep(1.0, 0.0, r);
    if (soft <= 0.0) discard;
    gl_FragColor = vec4(vTint, vAlpha * soft * soft);
    #include <fog_fragment>
  }
`;

export class Exhaust {
  constructor() {
    this.pos = new Float32Array(MAX * 3);
    this.size = new Float32Array(MAX);
    this.alpha = new Float32Array(MAX);
    this.tint = new Float32Array(MAX * 3);
    this.vel = new Float32Array(MAX * 3);
    this.age = new Float32Array(MAX).fill(1);
    this.life = new Float32Array(MAX).fill(1);
    this.start = new Float32Array(MAX); // starting opacity
    this.next = 0;
    this.carry = 0; // fractional particles to emit

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('size', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('alpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('tint', new THREE.BufferAttribute(this.tint, 3).setUsage(THREE.DynamicDrawUsage));
    this.geometry = geo;
    this.object = new THREE.Points(
      geo,
      new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        uniforms: { scale: { value: 600 }, ...THREE.UniformsLib.fog },
        transparent: true,
        depthWrite: false,
        fog: true,
      }),
    );
    this.object.frustumCulled = false; // particles move every frame; bounds aren't worth tracking
    this.object.renderOrder = 2;
  }

  /** Viewport height in px, so puff sizes stay right when the window is resized. */
  setViewport(heightPx, fovDeg) {
    this.object.material.uniforms.scale.value = heightPx / (2 * Math.tan((fovDeg * Math.PI) / 360));
  }

  /**
   * Emit `rate` puffs per second from `origin` (world), blown along `dir` (unit, world) at `speed`,
   * plus the car's velocity `carVel`. opacity/grow/color describe the puff.
   */
  emit(dt, rate, origin, dir, speed, carVel, { opacity = 0.35, grow = 1, color = 0xbfbfbf } = {}) {
    this.carry += rate * dt;
    const c = new THREE.Color(color);
    while (this.carry >= 1) {
      this.carry -= 1;
      const i = this.next;
      this.next = (this.next + 1) % MAX;
      const j = Math.random;
      this.pos[i * 3] = origin.x + (j() - 0.5) * 0.08;
      this.pos[i * 3 + 1] = origin.y + (j() - 0.5) * 0.08;
      this.pos[i * 3 + 2] = origin.z + (j() - 0.5) * 0.08;
      const spread = 0.6;
      this.vel[i * 3] = dir.x * speed + carVel.x * 0.85 + (j() - 0.5) * spread;
      this.vel[i * 3 + 1] = dir.y * speed + 0.35 + j() * 0.3;
      this.vel[i * 3 + 2] = dir.z * speed + carVel.z * 0.85 + (j() - 0.5) * spread;
      this.age[i] = 0;
      this.life[i] = LIFE[0] + j() * (LIFE[1] - LIFE[0]);
      this.start[i] = opacity * (0.7 + j() * 0.3);
      this.size[i] = 0.25 * grow;
      this.tint[i * 3] = c.r;
      this.tint[i * 3 + 1] = c.g;
      this.tint[i * 3 + 2] = c.b;
    }
  }

  update(dt) {
    const drag = Math.exp(-dt * 2.2); // air slows the puffs quickly
    for (let i = 0; i < MAX; i++) {
      if (this.age[i] >= this.life[i]) {
        this.alpha[i] = 0;
        continue;
      }
      this.age[i] += dt;
      const t = this.age[i] / this.life[i];
      for (let k = 0; k < 3; k++) {
        this.vel[i * 3 + k] *= k === 1 ? 1 : drag;
        this.pos[i * 3 + k] += this.vel[i * 3 + k] * dt;
      }
      this.vel[i * 3 + 1] += 0.25 * dt; // warm air rises
      this.size[i] += dt * (1.4 + this.size[i] * 0.4); // puffs expand
      this.alpha[i] = this.start[i] * (1 - t) * Math.min(1, this.age[i] * 12);
    }
    for (const name of ['position', 'size', 'alpha', 'tint']) this.geometry.attributes[name].needsUpdate = true;
  }
}

/** NOS flame: an additive blue-white cone at the tailpipe, flickering while the boost is on. */
export function makeNosFlame() {
  const geo = new THREE.ConeGeometry(0.11, 1, 10, 1, true).rotateX(-Math.PI / 2).translate(0, 0, -0.5);
  const outer = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({ color: '#3d7dff', transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false }),
  );
  const inner = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({ color: '#e6f2ff', transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }),
  );
  inner.scale.set(0.5, 0.5, 0.6);
  const flame = new THREE.Group();
  flame.add(outer, inner);
  flame.visible = false;
  return flame;
}
