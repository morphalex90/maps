// Runs inside the game's page (serialised by run.js): measures defects of the world around the car.
// Returns { counts, where }: number of defects per kind, and the worst few of each as text.
export function measureWorld() {
  const { world } = window.game;
  const chunks = [...world.chunks].filter(([, c]) => c.bridgeGrid);
  const counts = {};
  const where = {};
  /** Collects defects of one kind: fn(add) calls add(size, text) for each. */
  const collect = (kind, fn) => {
    const found = [];
    fn((size, text) => found.push([size, text]));
    counts[kind] = found.length;
    where[kind] = found.sort((a, b) => b[0] - a[0]).slice(0, 12).map((f) => f[1]);
  };
  const segments = (grid) => {
    const all = new Set();
    for (const list of grid.cells.values()) for (const s of list) all.add(s);
    return all;
  };
  const at = (x, z) => `${x.toFixed(0)},${z.toFixed(0)}`;
  const side = (a, x, z) => (a.bx - a.ax) * (z - a.az) - (a.bz - a.az) * (x - a.ax);
  const crosses = (a, b) => side(a, b.ax, b.az) * side(a, b.bx, b.bz) < 0 && side(b, a.ax, a.az) * side(b, a.bx, a.bz) < 0;
  /** Between two segments; roads are sometimes mapped exactly along a wall. */
  const sine = (a, b) => Math.abs((a.bx - a.ax) * (b.bz - b.az) - (a.bz - a.az) * (b.bx - b.ax)) / (Math.hypot(a.bx - a.ax, a.bz - a.az) * Math.hypot(b.bx - b.ax, b.bz - b.az));
  const drivable = (s) => s.data.halfW >= 1.5 && s.data.halfW < 8;

  // Walls, cars or furniture across the middle of a road (dead ends may stop at one).
  collect('blocked', (add) => {
    for (const [, c] of chunks) {
      const lines = Map.groupBy([...segments(c.surfaceGrid)].filter(drivable), (s) => s.data.id);
      for (const line of lines.values()) {
        const uses = new Map();
        for (const s of line) for (const k of [`${s.ax},${s.az}`, `${s.bx},${s.bz}`]) uses.set(k, (uses.get(k) ?? 0) + 1);
        for (const s of line) {
          if (uses.get(`${s.ax},${s.az}`) < 2 || uses.get(`${s.bx},${s.bz}`) < 2) continue;
          const y = (s.data.ya + s.data.yb) / 2;
          let hit = null;
          world.query((s.ax + s.bx) / 2, (s.az + s.bz) / 2, 4, (w) => {
            if (!hit && y <= w.data.top - 0.2 && y + 1.2 >= w.data.bottom && crosses(s, w) && sine(s, w) > 0.05) hit = w;
          });
          if (hit) add(s.data.halfW, `${at(s.ax, s.az)} road ${(s.data.halfW * 2).toFixed(1)} m wide at ${y.toFixed(1)}, obstacle ${hit.data.bottom.toFixed(1)}..${hit.data.top.toFixed(1)}`);
        }
      }
    }
  });

  // Streets with a house standing on their edge.
  collect('houseOnStreet', (add) => {
    for (const [, c] of chunks) {
      for (const s of segments(c.surfaceGrid)) {
        if (s.data.id < 0 || s.data.halfW < 3 || s.data.halfW >= 8) continue;
        let free = s.data.halfW;
        world.query(s.ax, s.az, s.data.halfW, (w) => {
          const [dx, dz] = [w.bx - w.ax, w.bz - w.az];
          const len2 = dx * dx + dz * dz;
          if (len2 < 4 || w.data.top - w.data.bottom < 4 || w.data.bottom > s.data.ya + 1.2 || w.data.top < s.data.ya + 3.5) return;
          const t = Math.max(0, Math.min(1, ((s.ax - w.ax) * dx + (s.az - w.az) * dz) / len2));
          free = Math.min(free, Math.hypot(s.ax - w.ax - dx * t, s.az - w.az - dz * t));
        });
        if (free < s.data.halfW - 0.1) add(s.data.halfW - free, `${at(s.ax, s.az)} ${(s.data.halfW - free).toFixed(1)} m of a ${(s.data.halfW * 2).toFixed(1)} m street`);
      }
    }
  });

  // Roads that share a vertex but not its height.
  for (const [kind, grid] of [['groundSteps', 'surfaceGrid'], ['bridgeSteps', 'bridgeGrid']]) {
    collect(kind, (add) => {
      const vertices = new Map();
      for (const [key, c] of chunks) {
        for (const s of segments(c[grid])) {
          if (s.data.id < 0) continue; // the ground above an underpass
          for (const [x, z, y] of [[s.ax, s.az, s.data.ya], [s.bx, s.bz, s.data.yb]]) {
            const k = `${Math.round(x * 4)},${Math.round(z * 4)}`;
            if (!vertices.has(k)) vertices.set(k, []);
            vertices.get(k).push({ x, z, y, key, w: s.data.halfW * 2, id: `${key} ${s.data.id}` });
          }
        }
      }
      for (const v of vertices.values()) {
        const ys = v.map((q) => q.y);
        const step = Math.max(...ys) - Math.min(...ys);
        // Two lines that pass each other here, one above the other, or one that winds round over itself.
        const passes = Object.values(Object.groupBy(v, (q) => q.id)).every((q) => q.length > 1);
        if (passes && step > 2) continue;
        if (step > 0.25) add(step, `${at(v[0].x, v[0].z)} ${step.toFixed(2)} m${new Set(v.map((q) => q.key)).size > 1 ? ' (tile edge)' : ''}: ${[...new Set(v.map((q) => `${q.w.toFixed(1)}@${q.y.toFixed(1)}`))].join(' ')}`);
      }
    });
  }

  // The two halves of a road or bridge at a tile edge.
  collect('seams', (add) => {
    const ends = [];
    for (const [key, c] of chunks) {
      const { minE, maxE, minN, maxN } = c.bounds;
      for (const grid of ['bridgeGrid', 'surfaceGrid']) {
        for (const s of segments(c[grid])) {
          if (s.data.id < 0) continue;
          for (const [x, z, y] of [[s.ax, s.az, s.data.ya], [s.bx, s.bz, s.data.yb]]) {
            if (Math.min(Math.abs(x - minE), Math.abs(x - maxE), Math.abs(-z - minN), Math.abs(-z - maxN)) < 0.3) ends.push({ x, z, y, key, grid, w: s.data.halfW });
          }
        }
      }
    }
    for (const p of ends) {
      const other = ends.filter((q) => q.key > p.key && q.grid === p.grid && Math.hypot(q.x - p.x, q.z - p.z) < 0.6 && Math.abs(q.w - p.w) < 0.01);
      const step = Math.min(...other.map((q) => Math.abs(q.y - p.y)));
      if (other.length && step > 0.15) add(step, `${at(p.x, p.z)} ${step.toFixed(2)} m, ${p.grid}, ${(p.w * 2).toFixed(1)} m wide`);
    }
  });

  // Tunnels: a car in the middle must stay on the tunnel's floor, one above it on the ground.
  collect('tunnels', (add) => {
    for (const [, c] of chunks) {
      for (const s of segments(c.surfaceGrid)) {
        if (s.data.id >= 0) continue;
        const [x, z, y] = [(s.ax + s.bx) / 2, (s.az + s.bz) / 2, (s.data.ya + s.data.yb) / 2];
        const below = world.groundAt(x, z, y) - y;
        const above = world.groundAt(x, z) - world.heightAt(x, z);
        const falls = above < -1 && world.groundAt(x, z) < y + 4; // else on another street, which lies in a trench above it
        if (Math.abs(below) > 0.3 || falls) add(Math.abs(below), `${at(x, z)} floor off by ${below.toFixed(1)} m, ground above by ${above.toFixed(1)} m`);
      }
    }
  });

  // Car decks no road engineer would build.
  collect('steepDecks', (add) => {
    for (const [, c] of chunks) {
      for (const s of segments(c.bridgeGrid)) {
        const len = Math.hypot(s.bx - s.ax, s.bz - s.az);
        const grade = Math.abs(s.data.yb - s.data.ya) / len;
        if (s.data.id >= 0 && s.data.halfW > 2.5 && len > 2 && grade > 0.12) add(grade, `${at(s.ax, s.az)} ${(grade * 100).toFixed(0)}%, ${(s.data.ya - world.heightAt(s.ax, s.az)).toFixed(1)} m above ground`);
      }
    }
  });

  // Bridges too low for the street below them.
  collect('lowBridges', (add) => {
    const seen = new Set();
    for (const [, c] of chunks) {
      for (const s of segments(c.bridgeGrid)) {
        if (s.data.halfW < 1.5) continue;
        for (const [, o] of chunks) {
          o.surfaceGrid?.query((s.ax + s.bx) / 2, (s.az + s.bz) / 2, 4, (g) => {
            if (g.data.id < 0 || g.data.halfW < 1.5 || !crosses(s, g) || sine(s, g) < 0.3) return;
            if (seen.has(`${s.ax},${s.az},${g.ax},${g.az}`)) return;
            seen.add(`${s.ax},${s.az},${g.ax},${g.az}`);
            const gap = (s.data.ya + s.data.yb - g.data.ya - g.data.yb) / 2;
            if (gap > 0.8 && gap < 3.5) add(3.5 - gap, `${at(s.ax, s.az)} ${gap.toFixed(1)} m of headroom`);
          });
        }
      }
    }
  });

  return { counts, where };
}

