// Race On Stream music: an Audius playlist with on-screen controls, a small
// spectrum, and a bass level the race page uses to pulse the neon track.
// Same approach as F1Dash: tracks stream straight from Audius (CORS allowed on
// every hop), so an <audio crossorigin="anonymous"> can feed a Web Audio analyser.
// No API key; Audius asks for app_name.
const Q = new URLSearchParams(location.search);
const API = Q.get("musicapi") || "https://api.audius.co/v1";
const APP = "RaceOnStream";
const KEY = "ros-music-v1";
const $ = s => document.querySelector(s);

const prefs = { shuffle: true, volume: 0.7, idx: 0 };
try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch {}
prefs.volume = Math.min(1, Math.max(0, +prefs.volume || 0));
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch {} };

let tracks = [], order = [], pos = 0;
let audio = null, ctx = null, src = null, gain = null, an = null, bins = null;
let plain = false, playing = false, retried = false, errStreak = 0;
let onTrack = () => {};
export const music = { bass: 0, level: 0 };

const ICONS = {
  shuffle: '<path d="M3 7h3.5c2.2 0 3.3 1 4.6 3.1l1.8 3.8c1.3 2.1 2.4 3.1 4.6 3.1H21M3 17h3.5c1.4 0 2.3-.4 3.1-1.2M14.4 8.2c.8-.8 1.7-1.2 3.1-1.2H21M18 4l3 3-3 3M18 14l3 3-3 3"/>',
  back: '<path d="M6 5v14"/><path d="M19 5.5v13L9 12z" fill="currentColor"/>',
  play: '<path d="M8 5.2v13.6L19 12z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M7.5 5h3v14h-3zM13.5 5h3v14h-3z" fill="currentColor" stroke="none"/>',
  next: '<path d="M18 5v14"/><path d="M5 5.5v13L15 12z" fill="currentColor"/>',
  vol: '<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
};
const svg = k => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[k]}</svg>`;
const fmt = s => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

let ui = null;
function buildUI(root) {
  root.innerHTML = `
    <a class="mu-art" id="mu-art-link" target="_blank" rel="noopener" tabindex="-1" aria-hidden="true"><img id="mu-art" alt="" width="46" height="46"></a>
    <div class="mu-meta">
      <a id="mu-title" class="mu-title" target="_blank" rel="noopener">Music</a>
      <p class="mu-sub"><a id="mu-artist" target="_blank" rel="noopener"></a> <a class="mu-src" href="https://audius.co" target="_blank" rel="noopener">on Audius</a></p>
      <div class="mu-prog"><span id="mu-t">0:00</span><i class="mu-bar"><i id="mu-fill"></i></i><span id="mu-d">0:00</span></div>
    </div>
    <canvas id="mu-viz" class="mu-viz" width="88" height="40" aria-hidden="true"></canvas>
    <div class="mu-ctrl" role="toolbar" aria-label="Music controls">
      <button type="button" id="mu-shuffle" aria-label="Shuffle" title="Shuffle" aria-pressed="false">${svg("shuffle")}</button>
      <button type="button" id="mu-back" aria-label="Previous" title="Previous">${svg("back")}</button>
      <button type="button" id="mu-play" class="mu-play" aria-label="Play" title="Play">${svg("play")}</button>
      <button type="button" id="mu-next" aria-label="Next" title="Next">${svg("next")}</button>
      <label class="mu-vol" title="Volume">${svg("vol")}<input id="mu-vol" type="range" min="0" max="1" step="0.01" aria-label="Volume"></label>
    </div>
    <p id="mu-status" class="mu-status" role="status"></p>`;
  ui = Object.fromEntries(["art", "art-link", "title", "artist", "t", "d", "fill", "viz", "shuffle", "back", "play", "next", "vol", "status"]
    .map(k => [k.replace("-l", "L"), $(`#mu-${k}`)]));
  ui.art.addEventListener("error", () => { ui.art.removeAttribute("src"); ui.artLink.classList.add("noart"); });
  ui.play.addEventListener("click", () => (audio && !audio.paused ? audio.pause() : play()));
  ui.back.addEventListener("click", () => (audio && audio.currentTime > 3 ? (audio.currentTime = 0) : go(-1)));
  ui.next.addEventListener("click", () => go(1));
  ui.shuffle.addEventListener("click", () => { prefs.shuffle = !prefs.shuffle; save(); buildOrder(order[pos] ?? prefs.idx); syncUI(); });
  ui.vol.value = String(prefs.volume);
  ui.vol.addEventListener("input", () => {
    prefs.volume = +ui.vol.value; save();
    if (gain) gain.gain.setTargetAtTime(prefs.volume, ctx.currentTime, 0.02); else if (audio) audio.volume = prefs.volume;
  });
  syncUI();
}

