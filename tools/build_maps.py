#!/usr/bin/env python3
"""Build Race On Stream circuit maps from open data.

Sources:
  * Circuit centrelines: bacinger/f1-circuits GeoJSON (MIT), in race direction,
    starting at the start/finish line.
  * Terrain: AWS Terrain Tiles, terrarium encoding (Mapzen; SRTM and others).

For each circuit it writes race/data/<id>_scenery.json (terrain heights,
contour lines, a sea mask) and merges an entry into race/data/circuits.json
(outline, corners, sectors and a reference lap speed profile from a simple
grip model). With --osm it adds OpenStreetMap buildings, roads, water, woods and other
raceways (Overpass, ODbL). With --corners it replaces the detected corners
with the official numbering from MultiViewer, aligned onto our outline.

  python3 tools/build_maps.py --geojson f1-circuits.geojson --ids gb-1948,it-1922
"""
import argparse, base64, io, json, math, time, urllib.parse, urllib.request
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "race" / "data"
CACHE = ROOT / ".tile-cache"
TILE = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
Z = 13
STEP = 18.0      # height grid spacing, metres
PAD = 650.0      # map margin around the circuit, metres
N_OUT = 400      # outline points


# ---- geometry ---------------------------------------------------------------
def project(coords):
    lat0 = sum(c[1] for c in coords) / len(coords)
    lon0 = sum(c[0] for c in coords) / len(coords)
    kx = 111320.0 * math.cos(math.radians(lat0))
    ky = 110540.0
    pts = np.array([[(c[0] - lon0) * kx, (c[1] - lat0) * ky] for c in coords])
    inv = lambda x, y: (lon0 + x / kx, lat0 + y / ky)
    fwd = lambda lon, lat: ((lon - lon0) * kx, (lat - lat0) * ky)
    return pts, inv, fwd


def resample(pts, n, closed=True):
    if closed and np.linalg.norm(pts[0] - pts[-1]) > 1e-6:
        pts = np.vstack([pts, pts[:1]])
    seg = np.linalg.norm(np.diff(pts, axis=0), axis=1)
    cum = np.concatenate([[0], np.cumsum(seg)])
    s = np.linspace(0, cum[-1], n, endpoint=False)
    x = np.interp(s, cum, pts[:, 0]); y = np.interp(s, cum, pts[:, 1])
    return np.stack([x, y], 1), cum[-1]


def smooth_closed(a, k):
    if k <= 1:
        return a
    w = np.ones(k) / k
    pad = np.concatenate([a[-k:], a, a[:k]])
    return np.convolve(pad, w, mode="same")[k:-k]


def curvature(pts):
    """Signed curvature (1/m) along a closed, evenly spaced polyline."""
    d1 = (np.roll(pts, -1, 0) - np.roll(pts, 1, 0)) / 2
    d2 = np.roll(pts, -1, 0) - 2 * pts + np.roll(pts, 1, 0)
    num = d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]
    den = (d1[:, 0] ** 2 + d1[:, 1] ** 2) ** 1.5 + 1e-9
    return num / den


# ---- reference lap: grip-limited speed with accel and brake passes -----------
def speed_profile(pts, length):
    n = len(pts)
    ds = length / n
    k = smooth_closed(np.abs(curvature(pts)), 5)
    A_LAT, V_MAX, BRAKE = 42.0, 92.0, 40.0
    v = np.minimum(V_MAX, np.sqrt(A_LAT / np.maximum(k, 1e-6)))
    acc = lambda u: max(2.0, 13.0 * (1 - u / (V_MAX * 1.05)))
    for _ in range(3):  # wrap-around passes
        for i in range(n):  # acceleration
            j = (i + 1) % n
            v[j] = min(v[j], math.sqrt(v[i] ** 2 + 2 * acc(v[i]) * ds))
        for i in range(n - 1, -1, -1):  # braking
            j = (i - 1) % n
            v[j] = min(v[j], math.sqrt(v[i] ** 2 + 2 * BRAKE * ds))
    t = np.concatenate([[0], np.cumsum(2 * ds / (v + np.roll(v, -1)))])
    s = np.arange(n + 1) * ds
    return s, t, v


