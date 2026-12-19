#!/usr/bin/env bash
# Installs (or updates) Tadfuq on one Ubuntu server with Docker.
#
#   sudo deploy/install.sh --domain tadfuq.example.com --email you@example.com [--mode demo|staging] [--with-fineract] [--no-website]
#
# The public website (site/) is served at <domain> and www.<domain>; --no-website leaves those to another host.
# --website-login user:password puts a sign-in box in front of the website (kept in deploy/.env, so later runs
# keep it); --website-login off removes it.
#
# Before running: point DNS at this server: A records for <domain> (@), app, admin and auth; www as a CNAME to <domain>.
#   demo     everything seeded with a fictional SME; sign in by picking a persona; portals behind a password
#   staging  real Keycloak sign-in (customers: password + second step; staff: password + authenticator app),
#            the demo SME seeded; partner systems (ETA, bank, I-Score, eKYC, Odoo) simulated
#   pilot    real applicants: Keycloak sign-in, account creation, applications with documents, staff credit
#            reviews up to a limit; no demo data. SMS, ETA, eKYC, I-Score and bank are simulated, and what they
#            would send (codes, test-transfer amounts) is shown on screen. Add staff with deploy/add-staff.sh.
# Real customer data must stay in Egypt (FRA Decree 139): use these modes only on a server outside Egypt.
set -euo pipefail

MODE=demo; DOMAIN=""; EMAIL=""; FINERACT=no; WEBSITE=yes; ACCEPT_LOCATION=no; SITE_LOGIN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --email) EMAIL="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --with-fineract) FINERACT=yes; shift ;;
    --with-website) WEBSITE=yes; shift ;;
    --no-website) WEBSITE=no; shift ;;
    --website-login) SITE_LOGIN="$2"; shift 2 ;;     # user:password, or "off" to open the website to everyone
    --accept-data-location) ACCEPT_LOCATION=yes; shift ;;
    -h|--help) sed -n 2,12p "$0"; exit 0 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done
[[ -n "$DOMAIN" && -n "$EMAIL" ]] || { echo "Usage: sudo $0 --domain <domain> --email <email> [--mode demo|staging] [--with-fineract]"; exit 1; }
[[ "$MODE" == demo || "$MODE" == staging || "$MODE" == pilot ]] || { echo "--mode must be demo, staging or pilot"; exit 1; }
[[ $EUID -eq 0 ]] || { echo "Run with sudo"; exit 1; }

if [[ "$MODE" == pilot && "$ACCEPT_LOCATION" != yes ]]; then
  cat <<'WARN'

  Pilot mode stores real applicants' personal data and documents (IDs, commercial registers,
  bank details) on THIS server. FRA Decree 139 expects customer data to stay in Egypt.
  Only continue if this server is in Egypt, or counsel has approved this pilot in writing.

WARN
  read -r -p "  Type yes to continue: " ok
  [[ "$ok" == yes ]] || { echo "Stopped."; exit 1; }
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$HERE")"
GEN="$HERE/generated"
ENVF="$HERE/.env"
say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }

say "Checking the server"
. /etc/os-release
[[ "$ID" == ubuntu || "$ID" == debian ]] || echo "Warning: tested on Ubuntu 22.04/24.04; this is $PRETTY_NAME"
MEM_GB=$(awk '/MemTotal/ {printf "%d", $2/1024/1024}' /proc/meminfo)
NEED=4; [[ "$MODE" != demo ]] && NEED=6; [[ "$FINERACT" == yes ]] && NEED=$((NEED+3))
(( MEM_GB + 1 >= NEED )) || echo "Warning: ${MEM_GB} GB RAM; about ${NEED} GB is recommended for this mode"
if [[ ! -f /swapfile ]] && (( MEM_GB < 8 )); then
  say "Adding a 4 GB swap file (builds need memory)"
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi

if command -v ufw >/dev/null; then
  say "Firewall: SSH, HTTP and HTTPS only"
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443 >/dev/null
  ufw --force enable >/dev/null
fi

