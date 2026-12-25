// Runs inside the game's page (serialised by run.js): crashes, drops and drives the car around the buildings
// near the origin, simulated in one go rather than in real time.
// Returns { counts: failures per kind, where: the first few as text, tried: attempts per kind }.
export function testCollisions({ perKind = 12, fuzz = 60 } = {}) {
  const { car, world } = window.game;
  const REACH = 700; // meters from the origin
  const ROAD_LIFT = 0.22;
  const NONE = { forward: false, back: false, left: false, right: false, handbrake: false, nos: false };
  const chunks = [...world.chunks.values()].filter((c) => c.solids);
  const counts = {};
  const where = {};
  const tried = {};
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  /** One attempt: fn returns a text when it failed, false when the spot doesn't suit the test. */
  const attempt = (kind, x, z, fn) => {
    counts[kind] ??= 0;
    where[kind] ??= [];
    tried[kind] ??= 0;
    if (tried[kind] >= perKind) return;
    const result = fn();
    if (result === false) return;
    tried[kind]++;
    if (result) {
      counts[kind]++;
      if (where[kind].length < 12) where[kind].push(`${x.toFixed(1)},${z.toFixed(1)} ${result}`);
    }
  };
  /** Simulates s seconds; check(t) may return a text (failure) to stop. */
  const run = (s, input, check = () => null) => {
    for (let t = 0; t < s; t += 1 / 60) {
      car.update(1 / 60, typeof input === 'function' ? input(t) : { ...NONE, ...input }, world);
      const p = car.position;
      if (![p.x, p.y, p.z, car.vx, car.vz].every(Number.isFinite)) return 'not a number';
      const bad = check(t);
      if (bad) return bad;
    }
    return null;
  };
  const inside = () => world.insideSolid(car.position.x, car.position.z, car.position.y, true);
  const notInside = () => (inside() ? `inside a building at ${car.position.x.toFixed(1)},${car.position.z.toFixed(1)}, height ${car.position.y.toFixed(1)}` : null);
  /** Puts the car in the air at height y, moving at v m/s along its heading and up at vz. */
  const launch = (x, z, heading, y, v = 0, vz = 0) => {
    car.place(x, z, heading, y - ROAD_LIFT);
    car.vx = v;
    car.vz = vz;
  };

  // Every building near the origin: { c, o, bottom, top, rings, pitched, x, z (a point well inside), room (meters around that) }.
  const buildings = [];
  for (const c of chunks) {
    const d = c.solids.data;
    for (let o = 0; o < d.length; o += d[o]) {
      if (d[o + 1] !== 1) continue;
      const [x0, z0, x1, z1] = d.subarray(o + 4, o + 8);
      if (Math.hypot((x0 + x1) / 2, (z0 + z1) / 2) > REACH) continue;
      const rings = [];
      let p = o + 9;
      for (let r = 0; r < d[o + 8]; r++) {
        const n = d[p++];
        rings.push(Array.from({ length: n }, (_, i) => [d[p + 2 * i], d[p + 2 * i + 1]]));
        p += 2 * n;
      }
      buildings.push({ c, o, bottom: d[o + 2], top: d[o + 3], rings, pitched: d[p] > 0, box: [x0, z0, x1, z1] });
    }
  }
  /** Distance from x/z to the closest wall standing at height y. */
  const wallDistance = (x, z, y) => {
    let best = Infinity;
    world.query(x, z, 2, (w) => {
      if (w.data.bottom > y || w.data.top < y) return;
      const [dx, dz] = [w.bx - w.ax, w.bz - w.az];
      const t = Math.max(0, Math.min(1, ((x - w.ax) * dx + (z - w.az) * dz) / (dx * dx + dz * dz || 1)));
      best = Math.min(best, Math.hypot(x - w.ax - dx * t, z - w.az - dz * t));
    });
    return best;
  };

  // Houses open at street level, though no street, track or path runs through them.
  [counts.hollow, where.hollow, tried.hollow] = [0, [], 0];
  for (const b of buildings) {
    const edges = b.rings.flatMap((ring) => ring.map((p, i) => [p, ring[(i + 1) % ring.length]]));
    const y = Math.max(b.bottom, ...edges.map(([[x, z]]) => world.heightAt(x, z))) + 1;
    if (b.bottom > world.heightAt(...b.rings[0][0]) + 1.5 || y > b.top - 1) continue;
    tried.hollow++;
    const opening = edges.flatMap(([[ax, az], [bx, bz]]) => {
      const n = Math.floor(Math.hypot(bx - ax, bz - az) / 1.5);
      return Array.from({ length: n }, (_, i) => [ax + ((bx - ax) * (i + 0.5)) / n, az + ((bz - az) * (i + 0.5)) / n]);
    }).find(([x, z]) => wallDistance(x, z, y) > 0.3);
    if (!opening) continue;
    // Clipping a corner counts too.
    const longer = edges.map(([[ax, az], [bx, bz]]) => {
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const [ex, ez] = [((bx - ax) * 0.4) / len, ((bz - az) * 0.4) / len];
      return [[ax - ex, az - ez], [bx + ex, bz + ez]];
    });
    const side = (a, c, p) => (c[0] - a[0]) * (p[1] - a[1]) - (c[1] - a[1]) * (p[0] - a[0]);
    const [x0, z0, x1, z1] = b.box;
    const street = [...world.chunks.values()].some((c) => [c.surfaceGrid, c.bridgeGrid].some((grid) => {
      let hit = false;
      grid?.query((x0 + x1) / 2, (z0 + z1) / 2, Math.hypot(x1 - x0, z1 - z0) / 2 + 1, (s) => {
        // A bit longer: a street can start right behind the wall, at a junction.
        const len = Math.hypot(s.bx - s.ax, s.bz - s.az) || 1;
        const [ex, ez] = [((s.bx - s.ax) * 1.5) / len, ((s.bz - s.az) * 1.5) / len];
        const [p, q] = [[s.ax - ex, s.az - ez], [s.bx + ex, s.bz + ez]];
        hit ||= longer.some(([a, c]) => side(a, c, p) * side(a, c, q) <= 0 && side(p, q, a) * side(p, q, c) <= 0);
      });
      return hit;
    }));
    if (street) continue;
    counts.hollow++;
    if (where.hollow.length < 12) where.hollow.push(`${opening.map((v) => v.toFixed(1))} open at street level`);
  }

  const edgeDistance = (b, x, z) => {
    let best = Infinity;
    for (const ring of b.rings) {
      ring.forEach(([ax, az], i) => {
        const [bx, bz] = ring[(i + 1) % ring.length];
        const len2 = (bx - ax) ** 2 + (bz - az) ** 2 || 1;
        const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / len2));
        best = Math.min(best, Math.hypot(x - ax - (bx - ax) * t, z - az - (bz - az) * t));
      });
    }
    return best;
  };
  /** The roomiest of a grid of points in the box for which ok(x, z). */
  const roomiest = (b, [x0, z0, x1, z1], ok) => {
    let best = null;
    for (let i = 1; i < 12; i++) {
      for (let j = 1; j < 12; j++) {
        const [x, z] = [x0 + ((x1 - x0) * i) / 12, z0 + ((z1 - z0) * j) / 12];
        const room = ok(x, z) ? edgeDistance(b, x, z) : 0;
        if (room > (best?.room ?? 0)) best = { x, z, room };
      }
    }
    return best;
  };
  const topAt = (x, z) => {
    let top = -Infinity;
    for (const c of chunks) c.solids.at(x, z, (s) => s.landable && (top = Math.max(top, s.top)));
    return top;
  };
  const shuffled = buildings.map((b) => [random(), b]).sort((a, b) => a[0] - b[0]).map((v) => v[1]);

  for (const b of shuffled) {
    if ((tried.flatRoof ?? 0) >= perKind && (tried.pitchedRoof ?? 0) >= perKind && (tried.offRoof ?? 0) >= perKind) break;
    const spot = roomiest(b, b.box, (x, z) => b.c.solids.contains(b.o, x, z));
    if (!spot || spot.room < 3 || Math.abs(topAt(spot.x, spot.z) - b.top) > (b.pitched ? 6 : 0.01)) continue;
    const top = topAt(spot.x, spot.z);
    if (top < world.streetAt(spot.x, spot.z) + 3) continue;
    // Dropped onto the roof.
    attempt(b.pitched ? 'pitchedRoof' : 'flatRoof', spot.x, spot.z, () => {
      launch(spot.x, spot.z, random() * 6.28, top + 4);
      const bad = run(4, {}, notInside); // small ones it slides off
      if (bad) return bad;
      const p = car.position;
      const roof = topAt(p.x, p.z);
      if (b.pitched && roof === -Infinity) return null; // slid off
      return Math.abs(p.y - ROAD_LIFT - roof) > 0.6 ? `${(p.y - roof).toFixed(1)} m off the roof at ${roof.toFixed(1)}` : null;
    });
    // And off its edge.
    attempt('offRoof', spot.x, spot.z, () => {
      launch(spot.x, spot.z, random() * 6.28, top + 0.3);
      let last = car.position.clone();
      let longest = 0;
      const bad = run(7, { forward: true }, () => {
        const jump = Math.hypot(car.position.x - last.x, car.position.z - last.z) - Math.hypot(car.vx, car.vy) / 60;
        longest = Math.max(longest, jump);
        last = car.position.clone();
        return notInside();
      });
      return bad ?? (longest > 0.6 ? `jerked ${longest.toFixed(1)} m sideways` : null);
    });
  }

  for (const b of shuffled) {
    if ((tried.airWall ?? 0) >= perKind) break;
    const ring = b.rings[0];
    const i = ring.reduce((best, p, k) => {
      const len = (m) => Math.hypot(ring[(m + 1) % ring.length][0] - ring[m][0], ring[(m + 1) % ring.length][1] - ring[m][1]);
      return len(k) > len(best) ? k : best;
    }, 0);
    const [p, q] = [ring[i], ring[(i + 1) % ring.length]];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const [mx, mz] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    let [nx, nz] = [-(q[1] - p[1]) / len, (q[0] - p[0]) / len];
    if (b.c.solids.contains(b.o, mx + nx * 0.5, mz + nz * 0.5)) [nx, nz] = [-nx, -nz];
    const foot = Math.max(b.bottom, world.streetAt(mx + nx * 10, mz + nz * 10));
    if (len < 8 || b.top < foot + 9) continue;
    // Straight into a wall, up in the air at 290 km/h.
    const y = foot + 5 + random() * (b.top - foot - 8);
    const [sx, sz] = [mx + nx * 10, mz + nz * 10];
    if ([1, 3, 5, 7, 9].some((k) => topAt(mx + nx * k, mz + nz * k) > y - 3)) continue;
    const angle = (random() - 0.5) * 1.2;
    const [fx, fz] = [sx - nz * Math.tan(angle) * 10, sz + nx * Math.tan(angle) * 10];
    const heading = Math.atan2(-nx, -nz) + angle;
    const ahead = (d) => b.c.solids.contains(b.o, fx + Math.sin(heading) * d, fz + Math.cos(heading) * d);
    if (![13, 14, 15, 16].every(ahead)) continue; // a niche, or just a corner
    attempt('airWall', mx, mz, () => {
      launch(fx, fz, heading, y, 80, 2);
      if (inside()) return false;
      let hit = false;
      const bad = run(1.5, {}, () => {
        hit ||= car.speed < 70;
        return notInside();
      });
      return bad ?? (hit ? null : 'flew through');
    });
  }

  // Up against the underside of a raised part.
  for (const b of shuffled) {
    const spot = roomiest(b, b.box, (x, z) => b.c.solids.contains(b.o, x, z));
    if (!spot || spot.room < 1.5) continue;
    const below = world.groundAt(spot.x, spot.z, b.bottom - 3);
    if (b.bottom < below + 2.5 || world.insideSolid(spot.x, spot.z, below) || world.ceilingAt(spot.x, spot.z, below) < b.bottom - 0.01) continue;
    attempt('underside', spot.x, spot.z, () => {
      launch(spot.x, spot.z, random() * 6.28, below + ROAD_LIFT, 0, 18);
      return run(3, {}, () => (car.position.y + 1.2 > b.bottom && topAt(car.position.x, car.position.z) >= b.top - 0.1 && car.position.y < b.top - 0.5 ? `at ${car.position.y.toFixed(1)}, underside ${b.bottom.toFixed(1)}` : notInside()));
    });
  }

  // Into a courtyard: down to its ground, and not through its walls.
  for (const b of shuffled) {
    for (const hole of b.rings.slice(1)) {
      const xs = hole.map((v) => v[0]);
      const zs = hole.map((v) => v[1]);
      const spot = roomiest(b, [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)], (x, z) => topAt(x, z) === -Infinity);
      if (!spot || spot.room < 4 || b.top < b.bottom + 4) continue;
      attempt('courtyard', spot.x, spot.z, () => {
        launch(spot.x, spot.z, random() * 6.28, b.top + 2);
        const bad = run(3, {}, notInside) ?? run(5, (t) => ({ ...NONE, forward: t % 2 < 1.4, back: t % 2 >= 1.4, left: t > 2 }), notInside);
        const { x, y, z } = car.position;
        return bad ?? (Math.abs(y - ROAD_LIFT - world.groundAt(x, z, y)) > 0.5 || y > b.top - 1 ? `hangs at ${y.toFixed(1)}` : null);
      });
    }
  }

  // Roads: every line as [x, z, height] points, with what stands over it.
  const lines = [];
  for (const [grid, c] of chunks.flatMap((c) => [['surfaceGrid', c], ['bridgeGrid', c]])) {
    const byId = new Map();
    const seen = new Set();
    for (const list of c[grid].cells.values()) for (const s of list) {
      if (seen.has(s) || s.data.id < 0 || s.data.halfW < 1.5) continue;
      seen.add(s);
      (byId.get(s.data.id) ?? byId.set(s.data.id, []).get(s.data.id)).push(s);
    }
    for (const segs of byId.values()) {
      if (Math.hypot(segs[0].ax, segs[0].az) > REACH) continue;
      // Segments come cell by cell: put them back in order.
      const next = new Map(segs.map((s) => [`${s.ax},${s.az}`, s]));
      const ends = new Set(segs.map((s) => `${s.bx},${s.bz}`));
      let s = segs.find((q) => !ends.has(`${q.ax},${q.az}`));
      if (!s) continue;
      const pts = [[s.ax, s.az, s.data.ya]];
      for (let n = 0; s && n <= segs.length; n++) {
        pts.push([s.bx, s.bz, s.data.yb]);
        s = next.get(`${s.bx},${s.bz}`);
      }
      lines.push({ pts, bridge: grid === 'bridgeGrid', halfW: segs[0].data.halfW });
    }
  }
  const shuffledLines = lines.map((l) => [random(), l]).sort((a, b) => a[0] - b[0]).map((v) => v[1]);

  /** Drives along points [x, z, y] at some 30 km/h; returns a text when it doesn't get there or leaves the road's height. */
  const follow = (pts) => {
    const [a, b] = pts;
    car.rescued = false;
    car.place(a[0], a[1], Math.atan2(b[0] - a[0], b[1] - a[1]), a[2]);
    let at = 0;
    let total = 0;
    for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const steer = () => {
      const p = car.position;
      const away = (i) => Math.hypot(pts[i][0] - p.x, pts[i][1] - p.z);
      while (at < pts.length - 1 && (away(at) < 5 || away(at + 1) < away(at))) at++;
      const aim = Math.atan2(pts[at][0] - p.x, pts[at][1] - p.z) - car.heading;
      const off = Math.atan2(Math.sin(aim), Math.cos(aim));
      return { ...NONE, throttle: car.speed < 8 ? 0.6 : 0, brake: car.speed > 10 ? 0.4 : 0, steer: Math.max(-1, Math.min(1, off * 2.5)) };
    };
    const arrived = () => at === pts.length - 1 && Math.hypot(pts[at][0] - car.position.x, pts[at][1] - car.position.z) < 5;
    const bad = run(total / 4 + 6, steer, () => {
      if (arrived()) return 'arrived';
      const { x, y, z } = car.position;
      if (car.rescued) return `wedged at ${x.toFixed(1)},${z.toFixed(1)}`;
      if (Math.min(...pts.map((q) => Math.abs(q[2] + ROAD_LIFT - y))) > 2.5) return `at ${y.toFixed(1)}, off the road's height at ${x.toFixed(1)},${z.toFixed(1)}`;
      return notInside();
    });
    if (bad === 'arrived') return null;
    return bad ?? `stopped at ${car.position.x.toFixed(1)},${car.position.z.toFixed(1)}`;
  };
  const buildingAt = ([x, z]) => topAt(x, z) > -Infinity;
  for (const l of shuffledLines) {
    const i = l.pts.findIndex((p, k) => k > 0 && k < l.pts.length - 1 && buildingAt(p));
    if (i < 0) continue;
    // Not from or to its very end: that can be right at a wall.
    const part = l.pts.slice(Math.max(1, i - 4), Math.min(l.pts.length - 1, i + 7));
    const straight = part.every((p, k) => {
      if (!k || k === part.length - 1) return true;
      const [u, v] = [[p[0] - part[k - 1][0], p[1] - part[k - 1][1]], [part[k + 1][0] - p[0], part[k + 1][1] - p[1]]];
      return u[0] * v[0] + u[1] * v[1] > 0.7 * Math.hypot(...u) * Math.hypot(...v);
    });
    // Some old alleys beside the archway are narrower than the car.
    if (part.some((p, k) => k && [0.25, 0.5, 0.75, 1].some((t) => wallDistance(...[0, 1, 2].map((j) => part[k - 1][j] + (p[j] - part[k - 1][j]) * t + (j === 2 ? 1 : 0))) < 1))) continue;
    if (part.length < 5 || !straight || buildingAt(part[0]) || buildingAt(part[part.length - 1])) continue;
    attempt(l.bridge ? 'bridgeThroughBuilding' : 'archway', l.pts[i][0], l.pts[i][1], () => follow(part));
    if (!l.bridge) attempt('archwayJump', l.pts[i][0], l.pts[i][1], () => {
      const [x, z, y] = l.pts[i];
      if (world.insideSolid(x, z, y)) return 'the road is inside the building';
      let ceiling = y + 5; // or higher, where the building itself starts further up
      for (const c of chunks) c.solids.at(x, z, (q) => q.landable && (ceiling = Math.max(ceiling, q.bottom)));
      launch(x, z, Math.atan2(l.pts[i + 1][0] - x, l.pts[i + 1][1] - z), y + ROAD_LIFT, 0, 12);
      return run(3, {}, () => (car.position.y > ceiling && buildingAt([car.position.x, car.position.z]) ? 'went through the ceiling' : notInside()));
    });
  }

  // Respawning beside buildings: on the street, clear of them.
  for (const l of shuffledLines) {
    const p = l.pts[l.pts.length >> 1];
    if (l.bridge || ![[4, 0], [-4, 0], [0, 4], [0, -4]].some(([dx, dz]) => buildingAt([p[0] + dx, p[1] + dz]))) continue;
    attempt('respawn', p[0], p[1], () => {
      const q = l.pts[(l.pts.length >> 1) - 1];
      const y = world.groundAt(p[0], p[1]);
      car.place(p[0], p[1], Math.atan2(p[0] - q[0], p[1] - q[1]), y);
      const roof = topAt(p[0], p[1]);
      if (roof > -Infinity && y > roof - 1 && roof > world.streetAt(p[0], p[1]) + 1) return 'on a roof';
      const bad = notInside() ?? run(1, {}, notInside);
      return bad ?? (Math.hypot(car.position.x - p[0], car.position.z - p[1]) > 3 ? 'pushed away' : null);
    });
  }

  // Anything goes: thrown in at random, it never ends up inside anything and can always drive on.
  perKind = fuzz;
  for (let n = 0; n < fuzz * 2; n++) {
    const [x, z] = [(random() - 0.5) * 900, (random() - 0.5) * 900];
    const y = world.streetAt(x, z) + 1 + random() * 30;
    if (world.insideSolid(x, z, y)) continue;
    attempt('thrown', x, z, () => {
      const keys = random();
      const turn = random();
      launch(x, z, random() * 6.28, y, (random() - 0.3) * 80, random() * 10);
      const bad = run(8, { forward: keys < 0.7, back: keys > 0.8, left: turn < 0.3, right: turn > 0.7, nos: keys < 0.3 }, notInside);
      if (bad) return bad;
      const from = car.position.clone();
      let far = 0;
      car.rescued = false;
      const drive = (input) => run(2.5, input, () => {
        far = Math.max(far, Math.hypot(car.position.x - from.x, car.position.z - from.z));
        return notInside();
      });
      const stuck = drive({ back: true }) ?? drive({ forward: true, left: true }) ?? drive({ back: true, right: true }) ?? drive({ forward: true });
      return stuck ?? (far < 1.5 ? `stuck at ${from.x.toFixed(1)},${from.z.toFixed(1)}, height ${from.y.toFixed(1)}, heading ${car.heading.toFixed(2)}` : null);
    });
  }
  car.place(world.spawn.x, world.spawn.z, world.spawn.heading ?? 0, world.groundAt(world.spawn.x, world.spawn.z));
  return { counts, where, tried };
}
