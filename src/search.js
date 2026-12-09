// Address search with autocomplete, powered by Photon (komoot), an OSM-based geocoder
// designed for search-as-you-type. Picking a result reloads the game at ?lat=&lon=.
// If Photon is slow or down, pressing Enter falls back to Nominatim. Nominatim's usage
// policy forbids autocomplete, so it is only ever queried on an explicit Enter.

const PHOTON = 'https://photon.komoot.io/api/';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const TIMEOUT_MS = 5000;
const DEBOUNCE_MS = 300;
const MIN_CHARS = 3;
const LIMIT = 8;
// Photon can return names in these languages; anything else gets local names.
const LANGS = ['en', 'de', 'fr', 'it'];
const LANG = LANGS.find((l) => navigator.language?.toLowerCase().startsWith(l)) ?? 'default';

export function initSearch(root, { lat, lon }) {
  const input = root.querySelector('input');
  const list = root.querySelector('ul');
  let results = [];
  let active = -1;
  let resultsQuery = ''; // query the current `results` belong to
  let timer = 0;
  let controller = null;
  const cache = new Map(); // `${provider}|${q}` -> results

  const close = () => {
    list.hidden = true;
    active = -1;
  };

  const render = () => {
    list.replaceChildren(
      ...results.map((r, i) => {
        const li = document.createElement('li');
        li.className = i === active ? 'active' : '';
        const main = document.createElement('strong');
        main.textContent = r.title;
        const sub = document.createElement('span');
        sub.textContent = r.subtitle;
        li.append(main, sub);
        li.addEventListener('mousedown', (e) => e.preventDefault()); // keep input focus until click
        li.addEventListener('click', () => go(r));
        return li;
      }),
    );
    list.hidden = results.length === 0;
  };

  const go = (r) => {
    const params = new URLSearchParams({ lat: r.lat.toFixed(6), lon: r.lon.toFixed(6) });
    location.search = params.toString(); // reloads the game at the new place
  };

  const message = (text) => {
    results = [];
    resultsQuery = '';
    active = -1;
    list.replaceChildren(Object.assign(document.createElement('li'), { className: 'empty', textContent: text }));
    list.hidden = false;
  };

  const show = (q, rs) => {
    if (!rs.length) return message('No results');
    results = rs;
    resultsQuery = q;
    active = 0;
    render();
  };

  // provider: 'photon' (autocomplete) or 'nominatim' (Enter-only fallback).
  const search = async (q, provider = 'photon') => {
    controller?.abort();
    const key = `${provider}|${q}`;
    if (cache.has(key)) return show(q, cache.get(key));

    const ctrl = (controller = new AbortController());
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, TIMEOUT_MS);
    if (provider === 'nominatim') message('Searching…');
    try {
      const rs = dedupe(provider === 'photon' ? await fetchPhoton(q, lat, lon, ctrl.signal) : await fetchNominatim(q, ctrl.signal));
      cache.set(key, rs);
      if (input.value.trim() === q) show(q, rs);
    } catch (err) {
      if (err.name !== 'AbortError' || timedOut) {
        message(provider === 'photon' ? 'Search slow — press Enter to search' : 'Search unavailable, try again');
      }
    } finally {
      clearTimeout(timeout);
    }
  };

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < MIN_CHARS) {
      controller?.abort();
      results = [];
      close();
      return;
    }
    timer = setTimeout(() => search(q), DEBOUNCE_MS);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!results.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      render();
    } else if (e.key === 'Enter') {
      const q = input.value.trim();
      if (results[active] && resultsQuery === q) go(results[active]);
      else if (q.length >= MIN_CHARS) {
        clearTimeout(timer);
        search(q, 'nominatim');
      }
    } else if (e.key === 'Escape') {
      close();
      input.blur(); // hand the keyboard back to the game
    }
  });

  input.addEventListener('focus', () => results.length && render());
  input.addEventListener('blur', close);

  // "/" focuses the search bar, like many map apps.
  addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== input) {
      e.preventDefault();
      input.focus();
      input.select();
    }
  });
}

async function fetchJSON(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Search error ${res.status}`);
  return res.json();
}

async function fetchPhoton(q, lat, lon, signal) {
  // Bias results toward the current map location.
  const json = await fetchJSON(`${PHOTON}?${new URLSearchParams({ q, limit: LIMIT, lat, lon, lang: LANG })}`, signal);
  return (json.features ?? []).map(toResult);
}

async function fetchNominatim(q, signal) {
  const params = new URLSearchParams({ q, format: 'jsonv2', addressdetails: 1, limit: LIMIT });
  if (LANG !== 'default') params.set('accept-language', LANG);
  const json = await fetchJSON(`${NOMINATIM}?${params}`, signal);
  return json.map(nominatimToResult);
}

function dedupe(rs) {
  const seen = new Set();
  return rs.filter((r) => {
    const key = `${r.title}|${r.subtitle}`;
    return !seen.has(key) && seen.add(key);
  });
}

/** Nominatim jsonv2 result -> { title, subtitle, lat, lon }. */
function nominatimToResult(r) {
  const a = r.address ?? {};
  const city = a.city || a.town || a.village || a.hamlet;
  const street = [a.road, a.house_number].filter(Boolean).join(' ');
  const title = r.name || street || city || r.display_name || 'Unnamed place';
  const subtitle = [r.name && street !== title && street, a.postcode, city !== title && city, a.state, a.country]
    .filter(Boolean)
    .join(', ');
  return { title, subtitle, lat: Number(r.lat), lon: Number(r.lon) };
}

/** Photon GeoJSON feature -> { title, subtitle, lat, lon }. */
function toResult(f) {
  const p = f.properties ?? {};
  const street = [p.street, p.housenumber].filter(Boolean).join(' ');
  const title = p.name || street || p.city || 'Unnamed place';
  const subtitle = [p.name && street, p.postcode, p.city !== title && p.city, p.state, p.country]
    .filter(Boolean)
    .join(', ');
  const [lon, lat] = f.geometry.coordinates;
  return { title, subtitle, lat, lon };
}
