// World tests: loads real places in a headless browser, counts defects, throws the car at buildings and drives a few roads.
//
//   npm test                    all places, compared with test/limits.json
//   npm test -- london milan    only these
//   npm test -- --update        lowers (or sets) the limits to what was measured
//   npm test -- -v              also lists where the worst defects are
//   npm test -- --port 5173     uses a server that's already running
//
// Needs network access for the map tiles, and Chromium: installed by `npx playwright-core install
// chromium`, or any Chrome through CHROME_PATH. Map data changes over time, so limits may drift.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { CASES } from './cases.js';
import { driveResult, measureWorld, startDrive } from './checks.js';
import { testCollisions } from './collisions.js';

const PARALLEL = 3;
const MAX_JOLT = 1; // meters the car may rise or drop within 50 ms
const LIMITS = new URL('./limits.json', import.meta.url);

const args = process.argv.slice(2);
const flag = (name) => args.includes(name) && !!args.splice(args.indexOf(name), 1);
const option = (name) => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : null);
const update = flag('--update');
const verbose = flag('-v');
let port = option('--port');
const unknown = args.filter((a) => !CASES.some((c) => c.name === a));
if (unknown.length) throw new Error(`Unknown place: ${unknown.join(', ')}. Known: ${CASES.map((c) => c.name).join(', ')}`);

const limits = existsSync(LIMITS) ? JSON.parse(readFileSync(LIMITS)) : {};
let server = null;
if (!port) {
  server = await createServer({ root: new URL('..', import.meta.url).pathname, logLevel: 'error', server: { port: 5190, hmr: false, watch: null } });
  await server.listen();
  port = server.httpServer.address().port;
}
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  channel: process.env.CHROME_PATH ? undefined : 'chromium',
  args: ['--enable-gpu', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : [])],
});

let failures = 0;
const queue = CASES.filter((c) => !args.length || args.includes(c.name));
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  while (queue.length) {
    const test = queue.shift();
    const lines = [];
    const fail = (text) => {
      failures++;
      lines.push(`  FAIL ${text}`);
    };
    try {
      await runCase(test, lines, fail);
    } catch (err) {
      fail(String(err.message).split('\n')[0]);
    }
    console.log([test.name, ...lines].join('\n'));
  }
}));
await browser.close();
await server?.close();
if (update) writeFileSync(LIMITS, `${JSON.stringify(Object.fromEntries(CASES.filter((c) => limits[c.name]).map((c) => [c.name, limits[c.name]])), null, 2)}\n`);
console.log(failures ? `${failures} failed` : 'All passed');
process.exit(failures ? 1 : 0);

async function runCase({ name, at, measure = true, drives = [] }, lines, fail) {
  const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
  page.on('pageerror', (err) => fail(`page error: ${err.message}`));
  page.on('console', (m) => /^Tile .* failed/.test(m.text()) && fail(m.text()));
  try {
    const start = Date.now();
    await page.goto(`http://localhost:${port}/?lat=${at[0]}&lon=${at[1]}`);
    await page.waitForFunction(() => {
      const loading = document.getElementById('loading');
      if (/Failed/.test(loading?.innerText ?? '')) throw new Error(loading.innerText);
      return window.game && !loading;
    }, null, { timeout: 60000 });
    const playable = (Date.now() - start) / 1000;
    await page.waitForFunction(() => {
      const { world } = window.game;
      const keys = world.tilesNear(0, 0, 600);
      return keys.every((k) => world.chunks.get(k)?.group);
    }, null, { timeout: 30000 });
    lines.push(`  playable in ${playable.toFixed(1)} s, all loaded in ${((Date.now() - start) / 1000).toFixed(1)} s`);

    if (measure) {
      const { counts, where } = await page.evaluate(measureWorld);
      const known = (limits[name] ??= {});
      for (const [kind, n] of Object.entries(counts)) {
        if (n > (known[kind] ?? Infinity)) fail(`${kind}: ${n}, was ${known[kind]}`);
        else lines.push(`  ${kind}: ${n}${n < known[kind] ? ` (limit ${known[kind]})` : ''}`);
        if (verbose || n > (known[kind] ?? Infinity)) lines.push(...where[kind].map((w) => `      ${w}`));
        if (update) known[kind] = Math.min(n, known[kind] ?? Infinity);
      }
      const crashes = await page.evaluate(testCollisions, {});
      const kinds = Object.keys(crashes.tried);
      for (const kind of kinds.filter((k) => crashes.counts[k])) {
        fail(`collisions, ${kind}: ${crashes.counts[kind]} of ${crashes.tried[kind]}`);
        lines.push(...crashes.where[kind].map((w) => `      ${w}`));
      }
      lines.push(`  collisions: ${kinds.map((k) => `${k} ${crashes.tried[k] - crashes.counts[k]}/${crashes.tried[k]}`).join(', ')}`);
    }
    for (const drive of drives) {
      await page.evaluate(startDrive, drive);
      await page.waitForTimeout(700); // settle on the ground
      await page.keyboard.down('KeyW');
      const result = await page.waitForFunction(driveResult, null, { timeout: 30000 }).then((h) => h.jsonValue());
      await page.keyboard.up('KeyW');
      const text = `drive ${drive.line.join(',')}: ${result.far.toFixed(0)} of ${result.len.toFixed(0)} m, ends at ${result.y.toFixed(1)} m, jolt ${result.jolt.toFixed(2)} m`;
      if (!result.passed || result.jolt > (drive.jolt ?? MAX_JOLT) || (drive.y !== undefined && Math.abs(result.y - drive.y) > 1)) fail(text);
      else lines.push(`  ${text}`);
    }
  } finally {
    await page.close();
  }
}
