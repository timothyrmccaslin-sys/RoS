#!/usr/bin/env python3
"""Build Race On Stream circuit maps from open data.

Sources:
  * Circuit centrelines: bacinger/f1-circuits GeoJSON (MIT), in race direction,
    starting at the start/finish line.
  * Terrain: AWS Terrain Tiles, terrarium encoding (Mapzen; SRTM and others).

For each circuit it writes race/data/<id>_scenery.json (terrain heights,
contour lines, a sea mask) and merges an entry into race/data/circuits.json
(outline, corners, sectors and a reference lap speed profile from a simple
grip model). Buildings and roads need OpenStreetMap (Overpass), which this
script does not fetch yet.

  python3 tools/build_maps.py --geojson f1-circuits.geojson --ids gb-1948,it-1922
"""
import argparse, base64, io, json, math, urllib.request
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
    return pts, inv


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


def build(feature):
    props = feature["properties"]
    cid = props["id"]
    raw, inv = project(feature["geometry"]["coordinates"])
    out, geo_len = resample(raw, N_OUT)
    length = float(props.get("length") or geo_len)
    # scale the outline so its length is the official lap length
    out *= length / geo_len

    s, t, v = speed_profile(out, length)
    T = float(t[-1])
    # thin to ~340 reference points like the F1Dash packs
    keep = np.linspace(0, len(s) - 1, 340).round().astype(int)
    refS = [round(float(s[i]), 1) for i in keep]
    refT = [int(round(t[i] * 1000)) for i in keep]
    sectors = [round(float(np.interp(length * f, s, t)), 3) for f in (1 / 3, 2 / 3)]

    xmin, ymin = out.min(0) - PAD
    xmax, ymax = out.max(0) + PAD
    w = int((xmax - xmin) / STEP) + 1
    h = int((ymax - ymin) / STEP) + 1
    gx, gy = np.meshgrid(xmin + np.arange(w) * STEP, ymin + np.arange(h) * STEP)
    # undo the length scaling to look up real geography
    sc = geo_len / length
    lon, lat = inv(gx * sc, gy * sc)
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
    entry = {
        "name": props.get("Name"),
        "track": {"outline": [[round(float(x), 2), round(float(y), 2)] for x, y in out],
                  "len": length, "tLapRef": round(T, 3), "refT": refT, "refS": refS},
        "sectors": sectors,
        "corners": corners(out, length, s, t),
        "scenery": f"./data/{cid}_scenery.json",
        "source": "bacinger/f1-circuits (MIT) outline; reference lap from a grip model",
        "location": props.get("Location"), "opened": props.get("opened"),
    }
    return cid, entry, scenery, T


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--geojson", required=True)
    ap.add_argument("--ids", required=True, help="comma-separated circuit ids from the GeoJSON")
    ap.add_argument("--dry", action="store_true", help="print lap times only")
    a = ap.parse_args()
    feats = {f["properties"]["id"]: f for f in json.load(open(a.geojson))["features"]}
    cj = DATA / "circuits.json"
    circuits = json.loads(cj.read_text())
    for cid in a.ids.split(","):
        cid, entry, scenery, T = build(feats[cid])
        print(f"{cid}: {entry['name']}, lap {T:.1f}s, {len(entry['corners'])} corners, "
              f"relief {scenery['terrain']['max'] - scenery['terrain']['min']:.0f} m, {len(scenery['contours'])} contour lines, {len(json.dumps(scenery))//1024} KB")
        if a.dry:
            continue
        (DATA / f"{cid}_scenery.json").write_text(json.dumps(scenery, separators=(",", ":")))
        circuits["circuits"][cid] = entry
    if not a.dry:
        cj.write_text(json.dumps(circuits, separators=(",", ":")))


if __name__ == "__main__":
    main()
