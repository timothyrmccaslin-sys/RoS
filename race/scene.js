// Background layer: dark isometric 3D map (terrain, contours, buildings, roads,
// water) built from F1Dash scenery data, rendered once with Three.js. The scene
// is static, so it only re-renders on resize. The neon track and cars are drawn
// on a 2D canvas above it using project().
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

let EXAG = 3;            // vertical exaggeration, set per circuit so flat and hilly maps both read
const ELEV = 35.264;     // true isometric elevation, degrees

export function heightSampler(sc) {
  const g = sc?.heights;
  if (!g?.cm) return () => 0;
  const bin = atob(g.cm);
  const H = new Float32Array(g.w * g.h);
  for (let i = 0; i < H.length; i++) H[i] = (bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) / 100;
  const at = (i, j) => H[Math.max(0, Math.min(g.h - 1, j)) * g.w + Math.max(0, Math.min(g.w - 1, i))];
  return (x, y) => {
    const fx = (x - g.x0) / g.step, fy = (y - g.y0) / g.step;
    const i = Math.floor(fx), j = Math.floor(fy), u = fx - i, v = fy - j;
    return (at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - v) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * v;
  };
}

// world (map x, map y, height m) -> three.js (x, up, z)
const W = (x, y, h) => new THREE.Vector3(x, h * EXAG, -y);

