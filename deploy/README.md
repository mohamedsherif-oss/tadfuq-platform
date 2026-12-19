# Installing Tadfuq on a server

One script sets up the whole platform on one Ubuntu server with Docker. It runs the web apps, the API, the background worker, the forecast service, PostgreSQL, Redis and (in staging) Keycloak behind Caddy, which gets HTTPS certificates on its own.

## Before you start

- A server with Ubuntu 22.04 or 24.04: 2 vCPU and 4 GB RAM for demo, 4 vCPU and 8 GB for staging (+3 GB with Fineract).
- A domain. Point DNS **A records** at the server's IP for `<domain>` (`@`), `app`, `admin` and `auth`, and make `www` a CNAME to `<domain>`. The public website (`site/`) is served at `<domain>` and `www`; the customer portal at `app`, the employee portal at `admin`.
- Access to this private repository from the server (a GitHub deploy key, or `gh auth login`).

**Data residency:** these modes run with fictional data and simulated partners. Real customers' data may only be stored in Egypt (FRA Decree 139). Production (step 13) goes to Huawei Cloud Cairo and needs Cequens, Odoo and the partner contracts.

## Install

```bash
ssh root@your-server
apt-get update && apt-get install -y git
git clone git@github.com:mohamedsherif-oss/tadfuq-platform.git /opt/tadfuq
cd /opt/tadfuq && git checkout build/r0-foundation
sudo deploy/install.sh --domain tadfuq.example.com --email you@example.com --mode demo
```

The script prints the addresses and the site password when it finishes.

| Mode | Sign-in | Use it for |
| --- | --- | --- |
| `demo` (default) | Pick a demo persona; the whole site sits behind one password | Investor and partner demos |
| `staging` | Keycloak: customers use a password and a second step, staff use a password and an authenticator app | Testing real sign-in and roles |
| `pilot` | Keycloak, as staging; customers create their own accounts and apply | Real applicants up to a credit limit, with SMS, ETA, eKYC, I-Score and bank simulated |

### Pilot mode

```bash
sudo deploy/install.sh --domain tadfuq.finance --email you@example.com --mode pilot
sudo deploy/add-staff.sh moe moe@example.com admin
sudo deploy/add-staff.sh officer1 officer@example.com credit
sudo deploy/add-staff.sh head1 head@example.com head_of_credit
```

- Applicants open the customer portal, choose **Create an account** (mobile number, code, name, password), sign in, and apply: e-invoicing link, payout account with a test transfer, documents, owners, identity, then send.
- Simulated services show what they would have sent: the SMS appears in a panel on screen, the test-transfer amount on the payout step, and the e-invoicing history is generated for the company's tax number. A banner says the site is a pilot.
- In the employee portal, a credit officer opens the application, starts the credit review and proposes a limit; a different person with `head_of_credit` approves it in Approvals. The company then sees its limit. Financing stays off (no licence yet).
- The pilot stores real people's IDs and documents. The installer asks you to confirm the server's location first (FRA Decree 139: customer data in Egypt). Switching an existing demo server to pilot offers to empty the database.

Add `--no-website` if the public website lives on another host, or `--website-login user:password` to hide the website behind a sign-in box until launch (`--website-login off` opens it again; the choice is kept in `deploy/.env`). Add `--with-fineract` to run the Fineract loan core as well (then run `infra/fineract/setup.sh`, put the ids in `deploy/.env` and set `LOAN_CORE=fineract`).

## Day to day

```bash
cd /opt/tadfuq && git pull && sudo deploy/install.sh --domain … --email … --mode …   # update
eval "$(cat deploy/generated/compose-cmd)" ps            # status
eval "$(cat deploy/generated/compose-cmd)" logs -f api   # logs
```

- Secrets are in `deploy/.env` (mode 600, never committed). The first run creates them, and later runs keep them.
- Backups run nightly at 02:00 to `/var/backups/tadfuq`: the database and the encrypted documents, kept for 14 days. Copy them off the server too.
- Only ports 22, 80 and 443 are open. The databases and services are not reachable from outside.