say "Checking DNS"
IP=$(curl -fsS4 --max-time 10 https://api.ipify.org || true)
HOSTS="app admin auth"; [[ "$WEBSITE" == yes ]] && HOSTS="@ www $HOSTS"
for h in $HOSTS; do
  [[ "$h" == "@" ]] && h="" || h="$h."
  h="${h%.}"; fq="${h:+$h.}$DOMAIN"
  R=$(getent ahostsv4 "$fq" | awk 'NR==1{print $1}')
  if [[ -z "$R" ]]; then echo "  $fq does not resolve yet: HTTPS for it will start once it does"
  elif [[ -n "$IP" && "$R" != "$IP" ]]; then echo "  $fq points to $R, but this server is $IP"
  else echo "  $fq ok"; fi
done

rnd() { openssl rand -base64 "$1" | tr -d '/+=\n' | cut -c1-"$2"; }
if [[ ! -f "$ENVF" ]]; then
  say "Generating secrets in deploy/.env (keep this file safe; it is not in git)"
  cat > "$ENVF" <<EOV
DB_PASSWORD=$(rnd 32 32)
FIELD_ENCRYPTION_KEY=$(openssl rand -base64 32)
KC_ADMIN_PASSWORD=$(rnd 24 20)
KC_API_ADMIN_SECRET=$(rnd 32 32)
DEMO_USER=tadfuq
DEMO_PASSWORD=$(rnd 18 14)
# Optional: a Cequens token so customers receive real SMS codes (needed for customer sign-up in staging)
CEQUENS_TOKEN=
SMS_SENDER=Tadfuq
# mock, or fineract after infra/fineract/setup.sh (put the product and charge ids here too)
LOAN_CORE=mock
EOV
  chmod 600 "$ENVF"
fi
# Moving from demo/staging to pilot: the database holds the fictional demo company. Real applicants
# should start on an empty one, so offer to wipe it (this deletes all data and uploaded documents).
OLD_MODE=$(grep -m1 '^MODE=' "$ENVF" | cut -d= -f2 || true)
RESET=no
if [[ "$MODE" == pilot && -n "$OLD_MODE" && "$OLD_MODE" != pilot ]]; then
  echo
  echo "  This server ran in $OLD_MODE mode, so its database contains demo data."
  read -r -p "  Type reset to empty the database and documents for the pilot (anything else keeps them): " r
  [[ "$r" == reset ]] && RESET=yes
fi
# Settings that follow the options of this run
sed -i '/^DOMAIN=\|^ACME_EMAIL=\|^MODE=\|^AUTH_MODE=\|^WEB_AUTH_MODE=\|^API_KC_ADMIN_SECRET=\|^ETA_MODE=\|^SEED_DEMO=\|^SHOW_SIMULATED=\|^FINANCING_ENABLED=/d' "$ENVF"
set -a; . "$ENVF"; set +a
if [[ "$MODE" == demo ]]; then AUTH=dev; WEBAUTH=dev; APISECRET=""; else AUTH=keycloak; WEBAUTH=keycloak; APISECRET="$KC_API_ADMIN_SECRET"; fi
if [[ "$MODE" == pilot ]]; then ETAM=simulated; SEED=false; SHOWSIM=true; FIN=false; else ETAM=mock; SEED=true; SHOWSIM=false; FIN=true; fi
cat >> "$ENVF" <<EOV
DOMAIN=$DOMAIN
ACME_EMAIL=$EMAIL
MODE=$MODE
AUTH_MODE=$AUTH
WEB_AUTH_MODE=$WEBAUTH
API_KC_ADMIN_SECRET=$APISECRET
ETA_MODE=$ETAM
SEED_DEMO=$SEED
SHOW_SIMULATED=$SHOWSIM
FINANCING_ENABLED=$FIN
EOV

if [[ -n "$SITE_LOGIN" ]]; then
  sed -i '/^WEBSITE_USER=\|^WEBSITE_PASSWORD=/d' "$ENVF"
  if [[ "$SITE_LOGIN" != off ]]; then
    [[ "$SITE_LOGIN" == *:* ]] || { echo "--website-login needs user:password"; exit 1; }
    printf 'WEBSITE_USER=%s\nWEBSITE_PASSWORD=%s\n' "${SITE_LOGIN%%:*}" "${SITE_LOGIN#*:}" >> "$ENVF"
  fi
fi
WEBSITE_USER=$(grep -m1 '^WEBSITE_USER=' "$ENVF" | cut -d= -f2- || true)
WEBSITE_PASSWORD=$(grep -m1 '^WEBSITE_PASSWORD=' "$ENVF" | cut -d= -f2- || true)

say "Writing the gateway and sign-in settings for $MODE"
mkdir -p "$GEN/realms"
GUARD=""
if [[ "$MODE" == demo ]]; then
  HASH=$(docker run --rm caddy:2-alpine caddy hash-password --plaintext "$DEMO_PASSWORD")
  GUARD="basic_auth {
		$DEMO_USER $HASH
	}"
fi
{
  echo "{
	email $EMAIL
}