function syncUI() {
  if (!ui) return;
  ui.play.innerHTML = svg(playing ? "pause" : "play");
  ui.play.setAttribute("aria-label", playing ? "Pause" : "Play");
  ui.play.title = playing ? "Pause" : "Play";
  ui.shuffle.setAttribute("aria-pressed", String(prefs.shuffle));
  $("#music")?.classList.toggle("is-playing", playing);
}
function renderTrack() {
  const t = cur();
  if (!ui || !t) return;
  ui.title.textContent = t.title; ui.title.href = t.permalink;
  ui.artist.textContent = t.artist; ui.artist.href = `https://audius.co/${encodeURIComponent(t.handle)}`;
  ui.artLink.href = t.permalink; ui.artLink.classList.remove("noart");
  if (t.artwork) ui.art.src = t.artwork; else { ui.art.removeAttribute("src"); ui.artLink.classList.add("noart"); }
  ui.d.textContent = fmt(t.duration); ui.t.textContent = "0:00"; ui.fill.style.transform = "scaleX(0)";
}
let statusT = 0;
function status(msg) {
  if (!ui) return;
  ui.status.textContent = msg;
  clearTimeout(statusT);
  if (msg && !/Buffering|Press play/.test(msg)) statusT = setTimeout(() => { ui.status.textContent = ""; }, 3000);
}

// ---- playlist and playback
function buildOrder(start) {
  order = [...tracks.keys()];
  if (prefs.shuffle) {
    for (let i = order.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
    const k = order.indexOf(start); if (k > 0) [order[0], order[k]] = [order[k], order[0]];
    pos = 0;
  } else pos = Math.max(0, order.indexOf(start));
}
const cur = () => tracks[order[pos]];
const streamUrl = t => `${API}/tracks/${encodeURIComponent(t.id)}/stream?app_name=${APP}`;

function makeAudio() {
  const a = document.createElement("audio");
  a.crossOrigin = "anonymous"; a.preload = "auto"; a.hidden = true;
  document.body.appendChild(a);
  const L = (ev, fn) => a.addEventListener(ev, e => { if (a === audio) fn(e); });
  L("play", () => { playing = true; syncUI(); });
  L("pause", () => { playing = false; syncUI(); });
  L("ended", () => go(1));
  L("playing", () => { errStreak = 0; retried = false; status(""); });
  L("waiting", () => status("Buffering"));
  L("timeupdate", () => {
    if (!ui) return;
    const d = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : cur()?.duration || 0;
    ui.fill.style.transform = `scaleX(${d ? Math.min(1, a.currentTime / d).toFixed(4) : 0})`;
    ui.t.textContent = fmt(a.currentTime); ui.d.textContent = fmt(d);
  });
  L("error", () => {
    if (!a.getAttribute("src")) return;
    // signed Audius URLs expire; one reload at the same spot usually fixes it
    if (!retried) { retried = true; load(order[pos], a.currentTime || 0, true); return; }
    if (++errStreak >= 3) { status("Audius isn't responding. Trying again in a minute."); setTimeout(() => { errStreak = 0; go(1); }, 60000); return; }
    status("Track unavailable, skipping"); setTimeout(() => { retried = false; go(1); }, 900);
  });
  return a;
}

function ensureGraph() {
  if (ctx || plain) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) { plain = true; return; }
  ctx = new AC({ latencyHint: "playback" });
  src = ctx.createMediaElementSource(audio);
  gain = ctx.createGain(); gain.gain.value = prefs.volume;
  an = ctx.createAnalyser(); an.fftSize = 1024; an.smoothingTimeConstant = 0.6;
  src.connect(gain).connect(ctx.destination);
  src.connect(an);   // before the volume, so visuals don't depend on it
  bins = new Uint8Array(an.frequencyBinCount);
}

