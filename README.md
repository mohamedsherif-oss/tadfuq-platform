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
  api/        TypeScript (Node 22, Fastify): SMEs, invoices, credit, factoring, supplier payments, cash-flow
  forecast/   Python (FastAPI, NumPy): cash-flow forecasting model
web/          React (Vite): SME Portal and Ops Console, Arabic (right-to-left) and English
deploy/       Investor demo on one VPS: Docker Compose + Caddy (HTTPS, optional password)
db/
  migrations/ PostgreSQL schema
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

Then the web app, in a third terminal:

```bash
cd web
npm install
npm run dev           # http://localhost:5173 (SME Portal; the Ops Console is at #/ops)
```

**Option 2: Docker.**

```bash
docker compose up --build    # API on :3000, forecast on :8000, PostgreSQL on :5432
```

**Running the tests.**

```bash
cd services/api && npm test          # 25 tests: helpers, credit engine, full API flows
cd services/forecast && pytest       # 7 tests: delay learning, overdue handling, gap detection, API
```

**Investor demo on a server.** See [deploy/README.md](deploy/README.md): one small VPS, `docker compose up -d --build`, HTTPS and an optional password. It includes a five-minute demo script.

## Demo walkthrough

On startup the API logs the demo SME's id. Then:

1. `GET /smes/{smeId}/invoices?direction=receivable` lists the invoices pulled from the (mock) ETA.
2. `POST /smes/{smeId}/cashflow/forecast` with `{"openingBalance":150000,"minBuffer":50000,"recurringOutflows":[{"name":"Salaries","amount":180000,"day_of_month":25}]}` returns:
   - daily P10/P50/P90 cash balances
   - the cash gaps it finds
   - which invoices to factor to cover each gap
3. `POST /smes/{smeId}/factoring/offers` with `{"invoiceIds":[...]}` returns an offer per eligible invoice, and plain-language reasons for any invoice it declines.
4. `POST /factoring/{requestId}/accept` (the SME, as maker) checks and freezes the invoices on the FRA registry. The request then waits for an analyst.
5. `POST /factoring/{requestId}/approve` (a Tadfuq analyst, as checker, never the person who accepted):
   - books the deal in the loan core
   - pays the SME from the bank line
   - records everything in the audit log

   `POST /factoring/{requestId}/reject` with a `note` declines it and releases the registry freezes.
6. Supplier payments:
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
| POST | `/factoring/:id/accept` | SME accepts: FRA registry check and freeze; waits for approval |
| POST | `/factoring/:id/approve` | Analyst approves (maker-checker): loan core → payout |
| POST | `/factoring/:id/reject` | Analyst declines with a `note`: registry freezes released |
| GET | `/factoring/:id` | Factoring request status |
| GET | `/smes/:id/factoring` | The SME's financing requests, with invoices and assessments |
| GET | `/ops/factoring` | Ops queue (`?status=accepted` for requests awaiting approval) |
| GET | `/ops/factoring/:id` | One request with SME, invoices, score breakdown and audit trail |
| POST | `/smes/:id/suppliers` | Add a supplier (IBAN check plus sanctions screening) |
| GET | `/smes/:id/suppliers` | The SME's suppliers |
| POST | `/smes/:id/supplier-payments/quote` | Price supplier finance for a bill, without committing |
| GET | `/smes/:id/supplier-payments` | The SME's supplier payments |
| POST | `/smes/:id/supplier-payments` | Create a supplier payment (`own_funds` or `supplier_finance`) |
| POST | `/supplier-payments/:id/approve` | Approve; submits to the bank or PSP once enough approvals are in |
| POST | `/smes/:id/cashflow/forecast` | Cash-flow forecast, gaps and financing candidates |
| GET | `/audit` | Audit log |
| GET | `/smes` | List SMEs |
| GET | `/meta` | Policy version, today's date, demo mode |
| POST | `/demo/reset` | Demo mode only (`DEMO_MODE=true` or development): reload the fictional SME |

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
5. The SME portal: the investor-demo version is in `web/`; next it needs real sign-in, onboarding and e-KYC.
6. Observability, rate limiting and security hardening ahead of the FRA technology review and penetration test.

## Open questions

These come from the technology plan.

- Can a licensed factor read SMEs' invoices through the ETA API with their consent, or only through their ERP?
- What does the FRA registry's technical interface look like?
- Which loan-management core and eKYC provider will Tadfuq use?