def corners(pts, length, s, t):
    """Corner apexes: peaks of heading change over a ~120 m window."""
    n = len(pts)
    ds = length / n
    k = smooth_closed(curvature(pts), 3)
    win = max(2, int(60 / ds))
    turn = np.array([k[[(i + o) % n for o in range(-win, win + 1)]].sum() * ds for i in range(n)])
    mag = np.degrees(np.abs(turn))
    cand = [i for i in range(n) if mag[i] > 25 and mag[i] >= mag[(i - 1) % n] and mag[i] >= mag[(i + 1) % n]]
    picked = []
    for i in sorted(cand, key=lambda i: -mag[i]):
        if all(min(abs(i - j), n - abs(i - j)) * ds > 85 for j in picked):
            picked.append(i)
    picked.sort()
    out = []
    for c, i in enumerate(picked, 1):
        # label direction: away from the centre of the turn
        d = pts[(i + 1) % n] - pts[i - 1]
        nx, ny = -d[1], d[0]  # left normal
        if turn[i] > 0:  # left-hander: outside is to the right
            nx, ny = -nx, -ny
        out.append({"n": c, "x": round(float(pts[i, 0]), 2), "y": round(float(pts[i, 1]), 2),
                    "a": round(math.degrees(math.atan2(ny, nx)), 2)})
    return out


# ---- terrain -----------------------------------------------------------------
def tile(z, x, y):
    CACHE.mkdir(exist_ok=True)
    p = CACHE / f"{z}_{x}_{y}.png"
    if not p.exists():
        req = urllib.request.Request(TILE.format(z=z, x=x, y=y), headers={"User-Agent": "RaceOnStream-maps/1.0"})
        with urllib.request.urlopen(req, timeout=60) as r:
            p.write_bytes(r.read())
    a = np.asarray(Image.open(p).convert("RGB"), dtype=np.float64)
    return a[:, :, 0] * 256 + a[:, :, 1] + a[:, :, 2] / 256 - 32768


def elevation(lon, lat):
    """Bilinear terrarium elevation for arrays of lon/lat."""
    n = 2 ** Z
    fx = (lon + 180) / 360 * n * 256
    lr = np.radians(lat)
    fy = (1 - np.log(np.tan(lr) + 1 / np.cos(lr)) / math.pi) / 2 * n * 256
    out = np.zeros_like(fx)
    tiles = {}
    x0, y0 = np.floor(fx).astype(int), np.floor(fy).astype(int)
    u, v = fx - x0, fy - y0

    def px(X, Y):
        tx, ty = X // 256, Y // 256
        res = np.empty(X.shape)
        for key in set(zip(tx.ravel(), ty.ravel())):
            if key not in tiles:
                tiles[key] = tile(Z, int(key[0]), int(key[1]))
            m = (tx == key[0]) & (ty == key[1])
            res[m] = tiles[key][Y[m] % 256, X[m] % 256]
        return res

    out = (px(x0, y0) * (1 - u) + px(x0 + 1, y0) * u) * (1 - v) + (px(x0, y0 + 1) * (1 - u) + px(x0 + 1, y0 + 1) * u) * v
    return out


