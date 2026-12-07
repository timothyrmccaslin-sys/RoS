# Race On Stream

Landing page for Race On Stream, where viewers in a Twitch, YouTube or X chat type `!join`, get a car, and race each other on real circuits.

Static site with no build step: `index.html`, `styles.css`, `app.js`. Open `index.html` in a browser or serve it with GitHub Pages.

## Visual directions

Visual direction: **Neon** (chosen). The other explored looks remain in styles.css for reference:

- **Night race** (default): floodlit asphalt, kerb red and white, timing colours (purple for fastest, green for personal best).
- **Pit board**: stencil type, yellow on carbon, hazard-stripe kerbs.
- **Pitwall**: night terrain contours, glowing cyan-to-gold track ribbon, numbered corners, team-colour timing cards (inspired by the F1Dash replay view).
- **Neon**: lit circuit wall art. White neon tube over a faint street map, wide-tracked circuit names, poster-style track cards.

Switch with the toggle in the header, or link straight to one with `?look=night`, `?look=pitboard` `?look=pitwall` or `?look=neon`.

The hero is designed to fit a 1280x720 frame for the 24/7 stream.

## Qualifying screen (`race/`)

A 1280x720 broadcast screen: dark isometric 3D map (terrain, buildings, roads from the F1Dash scenery data) with the circuit as a single neon line.

- Chat types `!join` (up to 24 cars). One flying lap each: 12 or fewer run one at a time, more than 12 run in waves of up to 6 with spaced starts.
- `!push` is faster with more risk of a mistake, `!save` is safer and slower, `!pit` is for the race.
- Twitch, YouTube and X are the teams. Qualifying positions score 25-18-15-12-10-8-6-4-2-1 for the racer's team.
- Boosts from team standings: 3rd gets Slipstream (0.6% faster, mistakes cost half), 2nd gets Fresh tyres (0.3% faster), 1st gets Victory bonus (150 channel points for a session win instead of 100).
- Circuits rotate: Silverstone, Lusail, Yas Marina.

URL options: `?twitch=channel` reads that Twitch chat (anonymous, read-only), `?demo=0` turns off the demo chat bot, `?dev` shows a box to type chat yourself, `?speed=4` runs the clock faster, `?join=60` sets the join window in seconds. Standings are kept in the browser for now.

Three.js 0.160 is vendored in `race/vendor/three` (MIT).
