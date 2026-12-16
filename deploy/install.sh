#!/usr/bin/env bash
# Installs (or updates) Tadfuq on one Ubuntu server with Docker.
#
#   sudo deploy/install.sh --domain tadfuq.example.com --email you@example.com [--mode demo|staging] [--with-fineract] [--no-website]
#
# The public website (site/) is served at <domain> and www.<domain>; --no-website leaves those to another host.
#
# Before running: point DNS at this server: A records for <domain> (@), app, admin and auth; www as a CNAME to <domain>.
#   demo     everything seeded with a fictional SME; sign in by picking a persona; whole site behind a password
#   staging  real Keycloak sign-in (customers: password + second step; staff: password + authenticator app);
#            partner systems (ETA, bank, I-Score, eKYC, Odoo) still simulated
# Real customer data must stay in Egypt (FRA Decree 139): use these modes only on a server outside Egypt.
set -euo pipefail

MODE=demo; DOMAIN=""; EMAIL=""; FINERACT=no; WEBSITE=yes
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --email) EMAIL="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --with-fineract) FINERACT=yes; shift ;;
    --with-website) WEBSITE=yes; shift ;;
    --no-website) WEBSITE=no; shift ;;
    -h|--help) sed -n 2,12p "$0"; exit 0 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done
[[ -n "$DOMAIN" && -n "$EMAIL" ]] || { echo "Usage: sudo $0 --domain <domain> --email <email> [--mode demo|staging] [--with-fineract]"; exit 1; }
[[ "$MODE" == demo || "$MODE" == staging ]] || { echo "--mode must be demo or staging"; exit 1; }
[[ $EUID -eq 0 ]] || { echo "Run with sudo"; exit 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$HERE")"
GEN="$HERE/generated"
ENVF="$HERE/.env"
say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }

say "Checking the server"
. /etc/os-release
[[ "$ID" == ubuntu || "$ID" == debian ]] || echo "Warning: tested on Ubuntu 22.04/24.04; this is $PRETTY_NAME"
MEM_GB=$(awk '/MemTotal/ {printf "%d", $2/1024/1024}' /proc/meminfo)
NEED=4; [[ "$MODE" == staging ]] && NEED=6; [[ "$FINERACT" == yes ]] && NEED=$((NEED+3))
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
# Settings that follow the options of this run
sed -i '/^DOMAIN=\|^ACME_EMAIL=\|^MODE=\|^AUTH_MODE=\|^WEB_AUTH_MODE=\|^API_KC_ADMIN_SECRET=/d' "$ENVF"
set -a; . "$ENVF"; set +a
if [[ "$MODE" == demo ]]; then AUTH=dev; WEBAUTH=dev; APISECRET=""; else AUTH=keycloak; WEBAUTH=keycloak; APISECRET="$KC_API_ADMIN_SECRET"; fi
cat >> "$ENVF" <<EOV
DOMAIN=$DOMAIN
ACME_EMAIL=$EMAIL
MODE=$MODE
AUTH_MODE=$AUTH
WEB_AUTH_MODE=$WEBAUTH
API_KC_ADMIN_SECRET=$APISECRET
EOV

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
    echo "$DOMAIN, www.$DOMAIN {
	import common
	root * /srv/site
	try_files {path} /index.html
	file_server
}
"
  fi
  if [[ "$MODE" == staging ]]; then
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
[[ "$MODE" == staging ]] && PROFILES+=(--profile keycloak)
[[ "$FINERACT" == yes ]] && PROFILES+=(--profile fineract)
DC=(docker compose -f "$HERE/docker-compose.prod.yml" --env-file "$ENVF" "${PROFILES[@]}")
printf '%q ' "${DC[@]}" > "$GEN/compose-cmd"

say "Building and starting (the first build takes 5 to 15 minutes)"
"${DC[@]}" up -d --build --remove-orphans

say "Waiting for the API"
for i in $(seq 1 60); do
  if "${DC[@]}" exec -T api wget -qO- http://localhost:3000/health >/dev/null 2>&1; then echo "  API is up"; break; fi
  sleep 5; [[ $i == 60 ]] && { echo "  The API did not answer; see: ${DC[*]} logs api"; }
done

say "Nightly backups at 02:00 to /var/backups/tadfuq (14 days kept)"
install -m 0755 "$HERE/backup.sh" /usr/local/bin/tadfuq-backup
echo "0 2 * * * root /usr/local/bin/tadfuq-backup $HERE >> /var/log/tadfuq-backup.log 2>&1" > /etc/cron.d/tadfuq-backup

say "Done"
[[ "$WEBSITE" == yes ]] && echo "  Public website:              https://$DOMAIN"
echo "  Customer portal:             https://app.$DOMAIN"
echo "  Employee portal:             https://admin.$DOMAIN"
if [[ "$MODE" == demo ]]; then
  echo "  Site password:               $DEMO_USER / $DEMO_PASSWORD   (then pick a demo persona)"
else
  echo "  Keycloak admin console:      https://auth.$DOMAIN/admin   (admin / $KC_ADMIN_PASSWORD)"
  echo "  Create staff users in realm tadfuq-staff and give them roles; they set up an authenticator app at first sign-in."
  [[ -z "${CEQUENS_TOKEN:-}" ]] && echo "  No CEQUENS_TOKEN in deploy/.env: customers cannot receive sign-up codes until you add one and re-run."
fi
echo "  Secrets are in $ENVF. Re-run this script with the same options to update after a git pull."
