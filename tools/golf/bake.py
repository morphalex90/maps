"""Bakes src/golf.json (the Golf Mk4 GTI body for src/carModel.js -> buildGolf4) from a reference
mesh: the stock Golf in Need for Speed: Underground (Cars/GOLF/GEOMETRY.BIN, not in the repo).

Same pipeline as tools/r34/bake.py (whose functions it reuses): the game mesh is only measured,
sliced into cross-sections re-sampled on our own topology, the wheel wells cut analytically for
our axles, sections thinned, and details draped onto the loft offline.

    python3 tools/golf/bake.py "<NFSU dir>/Cars/GOLF/GEOMETRY.BIN" src/golf.json [--details]

(--details keeps the body sections already in src/golf.json and only re-drapes the details.)

Needs numpy, scipy, pillow, matplotlib.
"""
import json
import os
import sys

import importlib.util

import numpy as np

_spec = importlib.util.spec_from_file_location('r34bake', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'r34', 'bake.py'))
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)
Baker, Caster, face, loft_mesh, offset, outline, radial, rect, side, top = (
    base.Baker, base.Caster, base.face, base.loft_mesh, base.offset, base.outline, base.radial, base.rect, base.side, base.top)

# Car frame (same as carModel.js): x right, y up, z forward, z = 0 at the centre of mass.
F, RR, WR = 0.95, 1.56, 0.316  # cars.js golf4: CG_FRONT, CG_REAR, WHEEL_R
GROUND = 0.2  # game origin height above the road
AXLE_F, AXLE_R = 1.161, -1.339  # game arch centres (fitted to the arch openings)


def to_ours(v):
    """NFSU (x fwd, y left, z up) -> car frame, game axles onto ours."""
    z = (v[..., 0] - AXLE_F) * ((F + RR) / (AXLE_F - AXLE_R)) + F
    return np.stack([-v[..., 1], v[..., 2] + GROUND, z], -1)


# Golf arches hug the tyre: 345 mm opening radius round the hub (wheel 316 mm).
base.F, base.RR, base.WR = F, RR, WR
base.ARCH_R = WR + 0.03
base.ARCHES = [(F, 0.52), (-RR, 0.60)]  # well wall x: track 1.5, 205 tyres, front clears the steer
base.NOSE_Z, base.TAIL_Z = F + 0.42, -RR - 0.42
base.to_ours = to_ours

HULL = ['GOLF_KIT00_BODY_A', 'GOLF_KIT00_FRONT_BUMPER_A', 'GOLF_KIT00_REAR_BUMPER_A', 'GOLF_KIT00_SKIRT_A',
        'GOLF_KIT00_HOOD_A', 'GOLF_KIT00_ROOF_A', 'GOLF_KIT00_TRUNK_A', 'GOLF_KIT00_HEADLIGHT_A',
        'GOLF_KIT00_BRAKELIGHT_A', 'GOLF_BASE_A']
DROP_GROUPS = {'GOLF_BASE_A': {2}}  # interior (seats, wheel) and the antenna
DROP_TEX = {'GOLF_BASE_A': {0, 2}}  # underbody, dash


def hull_triangles(objs):
    T = []
    for n in HULL:
        o = objs[n]
        v = to_ours(o['v'])
        for gi, (tex, a, c) in enumerate(o['g']):
            if gi in DROP_GROUPS.get(n, ()) or tex in DROP_TEX.get(n, ()):
                continue
            T.append(v[o['f'][a:a + c]])
    T = np.concatenate(T)
    c = T.mean(1)
    nrm = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
    nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-12
    zone = np.zeros(len(T), bool)
    for az, _ in base.ARCHES:
        zone |= np.abs(c[:, 2] - az) < 0.4
    well = zone & (c[:, 1] < 0.7) & (np.abs(c[:, 0]) > 0.5) & (np.abs(c[:, 0]) < 0.85) & ((np.abs(nrm[:, 0]) > 0.6) | (nrm[:, 1] < -0.6))
    return T[~well]


def radial_rear(C, s, R0):
    """Like base.radial, but round the tail: u = angle * R0 from -z towards s * x."""
    def f(u, v):
        th = u / R0
        d = np.stack([s * np.sin(th), np.zeros_like(th), -np.cos(th)], 1)
        return np.stack([C[0] + d[:, 0] * 3, v, C[2] + d[:, 2] * 3], 1), -d
    return f


def band(P, lo, hi):
    """Polygon P (u, v) clipped to lo <= v <= hi (Sutherland-Hodgman on two horizontal lines)."""
    def clip(P, keep, cut):
        out = []
        for i in range(len(P)):
            a, b = P[i - 1], P[i]
            if keep(b):
                if not keep(a):
                    out.append(cut(a, b))
                out.append(b)
            elif keep(a):
                out.append(cut(a, b))
        return out

    def at(y):
        return lambda a, b: a + (b - a) * ((y - a[1]) / (b[1] - a[1]))
    P = clip(list(np.asarray(P, float)), lambda p: p[1] >= lo, at(lo))
    P = clip(P, lambda p: p[1] <= hi, at(hi))
    return np.array(P)


