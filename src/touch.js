// On-screen controls for touch devices (shown via CSS only when the primary pointer is coarse).
// Hold buttons drive `input` directly; tap buttons replay the matching keyboard shortcut so every
// existing key handler (car swap, respawn, radio…) works unchanged.

const HOLD = [
  ['left', '◀'],
  ['right', '▶'],
  ['forward', '▲'],
  ['back', '▼'],
  ['handbrake', 'HB'],
  ['nos', 'NOS'],
];
const TAP = [
  ['KeyC', '🚗', 'Change car'],
  ['KeyR', '↺', 'Respawn'],
  ['KeyP', '📻', 'Radio'],
  ['KeyM', '🔇', 'Mute'],
  ['KeyT', 'TC', 'Traction control'],
];

export function initTouch(root, input) {
  const make = (cls, label, title) => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.tabIndex = -1;
    if (title) b.title = title;
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    return b;
  };

  for (const [key, label] of HOLD) {
    const b = make(`hold ${key}`, label);
    const set = (on) => (e) => {
      e.preventDefault();
      input[key] = on;
      b.classList.toggle('on', on);
    };
    b.addEventListener('pointerdown', (e) => {
      b.setPointerCapture(e.pointerId);
      set(true)(e);
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, set(false));
    root.append(b);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  for (const [code, label, title] of TAP) {
    const b = make('tap', label, title);
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      dispatchEvent(new KeyboardEvent('keydown', { code }));
      dispatchEvent(new KeyboardEvent('keyup', { code }));
    });
    actions.append(b);
  }
  root.append(actions);

  // Release everything if the page loses focus mid-press (call, app switch…).
  addEventListener('blur', () => {
    for (const [key] of HOLD) input[key] = false;
    for (const b of root.querySelectorAll('.hold.on')) b.classList.remove('on');
  });
}
