#!/usr/bin/env bash
# Adds an employee to the back office (Keycloak realm tadfuq-staff). Staging and pilot modes.
#
#   sudo deploy/add-staff.sh <username> <email> <role> [<role> ...]
#
# Roles: admin head_of_credit credit finance operations compliance readonly advisory
# The employee gets a one-time password (printed once) and must set a new password and an
# authenticator app at first sign-in. Remember maker-checker: credit needs a "credit" officer AND a
# different "head_of_credit" to approve a limit.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "Run with sudo"; exit 1; }
[[ $# -ge 3 ]] || { sed -n 2,10p "$0"; exit 1; }
USERNAME="$1"; EMAIL="$2"; shift 2; ROLES=("$@")
VALID=" admin head_of_credit credit finance operations compliance readonly advisory "
for r in "${ROLES[@]}"; do [[ "$VALID" == *" $r "* ]] || { echo "Unknown role: $r"; exit 1; }; done
[[ "$USERNAME" =~ ^[a-z0-9._-]{3,40}$ ]] || { echo "Username: 3-40 lower-case letters, digits, dot, dash or underscore"; exit 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
set -a; . "$HERE/.env"; set +a
eval "DC=($(cat "$HERE/generated/compose-cmd"))"
KC=("${DC[@]}" exec -T keycloak /opt/keycloak/bin/kcadm.sh)
TEMP=$(openssl rand -base64 18 | tr -d '/+=\n' | cut -c1-16)

"${KC[@]}" config credentials --server http://localhost:8080 --realm master --user admin --password "$KC_ADMIN_PASSWORD" >/dev/null
"${KC[@]}" create users -r tadfuq-staff -s "username=$USERNAME" -s "email=$EMAIL" -s emailVerified=true -s enabled=true \
  -s 'requiredActions=["CONFIGURE_TOTP","UPDATE_PASSWORD"]' >/dev/null
"${KC[@]}" set-password -r tadfuq-staff --username "$USERNAME" --new-password "$TEMP" --temporary >/dev/null
for r in "${ROLES[@]}"; do "${KC[@]}" add-roles -r tadfuq-staff --uusername "$USERNAME" --rolename "$r" >/dev/null; done

echo "Added $USERNAME (${ROLES[*]})."
echo "Sign in at https://admin.$DOMAIN with:  $USERNAME  /  $TEMP"
echo "Give this one-time password to the employee privately; they must change it and add an authenticator app."