def line(b, mat, pts, proj, w=0.007, off=0.002, g=0.05):
    """Thin strip along a polyline (shut lines, trim)."""
    pts = np.asarray(pts, float)
    for a, c in zip(pts[:-1], pts[1:]):
        d = (c - a) / np.linalg.norm(c - a)
        n = np.array([-d[1], d[0]]) * w / 2
        a2, c2 = a - d * w / 2, c + d * w / 2
        b.drape(mat, np.array([a2 - n, c2 - n, c2 + n, a2 + n]), proj, off, g)


def details(objs, N, stations):
    V, Fc = loft_mesh(N, stations)
    b = Baker(Caster(V, Fc))
    # Greenhouse: windscreen from above, tailgate glass from behind, door and quarter glass from
    # the side, all on black frames.
    UV = outline(objs, 'GOLF_BASE_A', 3)[:, [0, 2]] * [0.96, 1]
    b.drape('frame', offset(UV, 0.02), top, 0.004, 0.1)
    b.drape('glass', UV, top, 0.011, 0.12)
    UV = outline(objs, 'GOLF_BASE_A', 6)[:, [0, 1]] * [0.97, 1]
    b.drape('frame', offset(UV, 0.022), face(-1), 0.004, 0.1)
    b.drape('glass', UV, face(-1), 0.011, 0.1)
    for tex in (5, 8):  # right door / quarter glass; mirrored for the left
        UV = outline(objs, 'GOLF_BASE_A', tex)[:, [2, 1]]
        for s in (1, -1):
            b.drape('frame', offset(UV, 0.014), side(s), 0.004, 0.1)
            b.drape('glass', offset(UV, -0.006), side(s), 0.011, 0.1)
    # Headlights: one clear cover over a chrome bowl per side (twin round lamps and the small
    # indicator / fog pair mounted on anchors).
    lamp = outline(objs, 'GOLF_KIT00_HEADLIGHT_A', 3)[:, [0, 1]]
    nose = face(1)
    for s, tag in ((1, 'R'), (-1, 'L')):
        UV = lamp * [s, 1]
        b.drape('frame', offset(UV, 0.012), nose, 0.003, 0.04)
        b.drape('housing', UV, nose, 0.007, 0.04)
        b.drape('lens', offset(UV, -0.003), nose, 0.03, 0.04)
        for k, (x, y) in enumerate(((0.635, 0.69), (0.452, 0.69), (0.53, 0.711), (0.53, 0.664))):
            b.anchor(f'lamp{k}{tag}', [s * x, y, 5], [0, 0, -1])
    # Grille between the lamps (three bars, badge), bumper top line, three slatted intakes and the
    # slot under the middle one.
    b.drape('black', np.array([[-0.335, 0.628], [0.335, 0.628], [0.365, 0.716], [-0.365, 0.716]]), nose, 0.005, 0.04)
    for dy in (-0.022, 0, 0.022):
        b.drape('chrome', rect(0, 0.672 + dy, 0.66 + dy * 0.6, 0.008), nose, 0.012, 0.08)
    b.anchor('badgeF', [0, 0.675, 5], [0, 0, -1])
    line(b, 'frame', [[-0.86, 0.617], [-0.4, 0.62], [0.4, 0.62], [0.86, 0.617]], nose, 0.006, 0.002)
    b.drape('black', rect(0, 0.385, 0.64, 0.11), nose, 0.005, 0.04)
    b.drape('black', rect(0, 0.307, 0.62, 0.032), nose, 0.005, 0.04)
    for dy in (-0.027, 0, 0.027):
        b.drape('trim', rect(0, 0.385 + dy, 0.62, 0.008), nose, 0.011, 0.08)
    for x in (-0.19, -0.065, 0.065, 0.19):
        b.drape('trim', rect(x, 0.385, 0.01, 0.1), nose, 0.012, 0.05)
    for s in (1, -1):
        b.drape('black', rect(s * 0.515, 0.388, 0.25, 0.1), nose, 0.005, 0.04)
        for dy in (-0.025, 0, 0.025):
            b.drape('trim', rect(s * 0.515, 0.388 + dy, 0.23, 0.008), nose, 0.011, 0.08)
        b.drape('trim', rect(s * 0.48, 0.388, 0.01, 0.09), nose, 0.012, 0.05)
    b.anchor('plateF', [0, 0.53, 5], [0, 0, -1])
    # Tail lights: wrap round the corners, projected radially from a point inside each; red over
    # a smoked (indicator / reversing) band over red.
    tl = outline(objs, 'GOLF_KIT00_BRAKELIGHT_A', 2)
    R0, C0 = 0.4, (0.42, -1.85)
    UV = np.stack([np.arctan2(tl[:, 0] - C0[0], -(tl[:, 2] - C0[1])) * R0, tl[:, 1]], 1)
    for s, tag in ((1, 'R'), (-1, 'L')):
        pr = radial_rear((s * C0[0], 0, C0[1]), s, R0)
        b.drape('frame', offset(UV, 0.01), pr, 0.003, 0.04)
        for mat, lo, hi in (('red', 0.0, 0.818), ('smoked', 0.818, 0.882), ('red', 0.882, 2)):
            b.drape(mat, band(offset(UV, -0.004), lo, hi), pr, 0.009, 0.035)
    # Tailgate shut line (round the lights and under the plate area), lower black valance, plate
    # recess; badge (the opener), third brake light, tailpipe.
    tail = face(-1)
    gate = outline(objs, 'GOLF_KIT00_TRUNK_A', 0)[:, [0, 1]]
    k0 = int(np.argmin(np.abs(gate[:, 0] - 0.681) + np.abs(gate[:, 1] - 1.06)))
    gate = np.roll(gate, -k0, 0)
    k1 = int(np.argmin(np.abs(gate[:, 0] + 0.681) + np.abs(gate[:, 1] - 1.06)))
    lower = gate[k1:] if gate[min(k1 + 1, len(gate) - 1), 1] < 1.0 else gate[:k1 + 1]
    line(b, 'frame', lower, tail, 0.007, 0.002)
    b.drape('black', rect(0, 0.375, 1.3, 0.06), tail, 0.006, 0.04)
    b.drape('black', rect(0, 0.515, 0.6, 0.15), tail, 0.003, 0.1)
    b.anchor('badgeR', [0, 0.80, -5], [0, 0, 1])
    b.anchor('third', [0, 1.325, -5], [0, 0, 1])
    b.anchor('plateR', [0, 0.515, -5], [0, 0, 1])
    b.anchor('pipe', [0.376, 0.283, -5], [0, 0, 1])
    b.anchor('wiper', [0, 1.06, -5], [0, 0, 1])
    # Flanks: door shut lines, rub strip; handle, side repeater, fuel flap (right), antenna.
    for s, tag in ((1, 'R'), (-1, 'L')):
        line(b, 'frame', [[0.515, 0.935], [0.53, 0.42], [-0.71, 0.42], [-0.71, 0.945]], side(s), 0.006, 0.002)
        b.drape('trim', np.array([[-1.12, 0.6], [0.52, 0.6], [0.52, 0.627], [-1.12, 0.627]]), side(s), 0.006, 0.08)
        b.anchor('handle' + tag, [s * 5, 0.785, -0.53], [-s, 0, 0])
        b.anchor('mark' + tag, [s * 5, 0.78, 0.68], [-s, 0, 0])
    b.anchor('fuel', [5, 0.84, -1.8], [-1, 0, 0])
    b.anchor('antenna', [0, 5, -1.62], [0, -1, 0])
    return b.parts, b.anchors


