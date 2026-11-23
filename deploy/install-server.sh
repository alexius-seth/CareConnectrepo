#!/usr/bin/env bash
# =====================================================================================================
#  CareConnect + FreeSWITCH — one-command installer for the hospital server
#  Target: Debian 12 "bookworm" (or Debian 11), x86_64 or arm64, fresh install, run as root.
#
#  Usage:   sudo bash install-server.sh careconnect-<version>.tar.gz
#  Options (environment variables):
#    SIGNALWIRE_TOKEN   FreeSWITCH package token — or put it in /root/signalwire.token (chmod 600, deleted after use),
#                       otherwise prompted (get one free at signalwire.com)
#    CC_HOSTNAME        name/IP phones and browsers use to reach this server (default: primary IP)
#    CC_TLS_CERT/KEY    hospital-CA certificate + key (default: generate a self-signed one)
#    CC_ADMIN_PASSWORD  initial admin password (default: random, printed at the end)
#
#  What it does: installs FreeSWITCH from SignalWire's official packages, Node.js LTS (checksum-verified),
#  CareConnect in production mode, TLS, systemd services, and wires FreeSWITCH to CareConnect
#  (mod_xml_curl for directory/dialplan/config, Event Socket on localhost). Safe to re-run.
# =====================================================================================================
set -euo pipefail

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[x] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run as root: sudo bash $0 <release.tar.gz>"
RELEASE="${1:-}"
[ -n "$RELEASE" ] && [ -f "$RELEASE" ] || die "Pass the CareConnect release archive, e.g.  sudo bash $0 careconnect-2026.11.11.tar.gz"

. /etc/os-release
case "${ID}:${VERSION_CODENAME:-}" in
  debian:bookworm|debian:bullseye) ;;
  *) die "Official FreeSWITCH packages are published for Debian 11/12 only (this is ${PRETTY_NAME}). Install Debian 12 on the server, or ask for the Docker / source-build variant." ;;
esac
ARCH="$(dpkg --print-architecture)"
case "$ARCH" in amd64) NODE_ARCH=x64 ;; arm64) NODE_ARCH=arm64 ;; *) die "Unsupported CPU architecture: $ARCH" ;; esac

APP=/opt/careconnect
ETC=/etc/careconnect
DATA="$APP/data"
HOSTIP="$(hostname -I | awk '{print $1}')"
CC_HOSTNAME="${CC_HOSTNAME:-$HOSTIP}"
SIP_DOMAIN="careconnect.local"

# --------------------------------------------------------------------------------------------- base
say "Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq curl ca-certificates gnupg2 wget lsb-release openssl xz-utils sqlite3 >/dev/null

# --------------------------------------------------------------------------------------- FreeSWITCH
if ! dpkg -s freeswitch >/dev/null 2>&1; then
  say "Installing FreeSWITCH from SignalWire's official repository"
  TOKEN_FILE="${SIGNALWIRE_TOKEN_FILE:-/root/signalwire.token}"
  if [ -z "${SIGNALWIRE_TOKEN:-}" ] && [ -f "$TOKEN_FILE" ]; then
    [ "$(stat -c %a "$TOKEN_FILE")" = "600" ] || die "$TOKEN_FILE must be chmod 600 (root only)."
    SIGNALWIRE_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
  fi
  if [ -z "${SIGNALWIRE_TOKEN:-}" ]; then
    [ -t 0 ] || die "No SignalWire token. Create $TOKEN_FILE (chmod 600) or run the installer in an interactive terminal."
    read -r -s -p "SignalWire Personal Access Token: " SIGNALWIRE_TOKEN; echo
  fi
  [ -n "$SIGNALWIRE_TOKEN" ] || die "A SignalWire token is required for the official packages."
  wget -q --http-user=signalwire --http-password="$SIGNALWIRE_TOKEN" \
    -O /usr/share/keyrings/signalwire-freeswitch-repo.gpg \
    https://freeswitch.signalwire.com/repo/deb/debian-release/signalwire-freeswitch-repo.gpg \
    || die "Could not download the FreeSWITCH repository key — check the token."
  # apt needs the token to read the repository; keep it root-only.
  install -m 600 /dev/null /etc/apt/auth.conf.d/freeswitch.conf
  echo "machine freeswitch.signalwire.com login signalwire password $SIGNALWIRE_TOKEN" > /etc/apt/auth.conf.d/freeswitch.conf
  echo "deb [signed-by=/usr/share/keyrings/signalwire-freeswitch-repo.gpg] https://freeswitch.signalwire.com/repo/deb/debian-release/ ${VERSION_CODENAME} main" \
    > /etc/apt/sources.list.d/freeswitch.list
  apt-get update -q
  apt-get install -yq freeswitch-meta-all
  unset SIGNALWIRE_TOKEN
  [ -f "$TOKEN_FILE" ] && shred -u "$TOKEN_FILE" 2>/dev/null || rm -f "$TOKEN_FILE"
