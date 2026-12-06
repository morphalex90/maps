// Address search with autocomplete, powered by Photon (komoot), an OSM-based geocoder
// designed for search-as-you-type. Picking a result reloads the game at ?lat=&lon=.

const PHOTON = 'https://photon.komoot.io/api/';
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
  let timer = 0;
  let controller = null;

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

  const search = async (q) => {
    controller?.abort();
    controller = new AbortController();
    // Bias results toward the current map location.
    const url = `${PHOTON}?${new URLSearchParams({ q, limit: LIMIT, lat, lon, lang: LANG })}`;
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`Search error ${res.status}`);
      const json = await res.json();
      const seen = new Set();
      results = (json.features ?? []).map(toResult).filter((r) => {
        const key = `${r.title}|${r.subtitle}`;
        return !seen.has(key) && seen.add(key);
      });
      active = results.length ? 0 : -1;
      render();
    } catch (err) {
      if (err.name !== 'AbortError') {
        results = [];
        list.replaceChildren(Object.assign(document.createElement('li'), { className: 'empty', textContent: 'Search unavailable, try again' }));
        list.hidden = false;
      }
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
    } else if (e.key === 'Enter' && results[active]) {
      go(results[active]);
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
