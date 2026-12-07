"""Bakes src/r34.json (the Skyline GT-R R34 body for src/carModel.js -> buildR34) from a reference
mesh: the stock R34 in Need for Speed: Underground (Cars/SKYLINE/GEOMETRY.BIN, not in the repo).

The game mesh is only measured, never copied: it is sliced into cross-sections that are re-sampled
on our own topology (fixed directions round each section), smoothed, the wheel wells are cut
analytically for our axles, and the sections thinned to the fewest that keep the shape within TOL.
Details that sit on the body (glass, lights, intakes, shut lines) are then draped onto that loft
here, offline, so the browser builds the car without any ray casting.

    python3 tools/r34/bake.py "<NFSU dir>/Cars/SKYLINE/GEOMETRY.BIN" src/r34.json

Needs numpy, scipy, pillow, matplotlib.
"""
import json
import struct
import sys

import numpy as np
from matplotlib.path import Path
from PIL import Image, ImageDraw
from scipy.ndimage import binary_closing, binary_fill_holes, gaussian_filter1d, median_filter, uniform_filter1d
from scipy.spatial import Delaunay

# Car frame (same as carModel.js): x right, y up, z forward, z = 0 at the centre of mass.
F, RR, WR = 1.2, 1.465, 0.327  # cars.js: CG_FRONT, CG_REAR, WHEEL_R
ARCH_R = WR + 0.05
ARCHES = [(F, 0.50), (-RR, 0.58)]  # (axle z, well wall x): the front wall clears the steered tyre
TOL = 0.006  # max shape error when dropping sections (m)

# ------------------------------------------------------------------------------------------------
# NFSU geometry: chunks (id u32, size u32; bit 31 = container). 0x80134010 object, 0x00134011 header
# (name at +0x94), 0x80134100 mesh: 0x00134b01 vertices (36 B: pos, normal, colour, uv),
# 0x00134b02 shading groups (60 B: index count at +12, texture at +28, first index at +52),
# 0x00134b03 u16 triangle list. 0x11111111 padding.
# ------------------------------------------------------------------------------------------------