export class MapScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: "low-power" });
    this.renderer.setClearColor(0x070b16);
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -20000, 20000);
    this.scene = new THREE.Scene();
  }

  async load(circuit, scenery, frame) {
    this.circuit = circuit;
    this.hAt = heightSampler(scenery);
    const relief = scenery?.terrain ? scenery.terrain.max - scenery.terrain.min : 20;
    EXAG = Math.max(0.5, Math.min(3, 120 / Math.max(relief, 1)));
    this.frame = frame; // {left, top, right, bottom} px of the stage the track should fill
    const s = this.scene;
    s.clear();

    s.add(new THREE.AmbientLight(0x6f7fa8, 0.45));
    const key = new THREE.DirectionalLight(0xc8d4ff, 1.6);
    key.position.set(-1, 1.4, -0.6);
    s.add(key);

    if (scenery) {
      s.add(this.terrain(scenery));
      s.add(this.flats(scenery.water, 0x0b1a33, 0.25));
      s.add(this.flats(scenery.woods, 0x0d1521, 0.15));
      s.add(this.lines(scenery.contours.filter(c => !c.m).map(c => c.p), 0x34446c, 0.55, 1.5 / Math.min(1, EXAG)));
      s.add(this.lines(scenery.contours.filter(c => c.m).map(c => c.p), 0x4b5f92, 0.75, 1.5 / Math.min(1, EXAG)));
      s.add(this.lines(scenery.roads.map(r => r.p), 0x34436a, 0.55, 0.8));
      s.add(this.lines(scenery.circuits, 0x3b4b74, 0.6, 1));
      s.add(this.buildings(scenery.buildings));
    }
    this.fitCamera();
    this.render();
  }

  terrain(sc) {
    const g = sc.heights;
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(g.w * g.h * 3);
    let k = 0;
    for (let j = 0; j < g.h; j++) for (let i = 0; i < g.w; i++) {
      const x = g.x0 + i * g.step, y = g.y0 + j * g.step;
      const v = W(x, y, this.hAt(x, y));
      pos[k++] = v.x; pos[k++] = v.y; pos[k++] = v.z;
    }
    const idx = [];
    for (let j = 0; j < g.h - 1; j++) for (let i = 0; i < g.w - 1; i++) {
      const a = j * g.w + i, b = a + 1, c = a + g.w, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    // sea mask (1 bit per height cell): tint water a deeper blue
    const col = new Float32Array(g.w * g.h * 3);
    const land = new THREE.Color(0x283350).toArray(), water = new THREE.Color(0x0c2150).toArray();
    const bits = sc.sea ? atob(sc.sea) : null;
    for (let i = 0; i < g.w * g.h; i++) {
      const wet = bits && (bits.charCodeAt(i >> 3) >> (7 - (i & 7))) & 1;
      col.set(wet ? water : land, i * 3);
    }
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    const m = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    return new THREE.Mesh(geo, m);
  }

  flats(polys, color, lift) {
    const geos = [];
    for (const p of polys || []) {
      if (p.length < 3) continue;
      const shape = new THREE.Shape(p.map(([x, y]) => new THREE.Vector2(x, y)));
      const geo = new THREE.ShapeGeometry(shape);
      geo.rotateX(-Math.PI / 2);
      const a = geo.attributes.position;
      for (let i = 0; i < a.count; i++) {
        const x = a.getX(i), y = -a.getZ(i);
        a.setY(i, (this.hAt(x, y) + lift) * EXAG);
      }
      geos.push(geo);
    }
    if (!geos.length) return new THREE.Group();
    return new THREE.Mesh(mergeGeometries(geos), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
  }

  lines(paths, color, opacity, lift) {
    const pts = [];
    for (const p of paths || []) for (let i = 1; i < p.length; i++) {
      const [x0, y0] = p[i - 1], [x1, y1] = p[i];
      pts.push(W(x0, y0, this.hAt(x0, y0) + lift), W(x1, y1, this.hAt(x1, y1) + lift));
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
  }

  buildings(list) {
    const geos = [];
    for (const b of list || []) {
      if (b.p.length < 4) continue;
      const shape = new THREE.Shape(b.p.map(([x, y]) => new THREE.Vector2(x, y)));
      const h = Math.max(3, b.h || 6) * 1.6;
      const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false });
      geo.rotateX(-Math.PI / 2);
      const c = b.p.reduce((s, q) => [s[0] + q[0], s[1] + q[1]], [0, 0]).map(v => v / b.p.length);
      geo.translate(0, this.hAt(c[0], c[1]) * EXAG - 1, 0);
      geos.push(geo);
    }
    if (!geos.length) return new THREE.Group();
    const m = new THREE.MeshLambertMaterial({ color: 0x2a3550 });
    const mesh = new THREE.Mesh(mergeGeometries(geos), m);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 30),
      new THREE.LineBasicMaterial({ color: 0x5a6c9c, transparent: true, opacity: 0.35 }));
    const g = new THREE.Group(); g.add(mesh, edges); return g;
  }

  // Try a ring of yaw angles and keep the one where the track fills the frame best.
  fitCamera() {
    const out = this.circuit.track.outline;
    const pts = out.map(([x, y]) => W(x, y, this.hAt(x, y)));
    const c = new THREE.Vector3();
    pts.forEach(p => c.add(p)); c.divideScalar(pts.length);
    const fw = this.frame.right - this.frame.left, fh = this.frame.bottom - this.frame.top;
    let best = null;
    for (let yaw = 0; yaw < 360; yaw += 15) {
      const cam = this.place(c, yaw);
      cam.updateMatrixWorld();
      const inv = cam.matrixWorldInverse;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of pts) {
        const q = p.clone().applyMatrix4(inv);
        x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y);
      }
      const scale = Math.min(fw / (x1 - x0), fh / (y1 - y0));
      if (!best || scale > best.scale) best = { yaw, scale, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
    }
    this.yaw = best.yaw;
    this.center = c;
    this.fit = best;
    this.resize();
  }

  place(c, yaw) {
    const cam = this.camera;
    const e = THREE.MathUtils.degToRad(ELEV), a = THREE.MathUtils.degToRad(yaw);
    const d = 5000;
    cam.position.set(c.x + d * Math.cos(e) * Math.sin(a), c.y + d * Math.sin(e), c.z + d * Math.cos(e) * Math.cos(a));
    cam.up.set(0, 1, 0);
    cam.lookAt(c);
    return cam;
  }

  resize() {
    if (!this.fit) return;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setSize(w, h, false);
    const s = this.fit.scale * 0.9; // px per metre, with breathing room
    // centre the track inside the frame rather than the whole canvas
    const fx = (this.frame.left + this.frame.right) / 2 - w / 2;
    const fy = (this.frame.top + this.frame.bottom) / 2 - h / 2;
    const cam = this.place(this.center, this.yaw);
    cam.left = -w / 2 / s - fx / s + this.fit.cx;
    cam.right = w / 2 / s - fx / s + this.fit.cx;
    cam.top = h / 2 / s + fy / s + this.fit.cy;
    cam.bottom = -h / 2 / s + fy / s + this.fit.cy;
    cam.updateProjectionMatrix();
    this.w = w; this.h = h;
    this.render();
  }

  render() { this.renderer.render(this.scene, this.camera); }

  // map x,y (+ optional lift in m) -> CSS px on the canvas
  project(x, y, lift = 0) {
    const v = W(x, y, this.hAt(x, y) + lift).project(this.camera);
    return [(v.x + 1) / 2 * this.w, (1 - v.y) / 2 * this.h];
  }
}
