// Race On Stream: qualifying loop.
// join (chat types !join, up to 24) -> qualifying (one flying lap each) -> results -> next circuit.
// 12 racers or fewer run one at a time; more than 12 run in waves of up to 6, starts spaced out.
import { MapScene } from "./scene.js";
import { connectTwitch, connectKick, demoBot } from "./chat.js";

const Q = new URLSearchParams(location.search);
// Teams are switched off for now: Twitch only. Add ?teams to the URL to bring them back.
const TEAMS_ON = Q.has("teams");
const SPEED = Math.max(0.25, Math.min(20, Number(Q.get("speed")) || 1));
const JOIN_SECONDS = Number(Q.get("join")) || 60;
const RESULTS_SECONDS = 25;
const MAX_RACERS = 24;
const SOLO_LIMIT = 12;
const WAVE_SIZE = 6;
const WAVE_SPACING = 9;        // game seconds between starts inside a wave
const RUNUP = 650;             // metres of out-lap before the timing line
const INLAP = 450;             // metres driven after the flag before leaving the map

// Mode pace (ref-time multiplier) and chance of a mistake per sector, with its cost range in seconds.
const MODES = {
  push:   { pace: 0.988, risk: 0.17, loss: [0.9, 2.8], label: "Push" },
  normal: { pace: 1.0,   risk: 0.06, loss: [0.4, 1.3], label: "Normal" },
  save:   { pace: 1.011, risk: 0.015, loss: [0.3, 0.8], label: "Save" },
};

// Chat platforms are the teams. Standings decide each team's boost for the next session:
// 3rd gets the biggest on-track help, 2nd a smaller one, 1st earns extra channel points for a win.
const TEAMS = {
  twitch:  { name: "Twitch",  color: "#9b5cff" },
  youtube: { name: "YouTube", color: "#ff3b30" },
  kick:    { name: "Kick",    color: "#53fc18" },
};
const BOOSTS = {
  1: { name: "Victory bonus", text: "Win the session for 150 channel points instead of 100", pace: 1, loss: 1, victory: 150 },
  2: { name: "Fresh tyres", text: "0.3% faster on every lap", pace: 0.997, loss: 1, victory: 100 },
  3: { name: "Slipstream", text: "0.6% faster, mistakes cost half the time", pace: 0.994, loss: 0.5, victory: 100 },
};
const CAR_COLORS = [
  "#9b5cff", "#2ee6ff", "#ff4fd8", "#ffd23f", "#53fc18", "#ff6b3d", "#4d8bff", "#ff3b6b",
  "#3dffb0", "#c77dff", "#ffa64d", "#7cf5ff", "#ff8fab", "#b8ff3d", "#6f6bff", "#ff5a5a",
  "#00d4a0", "#e0b0ff", "#ffe08a", "#5ad1ff", "#ff7ae0", "#a0ff7a", "#ffb347", "#8ab4ff",
];
const POINTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
const VICTORY = 100;

