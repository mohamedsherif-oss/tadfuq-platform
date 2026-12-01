# Tadfuq platform: starter codebase

This is the starting code for the parts of Tadfuq that are built in-house:

- invoice & data hub
- credit & risk engine
- factoring flow
- supplier payments
- AI cash-flow forecasting

The licensed parts (loan-management core, eKYC, iScore, banks and payment providers) are reached through adapters. Each adapter has a mock version, so the whole platform runs and can be tested before any contract is signed.

```
services/
  api/        TypeScript (Node 22, Fastify): sign-up, e-KYC, SMEs, invoices, credit, factoring, supplier payments, cash-flow
  forecast/   Python (FastAPI, NumPy): cash-flow forecasting model
  web/        SME Portal (React + Vite, English and Arabic): landing → registration → OTP → company → e-KYC → ETA + bank → dashboard
db/
  migrations/ PostgreSQL schema
deploy/       Investor-demo deployment for a shared VPS (Docker Compose + host nginx)
```

## Run it

**Option 1: run each service directly.** This is fastest for development.

```bash
# forecasting service
cd services/forecast
pip install -r requirements-dev.txt
uvicorn app.main:app --port 8000

# API, in another terminal
cd services/api
npm install
npm run dev           # loads a fictional demo SME, "Nile Snacks Co.", with a year of ETA invoices
```

```bash
# SME Portal, in a third terminal (proxies /api to :3000)
cd services/web
npm install
npm run dev           # http://localhost:5173
```

**Option 2: Docker.**

```bash
docker compose up --build    # portal on :8080, API on :3000, forecast on :8000, PostgreSQL on :5432
```

**Running the tests.**

```bash
cd services/api && npm test          # 18 tests: helpers, credit engine, full API flows
cd services/forecast && pytest       # 5 tests: delay learning, gap detection, API
```

## Investor demo on a server

`deploy/` runs the portal, API and forecast next to other apps (for example ERPNext) on one VPS.
Only the portal container is published, on 127.0.0.1:8180; the host's nginx forwards port 8080 to it.

```bash
git clone https://github.com/mohamedsherif-oss/tadfuq-platform /opt/tadfuq
cp /opt/tadfuq/deploy/nginx-tadfuq-demo.conf /etc/nginx/conf.d/tadfuq-demo.conf
nginx -t && systemctl reload nginx && ufw allow 8080/tcp
/opt/tadfuq/deploy/deploy.sh          # also the update command: pulls and rebuilds
```

Demo mode switches on when `NODE_ENV` is not `production` and `ETA_MODE=mock`:
- every SMS, email and signing code is `123456`; the "Demo" button (bottom corner) shows the inbox and the controls that stand in for staff (approve an application, send the test transfer, pay out, record a repayment, issue a credit note);
- e-KYC, ETA, bank feed, FRA registry, e-signature, SMS/email, loan core and payments are mocks;
- any company that signs up gets a year of fictional ETA invoices under its own tax number; tax numbers 900000001/2/3 show the "not eligible" reasons (low turnover, short history, no invoices);
- everything is in memory, so restarting the API resets the demo.

Demo companies (password `Nile river at dawn 2026`, or "Sign in with SMS" with code 123456):

| Company | Mobile | Shows |
| --- | --- | --- |
| Atlas | 010 1234 5678 | First sign-in (no password yet), a dilution after a credit note |
| Pyramid Foods | listed in the Demo panel | 13 days overdue, late interest, a partial payment |
| Horizon | listed in the Demo panel | Default: financing paused, other advances accelerated |
| Lotus | listed in the Demo panel | Application in review |
| Nile Snacks | 010 9998 8877 | Factoring model (invoice discounting) instead of advances |

## Customer portal (merged platform, Stage 1)

The portal follows the Limitless Finance System Manual v2.0 (front office), merged with Tadfuq's cash-flow forecast and supplier payments. Each company is set up on one of two models, chosen at the credit decision:
- **Advance** against invoices: advance rate 50–95%, fee 2.5% per 30 days charged by the day (minimum one day), terms 30/45/60/90 days.
- **Factoring**: invoices graded by the credit engine (65% buyer, 35% seller), discount and fee taken upfront, the buyer pays at the due date.

Both share late interest (3% a month, daily), payment allocation (dilution, late interest, fee, principal), reminders, default at 90 days past due, the FRA registry freeze before payout and maker-checker on payout.

Journey: public website (home, how it works, pricing calculator, FAQ, security, advisory, contact, complaints) → first sign-in by SMS → password and second step (FRA Decision 140: SMS + location, SMS + selfie or email + location) → six-step application (ETA link and proposed limit, payout account with a test transfer, documents, owners, e-KYC, submit) → credit decision → finance invoices in four steps with an EN/AR agreement, a SHA-256 fingerprint and hold-to-sign → advances, repayments, cash flow, suppliers, advisory, account, activity. All endpoints are under `/portal`, `/public` and `/demo` (see `services/api/src/routes`).

The back office (staff roles, credit approval, payout batches, collections, FRA reports, accounting) is Stage 2 and 3.

## Demo walkthrough

On startup the API logs the demo SME's id. Then:

1. `GET /smes/{smeId}/invoices?direction=receivable` lists the invoices pulled from the (mock) ETA.
2. `POST /smes/{smeId}/cashflow/forecast` with `{"openingBalance":150000,"minBuffer":50000,"recurringOutflows":[{"name":"Salaries","amount":180000,"day_of_month":25}]}` returns:
   - daily P10/P50/P90 cash balances
   - the cash gaps it finds
   - which invoices to factor to cover each gap
