#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 VPS for the investor demo:
# Docker, a firewall that only opens SSH and web ports, and automatic security updates.
# Run as root:  bash setup-vps.sh
set -euo pipefail

apt-get update
apt-get install -y ca-certificates curl git ufw unattended-upgrades

# Docker Engine and the compose plugin, from Docker's own apt repository.
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

dpkg-reconfigure -f noninteractive unattended-upgrades
echo "Done. Next: clone the repo and follow deploy/README.md."
