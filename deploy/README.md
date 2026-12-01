# Investor demo on a cheap VPS

One small server runs the whole demo with Docker Compose:

```
browser ──HTTPS──▶ web (Caddy: SME Portal + Ops Console, /api proxy, certificates)
                     └──▶ api (Node, DEMO_MODE) ──▶ forecast (Python)
```

- **Fictional data only.** The API runs with the mock ETA, registry, loan core and bank, and keeps everything in memory. There is no database and no customer data, so the demo may be hosted outside Egypt. Anything with real customer data, including masked ETA invoices from Premium Food Industries, has to move to Egypt-hosted infrastructure first (FRA Decree 139).
- **Reset at any time.** The "Reset demo" button (or `docker compose restart api`) puts the demo back to its starting state: the cash gap, two invoices to finance, two supplier bills.
- **Not indexed.** Every response carries `X-Robots-Tag: noindex`. Turn on the password (below) before sharing the link.

## 1. Get a server

Any VPS with 2 vCPU and 2–4 GB RAM running Ubuntu 24.04 is enough, for example a Hetzner CX22 (a few euros a month). Add your SSH key when creating it.

Optional: point a domain at it with a DNS `A` record (for example `demo.tadfuq.example` → the server's IP). Without a domain the demo runs on plain `http://<server-ip>`.

## 2. Prepare it (once)

```bash
ssh root@<server-ip>
curl -fsSL https://raw.githubusercontent.com/<owner>/tadfuq-platform/<branch>/deploy/setup-vps.sh -o setup-vps.sh   # or copy it with scp
bash setup-vps.sh            # Docker, firewall (22/80/443 only), automatic security updates
```

The repository is private, so clone it with a read-only [deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys) or a fine-grained token:

```bash
git clone git@github.com:<owner>/tadfuq-platform.git /opt/tadfuq
cd /opt/tadfuq/deploy
cp .env.example .env
```

## 3. Configure `.env`

| Setting | What to put |
| --- | --- |
| `SITE_ADDRESS` | Your domain (`demo.tadfuq.example`) for automatic HTTPS, or `:80` for plain HTTP on the IP |
| `DEMO_AUTH` | `on` to password-protect the whole demo (recommended once the link leaves the team) |
| `DEMO_USER` | User name for the password prompt, default `demo` |
| `DEMO_PASSWORD_HASH` | Output of `docker run --rm caddy:2.10-alpine caddy hash-password --plaintext 'the-password'`, with every `$` written as `$$` |

## 4. Start it

```bash
docker compose up -d --build
docker compose ps            # web, api and forecast should be "Up"
```

Open `https://<your-domain>` (or `http://<server-ip>`). The first HTTPS request can take a few seconds while Caddy gets the certificate.

## Day to day

| Task | Command (in `/opt/tadfuq/deploy`) |
| --- | --- |
| Update to the latest code | `git pull && docker compose up -d --build` |
| Reset the demo data | "Reset demo" button, or `docker compose restart api` |
| See logs | `docker compose logs -f api` |
| Stop | `docker compose down` |

## The demo script (about 5 minutes)

1. **Cash flow** (SME Portal). The forecast, built from the SME's ETA invoices and each buyer's payment habits, shows a cash gap from mid-December. Switch to العربية at any point; the whole app is right-to-left in Arabic.
2. **See offer**. Two invoices are proposed to cover the gap. The offer shows grade, advance, discount, fee and the payout. The kiosk distributor's invoice is declined with the reason.
3. **Accept and sign**. The invoices are checked and frozen on the FRA factoring registry, and the request goes to Tadfuq's credit team. Nothing is paid yet.
4. **Open the Ops Console**. The analyst sees the buyer and seller scores, the checks (KYC, ETA, registry freeze, limits, policy version) and the audit trail. **Approve and pay out** books the contract in the loan core and instructs the partner bank. The SME who accepted cannot approve (maker-checker).
5. **View in SME Portal**. The payout lands today and the forecast now stays above the safety buffer.
6. **Pay suppliers**. Pay one bill now from the SME's own account, and the other later with supplier finance; payments of EGP 100,000 or more need two approvers.
7. **Financing** lists the deals and their status.
