// Chat sources. Each calls onMessage({ platform, user, text }).
// - Twitch: anonymous read-only IRC over WebSocket (?twitch=channel). No login needed.
// - Demo bot: fills the grid and sends commands so the screen is never empty (?demo=0 turns it off).
// - Dev box: type as any user from the page itself (?dev).
// - Kick: public chat over Kick's Pusher socket (?kickroom=<chatroom id>). No login needed.
// YouTube needs a server-side relay; it plugs in here later.

export function connectKick(chatroomId, onMessage, onStatus) {
  // Kick's web chat runs on Pusher; the chatroom id is in kick.com/api/v2/channels/<slug> as chatroom.id
  const url = "wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false";
  let ws, retry = 1000;
  const open = () => {
    ws = new WebSocket(url);
    ws.onmessage = e => {
      let msg; try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.event === "pusher:connection_established") {
        ws.send(JSON.stringify({ event: "pusher:subscribe", data: { auth: "", channel: `chatrooms.${chatroomId}.v2` } }));
        retry = 1000;
        onStatus?.(`Reading Kick chat: room ${chatroomId}`);
      } else if (msg.event === "pusher:ping") {
        ws.send(JSON.stringify({ event: "pusher:pong", data: {} }));
      } else if (msg.event === "App\\Events\\ChatMessageEvent") {
        let d; try { d = typeof msg.data === "string" ? JSON.parse(msg.data) : msg.data; } catch { return; }
        if (d?.sender?.username) onMessage({ platform: "kick", user: d.sender.username, text: d.content || "" });
      }
    };
    ws.onclose = () => { onStatus?.("Kick chat disconnected, retrying"); setTimeout(open, retry); retry = Math.min(30000, retry * 2); };
  };
  open();
}

export function connectTwitch(channel, onMessage, onStatus) {
  const chan = channel.toLowerCase().replace(/^#/, "");
  let ws, retry = 1000;
  const open = () => {
    ws = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
    ws.onopen = () => {
      retry = 1000;
      ws.send("CAP REQ :twitch.tv/tags");
      ws.send("PASS SCHMOOPIIE");
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 80000)}`);
      ws.send(`JOIN #${chan}`);
      onStatus?.(`Reading Twitch chat: ${chan}`);
    };
    ws.onmessage = e => {
      for (const line of String(e.data).split("\r\n")) {
        if (!line) continue;
        if (line.startsWith("PING")) { ws.send("PONG :tmi.twitch.tv"); continue; }
        const m = line.match(/^(?:@(\S+) )?:(\w+)!\S+ PRIVMSG #\S+ :(.*)$/);
        if (!m) continue;
        const tags = Object.fromEntries((m[1] || "").split(";").map(kv => kv.split("=")));
        onMessage({ platform: "twitch", user: tags["display-name"] || m[2], text: m[3], color: tags.color || null });
      }
    };
    ws.onclose = () => { onStatus?.("Twitch chat disconnected, retrying"); setTimeout(open, retry); retry = Math.min(30000, retry * 2); };
  };
  open();
}

const NAMES = [
  "apexhunter_92", "LateBraker", "kerbcrawler", "slipstreamsam", "boxbox_boxbox", "tyre_whisperer",
  "DRSzone", "pitlane_pete", "gravel_trap", "SectorPurple", "undercut_queen", "FlatOutFrank",
  "ChicaneChris", "torque_monkey", "wet_line_wendy", "MarblesMike", "PolePosition_P", "hairpin_hal",
  "BlueFlagBen", "trackLimitsTina", "eau_rouge_enjoyer", "copse_corner", "SafetyCarSue", "LapOneLarry",
  "redmist_ray", "fastestlapfan",
];
const PLATFORMS = ["twitch", "twitch", "youtube", "youtube", "kick", "kick"];

export function demoBot(game, onMessage, speed = 1, twitchOnly = false) {
  const pool = [...NAMES].sort(() => Math.random() - 0.5);
  let target = 0, lastPhase = "";
  const plat = new Map();
  const say = (user, text) => {
    if (!plat.has(user)) plat.set(user, twitchOnly ? "twitch" : PLATFORMS[Math.floor(Math.random() * PLATFORMS.length)]);
    onMessage({ platform: plat.get(user), user, text });
  };
  setInterval(() => {
    const s = game.snapshot();
    if (s.phase !== lastPhase) {
      lastPhase = s.phase;
      if (s.phase === "join") { target = 6 + Math.floor(Math.random() * 19); pool.sort(() => Math.random() - 0.5); }
    }
    if (s.phase === "join") {
      if (s.racers.length < target && Math.random() < 0.55) {
        const name = pool.find(n => !s.racers.some(r => r.name === n));
        if (name) say(name, "!join");
      }
    } else if (s.phase === "race") {
      const live = s.racers.filter(r => r.status === "race");
      // worn tyres: most chatters call for a stop, unless it's the last lap
      const worn = live.find(r => r.life < 0.45 && !r.pitReq && r.lapsDone >= 0 && r.lapsDone < 3);
      if (worn && Math.random() < 0.35) say(worn.name, "!pit");
      else if (live.length && Math.random() < 0.2) {
        const r = live[Math.floor(Math.random() * live.length)];
        say(r.name, Math.random() < 0.55 ? "!push" : "!save");
      } else if (Math.random() < 0.05 && live.length) {
        const r = live[Math.floor(Math.random() * live.length)];
        say(r.name, ["send it", "BOX BOX", "hold the line", "tyres are gone", "go go go"][Math.floor(Math.random() * 5)]);
      }
    } else if (s.phase === "quali") {
      const live = s.racers.filter(r => r.status === "outlap" || r.status === "lap" || r.status === "queued");
      if (live.length && Math.random() < 0.18) {
        const r = live[Math.floor(Math.random() * live.length)];
        const roll = Math.random();
        say(r.name, roll < 0.55 ? "!push" : roll < 0.9 ? "!save" : "!pit");
      } else if (Math.random() < 0.04) {
        const r = s.racers[Math.floor(Math.random() * s.racers.length)];
        if (r) say(r.name, ["send it", "purple sector incoming", "come on!!", "that kerb though"][Math.floor(Math.random() * 4)]);
      }
    }
  }, 1000 / speed);
}