else
  say "FreeSWITCH already installed — keeping it"
fi
FS_CONF=/etc/freeswitch
[ -d "$FS_CONF" ] || die "FreeSWITCH config directory $FS_CONF not found."

# ------------------------------------------------------------------------------------------ Node.js
if ! command -v node >/dev/null || ! node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)'; then
  say "Installing Node.js LTS (official build, checksum-verified)"
  NODE_VER="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v[0-9.]*"[^}]*"lts":"[A-Za-z]*"' | head -1 | grep -o 'v[0-9.]*' | head -1)"
  [ -n "$NODE_VER" ] || die "Could not determine the current Node.js LTS version."
  TMPD="$(mktemp -d)"
  ( cd "$TMPD"
    curl -fsSLO "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-${NODE_ARCH}.tar.xz"
    curl -fsSLO "https://nodejs.org/dist/${NODE_VER}/SHASUMS256.txt"
    grep " node-${NODE_VER}-linux-${NODE_ARCH}.tar.xz\$" SHASUMS256.txt | sha256sum -c - )
  rm -rf /opt/node && mkdir -p /opt/node
  tar -xJf "$TMPD/node-${NODE_VER}-linux-${NODE_ARCH}.tar.xz" -C /opt/node --strip-components=1
  ln -sf /opt/node/bin/node /usr/local/bin/node
  rm -rf "$TMPD"
fi
node -e 'require("node:sqlite")' 2>/dev/null || die "This Node.js build lacks node:sqlite (need 22.13+)."
NODE_BIN="$(command -v node)"

# --------------------------------------------------------------------------------------- CareConnect
say "Installing CareConnect to $APP"
id careconnect >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin careconnect
mkdir -p "$APP" "$ETC/tls"
tar -xzf "$RELEASE" -C "$APP" --strip-components=1 --exclude='data'
mkdir -p "$DATA"/{voicemail,recordings,fax,prompts,moh,backups}
chown -R root:root "$APP"; chown -R careconnect:careconnect "$DATA"
# FreeSWITCH writes voicemail/recordings/fax straight into CareConnect's data folder
usermod -aG careconnect freeswitch
chmod -R 2775 "$DATA"/{voicemail,recordings,fax,prompts,moh}
chmod 2770 "$DATA"

# ------------------------------------------------------------------------------------------------ TLS
if [ -n "${CC_TLS_CERT:-}" ] && [ -n "${CC_TLS_KEY:-}" ]; then
  install -m 644 "$CC_TLS_CERT" "$ETC/tls/careconnect.crt"; install -m 640 "$CC_TLS_KEY" "$ETC/tls/careconnect.key"
elif [ ! -f "$ETC/tls/careconnect.crt" ]; then
  say "Generating a self-signed certificate for $CC_HOSTNAME (replace with the hospital CA certificate later)"
  SAN="DNS:$(hostname -f 2>/dev/null || hostname),DNS:localhost,IP:127.0.0.1"
  [[ "$CC_HOSTNAME" =~ ^[0-9.]+$ ]] && SAN="$SAN,IP:$CC_HOSTNAME" || SAN="$SAN,DNS:$CC_HOSTNAME"
  [ "$HOSTIP" != "$CC_HOSTNAME" ] && SAN="$SAN,IP:$HOSTIP"
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=$CC_HOSTNAME/O=Ramos General Hospital" \
    -addext "subjectAltName=$SAN" -keyout "$ETC/tls/careconnect.key" -out "$ETC/tls/careconnect.crt" 2>/dev/null
fi
chgrp careconnect "$ETC/tls/careconnect.key"; chmod 640 "$ETC/tls/careconnect.key"
mkdir -p "$FS_CONF/tls"
cat "$ETC/tls/careconnect.crt" "$ETC/tls/careconnect.key" > "$FS_CONF/tls/wss.pem"
chown freeswitch:freeswitch "$FS_CONF/tls/wss.pem"; chmod 600 "$FS_CONF/tls/wss.pem"