// 2026 calendar order. "2", "150" and "70" come from F1Dash (with buildings and roads);
// the rest are built by tools/build_maps.py (terrain and contours).
const CIRCUITS = [
  { id: "au-1953", title: "Albert Park", sub: "Circuit", country: "Australia" },
  { id: "cn-2004", title: "Shanghai", sub: "International Circuit", country: "China" },
  { id: "jp-1962", title: "Suzuka", sub: "International Racing Course", country: "Japan" },
  { id: "bh-2002", title: "Bahrain", sub: "International Circuit", country: "Bahrain" },
  { id: "sa-2021", title: "Jeddah", sub: "Corniche Circuit", country: "Saudi Arabia" },
  { id: "us-2022", title: "Miami", sub: "International Autodrome", country: "United States" },
  { id: "ca-1978", title: "Gilles Villeneuve", sub: "Circuit", country: "Canada" },
  { id: "mc-1929", title: "Monaco", sub: "Circuit de", country: "Monaco" },
  { id: "es-1991", title: "Barcelona-Catalunya", sub: "Circuit de", country: "Spain" },
  { id: "at-1969", title: "Spielberg", sub: "Circuit", country: "Austria" },
  { id: "2",       title: "Silverstone", sub: "Circuit", country: "United Kingdom", opened: 1948 },
  { id: "be-1925", title: "Spa-Francorchamps", sub: "Circuit de", country: "Belgium" },
  { id: "hu-1986", title: "Hungaroring", sub: "Circuit", country: "Hungary" },
  { id: "nl-1948", title: "Zandvoort", sub: "Circuit", country: "Netherlands" },
  { id: "it-1922", title: "Monza", sub: "Autodromo Nazionale", country: "Italy" },
  { id: "es-2026", title: "Madring", sub: "Circuito de", country: "Spain" },
  { id: "az-2016", title: "Baku", sub: "City Circuit", country: "Azerbaijan" },
  { id: "sg-2008", title: "Marina Bay", sub: "Street Circuit", country: "Singapore" },
  { id: "us-2012", title: "Americas", sub: "Circuit of the", country: "United States" },
  { id: "mx-1962", title: "Hermanos Rodríguez", sub: "Autódromo", country: "Mexico" },
  { id: "br-1940", title: "Interlagos", sub: "Autódromo José Carlos Pace", country: "Brazil" },
  { id: "us-2023", title: "Las Vegas", sub: "Street Circuit", country: "United States" },
  { id: "150",     title: "Lusail", sub: "International Circuit", country: "Qatar", opened: 2004 },
  { id: "70",      title: "Yas Marina", sub: "Circuit", country: "Abu Dhabi", opened: 2009 },
];

const COLORS = [
  "#ff4d4d", "#4dc3ff", "#ffd24d", "#5cf0a0", "#ff8f3d", "#c77dff", "#ff5fa2", "#7dffea",
  "#a3ff4d", "#ffffff", "#6f8bff", "#ffb3c7", "#3dffb9", "#ff7a59", "#b8a3ff", "#f6ff7a",
  "#59d0ff", "#ff9ee6", "#9dff9d", "#ffc27a", "#7af0ff", "#d9b3ff", "#ff6b6b", "#c9ff6b",
];

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const rand = (a, b) => a + Math.random() * (b - a);
const fmt = t => {
  if (t == null || !isFinite(t)) return "";
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
};

// ---- Track geometry ---------------------------------------------------------
class Track {
  constructor(c) {
    const t = c.track;
    this.len = t.len;
    this.T = t.tLapRef;
    // refT: time (ms) and refS: distance (m) along a reference lap
    this.refTime = t.refT.map(v => v / 1000); this.refDist = t.refS;
    // close the outline and build a cumulative distance table scaled to the real lap length
    const o = [...t.outline, t.outline[0]];
    const cum = [0];
    for (let i = 1; i < o.length; i++) cum.push(cum[i - 1] + Math.hypot(o[i][0] - o[i - 1][0], o[i][1] - o[i - 1][1]));
    const k = this.len / cum[cum.length - 1];
    this.o = o; this.cum = cum.map(v => v * k);
    this.sectorR = [0, ...c.sectors, this.T];
    this.corners = c.corners;
  }
  // reference time at distance d, and the inverse, from the lap's speed profile
  rAt(d) { return interp(this.refDist, this.refTime, d, this.len, this.T); }
  dAt(r) { return interp(this.refTime, this.refDist, r, this.T, this.len); }
  pos(d) {
    d = ((d % this.len) + this.len) % this.len;
    const c = this.cum;
    let lo = 0, hi = c.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (c[m] <= d) lo = m; else hi = m; }
    const f = (d - c[lo]) / (c[hi] - c[lo] || 1);
    const a = this.o[lo], b = this.o[hi];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }
  nearestCorner(x, y) {
    let best = null, bd = Infinity;
    for (const c of this.corners) { const d = Math.hypot(c.x - x, c.y - y); if (d < bd) { bd = d; best = c; } }
    return bd < 260 ? best : null;
  }
}
function interp(X, Y, x, xEnd, yEnd) {
  // piecewise-linear on (X,Y) extended to (xEnd,yEnd) so a whole lap is covered
  const xs = X[X.length - 1] < xEnd ? [...X, xEnd] : X;
  const ys = X[X.length - 1] < xEnd ? [...Y, yEnd] : Y;
  if (x <= xs[0]) return ys[0] + (x - xs[0]) * (ys[1] - ys[0]) / (xs[1] - xs[0]);
  let lo = 0, hi = xs.length - 1;
  if (x >= xs[hi]) return ys[hi] + (x - xs[hi]) * (ys[hi] - ys[hi - 1]) / (xs[hi] - xs[hi - 1]);
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; }
  return ys[lo] + (x - xs[lo]) * (ys[hi] - ys[lo]) / (xs[hi] - xs[lo]);
}

