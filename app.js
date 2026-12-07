// Race On Stream landing page: look switcher + demo race on the hero track.
(() => {
  // ---- Visual direction switch -------------------------------------------
  const root = document.documentElement;
  const buttons = document.querySelectorAll(".look-switch button");
  const params = new URLSearchParams(location.search);
  const saved = params.get("look") || localStorage.getItem("ros-look") || "night";

  function setLook(look) {
    if (look === "night") root.removeAttribute("data-look");
    else root.setAttribute("data-look", look);
    buttons.forEach(b => b.setAttribute("aria-pressed", String(b.dataset.look === look)));
    localStorage.setItem("ros-look", look);
  }
  buttons.forEach(b => b.addEventListener("click", () => setLook(b.dataset.look)));
  setLook(["pitboard", "pitwall", "neon"].includes(saved) ? saved : "night");

  // ---- Demo race ---------------------------------------------------------
  const path = document.getElementById("circuit");
  const carsLayer = document.getElementById("cars");
  const tower = document.getElementById("tower");
  const lapEl = document.getElementById("lap");
  if (!path || !carsLayer || !tower) return;

  const LEN = path.getTotalLength();
  const LAP_SECONDS = 22; // demo laps are short so the order changes on screen
  const NS = "http://www.w3.org/2000/svg";

  // Chat usernames, car numbers, team colours. All invented.
  const field = [
    { name: "apexhunter_92", num: 7,  color: "#e33b2e" },
    { name: "LateBraker",    num: 44, color: "#2fb3ff" },
    { name: "kerbcrawler",   num: 16, color: "#ffd23f" },
    { name: "slipstreamsam", num: 3,  color: "#35d07f" },
    { name: "boxbox_boxbox", num: 23, color: "#ff8a1f" },
    { name: "tyre_whisperer",num: 11, color: "#c77dff" },
    { name: "DRSzone",       num: 81, color: "#f2f0ea" },
    { name: "pitlane_pete",  num: 5,  color: "#ff5fa2" },
  ];

  // Each car: start offset on grid, base pace, and a slow wobble so positions swap.
  const cars = field.map((c, i) => ({
    ...c,
    dist: LEN * 6 - i * 70,                   // already on lap 7
    pace: 1 - i * 0.004 + Math.random() * 0.01,
    phase: Math.random() * Math.PI * 2,
    wobble: 0.04 + Math.random() * 0.03,
  }));

  cars.forEach(c => {
    const g = document.createElementNS(NS, "g");
    g.setAttribute("class", "car");
    const circle = document.createElementNS(NS, "circle");
    circle.setAttribute("r", "8");
    circle.setAttribute("fill", c.color);
    const label = document.createElementNS(NS, "text");
    label.setAttribute("x", "12");
    label.setAttribute("y", "-9");
    label.textContent = c.num;
    g.append(circle, label);
    carsLayer.append(g);
    c.el = g;
  });

  const rows = cars.map(c => {
    const li = document.createElement("li");
    li.innerHTML = `<span class="pos"></span><span class="swatch" style="background:${c.color}"></span><span class="name"></span><span class="gap"></span><span class="code"></span><span class="num"></span>`;
    li.style.setProperty("--team", c.color);
    li.querySelector(".code").textContent = c.name;
    li.querySelector(".num").textContent = c.num;
    li.querySelector(".name").textContent = c.name;
    c.row = li;
    return li;
  });
  tower.append(...rows);

  const speed = LEN / LAP_SECONDS;
  let last = performance.now();
  let towerTimer = 0;

  function place(c) {
    const p = path.getPointAtLength(((c.dist % LEN) + LEN) % LEN);
    c.el.setAttribute("transform", `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`);
  }

  function updateTower() {
    const order = [...cars].sort((a, b) => b.dist - a.dist);
    const leader = order[0];
    // fastest current pace gets purple, the next best green: the timing colour language
    const byPace = [...cars].sort((a, b) => b.cur - a.cur);
    order.forEach((c, i) => {
      c.row.querySelector(".pos").textContent = i + 1;
      const gap = c.row.querySelector(".gap");
      gap.textContent = i === 0 ? "Leader" : `+${((leader.dist - c.dist) / speed).toFixed(3)}`;
      gap.className = "gap" + (c === byPace[0] ? " fl" : c === byPace[1] ? " pb" : "");
      tower.append(c.row);
    });
    lapEl.textContent = Math.min(24, Math.floor(leader.dist / LEN) + 1);
  }

  function step(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const t = now / 1000;
    cars.forEach(c => {
      c.cur = c.pace * (1 + c.wobble * Math.sin(t * 0.35 + c.phase));
      c.dist += speed * c.cur * dt;
      place(c);
    });
    towerTimer += dt;
    if (towerTimer > 0.5) { towerTimer = 0; updateTower(); }
    requestAnimationFrame(step);
  }

  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  cars.forEach(c => { c.cur = c.pace; place(c); });
  updateTower();
  if (!reduce) requestAnimationFrame(step);
})();