# -------------------------------------------------------------------------------------------- secrets
ENVF="$ETC/careconnect.env"
if [ -f "$ENVF" ]; then
  # re-run: keep existing secrets
  ESL_PW="$(grep '^CC_FS_ESL_PASSWORD=' "$ENVF" | cut -d= -f2-)"; XML_SECRET="$(grep '^CC_FS_XML_SECRET=' "$ENVF" | cut -d= -f2-)"
fi
ESL_PW="${ESL_PW:-$(openssl rand -hex 16)}"
XML_SECRET="${XML_SECRET:-$(openssl rand -hex 20)}"
umask 077
cat > "$ENVF" <<EOF
# CareConnect service environment — generated by install-server.sh
HOST=0.0.0.0
PORT=8443
TLS_CERT=$ETC/tls/careconnect.crt
TLS_KEY=$ETC/tls/careconnect.key
CARECONNECT_DB=$DATA/careconnect.db
CARECONNECT_PRODUCTION=1
${CC_ADMIN_PASSWORD:+CARECONNECT_ADMIN_PASSWORD=$CC_ADMIN_PASSWORD}
CC_MEDIA_MODE=freeswitch
CC_FS_HOST=127.0.0.1
CC_FS_ESL_PORT=8021
CC_FS_ESL_PASSWORD=$ESL_PW
CC_FS_XML_SECRET=$XML_SECRET
CC_FS_DOMAIN=$SIP_DOMAIN
CC_FS_WSS_URL=wss://$CC_HOSTNAME:8082
CC_FS_MEDIA_PATH=$DATA
CC_PUBLIC_HOST=$CC_HOSTNAME
EOF
chgrp careconnect "$ENVF"; chmod 640 "$ENVF"
umask 022

# ------------------------------------------------------------------------------- FreeSWITCH wiring
say "Wiring FreeSWITCH to CareConnect"
cat > "$FS_CONF/autoload_configs/event_socket.conf.xml" <<EOF
<!-- Managed by CareConnect install-server.sh — Event Socket listens on localhost only -->
<configuration name="event_socket.conf" description="Socket Client">
  <settings>
    <param name="nat-map" value="false"/>
    <param name="listen-ip" value="127.0.0.1"/>
    <param name="listen-port" value="8021"/>
    <param name="password" value="$ESL_PW"/>
  </settings>
</configuration>
EOF
cat > "$FS_CONF/autoload_configs/xml_curl.conf.xml" <<EOF
<!-- Managed by CareConnect install-server.sh — CareConnect answers directory, dialplan and configuration -->
<configuration name="xml_curl.conf" description="CareConnect">
  <bindings>
    <binding name="careconnect">
      <param name="gateway-url" value="https://127.0.0.1:8443/fs/xml?secret=$XML_SECRET" bindings="directory|dialplan|configuration"/>
      <param name="method" value="POST"/>
      <param name="timeout" value="5"/>
      <param name="enable-cacert-check" value="false"/>
      <param name="enable-ssl-verifyhost" value="false"/>
    </binding>
  </bindings>
</configuration>
EOF
chmod 640 "$FS_CONF/autoload_configs/"{event_socket,xml_curl}.conf.xml
chown freeswitch:freeswitch "$FS_CONF/autoload_configs/"{event_socket,xml_curl}.conf.xml
MODS="$FS_CONF/autoload_configs/modules.conf.xml"
for m in mod_xml_curl mod_event_socket mod_verto mod_rtc mod_conference mod_valet_parking mod_spandsp mod_flite mod_shout mod_local_stream mod_tone_stream mod_opus mod_sndfile mod_commands mod_dptools mod_sofia mod_loopback; do
  if grep -q "<!-- *<load module=\"$m\"/> *-->" "$MODS"; then sed -i "s#<!-- *<load module=\"$m\"/> *-->#<load module=\"$m\"/>#" "$MODS"
  elif ! grep -q "<load module=\"$m\"/>" "$MODS"; then sed -i "s#</modules>#    <load module=\"$m\"/>\n  </modules>#" "$MODS"; fi
done
# remove the well-known default SIP password and pin the SIP domain
VARS="$FS_CONF/vars.xml"
sed -i "s#data=\"default_password=1234\"#data=\"default_password=$(openssl rand -hex 12)\"#" "$VARS"
sed -i "s#data=\"domain=\$\${local_ip_v4}\"#data=\"domain=$SIP_DOMAIN\"#" "$VARS"
# start FreeSWITCH after CareConnect so the first config fetch succeeds
mkdir -p /etc/systemd/system/freeswitch.service.d
cat > /etc/systemd/system/freeswitch.service.d/careconnect.conf <<'EOF'
[Unit]
After=careconnect.service
Wants=careconnect.service
EOF