def main_details(src, dst):
    """Re-drapes the details onto the stations already in dst (skips the slow loft bake)."""
    objs = base.read_objects(src)
    J = json.load(open(dst))
    J['parts'], J['anchors'] = details(objs, J['N'], J['stations'])
    json.dump(J, open(dst, 'w'), separators=(',', ':'))
    print('details re-baked ->', dst)


def main(src, dst):
    objs = base.read_objects(src)
    T = hull_triangles(objs)
    Z, C = base.dense_sections(T)
    C, wells = base.cut_wells(Z, C)
    keep = base.thin(Z, C, wells)
    N = C.shape[1] - 1
    stations = []
    for i in keep:
        st = {'z': round(float(Z[i]), 4), 'x': [int(round(p[0] * 1000)) for p in C[i]], 'y': [int(round(p[1] * 1000)) for p in C[i]]}
        if wells[i]:
            st['w'] = list(wells[i])
        stations.append(st)
    parts, anchors = details(objs, N, stations)
    json.dump({'N': N, 'stations': stations, 'parts': parts, 'anchors': anchors}, open(dst, 'w'), separators=(',', ':'))
    tris = (len(stations) - 1) * 2 * (2 * N + 1) + sum(len(p['i']) // 3 for p in parts.values())
    print(f'{len(stations)} sections of {N + 1} points, {tris} triangles baked -> {dst}')


if __name__ == '__main__':
    (main_details if '--details' in sys.argv else main)(*[a for a in sys.argv[1:] if a != '--details'][:2])
