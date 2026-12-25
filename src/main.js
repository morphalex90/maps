import * as THREE from 'three';
import { World } from './world.js';
import { Car } from './car.js';
import { CARS, carById } from './cars.js';
import { CarAudio } from './audio.js';
import { Radio } from './radio.js';
import { Dashboard } from './dashboard.js';
import { Minimap } from './minimap.js';
import { StreetLabels } from './labels.js';
import { initSearch } from './search.js';
import { deleteLegacyCaches } from './cache.js';
import { initTouch } from './touch.js';
import { GAMEPAD_HELP, Gamepads } from './gamepad.js';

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

const input = { forward: false, back: false, left: false, right: false, handbrake: false, nos: false };
const KEYS = {
  KeyW: 'forward', ArrowUp: 'forward',
  KeyS: 'back', ArrowDown: 'back',
  KeyA: 'left', ArrowLeft: 'left',
  KeyD: 'right', ArrowRight: 'right',
  Space: 'handbrake',
  ShiftLeft: 'nos', ShiftRight: 'nos', KeyN: 'nos',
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
initTouch($('touch'), input);

async function start() {
  deleteLegacyCaches();
  // Location via URL: ?lat=44.4938&lon=11.3426  (default: Bologna, Piazza Maggiore)
  const q = new URLSearchParams(location.search);
  const lat = parseFloat(q.get('lat') ?? '44.4938');
  const lon = parseFloat(q.get('lon') ?? '11.3426');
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

  const CAR_KEY = 'car';
  const car = new Car(carById(localStorage.getItem(CAR_KEY)));
  scene.add(car.object, car.exhaust.object);
  const sizeSmoke = () => car.exhaust.setViewport(innerHeight * renderer.getPixelRatio(), camera.fov);
  sizeSmoke();
  addEventListener('resize', sizeSmoke);
  const respawn = () => car.place(world.spawn.x, world.spawn.z, world.spawn.heading ?? NORTH, world.groundAt(world.spawn.x, world.spawn.z));
  respawn();
  if (import.meta.env.DEV) window.game = { car, camera, world, renderer, scene }; // debugging hook
  addEventListener('keydown', (e) => !typing(e) && e.code === 'KeyR' && respawn());

  // C cycles through the garage; the choice is remembered.
  const toast = document.getElementById('toast');
  let toastTimer = 0;
  const showToast = (title, text) => {
    toast.innerHTML = '';
    const name = document.createElement('b');
    name.textContent = title;
    const blurb = document.createElement('span');
    blurb.textContent = text;
    toast.append(name, blurb);
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2500);
  };
  const showCar = () => showToast(car.spec.name, car.spec.blurb);
  addEventListener('keydown', (e) => {
    if (typing(e) || e.code !== 'KeyC' || e.repeat) return;
    const next = CARS[(CARS.indexOf(car.spec) + 1) % CARS.length];
    car.setSpec(next);
    localStorage.setItem(CAR_KEY, next.id);
    showCar();
  });
  showCar();

  // T toggles traction + stability control (remembered).
  const ASSISTS_KEY = 'assists';
  car.assists = localStorage.getItem(ASSISTS_KEY) !== 'off';
  addEventListener('keydown', (e) => {
    if (typing(e) || e.code !== 'KeyT' || e.repeat) return;
    car.assists = !car.assists;
    localStorage.setItem(ASSISTS_KEY, car.assists ? 'on' : 'off');
    showToast(`Traction & stability control ${car.assists ? 'ON' : 'OFF'}`, car.assists ? 'Planted: power and slides are held in check' : 'Wheelspin and power oversteer are yours to catch');
  });

  // Sound starts with the first key press (browsers block audio until the user interacts).
  const audio = new CarAudio();
  addEventListener('keydown', (e) => {
    if (typing(e)) return;
    audio.start();
    if (e.code === 'KeyM') radio.setMuted(audio.toggleMute());
  });

  // P toggles the car radio (M mutes it along with the engine).
  const radio = new Radio();
  addEventListener('keydown', async (e) => {
    if (typing(e) || e.code !== 'KeyP' || e.repeat) return;
    const { title, sub } = await radio.toggle();
    showToast(title, sub);
  });
  addEventListener('pointerdown', () => audio.start());
  if (import.meta.env.DEV) Object.assign(window.game, { audio, radio });

  // Orbit camera: drag (mouse or touch) to circle the car, wheel to zoom, double-click to reset.
  // The view eases back behind the car once it's moving and you've let go for a moment.
  const DEFAULT_PITCH = Math.atan2(4.5, 11);
  const DEFAULT_DIST = Math.hypot(4.5, 11);
  const orbit = { yaw: 0, pitch: DEFAULT_PITCH, dist: DEFAULT_DIST, dragging: false, idle: 0, x: 0, y: 0 };
  const canvas = renderer.domElement;
  canvas.style.touchAction = 'none';
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.button !== 2) return;
    orbit.dragging = true;
    orbit.x = e.clientX;
    orbit.y = e.clientY;
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor = 'grabbing';
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!orbit.dragging) return;
    orbit.yaw -= (e.clientX - orbit.x) * 0.006;
    orbit.pitch = Math.min(1.45, Math.max(0.02, orbit.pitch + (e.clientY - orbit.y) * 0.005));
    orbit.x = e.clientX;
    orbit.y = e.clientY;
    orbit.idle = 0;
  });
  const endDrag = () => {
    orbit.dragging = false;
    canvas.style.cursor = '';
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      orbit.dist = Math.min(40, Math.max(3.5, orbit.dist * Math.exp(e.deltaY * 0.001)));
    },
    { passive: false },
  );
  const resetView = () => Object.assign(orbit, { yaw: 0, pitch: DEFAULT_PITCH, dist: DEFAULT_DIST });
  canvas.addEventListener('dblclick', resetView);

  // Browsers only reveal a controller once one of its buttons is pressed.
  const keyboardHelp = $('help').textContent;
  const gamepads = new Gamepads({
    onChange(connected) {
      $('help').textContent = connected ? GAMEPAD_HELP : keyboardHelp;
      if (connected) showToast('Controller connected', 'R2 accelerate · L2 brake · left stick steer');
      else showToast('Controller disconnected', 'Keyboard: WASD / arrows');
    },
    onPress: () => audio.start(),
    onResetView: resetView,
  });

  const fwd = new THREE.Vector3();
  const camTarget = new THREE.Vector3();
  const lookAt = new THREE.Vector3();
  const eye = new THREE.Vector3();
  const toCam = new THREE.Vector3();
  camera.position.set(
    car.position.x - Math.sin(car.heading) * 11,
    car.position.y + 4.5,
    car.position.z - Math.cos(car.heading) * 11,
  );
  $('loading').remove();
  console.log(`Loaded ${world.chunks.size} tiles, ${world.buildingCount} buildings`);

  let hudTimer = 0;
  let streamTimer = 0;
  const dashboard = new Dashboard($('dash'));
  const fpsEl = $('fps');
  let fpsFrames = 0;
  let fpsStart = performance.now();
  const timer = new THREE.Timer();
  timer.connect(document); // pauses delta while the tab is hidden
  renderer.setAnimationLoop((time) => {
    timer.update(time);
    const dt = Math.min(timer.getDelta(), 0.05);
    car.update(dt, gamepads.poll(input), world);
    gamepads.feel(car);
    audio.update(dt, car);
    if (car.rescued) showToast('Back on the road', 'The car was stuck');
    car.landingImpact = car.wallImpact = 0;
    car.rescued = false;
    streamTimer -= dt;
    if (streamTimer <= 0) {
      streamTimer = 0.5;
      world.update(car.position.x, car.position.z);
    }

    // Right stick: circles the car like dragging does.
    const { look } = gamepads;
    const looking = look.x !== 0 || look.y !== 0;
    if (looking) {
      orbit.yaw -= look.x * 2.8 * dt;
      orbit.pitch = Math.min(1.45, Math.max(0.02, orbit.pitch + look.y * 1.6 * dt));
      orbit.idle = 0;
    }

    // Back to the chase view after 1.5 s without looking around while driving.
    orbit.idle += dt;
    if (!orbit.dragging && orbit.idle > 1.5 && Math.abs(car.speed) > 3) {
      const k = 1 - Math.exp(-dt * 2);
      orbit.yaw = Math.atan2(Math.sin(orbit.yaw), Math.cos(orbit.yaw)) * (1 - k);
      orbit.pitch += (DEFAULT_PITCH - orbit.pitch) * k;
    }
    fwd.set(Math.sin(car.heading), 0, Math.cos(car.heading));
    const a = car.heading + orbit.yaw;
    // In a tunnel the camera follows closer, below the ceiling.
    const roof = world.roofAt(car.position.x, car.position.z, car.position.y);
    const flat = Math.min(roof < Infinity ? 7.5 : Infinity, orbit.dist * Math.cos(orbit.pitch));
    const camY = Math.min(car.position.y + orbit.dist * Math.sin(orbit.pitch), roof - 1.5);
    camTarget.set(car.position.x - Math.sin(a) * flat, camY, car.position.z - Math.cos(a) * flat);
    camera.position.lerp(camTarget, 1 - Math.exp(-dt * (orbit.dragging || looking ? 25 : 5)));
    const cam = camera.position;
    let floor = world.groundAt(cam.x, cam.z, car.position.y);
    // Where the tunnel bends the camera would end up in the rock.
    for (let i = 0; i < 6 && floor > roof; i++) {
      cam.lerp(car.position, 0.3);
      floor = world.groundAt(cam.x, cam.z, car.position.y);
    }
    if (floor < roof) cam.y = Math.max(cam.y, floor + 0.4);
    cam.y = Math.min(cam.y, world.roofAt(cam.x, cam.z, car.position.y) - 0.5);
    // Nor does it go into buildings: it comes closer, and higher up when there is hardly any room.
    eye.copy(car.position).setY(car.position.y + 1.2);
    toCam.copy(cam).sub(eye);
    const away = toCam.length();
    toCam.multiplyScalar((away + 0.8) / (away || 1)).add(eye); // a bit further, or the wall fills the view
    const free = world.viewTo(eye, toCam) * (away + 0.8) - 0.8;
    if (free < away) {
      cam.lerpVectors(eye, cam, Math.max(0.05, free / away));
      toCam.copy(cam).setY(cam.y + Math.max(0, 4.5 - free) * 0.8);
      cam.lerp(toCam, world.viewTo(cam, toCam) * 0.9);
    }
    // Look ahead of the car in the chase view, at the car itself when orbiting round it.
    const ahead = 4 * Math.max(0, Math.cos(orbit.yaw)) * Math.min(1, orbit.dist / DEFAULT_DIST);
    lookAt.copy(car.position).addScaledVector(fwd, ahead).setY(car.position.y + 0.9 + 0.6 * Math.max(0, Math.cos(orbit.yaw)));
    camera.lookAt(lookAt);
    // NOS: the view widens a little, for a sense of speed.
    const fov = car.nosActive ? 76 : 65;
    if (Math.abs(camera.fov - fov) > 0.05) {
      camera.fov += (fov - camera.fov) * (1 - Math.exp(-dt * 4));
      camera.updateProjectionMatrix();
    }

    sun.position.copy(car.position).add(SUN_OFFSET);
    sun.target.position.copy(car.position);

    hudTimer -= dt;
    if (hudTimer <= 0) {
      hudTimer = 0.2;
      updateHud(world, car);
      streetLabels.update(car.position.x, car.position.z, camera);
    }
    dashboard.track(car.position.x, car.position.z);
    dashboard.draw(dt, car);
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
  $('street').textContent = world.nearestStreet(x, z) ?? '';
  // Car height above sea level (terrain or bridge deck under the wheels).
  $('altitude').textContent = `${Math.round(car.position.y - 0.22)} m a.s.l.`;
  $('coords').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

start();
