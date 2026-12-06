// Persistent client-side cache for map data (Cache Storage). Works on the main thread and in workers.
// Visited areas load from disk on later visits, and keep working offline.

const CACHE_NAME = 'map-data-v1';
const MAX_ENTRIES = 600; // ≈ 300 map tiles + 300 heightmaps ≈ 150–200 MB; oldest entries are dropped first
const TRIM_EVERY = 25; // check the size every N writes
const LEGACY_CACHES = ['osm-city-v1']; // Overpass responses from earlier versions

let cachePromise = null;
let writes = 0;

function openCache() {
  if (!('caches' in self)) return null; // e.g. insecure context: just use the network
  cachePromise ??= caches.open(CACHE_NAME).catch(() => null);
  return cachePromise;
}

/**
 * fetch() with a persistent cache.
 * - default (cache-first): immutable data such as versioned tile URLs.
 * - networkFirst: data that can change (tile index); the cached copy is the offline fallback.
 */
export async function cachedFetch(url, { networkFirst = false } = {}) {
  const cache = await openCache();
  if (cache && !networkFirst) {
    const hit = await cache.match(url);
    if (hit) return hit;
  }
  try {
    const res = await fetch(url);
    // 204 = empty tile (open sea): worth remembering too.
    if (cache && (res.ok || res.status === 204)) {
      cache
        .put(url, res.clone())
        .then(() => trim(cache))
        .catch(() => {}); // quota errors etc. must never break the game
    }
    return res;
  } catch (err) {
    const hit = cache && (await cache.match(url));
    if (hit) return hit;
    throw err;
  }
}

async function trim(cache) {
  if (++writes % TRIM_EVERY) return;
  const keys = await cache.keys(); // insertion order: oldest first
  for (const req of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) await cache.delete(req);
}

export function deleteLegacyCaches() {
  if (!('caches' in self)) return;
  for (const name of LEGACY_CACHES) caches.delete(name).catch(() => {});
}
