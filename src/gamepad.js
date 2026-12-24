// PS5 DualSense (or any controller the browser reports with the "standard" layout) over USB or
// Bluetooth. The Gamepad API has no input events, so the state is polled every frame and merged with
// the keyboard / touch input: either can drive. Like on touch screens, the action buttons replay the
// matching keyboard shortcut, so the existing key handlers work unchanged.

const STICK_DEADZONE = 0.12;
const TRIGGER_DEADZONE = 0.04;
const PRESSED = 0.5;
const RUMBLE_IDLE = 5000; // ms without controller input after which it stops rumbling (lying on the desk)

// Standard layout: button indices, with their PlayStation names.
const CROSS = 0;
const SQUARE = 2;
const L2 = 6;
const R2 = 7;
const R3 = 11;
const SHORTCUTS = {
  1: 'KeyC', // circle: change car
  3: 'KeyR', // triangle: respawn
  9: 'KeyM', // options: mute
  12: 'Equal', // d-pad up / down: minimap zoom
  13: 'Minus',
  14: 'KeyP', // d-pad left: radio
  15: 'KeyT', // d-pad right: traction control
};

export const GAMEPAD_HELP =
  'R2 accelerate · L2 brake / reverse · left stick steer · □ handbrake · ✕ NOS · ○ change car · △ respawn · right stick look around, R3 reset view · d-pad ↑↓ minimap zoom, ← radio, → traction control · Options mute';

/** Rescales past the deadzone, so the value eases in from zero. */
function deadzone(value, zone) {
  const size = Math.abs(value);
  return size < zone ? 0 : Math.sign(value) * Math.min(1, (size - zone) / (1 - zone));
}

export class Gamepads {
  connected = false;
  /** Right stick, -1..1: x to the right, y down. */
  look = { x: 0, y: 0 };
  /** What the car gets: keyboard / touch input plus the controller's. */
  drive = {};
  held = []; // buttons down in the previous frame
  index = null;
  lastUsed = -Infinity;
  hitUntil = 0;
  nextHum = 0;

  /** onChange(connected); onPress() on any button; onResetView() when the right stick is clicked. */
  constructor({ onChange, onPress, onResetView }) {
    Object.assign(this, { onChange, onPress, onResetView });
  }

  /** Reads the controller and returns the driving input merged with `input` (keyboard and touch). */
  poll(input) {
    const pad = [...(navigator.getGamepads?.() ?? [])].find((p) => p?.connected && p.mapping === 'standard') ?? null;
    this.pad = pad;
    const down = pad ? pad.buttons.map((b) => b.pressed || b.value > PRESSED) : [];
    if ((pad?.index ?? null) !== this.index) {
      this.index = pad?.index ?? null;
      this.held = down; // the press that wakes the controller up isn't a command
      this.connected = !!pad;
      this.onChange(this.connected);
    }
    Object.assign(this.drive, input, { throttle: 0, brake: 0, steer: 0 });
    this.look.x = this.look.y = 0;
    if (!pad) return this.drive;

    const d = this.drive;
    const axis = (i) => deadzone(pad.axes[i] ?? 0, STICK_DEADZONE);
    d.throttle = deadzone(pad.buttons[R2]?.value ?? 0, TRIGGER_DEADZONE);
    d.brake = deadzone(pad.buttons[L2]?.value ?? 0, TRIGGER_DEADZONE);
    d.steer = -axis(0); // the car steers left for positive values
    d.handbrake ||= !!down[SQUARE];
    d.nos ||= !!down[CROSS];
    this.look.x = axis(2);
    this.look.y = axis(3);

    const pressed = down.map((on, i) => on && !this.held[i]);
    this.held = down;
    if (d.throttle || d.brake || d.steer || this.look.x || this.look.y || down.includes(true)) this.lastUsed = performance.now();
    if (pressed.includes(true)) this.onPress();
    if (pressed[R3]) this.onResetView();
    for (const [i, code] of Object.entries(SHORTCUTS)) {
      if (!pressed[i]) continue;
      dispatchEvent(new KeyboardEvent('keydown', { code }));
      dispatchEvent(new KeyboardEvent('keyup', { code }));
    }
    return d;
  }

  /** Vibration: knocks for walls and landings, a hum for locked or spinning wheels and NOS. */
  feel(car) {
    const now = performance.now();
    if (!this.pad || now - this.lastUsed > RUMBLE_IDLE) return;
    const knock = Math.max(car.wallImpact / 12, car.landingImpact / 10);
    if (knock > 0.1) {
      const strong = Math.min(1, 0.25 + knock);
      this.rumble(120 + 120 * strong, strong, strong * 0.7);
      this.hitUntil = now + 150; // the hum below would cut it short
      return;
    }
    if (now < this.hitUntil || now < this.nextHum) return;
    const sliding = (car.handbrakeLocked && Math.abs(car.vx) > 2) || (car.wheelspin && !car.airborne);
    if (!sliding && !car.nosActive) return;
    this.rumble(140, car.nosActive ? 0.2 : 0.05, sliding ? 0.35 : 0.2);
    this.nextHum = now + 100; // renewed before it runs out
  }

  rumble(duration, strongMagnitude, weakMagnitude) {
    // Not every browser has it, and an effect may be rejected while another one plays.
    this.pad.vibrationActuator?.playEffect?.('dual-rumble', { duration, strongMagnitude, weakMagnitude })?.catch(() => {});
  }
}
