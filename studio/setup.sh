#!/usr/bin/env bash
# Race On Stream studio: one-time setup on a fresh Ubuntu 24.04 server (Arm or x86),
# such as a Hetzner Cloud CAX21 or an Oracle Cloud VM.
#   curl -fsSL https://raw.githubusercontent.com/timothyrmccaslin-sys/RoS/main/studio/setup.sh | bash
# Run it as root or as a sudo user. Re-running it updates the studio to the latest code.
set -euo pipefail

# Hosts like Hetzner log you in as root: make a normal "studio" user and continue as it.
if [ "$(id -u)" = 0 ]; then
  id studio >/dev/null 2>&1 || { adduser --disabled-password --gecos "" studio; usermod -aG sudo studio; }
  echo "studio ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-studio
  curl -fsSL https://raw.githubusercontent.com/timothyrmccaslin-sys/RoS/main/studio/setup.sh -o /tmp/ros-setup.sh
  exec sudo -iu studio bash /tmp/ros-setup.sh
fi
REPO=https://github.com/timothyrmccaslin-sys/RoS.git
SRC="$HOME/RoS"
ENVF=/etc/ros-studio.env

echo "== Packages"
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xvfb ffmpeg pulseaudio pulseaudio-utils git curl build-essential pkg-config \
  fonts-noto-core fonts-noto-color-emoji debian-keyring debian-archive-keyring apt-transport-https netfilter-persistent
command -v chromium >/dev/null || sudo snap install chromium
if ! command -v caddy >/dev/null; then
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | sudo gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update -qq && sudo apt-get install -y -qq caddy
fi

echo "== Code"
if [ -d "$SRC/.git" ]; then git -C "$SRC" pull -q; else git clone -q --depth 1 "$REPO" "$SRC"; fi

echo "== Build the studio server (a few minutes the first time)"
if ! command -v cargo >/dev/null; then
  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
fi
. "$HOME/.cargo/env"
(cd "$SRC/studio/director" && cargo build --release -q)
sudo install -m 755 "$SRC/studio/director/target/release/ros-studio" /usr/local/bin/ros-studio

echo "== Settings"
if [ ! -f "$ENVF" ]; then
  read -rp "Supabase service_role key (Project Settings > API): " SVC </dev/tty
  read -rp "Your Race On Stream user id (Supabase > Authentication > Users): " UID_ </dev/tty
  sudo tee "$ENVF" >/dev/null <<CONF
SUPABASE_URL=https://twrqanjwexfvzinkqrxn.supabase.co
SUPABASE_SERVICE_KEY=$SVC
# comma-separated user ids allowed to press Go live; empty lets every member use it
ALLOWED_USERS=$UID_
RACE_URL=https://timothyrmccaslin-sys.github.io/RoS/race/
CHROME_BIN=/snap/bin/chromium
CHROME_PROFILE=$HOME/snap/chromium/common/ros-studio
VIDEO_KBPS=4500
FPS=30
CONF
  sudo chmod 600 "$ENVF"
fi

sudo tee /etc/systemd/system/ros-studio.service >/dev/null <<UNIT
[Unit]
Description=Race On Stream studio
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
EnvironmentFile=$ENVF
# PulseAudio (the browser's sound for the stream) needs the user's runtime dir
Environment=XDG_RUNTIME_DIR=/run/user/$(id -u)
ExecStart=/usr/local/bin/ros-studio
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
sudo loginctl enable-linger "$USER"
sudo systemctl daemon-reload
sudo systemctl enable --now ros-studio
sudo systemctl restart ros-studio

echo "== HTTPS"
# Oracle's Ubuntu images block everything but SSH in iptables; open 80 and 443.
for p in 80 443; do
  sudo iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 5 -p tcp --dport $p -m state --state NEW -j ACCEPT
done
sudo netfilter-persistent save >/dev/null 2>&1 || true
IP=$(curl -fsS https://api.ipify.org)
HOST="${IP//./-}.sslip.io"
sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
$HOST {
  reverse_proxy 127.0.0.1:8080
}
CADDY
sudo systemctl reload caddy || sudo systemctl restart caddy

echo
echo "Done. Studio address: https://$HOST"
echo "Put it in account/config.js as studioUrl (or send it to Claude)."
echo "Check it: curl https://$HOST/api/health"
