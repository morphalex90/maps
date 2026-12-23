// On-screen controls for touch devices (shown via CSS only when the primary pointer is coarse).
// Hold buttons drive `input` directly; tap buttons replay the matching keyboard shortcut so every
// existing key handler (car swap, respawn, radio…) works unchanged.
//
// Hold buttons are driven by raw touch events rather than pointer events: every move re-tests each
// finger against every button, so several buttons work at once (brake + steer) and a thumb can slide
// from gas to brake. preventDefault on the touches also stops iOS turning two thumbs into a pinch
// gesture, which would otherwise cancel one of the presses.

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
const SLOP = 10; // px of forgiveness around each hold button

export function initTouch(root, input) {
  const make = (cls, label, title) => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.tabIndex = -1;
    if (title) b.title = title;
    return b;
  };

  const holds = HOLD.map(([key, label]) => {
    const el = make(`hold ${key}`, label);
    root.append(el);
    return { key, el };
  });

  const actions = document.createElement('div');
  actions.className = 'actions';
  for (const [code, label, title] of TAP) {
    const b = make('tap', label, title);
    b.dataset.code = code;
    actions.append(b);
  }
  root.append(actions);

  // Recompute which hold buttons have a finger on them from every active touch.
  const update = (touches) => {
    const rects = holds.map((h) => h.el.getBoundingClientRect());
    holds.forEach((h, i) => {
      const r = rects[i];
      let on = false;
      for (const t of touches) {
        if (t.clientX >= r.left - SLOP && t.clientX <= r.right + SLOP && t.clientY >= r.top - SLOP && t.clientY <= r.bottom + SLOP) {
          on = true;
          break;
        }
      }
      input[h.key] = on;
      h.el.classList.toggle('on', on);
    });
  };
  // Only fingers that started on a hold button steer the car (a camera drag passing over must not).
  const owned = new Set();
  const ownedTouches = (e) => [...e.touches].filter((t) => owned.has(t.identifier));

  root.addEventListener(
    'touchstart',
    (e) => {
      e.preventDefault();
      for (const t of e.changedTouches) {
        const tap = t.target.closest?.('.tap');
        if (tap) {
          dispatchEvent(new KeyboardEvent('keydown', { code: tap.dataset.code }));
          dispatchEvent(new KeyboardEvent('keyup', { code: tap.dataset.code }));
        } else if (t.target.closest?.('.hold')) owned.add(t.identifier);
      }
      update(ownedTouches(e));
    },
    { passive: false },
  );
  root.addEventListener(
    'touchmove',
    (e) => {
      e.preventDefault();
      update(ownedTouches(e));
    },
    { passive: false },
  );
  const end = (e) => {
    for (const t of e.changedTouches) owned.delete(t.identifier);
    update(ownedTouches(e));
  };
  root.addEventListener('touchend', end);
  root.addEventListener('touchcancel', end);
  root.addEventListener('contextmenu', (e) => e.preventDefault());
  // Safari's own pinch gesture events: never let them start from the controls.
  root.addEventListener('gesturestart', (e) => e.preventDefault());

  // Release everything if the page loses focus mid-press (call, app switch…).
  addEventListener('blur', () => {
    owned.clear();
    update([]);
  });
}