# ------------------------------------------------------------------------------------------ systemd
say "Creating the careconnect service"
cat > /etc/systemd/system/careconnect.service <<EOF
[Unit]
Description=CareConnect hospital communications platform
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=careconnect
Group=careconnect
WorkingDirectory=$APP
EnvironmentFile=$ENVF
ExecStart=$NODE_BIN server/index.js
Restart=always
RestartSec=3
UMask=0007
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA
AmbientCapabilities=

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now careconnect.service
for i in $(seq 1 30); do curl -skf https://127.0.0.1:8443/api/auth/policy >/dev/null && break; sleep 1; done
curl -skf https://127.0.0.1:8443/api/auth/policy >/dev/null || { journalctl -u careconnect -n 40 --no-pager; die "CareConnect did not start."; }
systemctl enable freeswitch.service >/dev/null
systemctl restart freeswitch.service
sleep 6

# ------------------------------------------------------------------------------------------ firewall
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  say "Opening firewall ports (ufw)"
  ufw allow 8443/tcp comment 'CareConnect HTTPS'
  ufw allow 5060:5061/tcp comment 'SIP phones'; ufw allow 5060/udp comment 'SIP phones'
  ufw allow 5080/udp comment 'SIP trunk'; ufw allow 5080/tcp comment 'SIP trunk'
  ufw allow 8082/tcp comment 'WebRTC (Verto)'
  ufw allow 16384:32768/udp comment 'RTP media'
else
  warn "No active ufw firewall. Open: 8443/tcp, 5060-5061 tcp+udp, 5080 tcp+udp, 8082/tcp, 16384-32768/udp. Keep 8021 closed (localhost only)."
fi

# ---------------------------------------------------------------------------------------- verification
say "Verifying"
OK=1
systemctl is-active --quiet careconnect && echo "  ✔ careconnect service running" || { echo "  ✘ careconnect not running"; OK=0; }
systemctl is-active --quiet freeswitch && echo "  ✔ freeswitch service running" || { echo "  ✘ freeswitch not running"; OK=0; }
if fs_cli -p "$ESL_PW" -x "sofia status" 2>/dev/null | grep -q "internal"; then echo "  ✔ SIP profile 'internal' loaded from CareConnect"; else echo "  ✘ SIP profiles not loaded (check: fs_cli -x 'sofia status')"; OK=0; fi
if fs_cli -p "$ESL_PW" -x "module_exists mod_xml_curl" 2>/dev/null | grep -q true; then echo "  ✔ mod_xml_curl loaded"; else echo "  ✘ mod_xml_curl not loaded"; OK=0; fi
sleep 2
if journalctl -u careconnect --since "-2 min" --no-pager | grep -q "Connected to FreeSWITCH"; then echo "  ✔ CareConnect connected to FreeSWITCH Event Socket"; else echo "  … CareConnect has not reported the Event Socket connection yet (check System → System health)"; fi
ADMIN_PW="$(journalctl -u careconnect --no-pager | grep -o 'initial password:  [^ ]*' | tail -1 | awk '{print $3}')"

cat <<EOF

=====================================================================================================
 CareConnect is installed.  $( [ $OK -eq 1 ] && echo 'All checks passed.' || echo 'Some checks need attention (see above).' )

   Web console        https://$CC_HOSTNAME:8443
   First sign-in      admin / ${ADMIN_PW:-"(set earlier — see journalctl -u careconnect)"}   ← change it at first login
   SIP server         $CC_HOSTNAME:5060 (UDP/TCP) · 5061 (TLS) · domain $SIP_DOMAIN
   WebRTC (Verto)     wss://$CC_HOSTNAME:8082
   Phone provisioning https://$CC_HOSTNAME:8443/prov/   (credentials: PBX & routing → IP phones)

 Next steps
   1. Sign in, change the admin password, enable 2FA (My settings → Security).
   2. PBX & routing → SIP trunks: add the provider (PLDT / Globe / Converge), then "Push trunks to FreeSWITCH".
   3. Admin → Users: import staff (CSV) — each gets an extension and SIP password.
   4. Point desk phones at the provisioning URL (DHCP option 66).
   5. Replace the self-signed certificate with the hospital CA certificate:
        CC_TLS_CERT=/path/cert.pem CC_TLS_KEY=/path/key.pem bash $0 $RELEASE
 Secrets: $ENVF (root/careconnect only).  Logs: journalctl -u careconnect  ·  fs_cli
=====================================================================================================
EOF