// ---- Game --------------------------------------------------------------------
class Game {
  constructor() {
    this.now = 0;
    const startAt = CIRCUITS.findIndex(c => c.id === Q.get("circuit"));
    this.circuitIx = startAt >= 0 ? startAt : CIRCUITS.findIndex(c => c.id === "2");
    this.feed = [];
    this.nagged = new Map();
    this.scene = new MapScene($("#map"));
    this.overlay = $("#fx");
    this.ctx = this.overlay.getContext("2d");
    this.trackLayer = document.createElement("canvas");
    this.loadStandings();
  }

  snapshot() { return { phase: this.phase, racers: this.racers.map(r => ({ name: r.name, status: r.status })) }; }

  async loadCircuit() {
    const meta = CIRCUITS[this.circuitIx % CIRCUITS.length];
    if (!this.circuits) this.circuits = (await (await fetch("data/circuits.json")).json()).circuits;
    const c = this.circuits[meta.id];
    const scenery = await (await fetch(c.scenery)).json().catch(() => null);
    this.meta = meta; this.circuit = c; this.track = new Track(c);
    $("#c-sub").textContent = meta.sub;
    $("#c-title").textContent = meta.title;
    $("#c-title").classList.toggle("long", meta.title.length > 11);
    $("#c-meta").innerHTML = [meta.country, `Turns ${c.corners.length}`, `${(c.track.len / 1000).toFixed(3)} km`, `Opened ${meta.opened || c.opened}`]
      .map(v => `<span>${esc(v)}</span>`).join("");
    $("#attrib").textContent = scenery?.attribution || "";
    await this.scene.load(c, scenery, { left: 350, top: 130, right: 1240, bottom: 545 });
    this.drawTrackLayer();
  }