/** Puts the car at the start of a stretch [x1, z1, x2, z2], `low` = in a trench below the ground there. */
export function startDrive({ line: [x1, z1, x2, z2], low }) {
  const { car, world } = window.game;
  const len = Math.hypot(x2 - x1, z2 - z1);
  const [dx, dz] = [(x2 - x1) / len, (z2 - z1) / len];
  const [x, z] = [x1 - dx * 3, z1 - dz * 3];
  world.update(x, z);
  car.place(x, z, Math.atan2(dx, dz), world.groundAt(x, z, low ? world.heightAt(x, z) - 3 : Infinity));
  const run = (window.run = { len, far: -Infinity, jolt: 0, moved: performance.now(), y: null, heights: [] });
  clearInterval(window.runTimer);
  window.runTimer = setInterval(() => {
    const p = car.position;
    const s = (p.x - x1) * dx + (p.z - z1) * dz;
    if (s > run.far + 0.3) [run.far, run.moved] = [s, performance.now()];
    if (s <= len && run.y !== null) run.jolt = Math.max(run.jolt, Math.abs(p.y - run.y));
    if (s <= len) run.y = p.y;
    run.heights.push(p.y);
  }, 50);
}

/** null while the car is still under way. */
export function driveResult() {
  const { len, far, jolt, moved, y } = window.run;
  const patience = far < 0 ? 8000 : 2500; // ms; a busy machine takes a while to get going
  if (far < len + 1 && performance.now() - moved < patience) return null;
  return { passed: far >= len + 1, far, len, jolt, y };
}
