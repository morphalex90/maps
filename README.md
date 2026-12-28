# OSM City

Browser driving game on real-world streets from OpenStreetMap (three.js + Vite).

```sh
npm install
npm run dev
```

Open http://localhost:5173 and use the search bar, or pass coordinates:

```
http://localhost:5173/?lat=40.7580&lon=-73.9855   # Times Square
```

Controls: WASD / arrows drive, Space handbrake, Shift/N nitrous, C change car, T traction & stability control, R respawn, +/− minimap zoom, / search.

PS5 controller (USB or Bluetooth; press any button to wake it up): R2 accelerate, L2 brake / reverse, left stick steer,
□ handbrake, ✕ nitrous, ○ change car, △ respawn, right stick look around (R3 resets the view), d-pad ↑↓ minimap zoom,
← radio, → traction & stability control, Options mute. Xbox and other controllers with the standard layout work too.

## How it works

Map data streams in as [OpenFreeMap](https://openfreemap.org) vector tiles (OpenMapTiles schema, zoom 14,
~2 km per tile). Tiles within 600 m of the car load in Web Workers; tiles beyond 1.5 km are unloaded,
so you can drive indefinitely.

Terrain comes from the public [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Terrarium
PNG, one 256×256 heightmap per map tile). Roads, areas, buildings, signs and the car are draped on it.

- `src/world.js` – tile streaming, chunk meshes, the surface the car drives on (overlapping streets fade into each other), collision + street-name lookup across tiles
- `src/tileWorker.js` – decodes a tile, clips to tile edges, builds meshes, signs, labels, minimap image
- `src/solids.js` – buildings as solid bodies: which one is at a point, and how high its roof is there. Walls stop the car at
  any height, roofs can be landed and driven on, raised parts and archways can be passed below
- `src/roadNetwork.js` – how roads relate: widths that fit dual carriageways and walls, junctions, bridge decks solved
  as one network (viaducts stay up across OSM way splits)
- `src/seams.js` – bridges at a tile edge: solves both tiles together, so the halves meet at the same height and embankments and dips may cross it
- `src/grades.js` – how streets climb: on steep or noisy ground they get a course no steeper than their class allows, cut into
  the slope or built up, agreed on by all streets that meet or overlap
- `src/underpass.js` – road tunnels, from railway underpasses to long ones below a hill: ramps, trenches cut into the
  terrain, walls (planned together with the four neighbouring tiles; tunnels spanning three or more tiles are left out)
- `src/neighbours.js` – decoded neighbouring tiles, shared by the two above
- `src/roadLines.js` – which road lines are drawn and how wide, clipping to the tile
- `src/terrain.js` – heightmap decoding, holes filled from coarser zooms, ditches along whole degrees levelled, stitching to neighbouring tiles, height sampling, terrain mesh
- `src/buildingStyle.js` – infers building style (glass tower, shop, industrial, civic, house, landmark…) from height,
  footprint, POIs, land use and region; pitched roofs for rectilinear and convex footprints
- `src/facades.js` – procedural façade textures
- `src/meshing.js` – building extrusion, road ribbons, polygon fill (pure, worker-safe)
- `src/signPlacement.js` / `src/signs.js` – street-name signposts at intersections, shop name boards on shop fronts
- `src/streetDetail.js` – road markings (lane/centre/edge lines, oneway arrows, zebra crossings), tram/rail tracks,
  raised bridge decks with pillars, parking (stalls along car-park aisles; generated kerbside bays on residential
  streets, since the tiles have no street-parking data) and placement of lamps, trees and furniture away from roads
- `src/guardRails.js` – guard rails along motorways and trunk roads outside towns, open at junctions (generated: the
  tiles have no barriers); the car hits them
- `src/trafficSigns.js` – stop, yield, no-entry, one-way and pedestrian-crossing signs with their lines, on the side of the road
  people drive on (inferred from road classes and one-way streets: the tiles have no signs or speed limits)
- `src/props.js` – low-poly props (lamps, trees, parked cars, bus/tram stops, metro signs, bins, bollards, traffic lights…),
  one `InstancedMesh` per type per tile
- `src/gamepad.js` – controller input merged with keyboard / touch, vibration
- `src/minimap.js`, `src/labels.js`, `src/search.js` (Photon geocoder), `src/car.js`, `src/main.js`

## Tests

`npm test` loads real places in headless Chromium, counts defects (blocked roads, height steps, tile seams, low bridges, steep
decks, broken tunnels) against `test/limits.json`, drives a few roads and throws the car at buildings (walls, roofs, undersides, courtyards,
archways; any failure fails the run). It needs network access and a browser:
`npx playwright-core install chromium`, or set `CHROME_PATH`. See `test/run.js` for options.

Map data © OpenStreetMap contributors (ODbL), tiles by OpenFreeMap, terrain by AWS Terrain Tiles (Mapzen/Tilezen sources), search by Photon.

## Deploy

The game is a static site (`npm run build` → `dist/`). Pushing to `main` builds and publishes it to GitHub Pages
via `.github/workflows/deploy.yml` (enable it once in the repo: Settings → Pages → Source: **GitHub Actions**).
`vite.config.js` uses relative asset paths, so it works under `https://<user>.github.io/<repo>/` or a custom domain.