def read_objects(path):
    d = open(path, 'rb').read()

    def kids(off, end):
        while off + 8 <= end:
            cid, sz = struct.unpack_from('<II', d, off)
            yield cid, sz, off + 8
            off += 8 + sz

    def skip_pad(p, word):
        fmt = '<I' if word == 4 else '<H'
        pad = 0x11111111 if word == 4 else 0x1111
        while struct.unpack_from(fmt, d, p)[0] == pad:
            p += word
        return p

    objs = {}

    def walk(off, end):
        for c, s, b in kids(off, end):
            if c == 0x80134010:
                o = {}
                for c2, s2, b2 in kids(b, b + s):
                    if c2 == 0x134011:
                        o['name'] = d[b2 + 0x94:b2 + s2].split(b'\0')[0].decode()
                    if c2 == 0x80134100:
                        for c3, s3, b3 in kids(b2, b2 + s2):
                            if c3 == 0x134b01:
                                p = skip_pad(b3, 4)
                                o['v'] = np.array([struct.unpack_from('<3f', d, p + 36 * i) for i in range((b3 + s3 - p) // 36)])
                            if c3 == 0x134b03:
                                p = skip_pad(b3, 2)
                                o['f'] = np.array([struct.unpack_from('<3H', d, p + 6 * i) for i in range((b3 + s3 - p) // 6)])
                            if c3 == 0x134b02:
                                p = skip_pad(b3, 4)
                                o['g'] = []
                                for i in range((b3 + s3 - p) // 60):
                                    w = struct.unpack_from('<15I', d, p + 60 * i)
                                    o['g'].append((w[7], w[13] // 3, w[3] // 3))  # texture, first tri, tri count
                objs.setdefault(o.get('name'), o)  # first = highest LOD
            elif c & 0x80000000:
                walk(b, b + s)

    walk(0, len(d))
    return objs


def to_ours(v):
    """NFSU (x fwd, y left, z up, origin mid-wheelbase above the ground) -> car frame."""
    zn = v[..., 0]
    z = (zn - 0.0125) * (2.665 / 2.675) - 0.1325  # arch centres 1.35 / -1.325 -> our axles
    return np.stack([-v[..., 1], v[..., 2] + 0.21, z], -1)  # ground 0.21 below the origin


# ------------------------------------------------------------------------------------------------
# Body sections
# ------------------------------------------------------------------------------------------------
HULL = ['SKYLINE_KIT00_BODY_A', 'SKYLINE_KIT00_FRONT_BUMPER_', 'SKYLINE_KIT00_REAR_BUMPER_A', 'SKYLINE_KIT00_SKIRT_A',
        'SKYLINE_KIT00_HOOD_A', 'SKYLINE_KIT00_ROOF_A', 'SKYLINE_KIT00_HEADLIGHT_A', 'SKYLINE_KIT00_BRAKELIGHT_A', 'SKYLINE_BASE_A']
DROP_GROUPS = {'SKYLINE_KIT00_BODY_A': {2}}  # window gutters, stand proud of the rear deck
DROP_TEX = {'SKYLINE_BASE_A': {0, 2}}  # interior bits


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
    # Remove the game's own wheel wells (inner walls and ceilings): ours are cut analytically.
    c = T.mean(1)
    nrm = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
    nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-12
    zone = np.zeros(len(T), bool)
    for az, _ in ARCHES:
        zone |= np.abs(c[:, 2] - az) < 0.42
    well = zone & (c[:, 1] < 0.74) & (np.abs(c[:, 0]) > 0.5) & (np.abs(c[:, 0]) < 0.86) & ((np.abs(nrm[:, 0]) > 0.6) | (nrm[:, 1] < -0.6))
    return T[~well]


def slice_z(T, z):
    """Segments [(x, y), (x, y)] where the plane Z = z cuts the triangles."""
    d = T[:, :, 2] - z
    segs = []
    for t, dd in zip(T, d):
        pts = []
        for i in range(3):
            a, b = i, (i + 1) % 3
            if (dd[a] < 0) != (dd[b] < 0):
                s = dd[a] / (dd[a] - dd[b])
                pts.append((t[a] + (t[b] - t[a]) * s)[:2])
        if len(pts) == 2:
            segs.append(pts)
    return np.array(segs)


RES, X0, Y0, WX, WY = 0.002, -1.0, 0.0, 2.0, 1.6
NOSE_Z, TAIL_Z = F + 0.45, -RR - 0.47  # ahead of / behind these, sample silhouettes instead of slices


def silhouette(T, c, sign):
    """Mask (front view) of everything ahead of z = c (sign 1) or behind it (sign -1), holes closed:
    the nose and tail as seen from the end, which never folds through intakes and lips."""
    W, H = int(WX / RES), int(WY / RES)
    im = Image.new('L', (W, H), 0)
    dr = ImageDraw.Draw(im)
    for t in T[(sign * (T[:, :, 2] - c) >= 0).any(1)]:
        poly = []
        for i in range(3):
            a, b = t[i], t[(i + 1) % 3]
            da, db = sign * (a[2] - c), sign * (b[2] - c)
            if da >= 0:
                poly.append(a)
            if (da >= 0) != (db >= 0):
                poly.append(a + (b - a) * (da / (da - db)))
        if len(poly) < 3:
            continue
        pts = [((p[0] - X0) / RES, (p[1] - Y0) / RES) for p in poly]
        dr.polygon(pts, fill=255, outline=255)
        dr.polygon([(W - 1 - x, y) for x, y in pts], fill=255, outline=255)
    M = np.array(im) > 0
    k = int(0.05 / RES)
    yy, xx = np.mgrid[-k:k + 1, -k:k + 1]
    M = binary_closing(np.pad(M, k), xx * xx + yy * yy <= k * k)[k:-k, k:-k]
    return binary_fill_holes(M)


def section(T, z):
    """('m', mask) or ('s', segments with |x|), plus half-width, bottom and top of the section."""
    if z >= NOSE_Z or z <= TAIL_Z:
        M = silhouette(T, z, 1 if z >= NOSE_Z else -1)
        ys, xs = np.nonzero(M)
        if not len(xs):
            return None
        return ('m', M, xs.max() * RES + X0, ys.min() * RES + Y0, ys.max() * RES + Y0)
    S = slice_z(T, z)
    if len(S) < 3:
        return None
    S = S.copy()
    S[:, :, 0] = np.abs(S[:, :, 0])
    P = S.reshape(-1, 2)
    ymin, xm = P[:, 1].min(), P[:, 0].max()
    S = np.concatenate([S, [[[0, ymin], [xm, ymin]]]])  # the game mesh has no floor
    if any(abs(z - az) < 0.45 for az, _ in ARCHES):  # nor sides where the wells were
        S = np.concatenate([S, [[[xm - 0.005, ymin], [xm - 0.005, 0.72]]]])
    return ('s', S, xm, ymin, P[:, 1].max())


def radii(sd, C, th):
    """Distance from C to the outermost surface along each direction th."""
    if sd[0] == 's':
        S = sd[1]
        A, B = S[:, 0], S[:, 1]
        dx, dy = np.cos(th)[:, None], np.sin(th)[:, None]
        ex, ey = (B[:, 0] - A[:, 0])[None], (B[:, 1] - A[:, 1])[None]
        ax, ay = (A[:, 0] - C[0])[None], (A[:, 1] - C[1])[None]
        den = dx * ey - dy * ex
        with np.errstate(divide='ignore', invalid='ignore'):
            t = (ax * ey - ay * ex) / den
            u = (ax * dy - ay * dx) / den
        ok = (np.abs(den) > 1e-12) & (t > 0) & (u >= -1e-6) & (u <= 1 + 1e-6)
        return np.where(ok, t, -1).max(1)
    M = sd[1]
    rs = np.arange(0, 1.3, RES / 2)
    px = C[0] + np.cos(th)[:, None] * rs[None]
    py = C[1] + np.sin(th)[:, None] * rs[None]
    ix = np.clip(((px - X0) / RES).astype(int), 0, M.shape[1] - 1)
    iy = np.clip(((py - Y0) / RES).astype(int), 0, M.shape[0] - 1)
    ins = M[iy, ix] & (py >= Y0) & (px < X0 + WX)
    return np.where(ins.any(1), rs[ins.shape[1] - 1 - np.argmax(ins[:, ::-1], 1)], -1.0)


# Sample directions: points on a unit square (bottom, side, top), scaled per section to its
# half-width / half-height. Same directions everywhere -> point i is the same feature on every
# section, so the loft does not twist. The bottom row is spaced for the wheel well wall.
BOT = [0, .3, .55, .62, .70, .85]
DIRS = np.array([(u, -1) for u in BOT] + [(1, -1 + 2 * i / 16) for i in range(16)] + [(1 - i / 11, 1) for i in range(12)], float)
WALL_I, CEIL = 3, 4  # well wall at point 3, ceiling up to point 3 + 4 (the arch lip)


def dense_sections(T, step=0.01):
    zs = np.round(np.arange(2.10, -2.45, -step), 3)  # nose tip to tail tip
    E = []
    for z in zs:
        sd = section(T, z)
        if sd and sd[2] > 0.15:
            E.append((z, sd[2], sd[3], sd[4]))
    E = np.array(E)
    Es = E.copy()
    for c in (1, 2, 3):  # smooth extents so the sample directions vary smoothly along the car
        Es[:, c] = uniform_filter1d(median_filter(E[:, c], 5, mode='nearest'), 9, mode='nearest')
    Z, C = [], []
    for z, w, lo, hi in Es:
        sd = section(T, z)
        yc, h = (lo + hi) / 2, (hi - lo) / 2
        D = np.stack([DIRS[:, 0] * w, DIRS[:, 1] * h], 1)
        th = np.arctan2(D[:, 1], D[:, 0])
        r = radii(sd, (0, yc), th)
        good = r > 0
        if good.sum() < len(r) * 0.8:
            continue
        i = np.arange(len(r))
        r = np.interp(i, i[good], r[good])
        med = median_filter(r, 5, mode='nearest')
        r = np.where(r < med - 0.012, med, r)  # rays slipping through seams between game parts
        r = np.concatenate([[r[0]], np.convolve(r, [.25, .5, .25], 'valid'), [r[-1]]])
        P = np.stack([np.cos(th) * r, yc + np.sin(th) * r], 1)
        P[0, 0] = P[-1, 0] = 0
        P[:len(BOT), 1] = lo  # flat floor
        k = len(P) - 1
        while not good[k] and k > 0:
            k -= 1
        P[k + 1:, 1] = P[k, 1]  # top centre missed (seam on the centre line): hold the neighbour
        Z.append(z)
        C.append(P)
    C = median_filter(np.array(C), size=(3, 1, 1), mode='nearest')
    return np.array(Z), gaussian_filter1d(C, 2.0, axis=0, mode='nearest')


def resample(pts, n):
    seg = np.linalg.norm(np.diff(pts, axis=0), axis=1)
    s = np.concatenate([[0], np.cumsum(seg)])
    q = np.linspace(0, s[-1], n + 1)
    return np.stack([np.interp(q, s, pts[:, 0]), np.interp(q, s, pts[:, 1])], 1)


def cut_wells(Z, C):
    """Wheel wells: inside the arch circle the section steps in to a wall (x = wall) and runs along
    the circle to the lip; the side above the lip is re-spaced so the lip is the same point on
    every section. Returns sections and, per section, the (first, last) index of the well."""
    C = C.copy()
    wells = [None] * len(Z)
    for az, wx in ARCHES:
        zone = [i for i, z in enumerate(Z) if abs(z - az) < ARCH_R]
        K = 0  # first point safely above the arch top, the same for the whole well
        for i in zone:
            k = WALL_I + CEIL + 1
            while C[i][k, 1] < WR + ARCH_R + 0.04:
                k += 1
            K = max(K, k)
        J = WALL_I + CEIL
        for n in zone:
            P = C[n]
            yc = WR + np.sqrt(ARCH_R ** 2 - (Z[n] - az) ** 2)
            i = K
            while i > WALL_I and P[i - 1, 1] >= yc:
                i -= 1
            a, b = P[i - 1], P[i]
            L = a + (b - a) * np.clip((yc - a[1]) / max(b[1] - a[1], 1e-9), 0, 1)
            P[J:K + 1] = resample(np.vstack([L, P[i:K + 1]]), K - J)
            P[WALL_I] = (wx, P[0, 1])
            for m, ii in enumerate(range(WALL_I + 1, J)):
                P[ii] = (wx + (L[0] - wx) * m / (CEIL - 1), yc)
            P[J] = L
            wells[n] = (WALL_I, J)
    return C, wells


def hausdorff(P, Q):
    def one(P, Q):
        A, B = Q[:-1][None], Q[1:][None]
        p = P[:, None]
        AB = B - A
        t = np.clip(((p - A) * AB).sum(-1) / np.maximum((AB * AB).sum(-1), 1e-12), 0, 1)
        return np.linalg.norm(p - (A + AB * t[..., None]), axis=-1).min(1).max()
    return max(one(P, Q), one(Q, P))


def thin(Z, C, wells):
    """Greedy: drop sections while the loft between the kept ones stays within TOL of them."""
    keep, i = [0], 0
    while i < len(Z) - 1:
        j = i + 2
        while j < len(Z):
            if any(hausdorff(C[i] + (C[j] - C[i]) * (Z[k] - Z[i]) / (Z[j] - Z[i]), C[k]) > TOL for k in range(i + 1, j)):
                break
            j += 1
        i = j - 1
        keep.append(i)
    edges = {k for i in range(1, len(Z)) if (wells[i] is None) != (wells[i - 1] is None) for k in (i - 1, i)}
    return sorted(set(keep) | edges)


# ------------------------------------------------------------------------------------------------
# Draping details onto the loft
# ------------------------------------------------------------------------------------------------


def loft_mesh(N, stations):
    ring = 2 * (N + 1)
    V, Fc = [], []
    for s in stations:
        V += [(s['x'][i] / 1000, s['y'][i] / 1000, s['z']) for i in range(N + 1)]
        V += [(-s['x'][i] / 1000, s['y'][i] / 1000, s['z']) for i in range(N, -1, -1)]
    for s in range(len(stations) - 1):
        for j in range(ring - 1):
            a = s * ring + j
            Fc += [(a, a + ring, a + 1), (a + 1, a + ring, a + ring + 1)]
    for s in (0, len(stations) - 1):
        ci = len(V)
        V.append(tuple(np.mean(V[s * ring:(s + 1) * ring], 0)))
        Fc += [(ci, s * ring + j, s * ring + j + 1) for j in range(ring - 1)]
    return np.array(V), np.array(Fc)


class Caster:
    def __init__(self, V, Fc):
        T0 = V[Fc[:, 0]]
        E1, E2 = V[Fc[:, 1]] - T0, V[Fc[:, 2]] - T0
        n = np.cross(E1, E2)
        ok = np.linalg.norm(n, axis=1) > 1e-12
        self.T0, self.E1, self.E2 = T0[ok], E1[ok], E2[ok]
        self.n = n[ok] / np.linalg.norm(n[ok], axis=1, keepdims=True)

    def cast(self, O, D):
        """First hits of rays O + tD: points, normals facing the ray, hit mask."""
        O = np.atleast_2d(O).astype(float)
        D = np.atleast_2d(D).astype(float)
        D /= np.linalg.norm(D, axis=1, keepdims=True)
        P, Nn, hit = np.zeros_like(O), np.zeros_like(O), np.zeros(len(O), bool)
        for k in range(0, len(O), 256):
            o, d = O[k:k + 256, None], D[k:k + 256, None]
            p = np.cross(d, self.E2[None])
            det = (self.E1[None] * p).sum(-1)
            with np.errstate(divide='ignore', invalid='ignore'):
                inv = 1 / det
                tv = o - self.T0[None]
                u = (tv * p).sum(-1) * inv
                q = np.cross(tv, self.E1[None])
                v = (d * q).sum(-1) * inv
                t = (self.E2[None] * q).sum(-1) * inv
                good = (np.abs(det) > 1e-12) & (u >= -1e-6) & (v >= -1e-6) & (u + v <= 1 + 1e-6) & (t > 1e-6)
            t = np.where(good, t, np.inf)
            i = t.argmin(1)
            tt = t[np.arange(len(i)), i]
            h = np.isfinite(tt)
            hit[k:k + 256] = h
            P[k:k + 256] = o[:, 0] + d[:, 0] * np.where(h, tt, 0)[:, None]
            n = self.n[i]
            Nn[k:k + 256] = np.where(((n * d[:, 0]).sum(1) > 0)[:, None], -n, n)
        return P, Nn, hit


# Projections: outline coordinates (u, v) -> rays from far outside.
def top(u, v):
    return np.stack([u, np.full_like(u, 5.0), v], 1), np.tile([0, -1, 0], (len(u), 1))


def side(s):
    return lambda u, v: (np.stack([np.full_like(u, 5.0 * s), v, u], 1), np.tile([-s, 0, 0], (len(u), 1)))


def face(s):  # s = 1 nose, -1 tail; u = x, v = y
    return lambda u, v: (np.stack([u, v, np.full_like(u, 5.0 * s)], 1), np.tile([0, 0, -s], (len(u), 1)))


def radial(C, s, R0):  # u = angle * R0 round C (from +z towards s * x), v = y
    def f(u, v):
        th = u / R0
        d = np.stack([s * np.sin(th), np.zeros_like(th), np.cos(th)], 1)
        return np.stack([C[0] + d[:, 0] * 3, v, C[2] + d[:, 2] * 3], 1), -d
    return f


def area(P):
    return 0.5 * np.sum(P[:, 0] * np.roll(P[:, 1], -1) - np.roll(P[:, 0], -1) * P[:, 1])


def offset(P, d):
    """Polygon grown by d (mitred)."""
    P = np.array(P, float)
    if area(P) < 0:
        P = P[::-1]
    out = []
    for i in range(len(P)):
        a, b, c = P[i - 1], P[i], P[(i + 1) % len(P)]
        e1, e2 = (b - a) / np.linalg.norm(b - a), (c - b) / np.linalg.norm(c - b)
        n1, n2 = np.array([e1[1], -e1[0]]), np.array([e2[1], -e2[0]])
        m = (n1 + n2) / np.linalg.norm(n1 + n2)
        out.append(b + m * d / max(np.dot(m, n1), 0.3))
    return np.array(out)


def rect(cx, cy, w, h):
    return np.array([[cx - w / 2, cy - h / 2], [cx + w / 2, cy - h / 2], [cx + w / 2, cy + h / 2], [cx - w / 2, cy + h / 2]])


class Baker:
    def __init__(self, caster):
        self.c, self.parts, self.anchors = caster, {}, {}

    def drape(self, mat, outline, proj, off, g):
        """Outline triangulated with points every g (edges and inside), projected onto the body
        and lifted off by `off` along the surface normal."""
        P = np.asarray(outline, float)
        pts = []
        for i in range(len(P)):
            a, b = P[i], P[(i + 1) % len(P)]
            n = max(1, int(np.ceil(np.linalg.norm(b - a) / g)))
            pts += [a + (b - a) * k / n for k in range(n)]
        path = Path(P)
        lo, hi = P.min(0), P.max(0)
        gx, gy = np.meshgrid(np.arange(lo[0] + g / 2, hi[0], g), np.arange(lo[1] + g / 2, hi[1], g))
        G = np.stack([gx.ravel(), gy.ravel()], 1)
        bd = np.array(pts)
        G = [q for q in G[path.contains_points(G)] if np.min(np.linalg.norm(bd - q, axis=1)) > g / 2] if len(G) else []
        U = np.array(pts + list(G))
        tri = Delaunay(U).simplices
        tri = tri[path.contains_points(U[tri].mean(1))]
        H, Nn, h = self.c.cast(*proj(U[:, 0], U[:, 1]))
        X = H + Nn * off
        faces = []
        for f in tri[h[tri].all(1)]:
            a, b, c = X[f]
            faces.append(f if np.dot(np.cross(b - a, c - a), Nn[f].sum(0)) >= 0 else f[[0, 2, 1]])
        d = self.parts.setdefault(mat, {'p': [], 'i': []})
        base = len(d['p']) // 3
        used = np.unique(np.array(faces))
        remap = {o: i for i, o in enumerate(used)}
        for o in used:
            d['p'] += [int(round(c * 1000)) for c in X[o]]
        for f in faces:
            d['i'] += [base + remap[o] for o in f]

    def anchor(self, name, O, D):
        H, Nn, h = self.c.cast(np.array([O]), np.array([D]))
        assert h[0], name
        self.anchors[name] = [round(float(c), 4) for c in (*H[0], *Nn[0])]


def outline(objs, name, tex, right=False):
    """Boundary loop of the triangles of one texture group of a game part (car frame); with
    right=True only the right-hand (x > 0) copy."""
    o = objs[name]
    v = to_ours(o['v'])
    Fc = np.concatenate([o['f'][a:a + n] for t, a, n in o['g'] if t == tex])
    weld = {}
    Fc = np.vectorize(lambda i: weld.setdefault(tuple(np.round(v[i], 3)), i))(Fc)
    if right:
        Fc = Fc[v[Fc][:, :, 0].mean(1) > 0]
    count = {}
    for t in Fc:
        for a, b in ((t[0], t[1]), (t[1], t[2]), (t[2], t[0])):
            count[(min(a, b), max(a, b))] = count.get((min(a, b), max(a, b)), 0) + 1
    adj = {}
    for (a, b), c in count.items():
        if c == 1:
            adj.setdefault(a, []).append(b)
            adj.setdefault(b, []).append(a)
    loops, seen = [], set()
    for s in adj:
        if s in seen:
            continue
        loop, prev, cur = [s], None, s
        seen.add(s)
        while True:
            nx = [n for n in adj[cur] if n != prev and n not in seen]
            if not nx:
                break
            prev, cur = cur, nx[0]
            loop.append(cur)
            seen.add(cur)
        loops.append(loop)
    return v[max(loops, key=len)]


def details(objs, N, stations):
    V, Fc = loft_mesh(N, stations)
    b = Baker(Caster(V, Fc))
    # Greenhouse glass on a black frame. Windscreen and back light from above (kept off the steep
    # pillar sides), side windows from the side.
    for tex in (3, 6):
        UV = outline(objs, 'SKYLINE_BASE_A', tex)[:, [0, 2]] * [0.955, 1]
        b.drape('frame', offset(UV, 0.018), top, 0.004, 0.1)
        b.drape('glass', UV, top, 0.011, 0.12)
    for tex in (5, 8):  # right front / rear side windows; mirrored for the left
        UV = outline(objs, 'SKYLINE_BASE_A', tex)[:, [2, 1]]
        for s in (1, -1):
            b.drape('frame', offset(UV, 0.012), side(s), 0.004, 0.1)
            b.drape('glass', offset(UV, -0.008), side(s), 0.011, 0.1)
    # Headlights: wrap round the corner, so projected radially from a point behind each lamp.
    lens = outline(objs, 'SKYLINE_KIT00_HEADLIGHT_A', 1, right=True)
    R0 = 0.4
    UV = np.stack([np.arctan2(lens[:, 0] - 0.45, lens[:, 2] - 1.70) * R0, lens[:, 1]], 1)
    for s, tag in ((1, 'R'), (-1, 'L')):
        C = (s * 0.45, 0, 1.70)
        pr = radial(C, s, R0)
        b.drape('frame', offset(UV, 0.012), pr, 0.004, 0.045)
        b.drape('housing', UV, pr, 0.008, 0.045)
        b.drape('lens', offset(UV, -0.002), pr, 0.024, 0.045)
        for k, (x, z) in enumerate(((0.50, 2.0), (0.66, 1.92))):  # projector pair
            t = np.arctan2(x - 0.45, z - 1.70)
            d = np.array([s * np.sin(t), 0, np.cos(t)])
            b.anchor(f'proj{k}{tag}', [C[0] + d[0] * 3, 0.683, C[2] + d[2] * 3], -d)
    # Nose: upper grille, lower intake (with slats), fog lamps, side intakes, lip slots.
    nose = face(1)
    b.drape('black', rect(0, 0.642, 0.64, 0.105), nose, 0.005, 0.04)
    for dy in (-0.03, 0, 0.03):
        b.drape('trim', rect(0, 0.642 + dy, 0.6, 0.007), nose, 0.011, 0.08)
    b.drape('black', rect(0, 0.42, 0.66, 0.11), nose, 0.005, 0.04)
    for dy in (-0.036, -0.012, 0.012, 0.036):
        b.drape('trim', rect(0, 0.42 + dy, 0.62, 0.007), nose, 0.011, 0.08)
    for s in (1, -1):
        b.drape('black', rect(s * 0.65, 0.515, 0.13, 0.05), nose, 0.004, 0.06)
        b.drape('fog', rect(s * 0.65, 0.515, 0.112, 0.036), nose, 0.009, 0.06)
        b.drape('black', rect(s * 0.59, 0.38, 0.25, 0.048), nose, 0.004, 0.06)
        b.drape('black', rect(s * 0.57, 0.236, 0.26, 0.02), nose, 0.004, 0.06)
    b.anchor('badgeF', [0, 0.645, 5], [0, 0, -1])
    b.anchor('plateF', [0, 0.42, 5], [0, 0, -1])
    # Tail: diffuser band, plate recess; four round lights, lamps, badge, pipe, wing feet.
    tail = face(-1)
    b.drape('black', rect(0, 0.325, 1.42, 0.075), tail, 0.004, 0.1)
    b.drape('black', rect(0, 0.532, 0.4, 0.14), tail, 0.004, 0.1)
    for s, tag in ((1, 'R'), (-1, 'L')):
        b.anchor('tailO' + tag, [s * 0.657, 0.86, -5], [0, 0, 1])
        b.anchor('tailI' + tag, [s * 0.461, 0.84, -5], [0, 0, 1])
        b.anchor('rev' + tag, [s * 0.3, 0.5, -5], [0, 0, 1])
        b.anchor('pylon' + tag, [s * 0.419, 5, -2.18], [0, -1, 0])
    b.anchor('badgeR', [0, 0.93, -5], [0, 0, 1])
    b.anchor('third', [0, 0.972, -5], [0, 0, 1])
    b.anchor('plateR', [0, 0.532, -5], [0, 0, 1])
    b.anchor('pipe', [-0.52, 0.30, -5], [0, 0, 1])  # single tip, left side
    # Flanks: door shut lines, sill line, crease; handles and side markers.
    for s, tag in ((1, 'R'), (-1, 'L')):
        for P in ([[0.585, 0.27], [0.592, 0.27], [0.542, 0.925], [0.535, 0.925]],
                  [[-0.70, 0.27], [-0.693, 0.27], [-0.693, 0.935], [-0.70, 0.935]],
                  [[0.56, 0.268], [-0.70, 0.268], [-0.70, 0.275], [0.56, 0.275]],
                  [[0.62, 0.525], [-0.95, 0.528], [-0.95, 0.536], [0.62, 0.533]]):
            b.drape('frame', np.array(P), side(s), 0.002, 0.12)
        b.anchor('handle' + tag, [s * 5, 0.84, -0.52], [-s, 0, 0])
        b.anchor('markA' + tag, [s * 5, 0.71, 0.73], [-s, 0, 0])
        b.anchor('markB' + tag, [s * 5, 0.44, 0.70], [-s, 0, 0])
    return b.parts, b.anchors


def main(src, dst):
    objs = read_objects(src)
    T = hull_triangles(objs)
    Z, C = dense_sections(T)
    C, wells = cut_wells(Z, C)
    keep = thin(Z, C, wells)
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
    main(*sys.argv[1:3])
