#!/usr/bin/env bash
# Pull the latest code and rebuild the demo. Run on the server from anywhere.
set -euo pipefail
cd "$(dirname "$0")/.."
git pull --ff-only
docker compose -p tadfuq -f deploy/docker-compose.demo.yml up -d --build --remove-orphans
docker image prune -f >/dev/null
sleep 5
curl -fsS http://127.0.0.1:8180/api/health && echo && echo "Demo is up on port 8080."
