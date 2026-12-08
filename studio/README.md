# Race On Stream studio

The studio is a small cloud server that shows the race page and streams it to your
Twitch channel around the clock, with your Twitch chat racing. Your PC only presses
**Go live** and **Stop stream** on the account page.

```
account page ──Go live──▶ studio server (cloud VM)
                            ros-studio (Rust) checks your sign-in, reads your stream key
                            Xvfb + PulseAudio ▶ Chromium (race/?twitch=<you>&demo=0&autoplay) ▶ FFmpeg ▶ Twitch
```

- The stream key comes from your linked Twitch account. It is stored in Supabase where only the
  server can read it, and is never sent to a browser or written to a log.
- If the browser or encoder stops, the studio restarts the whole chain on its own.
- Output: 1280x720, 30 fps, H.264 at 4,500 kbps, with the page's music (Audius) as AAC 128 kbps. About 1.5 TB a month
  if it runs non-stop, inside the server's 20 TB.

## Setup (once)

### 1. Supabase
1. **SQL Editor:** run `supabase/migrations/0004_studio_stream_keys.sql`.
2. **Edge Functions > Deploy a new function > Via editor:** name it `twitch-key`, paste
   `supabase/functions/twitch-key/index.ts`, deploy. It needs no secrets.

### 2. Allow streaming on your Twitch account
Open the account page. Next to Twitch press **Allow streaming** and accept on Twitch.
The row then says "Studio can stream here."

### 3. A cloud server (Hetzner)
1. Sign up at https://www.hetzner.com/cloud and open **Cloud Console > New project > Add server**.
2. Location: **Nuremberg** or **Falkenstein** (Germany). Twitch picks the nearest ingest on its own.
3. Image: **Ubuntu 24.04**. Type: **Shared vCPU, Arm64 (Ampere), CAX21**: 4 vCPU, 8 GB, 20 TB traffic,
   about $12.49 a month plus about $0.60 for the IPv4 address.
4. Networking: keep **Public IPv4** on. Add your SSH key, or skip it and use the root password Hetzner emails you.
5. Create, then copy the server's **IPv4 address**. Hetzner doesn't block ports by default, so nothing else to open.

### 4. Install the studio
From Windows PowerShell (put the IP in):

```
ssh root@<server ip>
curl -fsSL https://raw.githubusercontent.com/timothyrmccaslin-sys/RoS/main/studio/setup.sh | bash
```

It asks for two things:
- the Supabase **service_role** key (Project Settings > API keys; keep it secret), and
- your user id (Supabase > Authentication > Users > your row > copy UID). Only listed users can go live.

At the end it prints the studio address, like `https://203-0-113-7.sslip.io`.

### 5. Connect the account page
Put that address in `account/config.js` as `studioUrl`, or send it to Claude. The account page
then shows a **Studio** card with **Go live** and **Stop stream**.

## Day to day
- Update to the latest code: run the same `curl ... | bash` line again.
- Logs: `journalctl -u ros-studio -f`. Status: the Studio card, or `curl https://<host>/api/health`.
- Settings live in `/etc/ros-studio.env` (bitrate `VIDEO_KBPS`, `FPS`, `ALLOWED_USERS`);
  `sudo systemctl restart ros-studio` after editing.

## Local test without Twitch
```
DEV_TOKEN=t DEV_STREAM_KEY=x INGEST_URL=/tmp/out.flv CHROME_BIN=google-chrome ros-studio
curl -X POST -H "Authorization: Bearer t" localhost:8080/api/live
```
