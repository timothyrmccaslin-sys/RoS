# Race On Stream

Landing page for Race On Stream, where viewers in a Twitch, YouTube or X chat type `!join`, get a car, and race each other on real circuits.

Static site with no build step: `index.html`, `styles.css`, `app.js`. Open `index.html` in a browser or serve it with GitHub Pages.

## Visual directions

Four directions are on the page so we can pick one before building the game:

- **Night race** (default): floodlit asphalt, kerb red and white, timing colours (purple for fastest, green for personal best).
- **Pit board**: stencil type, yellow on carbon, hazard-stripe kerbs.
- **Pitwall**: night terrain contours, glowing cyan-to-gold track ribbon, numbered corners, team-colour timing cards (inspired by the F1Dash replay view).
- **Neon**: lit circuit wall art. White neon tube over a faint street map, wide-tracked circuit names, poster-style track cards.

Switch with the toggle in the header, or link straight to one with `?look=night`, `?look=pitboard` `?look=pitwall` or `?look=neon`.

The hero is designed to fit a 1280x720 frame for the 24/7 stream.