def contours(H, x0, y0, step, interval):
    """Marching squares; returns 2-point segments grouped per level."""
    h, w = H.shape
    lo = math.ceil(H.min() / interval) * interval
    segs = []
    lvl = lo
    while lvl < H.max():
        major = int(round(lvl / interval)) % 5 == 0
        for j in range(h - 1):
            a, b, c, d = H[j, :-1], H[j, 1:], H[j + 1, 1:], H[j + 1, :-1]
            idx = (a > lvl) * 1 + (b > lvl) * 2 + (c > lvl) * 4 + (d > lvl) * 8
            for i in np.nonzero((idx != 0) & (idx != 15))[0]:
                cx, cy = x0 + i * step, y0 + j * step
                pa, pb, pc, pd = a[i], b[i], c[i], d[i]
                e = lambda p, q: (lvl - p) / ((q - p) or 1e-9)
                top = (cx + e(pa, pb) * step, cy)
                right = (cx + step, cy + e(pb, pc) * step)
                bottom = (cx + e(pd, pc) * step, cy + step)
                left = (cx, cy + e(pa, pd) * step)
                ix = idx[i]
                pairs = {1: [(left, top)], 14: [(left, top)], 2: [(top, right)], 13: [(top, right)],
                         3: [(left, right)], 12: [(left, right)], 4: [(right, bottom)], 11: [(right, bottom)],
                         6: [(top, bottom)], 9: [(top, bottom)], 7: [(left, bottom)], 8: [(left, bottom)],
                         5: [(left, top), (right, bottom)], 10: [(top, right), (bottom, left)]}[ix]
                for p, q in pairs:
                    segs.append({"p": [[round(p[0], 1), round(p[1], 1)], [round(q[0], 1), round(q[1], 1)]], "m": 1 if major else 0})
        lvl += interval
    return segs


UA = "RaceOnStream-maps/1.0 (+https://github.com/timothyrmccaslin-sys/RoS)"
OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]


def http(url, data=None, timeout=180):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def overpass(query):
    body = urllib.parse.urlencode({"data": query}).encode()
    last = None
    for attempt in range(3):
        for ep in OVERPASS:
            try:
                data = json.loads(http(ep, body))
                time.sleep(3)
                return data
            except Exception as e:
                last = e
        time.sleep(20)
    raise RuntimeError(f"overpass failed: {last}")


