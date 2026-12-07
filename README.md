# Race On Stream

Landing page for Race On Stream, where viewers in a Twitch, YouTube or Kick chat type `!join`, get a car, and race each other on real circuits.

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
- Twitch, YouTube and Kick are the teams. Qualifying positions score 25-18-15-12-10-8-6-4-2-1 for the racer's team.
- Boosts from team standings: 3rd gets Slipstream (0.6% faster, mistakes cost half), 2nd gets Fresh tyres (0.3% faster), 1st gets Victory bonus (150 channel points for a session win instead of 100).
- Circuits rotate through the 2026 calendar (24 circuits), starting at Silverstone. `?circuit=mc-1929` starts at a given one.

### Maps

Silverstone, Lusail and Yas Marina come from F1Dash and include buildings, roads and water from OpenStreetMap. The other 21 are built by `tools/build_maps.py` from the bacinger/f1-circuits GeoJSON (MIT) and AWS Terrain Tiles: terrain, contour lines and sea, with corner numbers detected from the track shape and a reference lap from a simple grip model (lap times land within a few seconds of real pole laps). Buildings and roads for those need OpenStreetMap access, which the build environment did not have.

    curl -o f1-circuits.geojson https://raw.githubusercontent.com/bacinger/f1-circuits/master/f1-circuits.geojson
    python3 tools/build_maps.py --geojson f1-circuits.geojson --ids mc-1929,be-1925

URL options: `?twitch=channel` reads that Twitch chat (anonymous, read-only), `?kickroom=<chatroom id>` reads a Kick chat, `?demo=0` turns off the demo chat bot, `?dev` shows a box to type chat yourself, `?speed=4` runs the clock faster, `?join=60` sets the join window in seconds. Standings are kept in the browser for now.

Three.js 0.160 is vendored in `race/vendor/three` (MIT).

## Accounts (`account/`)

Invite-only accounts on Supabase: sign up with email, password and an invite code; each member gets exactly one code to give out; connect Twitch, YouTube (Google) and Kick. Database rules are in `supabase/migrations/0001_accounts_and_invites.sql`; setup steps in `docs/accounts-setup.md`. The page shows a setup notice until `account/config.js` has the Supabase URL and anon key.