  async start() {
    await this.loadCircuit();
    this.openJoin();
    let last = performance.now();
    const loop = t => {
      const dt = Math.min(0.1, (t - last) / 1000) * SPEED;
      last = t;
      this.step(dt);
      this.draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    setInterval(() => this.renderUI(), 200);
    new ResizeObserver(() => { this.scene.resize(); this.drawTrackLayer(); }).observe($("#map"));
  }

  // ---- phases
  openJoin() {
    this.phase = "join";
    this.racers = [];
    this.phaseEnd = this.now + JOIN_SECONDS;
    this.best = null; this.bestSector = [Infinity, Infinity, Infinity];
    this.sessionPts = null;
    if (TEAMS_ON) this.assignBoosts();
    this.sys(`Grid open at ${this.meta.title}. Type !join to get a car.`);
  }

  startQuali() {
    this.phase = "quali";
    const n = this.racers.length;
    const waves = [];
    if (n <= SOLO_LIMIT) this.racers.forEach(r => waves.push([r]));
    else {
      const count = Math.ceil(n / WAVE_SIZE), base = Math.floor(n / count), extra = n % count;
      let i = 0;
      for (let w = 0; w < count; w++) { const size = base + (w < extra ? 1 : 0); waves.push(this.racers.slice(i, i + size)); i += size; }
    }
    this.waves = waves; this.waveIx = -1;
    this.sys(n <= SOLO_LIMIT
      ? `Qualifying: ${n} racers, one flying lap each, one car at a time.`
      : `Qualifying: ${n} racers in ${waves.length} waves of up to ${WAVE_SIZE}.`);
    this.nextWave();
  }

  nextWave() {
    this.waveIx++;
    if (this.waveIx >= this.waves.length) return;
    this.waves[this.waveIx].forEach((r, i) => {
      r.status = "queued";
      r.launchAt = this.now + 2 + i * WAVE_SPACING;
    });
  }

  finishQuali() {
    this.phase = "results";
    this.phaseEnd = this.now + RESULTS_SECONDS;
    const order = this.order();
    if (order[0]?.lap != null) this.sys(`Pole position: ${order[0].name}, ${fmt(order[0].lap)}.`);
    if (!TEAMS_ON) return;
    const pts = Object.fromEntries(Object.keys(TEAMS).map(k => [k, 0]));
    order.forEach((r, i) => { if (r.lap != null && POINTS[i]) { r.pts = POINTS[i]; pts[r.team] += POINTS[i]; } });
    this.sessionPts = pts;
    const top = Math.max(...Object.values(pts));
    const winners = Object.keys(pts).filter(k => pts[k] === top && top > 0);
    for (const k of Object.keys(pts)) this.standings[k].pts += pts[k];
    if (winners.length === 1) {
      const w = winners[0], cp = this.boost[w]?.victory || VICTORY;
      this.standings[w].cp += cp;
      this.sys(`Team ${TEAMS[w].name} wins the session: +${cp} channel points${cp > VICTORY ? " (victory bonus)" : ""}.`, TEAMS[w].color);
    } else if (winners.length > 1) this.sys("Session tied on points. No channel points this time.");
    this.saveStandings();
  }

  async nextCircuit() {
    this.phase = "loading";
    this.circuitIx++;
    await this.loadCircuit();
    this.openJoin();
  }

  // ---- chat
  command({ platform, user, text }) {
    if (!TEAMS_ON && platform !== "twitch") return;
    const t = String(text || "").trim();
    this.pushFeed({ platform, user, text: t });
    const cmd = t.toLowerCase().split(/\s+/)[0];
    if (!cmd.startsWith("!")) return;
    const r = this.racers.find(x => x.name.toLowerCase() === String(user).toLowerCase());

    if (cmd === "!join") {
      if (this.phase !== "join") return this.nag(user, "Grid is closed. The next one opens after this session.");
      if (r) return;
      if (this.racers.length >= MAX_RACERS) return this.nag(user, "Grid is full: 24 cars.");
      const used = new Set(this.racers.map(x => x.num));
      let num; do { num = 2 + Math.floor(Math.random() * 98); } while (used.has(num));
      this.racers.push({
        name: String(user).slice(0, 24), platform, team: TEAMS[platform] ? platform : "twitch", num,
        color: TEAMS_ON ? this.teamShade(TEAMS[platform] ? platform : "twitch") : this.carColor(),
        skill: rand(0.992, 1.02), mode: "normal", status: "waiting", splits: [], lap: null,
      });
      this.sys(`${user} joins the grid with #${num}.`);
      if (this.racers.length >= MAX_RACERS) this.phaseEnd = Math.min(this.phaseEnd, this.now + 5);
      return;
    }
    if (cmd === "!push" || cmd === "!save") {
      if (!r) return this.nag(user, "Type !join when the grid is open to get a car.");
      if (r.status === "done" || r.status === "inlap") return this.nag(user, "Your lap is already set.");
      r.mode = cmd === "!push" ? "push" : "save";
      this.sys(`${r.name}: ${MODES[r.mode].label.toLowerCase()} mode.`, r.color);
      return;
    }
    if (cmd === "!pit") {
      return this.nag(user, "Pit stops open in the race. Qualifying is one flying lap.");
    }
  }

  // one distinct neon colour per car while teams are off
  carColor() {
    const used = new Set(this.racers.map(r => r.color));
    return CAR_COLORS.find(c => !used.has(c)) || CAR_COLORS[this.racers.length % CAR_COLORS.length];
  }

  teamShade(team) {
    const k = this.racers.filter(r => r.team === team).length;
    const base = TEAMS[team].color;
    // alternate lighter and darker shades of the team colour
    const mix = [0, 22, -18, 38, -30, 52][k % 6];
    const to = mix >= 0 ? 255 : 0, f = Math.abs(mix) / 100;
    const ch = [1, 3, 5].map(i => parseInt(base.slice(i, i + 2), 16)).map(v => Math.round(v + (to - v) * f));
    return "#" + ch.map(v => v.toString(16).padStart(2, "0")).join("");
  }

  loadStandings() {
    try { this.standings = JSON.parse(localStorage.getItem("ros-standings")) || null; } catch { this.standings = null; }
    this.standings = this.standings || {};
    // keep exactly the current teams (X was replaced by Kick)
    for (const k of Object.keys(this.standings)) if (!TEAMS[k]) delete this.standings[k];
    for (const k of Object.keys(TEAMS)) this.standings[k] = this.standings[k] || { pts: 0, cp: 0 };
  }
  saveStandings() { try { localStorage.setItem("ros-standings", JSON.stringify(this.standings)); } catch {} }
  // 1st..3rd by championship points; no boosts until someone has scored
  rankTeams() {
    const keys = Object.keys(TEAMS);
    return keys.sort((a, b) => this.standings[b].pts - this.standings[a].pts || this.standings[b].cp - this.standings[a].cp || keys.indexOf(a) - keys.indexOf(b));
  }
  assignBoosts() {
    const scored = Object.values(this.standings).some(t => t.pts > 0);
    this.boost = {};
    this.rankTeams().forEach((k, i) => { this.boost[k] = scored ? BOOSTS[i + 1] : null; });
  }
  boostOf(r) { return TEAMS_ON ? this.boost?.[r.team] || null : null; }

  nag(user, msg) {
    const k = user + msg;
    if ((this.nagged.get(k) || -1e9) > this.now - 20) return;
    this.nagged.set(k, this.now);
    this.sys(`@${user} ${msg}`);
  }
  sys(text, color) { this.pushFeed({ sys: true, text, color }); }
  pushFeed(m) { this.feed.push(m); if (this.feed.length > 6) this.feed.shift(); this.feedDirty = true; }

  // ---- simulation
  step(dt) {
    this.now += dt;
    if (this.phase === "join" && this.now >= this.phaseEnd) {
      if (this.racers.length) this.startQuali();
      else this.phaseEnd = this.now + 15;
    } else if (this.phase === "results" && this.now >= this.phaseEnd) {
      this.nextCircuit();
    }
    if (this.phase !== "quali") return;

    const T = this.track.T;
    for (const r of this.racers) {
      if (r.status === "queued" && this.now >= r.launchAt) {
        r.status = "outlap";
        r.r = -(T - this.track.rAt(this.track.len - RUNUP));
        r.stall = 0;
      }
      if (r.status !== "outlap" && r.status !== "lap" && r.status !== "inlap") continue;
      const pace = r.status === "outlap" ? 1.04 : r.status === "inlap" ? 1.25 : r.skill * MODES[r.mode].pace * (this.boostOf(r)?.pace || 1);
      let adv = dt / pace;
      if (r.stall > 0) { r.stall -= dt; adv *= 0.35; }
      const before = r.r;
      r.r += adv;
      // game time at which r crossed a reference-time boundary inside this step
      const crossAt = b => this.now - (r.r - b) * (dt / adv);
      if (r.status === "outlap" && before < 0 && r.r >= 0) {
        r.status = "lap"; r.lapStart = crossAt(0); r.sector = 0; this.mistakeRoll(r);
      }
      if (r.status === "lap") {
        const sr = this.track.sectorR;
        while (r.sector < 3 && r.r >= sr[r.sector + 1]) {
          const tSplit = crossAt(sr[r.sector + 1]) - r.lapStart;
          const prev = r.splits.reduce((a, b) => a + b, 0);
          r.splits.push(tSplit - prev);
          const s = r.splits[r.sector];
          r.sectorColor = r.sectorColor || [];
          r.sectorColor[r.sector] = s < this.bestSector[r.sector] ? "purple" : "yellow";
          if (s < this.bestSector[r.sector]) this.bestSector[r.sector] = s;
          r.sector++;
          if (r.sector < 3) this.mistakeRoll(r);
        }
        if (r.sector >= 3) {
          r.lap = r.splits.reduce((a, b) => a + b, 0);
          r.status = "inlap";
          const pole = this.best == null || r.lap < this.best;
          if (pole) this.best = r.lap;
          this.sys(`${r.name} sets ${fmt(r.lap)}${pole ? ", fastest so far" : ""}.`, pole ? "#c08bff" : r.color);
        }
      }
      if (r.status === "inlap" && r.r >= T + this.track.rAt(INLAP)) r.status = "done";
    }
    const wave = this.waves[this.waveIx];
    if (wave && wave.every(r => r.status === "inlap" || r.status === "done")) {
      if (this.waveIx + 1 < this.waves.length) this.nextWave();
      else if (this.racers.every(r => r.status === "done")) this.finishQuali();
    }
  }

  mistakeRoll(r) {
    const m = MODES[r.mode];
    if (Math.random() >= m.risk) return;
    const loss = rand(...m.loss) * (this.boostOf(r)?.loss || 1);
    r.stall = loss / 0.65;
    const [x, y] = this.track.pos(this.track.dAt(r.r));
    const c = this.track.nearestCorner(x, y);
    const what = ["runs wide", "locks up", "clips the kerb", "gets loose"][Math.floor(Math.random() * 4)];
    this.sys(`${r.name} ${what}${c ? ` at turn ${c.n}` : ""} (+${loss.toFixed(1)}s).`, r.color);
  }

  order() {
    const rank = r => r.lap != null ? 0 : r.status === "lap" ? 1 : r.status === "outlap" || r.status === "queued" ? 2 : 3;
    return [...this.racers].sort((a, b) => rank(a) - rank(b) || (a.lap ?? 0) - (b.lap ?? 0) || this.racers.indexOf(a) - this.racers.indexOf(b));
  }

  // ---- drawing
  drawTrackLayer() {
    const sc = this.scene, tr = this.track;
    if (!tr || !sc.w) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const L = this.trackLayer;
    L.width = sc.w * dpr; L.height = sc.h * dpr;
    this.overlay.width = sc.w * dpr; this.overlay.height = sc.h * dpr;
    const g = L.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.pts = tr.o.map(([x, y]) => sc.project(x, y, 1.5));
    const path = () => { g.beginPath(); this.pts.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.closePath(); };
    g.lineJoin = "round"; g.lineCap = "round";
    // halo, glow, tube: a single neon line
    path(); g.strokeStyle = "rgba(140,170,255,0.14)"; g.lineWidth = 16; g.shadowColor = "rgba(140,170,255,0.8)"; g.shadowBlur = 24; g.stroke();
    path(); g.strokeStyle = "rgba(225,235,255,0.7)"; g.lineWidth = 5; g.shadowBlur = 12; g.shadowColor = "rgba(190,210,255,1)"; g.stroke();
    path(); g.strokeStyle = "#ffffff"; g.lineWidth = 2.2; g.shadowBlur = 6; g.shadowColor = "#fff"; g.stroke();
    g.shadowBlur = 0;
    // timing line
    const [a, b] = [tr.pos(0), tr.pos(12)].map(([x, y]) => sc.project(x, y, 1.5));
    const nx = -(b[1] - a[1]), ny = b[0] - a[0], nl = Math.hypot(nx, ny) || 1;
    g.beginPath(); g.moveTo(a[0] + nx / nl * 12, a[1] + ny / nl * 12); g.lineTo(a[0] - nx / nl * 12, a[1] - ny / nl * 12);
    g.strokeStyle = "#ff3b3b"; g.lineWidth = 3; g.shadowColor = "#ff3b3b"; g.shadowBlur = 10; g.stroke(); g.shadowBlur = 0;
    // corner numbers, pushed off the line toward the outside of the corner
    g.font = "600 11px 'Saira Condensed', sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
    for (const c of tr.corners) {
      const p = sc.project(c.x, c.y, 1.5);
      const q = sc.project(c.x + Math.cos(c.a * Math.PI / 180) * 10, c.y + Math.sin(c.a * Math.PI / 180) * 10, 1.5);
      let dx = q[0] - p[0], dy = q[1] - p[1]; const dl = Math.hypot(dx, dy) || 1;
      const x = p[0] + dx / dl * 22, y = p[1] + dy / dl * 22;
      g.beginPath(); g.arc(x, y, 9, 0, Math.PI * 2);
      g.fillStyle = "rgba(7,11,22,0.85)"; g.fill();
      g.strokeStyle = "rgba(220,230,255,0.7)"; g.lineWidth = 1; g.stroke();
      g.fillStyle = "#e9efff"; g.fillText(String(c.n) + (c.l || ""), x, y + 0.5);
    }
  }

  draw() {
    const g = this.ctx, sc = this.scene;
    if (!this.pts) return;
    const dpr = this.overlay.width / sc.w;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.overlay.width, this.overlay.height);
    g.drawImage(this.trackLayer, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.phase !== "quali") return;
    g.font = "600 12px 'Saira Condensed', sans-serif"; g.textAlign = "left"; g.textBaseline = "alphabetic";
    for (const r of this.racers) {
      if (r.status !== "outlap" && r.status !== "lap" && r.status !== "inlap") continue;
      const d = this.track.dAt(((r.r % this.track.T) + this.track.T) % this.track.T);
      const [x, y] = this.track.pos(d);
      const [px, py] = sc.project(x, y, 2);
      const fade = r.status === "inlap" ? Math.max(0, 1 - (r.r - this.track.T) / this.track.rAt(INLAP)) : 1;
      g.globalAlpha = fade;
      g.beginPath(); g.arc(px, py, 6, 0, Math.PI * 2);
      g.fillStyle = r.color; g.shadowColor = r.color; g.shadowBlur = 14; g.fill();
      g.shadowBlur = 0; g.lineWidth = 2; g.strokeStyle = "#070b16"; g.stroke();
      g.lineWidth = 3; g.strokeStyle = "rgba(7,11,22,0.9)";
      const label = r.status === "lap" ? r.name : `${r.name} ${r.status === "outlap" ? "out lap" : "in"}`;
      g.strokeText(label, px + 10, py - 8); g.fillStyle = "#f4f6fb"; g.fillText(label, px + 10, py - 8);
      g.globalAlpha = 1;
    }
  }