def simplify(pts, tol):
    if len(pts) < 3:
        return pts
    a = np.asarray(pts)
    keep = np.zeros(len(a), bool)
    keep[0] = keep[-1] = True
    stack = [(0, len(a) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        p, d = a[i], a[j] - a[i]
        L = math.hypot(*d)
        seg = a[i + 1:j]
        dist = (np.hypot(seg[:, 0] - p[0], seg[:, 1] - p[1]) if L < 1e-6
                else np.abs(d[0] * (seg[:, 1] - p[1]) - d[1] * (seg[:, 0] - p[0])) / L)
        k = int(dist.argmax())
        if dist[k] > tol:
            keep[i + 1 + k] = True
            stack += [(i, i + 1 + k), (i + 1 + k, j)]
    return a[keep].tolist()


def poly_area(p):
    a = np.asarray(p)
    return 0.5 * abs(np.dot(a[:, 0], np.roll(a[:, 1], 1)) - np.dot(a[:, 1], np.roll(a[:, 0], 1)))


def building_height(t, area):
    for k in ("height", "building:height"):
        try:
            return float(str(t[k]).split()[0])
        except (KeyError, ValueError):
            pass
    try:
        return float(t["building:levels"]) * 3.4
    except (KeyError, ValueError):
        pass
    if t.get("building") == "grandstand" or "grandstand" in t.get("name", "").lower():
        return 14.0
    return 13.0 if area > 6000 else 9.0 if area > 1500 else 6.0


ROAD = {"motorway": 4, "trunk": 4, "primary": 4, "trunk_link": 3, "secondary": 3, "tertiary": 3,
        "tertiary_link": 2, "unclassified": 2, "residential": 2, "service": 1}
MAX_BUILDINGS = 1800


def osm_layers(bounds_ll, fwd, outline):
    s_, w_, n_, e_ = bounds_ll
    bb = f"({s_:.5f},{w_:.5f},{n_:.5f},{e_:.5f})"
    osm = overpass(
        f'[out:json][timeout:170];(way["building"]{bb};way["highway"]{bb};way["natural"="water"]{bb};'
        f'way["natural"="wood"]{bb};way["landuse"~"forest|grass|meadow"]{bb};);out geom;')
    q = lambda pts: [[round(x, 1), round(y, 1)] for x, y in pts]
    tree = np.asarray(outline)
    L = {"buildings": [], "roads": [], "water": [], "woods": [], "grass": [], "circuits": []}
    for el in osm.get("elements", []):
        g = el.get("geometry") or []
        if len(g) < 2:
            continue
        t = el.get("tags", {})
        pts = [fwd(p["lon"], p["lat"]) for p in g]
        if "building" in t:
            ar = poly_area(pts)
            if ar >= 25:
                L["buildings"].append({"p": q(simplify(pts, 0.8)), "h": round(building_height(t, ar), 1), "_a": ar})
        elif t.get("highway") == "raceway":
            # skip the GP loop itself: it is drawn as the neon line
            a = np.asarray(pts)
            d = np.min(np.hypot(a[:, None, 0] - tree[None, ::4, 0], a[:, None, 1] - tree[None, ::4, 1]), axis=1)
            if np.median(d) > 25:
                L["circuits"].append(q(simplify(pts, 1.5)))
        elif t.get("highway") in ROAD:
            L["roads"].append({"p": q(simplify(pts, 1.5)), "k": ROAD[t["highway"]]})
        elif t.get("natural") == "water":
            L["water"].append(q(simplify(pts, 1.5)))
        elif t.get("natural") == "wood" or t.get("landuse") == "forest":
            L["woods"].append(q(simplify(pts, 2.5)))
        elif t.get("landuse") in ("grass", "meadow"):
            L["grass"].append(q(simplify(pts, 2.5)))
    # keep the biggest buildings so dense cities stay light
    L["buildings"].sort(key=lambda b: -b["_a"])
    L["buildings"] = [{"p": b["p"], "h": b["h"]} for b in L["buildings"][:MAX_BUILDINGS]]
    return L


# ---- official corner numbers (MultiViewer), aligned onto our outline --------
NAMES = {  # substrings of OpenF1 circuit_short_name / location for each circuit id
    "au-1953": ["melbourne"], "cn-2004": ["shanghai"], "jp-1962": ["suzuka"], "bh-2002": ["sakhir", "bahrain"],
    "sa-2021": ["jeddah"], "us-2022": ["miami"], "ca-1978": ["montreal"], "mc-1929": ["monte carlo", "monaco"],
    "es-1991": ["catalunya", "barcelona"], "at-1969": ["spielberg"], "gb-1948": ["silverstone"],
    "be-1925": ["spa"], "hu-1986": ["hungaroring", "budapest"], "nl-1948": ["zandvoort"], "it-1922": ["monza"],
    "es-2026": ["madr"], "az-2016": ["baku"], "sg-2008": ["singapore", "marina bay"], "us-2012": ["austin"],
    "mx-1962": ["mexico"], "br-1940": ["interlagos", "sao paulo", "são paulo"], "us-2023": ["las vegas"],
}
_meetings = None


def circuit_key(cid):
    global _meetings
    if _meetings is None:
        _meetings = []
        for y in (2026, 2025):
            try:
                _meetings += json.loads(http(f"https://api.openf1.org/v1/meetings?year={y}", timeout=60))
            except Exception as e:
                print("openf1 meetings failed:", e)
    for m in _meetings:
        text = f"{m.get('circuit_short_name', '')} {m.get('location', '')}".lower()
        if any(n in text for n in NAMES.get(cid, [])):
            return m.get("circuit_key")
    return None


def umeyama(src, dst):
    ms, md = src.mean(0), dst.mean(0)
    a, b = src - ms, dst - md
    U, S, Vt = np.linalg.svd(b.T @ a / len(src))
    D = np.eye(2)
    if np.linalg.det(U) * np.linalg.det(Vt) < 0:
        D[1, 1] = -1
    R = U @ D @ Vt
    sc = np.trace(np.diag(S) @ D) / a.var(0).sum()
    t = md - sc * R @ ms
    err = np.sqrt(((sc * (R @ src.T).T + t - dst) ** 2).sum(1).mean())
    return sc, R, t, err


def official_corners(cid, outline):
    key = circuit_key(cid)
    if not key:
        return None, "no circuit key"
    mv = None
    for y in (2026, 2025, 2024):
        try:
            mv = json.loads(http(f"https://api.multiviewer.app/api/v1/circuits/{key}/{y}", timeout=60))
            if mv.get("corners"):
                break
        except Exception:
            mv = None
    if not mv or not mv.get("corners") or not mv.get("x"):
        return None, f"no MultiViewer data for key {key}"
    src, _ = resample(np.stack([np.asarray(mv["x"], float), np.asarray(mv["y"], float)], 1) / 10, 240)
    dst, _ = resample(np.asarray(outline), 240)
    best = None
    for mirror in (False, True):
        s2 = src * ([1, -1] if mirror else [1, 1])
        for rev in (False, True):
            s3 = s2[::-1] if rev else s2
            for sh in range(0, 240, 2):
                r = umeyama(np.roll(s3, sh, 0), dst)
                if best is None or r[3] < best[0][3]:
                    best = (r, mirror)
    (sc, R, t, err), mirror = best
    if err > 30:
        return None, f"alignment too loose ({err:.0f} m)"
    M = np.array([1.0, -1.0]) if mirror else np.array([1.0, 1.0])
    out = []
    for c in mv["corners"]:
        tp = c.get("trackPosition") or {}
        p = np.array([float(tp["x"]), float(tp["y"])]) / 10 * M
        q = sc * R @ p + t
        v = R @ (np.array([math.cos(math.radians(c["angle"])), math.sin(math.radians(c["angle"]))]) * M)
        # snap onto the drawn outline
        o = np.asarray(outline)
        i = int(np.argmin(np.hypot(o[:, 0] - q[0], o[:, 1] - q[1])))
        item = {"n": int(c["number"]), "x": round(float(o[i, 0]), 2), "y": round(float(o[i, 1]), 2),
                "a": round(math.degrees(math.atan2(v[1], v[0])), 2)}
        if str(c.get("letter") or "").strip():
            item["l"] = str(c["letter"]).strip()
        out.append(item)
    out.sort(key=lambda c: (c["n"], c.get("l", "")))
    return out, f"MultiViewer key {key}, align {err:.1f} m"


def fix_start(entry, lead=250.0):
    """Some source lines start mid-lap. When official corners say turn 1 is far
    from the start of the line, rotate the line so the timing line sits `lead`
    metres before turn 1, then rebuild the lap profile from there."""
    tr = entry["track"]
    o = np.asarray(tr["outline"], float)
    seg = np.hypot(*np.diff(np.vstack([o, o[:1]]), axis=0).T)
    cum = np.concatenate([[0], np.cumsum(seg)])[:-1]
    geo_len = seg.sum()
    near = lambda c: int(np.argmin(np.hypot(o[:, 0] - c["x"], o[:, 1] - c["y"])))
    cs = entry["corners"]
    d = [cum[near(c)] for c in cs]
    ordered = all(b >= a - 5 for a, b in zip(d, d[1:]))
    if ordered and d[0] < 1200:
        return False
    # corners numbered against the line's direction: the line runs backwards
    steps = [(b - a) % geo_len for a, b in zip(d, d[1:])]
    if sum(st > geo_len / 2 for st in steps) > len(steps) / 2:
        o = o[::-1].copy()
        seg = np.hypot(*np.diff(np.vstack([o, o[:1]]), axis=0).T)
        cum = np.concatenate([[0], np.cumsum(seg)])[:-1]
        d = [cum[near(c)] for c in cs]
        print("  line reversed to match corner order")
    target = (d[0] - lead * geo_len / tr["len"]) % geo_len
    i0 = int(np.argmin(np.abs(cum - target)))
    o = np.roll(o, -i0, axis=0)
    k = tr["len"] / geo_len
    s, t, _ = speed_profile(o * k, tr["len"])
    keep = np.linspace(0, len(s) - 1, 340).round().astype(int)
    tr["outline"] = [[round(float(x), 2), round(float(y), 2)] for x, y in o]
    tr["tLapRef"] = round(float(t[-1]), 3)
    tr["refS"] = [round(float(s[i]), 1) for i in keep]
    tr["refT"] = [int(round(t[i] * 1000)) for i in keep]
    entry["sectors"] = [round(float(np.interp(tr["len"] * f, s, t)), 3) for f in (1 / 3, 2 / 3)]
    return True


def chain(segs):
    """Join 2-point segments that share endpoints into polylines."""
    key = lambda p: (round(p[0], 1), round(p[1], 1))
    ends = {}
    for i, sg in enumerate(segs):
        for e in (0, 1):
            ends.setdefault((sg["m"], key(sg["p"][e])), []).append(i)
    used = [False] * len(segs)
    lines = []
    for i, sg in enumerate(segs):
        if used[i]:
            continue
        used[i] = True
        line = list(sg["p"])
        for forward in (True, False):
            while True:
                tip = line[-1] if forward else line[0]
                nxt = None
                for j in ends.get((sg["m"], key(tip)), []):
                    if not used[j]:
                        nxt = j; break
                if nxt is None:
                    break
                used[nxt] = True
                a, b = segs[nxt]["p"]
                other = b if key(a) == key(tip) else a
                if forward: line.append(other)
                else: line.insert(0, other)
        # drop every other interior point on long lines: the grid is fine already
        if len(line) > 6:
            line = line[:1] + line[1:-1][::2] + line[-1:]
        lines.append({"p": line, "m": sg["m"]})
    return lines


def build(feature, use_osm=False, use_corners=False):
    props = feature["properties"]
    cid = props["id"]
    raw, inv, fwd = project(feature["geometry"]["coordinates"])
    out, geo_len = resample(raw, N_OUT)          # real geography, metres
    length = float(props.get("length") or geo_len)
    k = length / geo_len                          # lap profile uses the official lap length
    s, t, v = speed_profile(out * k, length)
    T = float(t[-1])
    keep = np.linspace(0, len(s) - 1, 340).round().astype(int)
    refS = [round(float(s[i]), 1) for i in keep]
    refT = [int(round(t[i] * 1000)) for i in keep]
    sectors = [round(float(np.interp(length * f, s, t)), 3) for f in (1 / 3, 2 / 3)]
    cor = corners(out * k, length, s, t)
    for c in cor:
        c["x"] = round(c["x"] / k, 2); c["y"] = round(c["y"] / k, 2)
    corner_src = "detected from track shape"
    if use_corners:
        try:
            off, why = official_corners(cid, out)
        except Exception as e:
            off, why = None, str(e)
        if off:
            cor, corner_src = off, "MultiViewer"
        print(f"  corners: {why}")

    xmin, ymin = out.min(0) - PAD
    xmax, ymax = out.max(0) + PAD
    w = int((xmax - xmin) / STEP) + 1
    h = int((ymax - ymin) / STEP) + 1
    gx, gy = np.meshgrid(xmin + np.arange(w) * STEP, ymin + np.arange(h) * STEP)
    lon, lat = inv(gx, gy)
    E = elevation(np.asarray(lon), np.asarray(lat))
    sea = E <= 0.5
    E = np.maximum(E, 0)
    emin, emax = float(E.min()), float(E.max())
    H = E - emin
    rng = max(H.max(), 1.0)
    interval = next(v for v in (1, 2, 5, 10, 20, 25, 50) if rng / v <= 32)
    cm = np.clip(np.round(H * 100), 0, 65535).astype("<u2").tobytes()

    scenery = {
        "v": 1, "track": props.get("Name"),
        "attribution": "Circuit lines: bacinger/f1-circuits (MIT). Terrain: AWS Terrain Tiles / Mapzen (SRTM and others).",
        "bounds": [round(float(xmin), 1), round(float(ymin), 1), round(float(xmax), 1), round(float(ymax), 1)],
        "terrain": {"min": round(emin, 1), "max": round(emax, 1), "interval": interval},
        "heights": {"x0": round(float(xmin), 1), "y0": round(float(ymin), 1), "step": STEP, "w": w, "h": h,
                    "cm": base64.b64encode(cm).decode()},
        "sea": base64.b64encode(np.packbits(sea.ravel()).tobytes()).decode() if sea.any() else None,
        "contours": chain(contours(H, float(xmin), float(ymin), STEP, interval)),
        "buildings": [], "roads": [], "circuits": [], "water": [], "woods": [], "grass": [],
    }
    if use_osm:
        lo0, la0 = inv(xmin, ymin)
        lo1, la1 = inv(xmax, ymax)
        try:
            scenery.update(osm_layers((la0, lo0, la1, lo1), fwd, out))
            scenery["attribution"] = ("Map data (c) OpenStreetMap contributors (ODbL). Circuit lines: bacinger/f1-circuits (MIT). "
                                      "Terrain: AWS Terrain Tiles / Mapzen (SRTM and others).")
        except Exception as e:
            print(f"  osm failed: {e}")
    entry = {
        "name": props.get("Name"),
        "track": {"outline": [[round(float(x), 2), round(float(y), 2)] for x, y in out],
                  "len": length, "tLapRef": round(T, 3), "refT": refT, "refS": refS},
        "sectors": sectors,
        "corners": cor, "cornerSource": corner_src,
        "scenery": f"./data/{cid}_scenery.json",
        "source": "bacinger/f1-circuits (MIT) outline; reference lap from a grip model",
        "location": props.get("Location"), "opened": props.get("opened"),
    }
    if corner_src == "MultiViewer" and fix_start(entry):
        print("  start line moved to just before turn 1")
    return cid, entry, scenery, T


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--geojson")
    ap.add_argument("--ids", required=True, help="comma-separated circuit ids from the GeoJSON")
    ap.add_argument("--dry", action="store_true", help="print lap times only")
    ap.add_argument("--osm", action="store_true", help="add OpenStreetMap buildings, roads, water and woods")
    ap.add_argument("--corners", action="store_true", help="use official corner numbers from MultiViewer")
    ap.add_argument("--fix-start", action="store_true", help="only re-check start lines in circuits.json")
    a = ap.parse_args()
    if a.fix_start:
        cj = DATA / "circuits.json"
        circuits = json.loads(cj.read_text())
        for cid in a.ids.split(","):
            if fix_start(circuits["circuits"][cid]):
                print(cid, "start line moved")
        cj.write_text(json.dumps(circuits, separators=(",", ":")))
        return
    feats = {f["properties"]["id"]: f for f in json.load(open(a.geojson))["features"]}
    cj = DATA / "circuits.json"
    circuits = json.loads(cj.read_text())
    for cid in a.ids.split(","):
        cid, entry, scenery, T = build(feats[cid], a.osm, a.corners)
        print(f"{cid}: {entry['name']}, lap {T:.1f}s, {len(entry['corners'])} corners, "
              f"relief {scenery['terrain']['max'] - scenery['terrain']['min']:.0f} m, {len(scenery['contours'])} contour lines, {len(scenery['buildings'])} buildings, "
              f"{len(scenery['roads'])} roads, corners: {entry['cornerSource']}, {len(json.dumps(scenery))//1024} KB")
        if a.dry:
            continue
        (DATA / f"{cid}_scenery.json").write_text(json.dumps(scenery, separators=(",", ":")))
        circuits["circuits"][cid] = entry
    if not a.dry:
        cj.write_text(json.dumps(circuits, separators=(",", ":")))


if __name__ == "__main__":
    main()