function load(idx, at = 0, autoplay = false) {
  const t = tracks[idx];
  if (!t || !audio) return;
  prefs.idx = idx; save();
  audio.src = streamUrl(t);
  if (at > 0) audio.addEventListener("loadedmetadata", () => { try { audio.currentTime = at; } catch {} }, { once: true });
  renderTrack();
  onTrack(t);
  if ("mediaSession" in navigator) try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: "Race On Stream, on Audius",
      artwork: t.artwork ? [{ src: t.artwork, sizes: "480x480", type: "image/jpeg" }] : [] });
  } catch {}
  if (autoplay) play();
}

async function play() {
  if (!tracks.length) return;
  if (!audio) audio = makeAudio();
  ensureGraph();
  if (!audio.getAttribute("src")) load(order[pos]);
  if (ctx && ctx.state !== "running") ctx.resume().catch(() => {});
  try { await audio.play(); }
  catch (e) { if (e.name !== "AbortError") status("Press play to start the music"); }
}

function go(step) {
  if (!tracks.length) return;
  const was = playing || (audio && !audio.paused);
  pos += step;
  if (pos >= order.length) { if (prefs.shuffle) buildOrder(-1); pos = 0; }
  if (pos < 0) pos = order.length - 1;
  retried = false;
  if (!audio) { prefs.idx = order[pos]; save(); renderTrack(); return; }
  load(order[pos], 0, was || step > 0);
}

// ---- bass level and the mini spectrum
let env = 0, peak = 0.3, last = 0;
function frame(ts) {
  requestAnimationFrame(frame);
  const dt = last ? Math.min(100, ts - last) : 16; last = ts;
  let level = 0;
  const live = an && playing && !document.hidden;
  if (live) {
    an.getByteFrequencyData(bins);
    const hz = ctx.sampleRate / an.fftSize;
    const a = Math.max(1, Math.floor(20 / hz)), b = Math.max(a, Math.ceil(150 / hz));
    let s = 0; for (let i = a; i <= b; i++) s += bins[i];
    const raw = s / ((b - a + 1) * 255);
    peak = Math.max(raw, peak * Math.pow(0.5, dt / 3500), 0.2);
    level = Math.min(1, Math.max(0, (raw / peak - 0.6) / 0.38));
    level = level * level * (3 - 2 * level);
  }
  env += (level - env) * (1 - Math.exp(-dt / (level > env ? 35 : 260)));
  music.bass = env;
  drawViz(live);
}
const bars = new Float32Array(14);
function drawViz(live) {
  const cv = ui?.viz; if (!cv) return;
  const g = cv.getContext("2d"), W = cv.width, H = cv.height, n = bars.length, bw = W / n;
  g.clearRect(0, 0, W, H);
  for (let i = 0; i < n; i++) {
    let v = 0;
    if (live) {
      // log-spaced bands, ~40 Hz to ~12 kHz
      const hz = ctx.sampleRate / an.fftSize;
      const lo = Math.round(40 * Math.pow(300, i / n) / hz), hi = Math.max(lo + 1, Math.round(40 * Math.pow(300, (i + 1) / n) / hz));
      for (let k = lo; k < hi && k < bins.length; k++) v = Math.max(v, bins[k]);
      v = Math.pow(v / 255, 1.5);
    }
    bars[i] = v > bars[i] ? v : bars[i] * 0.86;
    const h = Math.max(2, bars[i] * (H - 2));
    g.fillStyle = `rgba(228,236,248,${0.35 + 0.5 * bars[i]})`;
    g.fillRect(i * bw + 1.5, H - h, bw - 3, h);
  }
}

// ---- public
export async function startMusic(root, { autoplay = false, announce } = {}) {
  if (announce) onTrack = announce;
  buildUI(root);
  try {
    const j = await (await fetch(new URL("music/playlist.json", import.meta.url))).json();
    tracks = (j.tracks || []).filter(t => t && t.id);
  } catch { status("Playlist unavailable"); return; }
  if (prefs.idx >= tracks.length) prefs.idx = 0;
  buildOrder(prefs.idx);
  renderTrack();
  requestAnimationFrame(frame);
  if ("mediaSession" in navigator) {
    const h = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch {} };
    h("play", play); h("pause", () => audio?.pause()); h("nexttrack", () => go(1)); h("previoustrack", () => go(-1));
  }
  if (autoplay) play();
  else status("Press play to start the music");
}
export function nowPlaying() { const t = cur(); return t ? `${t.title} by ${t.artist}` : ""; }
