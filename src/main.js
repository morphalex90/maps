import * as THREE from 'three';
import { World } from './world.js';
import { Car } from './car.js';
import { Minimap } from './minimap.js';
import { StreetLabels } from './labels.js';
import { initSearch } from './search.js';
import { deleteLegacyCaches } from './cache.js';

const $ = (id) => document.getElementById(id);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const sky = new THREE.Color('#a9cbe8');
scene.background = sky;
scene.fog = new THREE.Fog(sky, 250, 1100);

const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.5, 2500);

scene.add(new THREE.HemisphereLight('#dfeeff', '#8a7f6a', 1.3));
const sun = new THREE.DirectionalLight('#fff4e0', 2.2);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -90, right: 90, top: 90, bottom: -90, near: 1, far: 400 });
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);
const SUN_OFFSET = new THREE.Vector3(90, 160, 60);

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

const input = { forward: false, back: false, left: false, right: false, handbrake: false };
const KEYS = {
  KeyW: 'forward', ArrowUp: 'forward',
  KeyS: 'back', ArrowDown: 'back',
  KeyA: 'left', ArrowLeft: 'left',
  KeyD: 'right', ArrowRight: 'right',
  Space: 'handbrake',
};
/** True while the user is typing in a text field (search bar): game keys must not fire. */
const typing = (e) => e.target instanceof HTMLInputElement;
const NORTH = Math.PI; // car forward = (sin h, cos h) in x/z; north is -z

const onKey = (down) => (e) => {
  if (down && typing(e)) return;
  const k = KEYS[e.code];
  if (k) {
    input[k] = down;
    e.preventDefault();
  }
};
addEventListener('keydown', onKey(true));
addEventListener('keyup', onKey(false));

async function start() {
  deleteLegacyCaches();
  // Location via URL: ?lat=41.8902&lon=12.4922  (default: Rome, Colosseum)
  const q = new URLSearchParams(location.search);
  const lat = parseFloat(q.get('lat') ?? '41.8902');
  const lon = parseFloat(q.get('lon') ?? '12.4922');
  const status = (msg) => ($('loading').textContent = msg);
  initSearch($('search'), { lat, lon });

  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85) {
    status('Invalid lat/lon in URL. Use the search bar to pick a place.');
    return;
  }
  const world = new World(scene, { lat, lon });
  try {
    await world.init(status);
  } catch (err) {
    status(`Failed to load map: ${err.message}. Reload to retry.`);
    return;
  }

  const minimap = new Minimap($('minimap'));
  addEventListener('resize', () => minimap.resize());
  const zoomMinimap = (dir) => {
    minimap.zoom(dir);
    $('zoom-in').disabled = !minimap.canZoomIn;
    $('zoom-out').disabled = !minimap.canZoomOut;
  };
  for (const [id, dir] of [['zoom-in', 1], ['zoom-out', -1]]) {
    $(id).addEventListener('mousedown', (e) => e.preventDefault()); // keep keyboard focus on the game
    $(id).addEventListener('click', () => zoomMinimap(dir));
  }
  addEventListener('keydown', (e) => {
    if (typing(e)) return;
    if (['Equal', 'NumpadAdd'].includes(e.code)) zoomMinimap(1);
    if (['Minus', 'NumpadSubtract'].includes(e.code)) zoomMinimap(-1);
  });
  $('minimap').addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      zoomMinimap(e.deltaY < 0 ? 1 : -1);
    },
    { passive: false },
  );
  const streetLabels = new StreetLabels(scene);
  world.onChange = () => {
    streetLabels.setItems(world.labels);
    minimap.setTiles(world.minimapTiles());
  };
  world.onChange();

  const car = new Car();
  scene.add(car.object);
  const respawn = () => car.place(world.spawn.x, world.spawn.z, NORTH, world.heightAt(world.spawn.x, world.spawn.z));
  respawn();
  if (import.meta.env.DEV) window.game = { car, camera, world }; // debugging hook
  addEventListener('keydown', (e) => !typing(e) && e.code === 'KeyR' && respawn());

  const fwd = new THREE.Vector3();
  const camTarget = new THREE.Vector3();
  const lookAt = new THREE.Vector3();
  camera.position.set(
    car.position.x - Math.sin(car.heading) * 11,
    car.position.y + 4.5,
    car.position.z - Math.cos(car.heading) * 11,
  );
  $('loading').remove();
  console.log(`Loaded ${world.chunks.size} tiles, ${world.buildingCount} buildings`);

  let hudTimer = 0;
  let streamTimer = 0;
  const fpsEl = $('fps');
  let fpsFrames = 0;
  let fpsStart = performance.now();
  const timer = new THREE.Timer();
  timer.connect(document); // pauses delta while the tab is hidden
  renderer.setAnimationLoop((time) => {
    timer.update(time);
    const dt = Math.min(timer.getDelta(), 0.05);
    car.update(dt, input, world);
    streamTimer -= dt;
    if (streamTimer <= 0) {
      streamTimer = 0.5;
      world.update(car.position.x, car.position.z);
    }

    fwd.set(Math.sin(car.heading), 0, Math.cos(car.heading));
    camTarget.copy(car.position).addScaledVector(fwd, -11).setY(car.position.y + 4.5);
    camera.position.lerp(camTarget, 1 - Math.exp(-dt * 5));
    camera.position.y = Math.max(camera.position.y, world.heightAt(camera.position.x, camera.position.z) + 1.5);
    lookAt.copy(car.position).addScaledVector(fwd, 4).setY(car.position.y + 1.5);
    camera.lookAt(lookAt);

    sun.position.copy(car.position).add(SUN_OFFSET);
    sun.target.position.copy(car.position);

    hudTimer -= dt;
    if (hudTimer <= 0) {
      hudTimer = 0.2;
      updateHud(world, car);
      streetLabels.update(car.position.x, car.position.z);
    }
    minimap.draw(car.position.x, car.position.z, car.heading, world.labels);
    renderer.render(scene, camera);

    // Real frame rate (not the clamped physics dt), refreshed twice a second.
    fpsFrames++;
    const now = performance.now();
    if (now - fpsStart >= 500) {
      const fps = (fpsFrames * 1000) / (now - fpsStart);
      fpsEl.textContent = `${Math.round(fps)} FPS · ${(1000 / fps).toFixed(1)} ms`;
      fpsEl.style.color = fps >= 50 ? '#fff' : fps >= 30 ? '#ffd54f' : '#ff7b6b';
      fpsFrames = 0;
      fpsStart = now;
    }
  });
}

function updateHud(world, car) {
  const { x, z } = car.position;
  const { lat, lon } = world.proj.unproject(x, -z);
  $('speed').textContent = `${Math.round(Math.abs(car.speed) * 3.6)} km/h`;
  $('street').textContent = world.nearestStreet(x, z) ?? '';
  // Car height above sea level (terrain or bridge deck under the wheels).
  $('altitude').textContent = `${Math.round(car.position.y - 0.22)} m a.s.l.`;
  $('coords').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

start();