3. `POST /smes/{smeId}/factoring/offers` with `{"invoiceIds":[...]}` returns an offer per eligible invoice, and plain-language reasons for any invoice it declines.
4. `POST /factoring/{requestId}/accept` then runs four steps:
   - freezes the invoices on the FRA registry
   - books the deal in the loan core
   - pays the SME from the bank line
   - records everything in the audit log
5. Supplier payments:
   - `POST /smes/{smeId}/suppliers` verifies the supplier's bank account and screens the supplier.
   - `POST /smes/{smeId}/supplier-payments` sets up the payment, either from the SME's own funds or financed by Tadfuq (`supplier_finance`).
   - `POST /supplier-payments/{id}/approve` approves it. Payments of EGP 100k or more need two different approvers.

Send an `x-actor` header on every call; it becomes the actor in the audit log, which you can read at `GET /audit`.

## API reference

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/smes` | Onboard an SME (tax number, payout IBAN, ETA credentials) |
| POST | `/smes/:id/kyc` | Record the eKYC result (`verified` / `rejected`) |
| POST | `/smes/:id/invoices/sync` | Pull e-invoices from the ETA for a date range |
| GET | `/smes/:id/invoices` | List invoices (`?direction=receivable|payable`) |
| POST | `/invoices/:id/paid` | Record a payment; settles any factoring deal on that invoice |
| POST | `/smes/:id/factoring/quote` | Assess invoices without making an offer |
| POST | `/smes/:id/factoring/offers` | Make a factoring offer |
| POST | `/factoring/:id/accept` | Accept: registry freeze → loan core → payout |
| GET | `/factoring/:id` | Factoring request status |
| POST | `/smes/:id/suppliers` | Add a supplier (IBAN check plus sanctions screening) |
| POST | `/smes/:id/supplier-payments` | Create a supplier payment (`own_funds` or `supplier_finance`) |
| POST | `/supplier-payments/:id/approve` | Approve; submits to the bank or PSP once enough approvals are in |
| POST | `/smes/:id/cashflow/forecast` | Cash-flow forecast, gaps and financing candidates |
| GET | `/audit` | Audit log |

## Design decisions

- **Money is whole piastres.** Amounts are stored and calculated as integers (EGP × 100), never as decimals, so there are no rounding errors.
- **The buyer carries most of the risk.** The credit score is 65% buyer and 35% seller. Buyer behaviour is learned from every SME on the platform, so the data gets more valuable as the platform grows.
- **Rules first, models later.**
  - The credit engine (`modules/credit/scoring.ts`) is a set of transparent rules and scorecards.
  - Every decision stores the reasons and an input snapshot, which covers explainability and audit.
  - All policy numbers live in `src/config/index.ts` for the credit committee to set: advance rates, margins, buyer limits, minimum ticket and tenor.
- **The forecast is a probability, not one number.**
  - The model (`forecast/app/model.py`) learns each buyer's typical lateness.
  - It treats unpaid overdue invoices as evidence of lateness.
  - It simulates 1,000 cash paths and reports P10/P50/P90 balances.
  - It is built so a trained ML model can replace the lateness estimate later without changing the API.
- **No client money is held.**
  - Factoring payouts and supplier-finance payments come from Tadfuq's bank line, under the factoring license.
  - Own-funds supplier payments are executed by a partner bank or licensed PSP, debiting the SME's own account. This keeps Tadfuq outside the Central Bank's payment-licensing scope.
- **FRA registry check before every payout.** The check runs at offer time and again at acceptance. The invoice is frozen before money moves, and released when the buyer pays.
- **Data stays in Egypt.** Every service is stateless or stores data in the PostgreSQL schema, which is deployed only on Egypt-hosted infrastructure (FRA Decree 139).

## What is mocked, and what replaces it

| Adapter | Mock now | Replace with |
| --- | --- | --- |
| `adapters/eta.ts` | `MockEtaClient` with demo data | `HttpEtaClient` (already written: OAuth plus document search). Set `ETA_MODE=live` after ETA onboarding. Check field names against the current ETA SDK |
| `adapters/fra-registry.ts` | In-memory registry | FRA / e-finance digital factoring registry, once Tadfuq is onboarded |
| `adapters/loan-core.ts` | `MockLoanCore` | The chosen loan-management vendor's API |
| `adapters/payments.ts` | `MockPaymentProvider`, `MockScreeningProvider` | Partner bank host-to-host or API connection, licensed PSP, and the eKYC provider's screening |
| `repositories/store.ts` | In-memory store | PostgreSQL implementation of the same `Store` interface, using `db/migrations/001_init.sql` |
| Authentication | `x-actor` header | Keycloak (OIDC) with roles: SME user, SME approver, credit officer, admin |

## Next steps for the engineering team

1. PostgreSQL repositories behind the `Store` interface, plus migrations tooling.
2. Keycloak login and role-based access, and encryption of stored ETA credentials (KMS or Vault, hosted in Egypt).
3. ETA pre-production testing with a real SME's credentials. Pull payment terms from the raw document where present.
4. Bank reconciliation: match incoming buyer payments to invoices and settle factoring deals automatically.
5. The SME portal (web, Arabic and English), using this API.
6. Observability, rate limiting and security hardening ahead of the FRA technology review and penetration test.

## Open questions

These come from the technology plan.

- Can a licensed factor read SMEs' invoices through the ETA API with their consent, or only through their ERP?
- What does the FRA registry's technical interface look like?
- Which loan-management core and eKYC provider will Tadfuq use?