(common) {
	encode zstd gzip
	header {
		Strict-Transport-Security \"max-age=31536000\"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		Referrer-Policy strict-origin-when-cross-origin
		-Server
	}
}
"
  for pair in "app portal" "admin backoffice"; do
    set -- $pair
    echo "$1.$DOMAIN {
	import common
	$GUARD
	handle_path /api/* {
		reverse_proxy api:3000
	}
	handle {
		root * /srv/$2
		try_files {path} /index.html
		file_server
	}
}
"
  done
  if [[ "$WEBSITE" == yes ]]; then
    SITE_GUARD=""
    if [[ -n "$WEBSITE_USER" && -n "$WEBSITE_PASSWORD" ]]; then
      SITE_HASH=$(docker run --rm caddy:2-alpine caddy hash-password --plaintext "$WEBSITE_PASSWORD")
      SITE_GUARD="basic_auth {
		$WEBSITE_USER $SITE_HASH
	}"
    fi
    echo "$DOMAIN, www.$DOMAIN {
	import common
	$SITE_GUARD
	root * /srv/site
	try_files {path} /index.html
	file_server
}
"
  fi
  if [[ "$MODE" != demo ]]; then
    echo "auth.$DOMAIN {
	import common
	reverse_proxy keycloak:8080
}"
  fi
} > "$GEN/Caddyfile"

for f in "$REPO"/infra/keycloak/realms/*.json; do
  sed -e "s#https://app.tadfuq.example#https://app.$DOMAIN#g" -e "s#https://admin.tadfuq.example#https://admin.$DOMAIN#g" "$f" > "$GEN/realms/$(basename "$f")"
done

PROFILES=()
[[ "$MODE" != demo ]] && PROFILES+=(--profile keycloak)
[[ "$FINERACT" == yes ]] && PROFILES+=(--profile fineract)
DC=(docker compose -f "$HERE/docker-compose.prod.yml" --env-file "$ENVF" "${PROFILES[@]}")
printf '%q ' "${DC[@]}" > "$GEN/compose-cmd"

if [[ "$RESET" == yes ]]; then
  say "Emptying the database, Redis and documents"
  docker compose -f "$HERE/docker-compose.prod.yml" --env-file "$ENVF" --profile keycloak --profile fineract down -v --remove-orphans
fi

say "Building and starting (the first build takes 5 to 15 minutes)"
"${DC[@]}" up -d --build --remove-orphans
# The gateway reads its Caddyfile only at start: load the one just written (sign-in boxes, sites).
"${DC[@]}" exec -T gateway caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile \
  || "${DC[@]}" restart gateway

say "Waiting for the API"
for i in $(seq 1 60); do
  if "${DC[@]}" exec -T api wget -qO- http://localhost:3000/health >/dev/null 2>&1; then echo "  API is up"; break; fi
  sleep 5; [[ $i == 60 ]] && { echo "  The API did not answer; see: ${DC[*]} logs api"; }
done

say "Nightly backups at 02:00 to /var/backups/tadfuq (14 days kept)"
install -m 0755 "$HERE/backup.sh" /usr/local/bin/tadfuq-backup
echo "0 2 * * * root /usr/local/bin/tadfuq-backup $HERE >> /var/log/tadfuq-backup.log 2>&1" > /etc/cron.d/tadfuq-backup

say "Done"
if [[ "$WEBSITE" == yes ]]; then
  if [[ -n "$WEBSITE_USER" ]]; then echo "  Website:                     https://$DOMAIN   (sign-in: $WEBSITE_USER / see WEBSITE_PASSWORD in deploy/.env)"
  else echo "  Public website:              https://$DOMAIN"; fi
fi
echo "  Customer portal:             https://app.$DOMAIN"
echo "  Employee portal:             https://admin.$DOMAIN"
if [[ "$MODE" == demo ]]; then
  echo "  Site password:               $DEMO_USER / $DEMO_PASSWORD   (then pick a demo persona)"
else
  echo "  Keycloak admin console:      https://auth.$DOMAIN/admin   (admin / $KC_ADMIN_PASSWORD)"
  echo "  Add employees:               sudo deploy/add-staff.sh <username> <email> <role>   (roles: admin head_of_credit credit finance operations compliance readonly)"
  echo "  They set a new password and an authenticator app at first sign-in."
  if [[ "$MODE" == pilot ]]; then
    echo "  Pilot: SMS, ETA, eKYC, I-Score and bank transfers are simulated; codes and amounts show on screen."
  elif [[ -z "${CEQUENS_TOKEN:-}" ]]; then
    echo "  No CEQUENS_TOKEN in deploy/.env: customers cannot receive sign-up codes until you add one and re-run."
  fi
fi
echo "  Secrets are in $ENVF. Re-run this script with the same options to update after a git pull."