  renderUI() {
    const s = this.phase;
    const left = Math.max(0, Math.ceil((this.phaseEnd - this.now) / SPEED));
    const mmss = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    $("#stage").dataset.phase = s;
    if (s === "join") {
      $("#p-title").textContent = "Grid open";
      $("#p-clock").textContent = mmss;
      $("#p-info").textContent = `${this.racers.length} of ${MAX_RACERS} cars`;
      $("#slots").textContent = `${this.racers.length} / ${MAX_RACERS}`;
    } else if (s === "quali") {
      const wave = this.waves.length;
      const done = this.racers.filter(r => r.lap != null).length;
      $("#p-title").textContent = "Qualifying";
      $("#p-clock").textContent = this.best != null ? fmt(this.best) : "No time";
      $("#p-info").textContent = this.racers.length <= SOLO_LIMIT
        ? `Car ${Math.min(this.racers.length, this.waveIx + 1)} of ${this.racers.length}`
        : `Wave ${this.waveIx + 1} of ${wave}, ${done} of ${this.racers.length} timed`;
    } else if (s === "results") {
      $("#p-title").textContent = "Starting grid";
      $("#p-clock").textContent = mmss;
      $("#p-info").textContent = "Next circuit loading after this";
    }

    const order = TEAMS_ON ? this.rankTeams() : [];
    const scored = Object.values(this.standings).some(t => t.pts > 0);
    $("#teams").innerHTML = order.map((k, i) => {
      const t = this.standings[k], b = this.boost?.[k];
      const n = this.racers.filter(r => r.team === k).length;
      const sp = this.sessionPts ? `<span class="sp">+${this.sessionPts[k]}</span>` : "";
      return `<li style="--c:${TEAMS[k].color}">
        <span class="rk">${scored ? i + 1 : "–"}</span>
        <span class="tn">${TEAMS[k].name}</span>
        <span class="pts">${t.pts} pts${sp}</span>
        <span class="cp">${t.cp} channel pts</span>
        <span class="bo">${b ? `${b.name}: ${b.text}` : "Boosts unlock after the first session"}</span>
        <span class="cars">${n} car${n === 1 ? "" : "s"}</span></li>`;
    }).join("");

    const best = this.best;
    const rows = this.order().map((r, i) => {
      let right = "", cls = "";
      if (r.lap != null) {
        right = r.lap === best ? fmt(r.lap) : `+${(r.lap - best).toFixed(3)}`;
        cls = r.lap === best ? "fl" : "";
      } else if (r.status === "lap") {
        right = fmt(this.now - r.lapStart); cls = "live";
      } else if (r.status === "outlap") right = "Out lap";
      else if (r.status === "queued") right = "In garage";
      else right = s === "join" ? "Joined" : "Waiting";
      const sec = (r.sectorColor || []).map(c => `<i class="s ${c}"></i>`).join("");
      const mode = (r.status === "lap" || r.status === "outlap" || r.status === "queued") && r.mode !== "normal"
        ? `<em class="mode ${r.mode}">${MODES[r.mode].label}</em>` : "";
      return `<li class="${r.status}" style="--c:${r.color}">
        <span class="pos">${i + 1}</span><span class="bar"></span>
        <span class="nm">${esc(r.name)}</span>${mode}<span class="secs">${sec}</span>
        <span class="t ${cls}">${right}</span></li>`;
    });
    const empty = s === "join" ? `<li class="empty"><span class="nm">Type !join in chat</span></li>` : "";
    $("#board").innerHTML = rows.join("") + (rows.length < MAX_RACERS ? empty : "");

    if (this.feedDirty) {
      this.feedDirty = false;
      $("#feed").innerHTML = this.feed.map(m => m.sys
        ? `<p class="sys" style="${m.color ? `--c:${m.color}` : ""}">${esc(m.text)}</p>`
        : `<p><span class="pf pf-${esc(m.platform)}">${m.platform === "youtube" ? "YT" : m.platform === "kick" ? "KK" : "TW"}</span><b>${esc(m.user)}</b> ${esc(m.text)}</p>`).join("");
    }
  }
}

// ---- stage scaling: fixed 1280x720 composition scaled to the window ---------
function fitStage() {
  const s = Math.min(innerWidth / 1280, innerHeight / 720);
  $("#stage").style.transform = `translate(-50%, -50%) scale(${s})`;
}
addEventListener("resize", fitStage);
fitStage();

const game = new Game();
window.ros = game;
await document.fonts?.ready;
await game.start();
const onMessage = m => game.command(m);

if (Q.get("twitch")) connectTwitch(Q.get("twitch"), onMessage, s => game.sys(s));
$("#teams").hidden = !TEAMS_ON;
if (TEAMS_ON && Q.get("kickroom")) connectKick(Q.get("kickroom"), onMessage, s => game.sys(s));
if (Q.get("demo") !== "0") demoBot(game, onMessage, SPEED, !TEAMS_ON);
if (Q.has("dev")) {
  const f = $("#dev"); f.hidden = false;
  f.addEventListener("submit", e => {
    e.preventDefault();
    const user = f.user.value.trim() || "you", text = f.text.value.trim();
    if (text) onMessage({ platform: "twitch", user, text });
    f.text.value = "";
  });
}
