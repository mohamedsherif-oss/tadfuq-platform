# Tadfuq platform: notes for Claude Code

Tadfuq (تدفق, "flow") is an Egyptian fintech for SMEs. It forecasts their cash flow from their ETA e-invoices, finances unpaid invoices (digital factoring), and pays their suppliers. This repo holds the parts Tadfuq builds in-house. Read `docs/CONTEXT.md` for the business, regulatory and design background before making product decisions.

Founders: Bassel Rahmy (CEO), Waleid Gamal Eldien (Chairman), Mohamed Sherif Abdelfattah ("Moe", CTO, the owner of this repo).

## Layout

```
services/api/       TypeScript, Node 22, Fastify 5, Zod. Domain logic and HTTP API
  src/adapters/     ETA, FRA registry, loan core, payments, forecast. Each has an interface + a mock
  src/modules/      smes, invoices, credit (scoring), factoring, payments, cashflow
  src/repositories/ Store interface; in-memory implementation today (PostgreSQL next)
  test/             vitest: unit + full API flows
services/forecast/  Python, FastAPI, NumPy. Monte Carlo cash-flow forecast (model "mc-delay-v0.1")
services/web/       SME Portal: React 19 + Vite, no UI library. src/i18n.tsx holds every string in English and Arabic
deploy/             Investor demo on a shared VPS: docker-compose.demo.yml, host nginx config, deploy.sh
db/migrations/      PostgreSQL schema (001_init.sql, 10 tables)
docs/               CONTEXT.md (background and decisions)
```

## Commands

```bash
cd services/api && npm install && npm run dev      # seeds demo SME "Nile Snacks Co."
cd services/api && npm test && npm run typecheck   # 34 tests
cd services/forecast && pip install -r requirements-dev.txt && pytest   # 5 tests
cd services/web && npm install && npm run dev       # portal on :5173, /api proxied to :3000
cd services/web && npm run build                    # typecheck + production build
uvicorn app.main:app --port 8000                   # from services/forecast
docker compose up --build                          # API :3000, forecast :8000, Postgres :5432
```

Run the tests and the typecheck before every commit. Both must pass.

## Rules that must not be broken

- **Money is integer piastres** (`src/lib/money.ts`). Never floats for amounts. Rates may be decimals.
- **Every outside system sits behind an adapter with a mock.** ETA, FRA registry, loan core, banks/PSPs, iScore, e-KYC. New integrations follow the same pattern so the platform runs and tests without contracts.
- **Tadfuq never holds client money.** Payouts and supplier payments are instructions to a partner bank. No wallet balances.
- **Append-only audit log.** Every state change and decision writes an audit entry with the actor (`x-actor` header today; real identity later). Never update or delete audit rows.
- **Maker-checker** on money movement: payouts, supplier payments ≥ EGP 100k, manual payment matching, limit and policy changes.
- **FRA registry before payout.** An invoice must be checked and frozen on the FRA/e-finance factoring registry before any payout, and released at settlement (FRA Decision 51 of 2026).
- **Explainable credit.** Every assessment stores its score breakdown, grade, reasons and the credit-policy version used.
- **Data stays in Egypt** (FRA Decree 139). No SaaS or service that stores customer data outside Egypt. Production target: Huawei Cloud Cairo.
- **No crypto, stablecoins or public chains** (CBE Law 194/2020, Art. 206).
- Arabic and English everywhere user-facing; right-to-left layouts must work. Add every new string to both dictionaries in `services/web/src/i18n.tsx`, and use logical CSS properties (`margin-inline-start`, not `margin-left`).
- **Demo mode is never production.** `DemoProvisioner`, the fixed SMS code and `/demo/company` are enabled only when `NODE_ENV` is not `production` and the ETA client is the mock.

## Credit policy defaults (src/config/index.ts)

Combined score = 65% buyer + 35% seller → grades A / B / C / D.
Advance rate 90% / 85% / 75% (D declined). Price = cost of funds 24% + risk margin 4% / 6% / 9% a year.
Discount = advance × annual rate × days / 365. Fee = max(EGP 250, 0.5% of advance).
Buyer limits EGP 5m / 2m / 0.5m. These are planning assumptions; the head of credit will own them.

## Build-vs-buy decisions already made

| Component | Decision |
| --- | --- |
| Origination (onboarding, ETA data, credit engine, offers, factoring workflow) | Build (this repo) |
| AI cash-flow forecast | Build (services/forecast) |
| Supplier payments orchestration | Build, on partner bank/PSP APIs |
| Loan management core (contracts, accruals, reserves, provisions) | Buy. Shortlist: Intellect eMACH.ai, Fundbot, Lendscape or Comarch, TurnKey Lender. Must run in Egypt. Loan management only, booked via API from our origination |
| Company general ledger | Odoo Enterprise, self-hosted in Egypt; loan core posts daily summarised journals; daily sub-ledger ↔ GL reconciliation; Tadfuq's own fee invoices via Odoo's ETA module |
| Identity and access | Open source, self-hosted (e.g. Keycloak) |
| Reporting | Read replica + open-source BI (e.g. Metabase) |
| SME accounting product (phase 2) | Undecided: ERPNext multi-tenant or a local partner |

## Where things stand and what's next

Done: starter codebase (this repo), clickable demo, demo video, design docs (links in `docs/CONTEXT.md`).
Done (Dec 2026): SME Portal web app (EN/AR) with the full journey: landing, registration with SMS OTP, company details, e-KYC (national ID + selfie, mock provider), ETA + bank connection, cash-flow dashboard, invoices, financing offer and payout, supplier payments with maker-checker, activity log. Then (Dec 2026, branch demo/sme-portal) the portal was rebuilt on the Limitless Finance System Manual v2.0 front office, merged with Tadfuq: advance or factoring per client, FRA Decision 140 sign-in, six-step application, e-signed advances, late interest, dilution, default, complaints, advisory; demo personas in `src/seed.ts`. Look and feel is "corporate treasury" (navy chrome, facility strip, dense tables, IBM Plex fonts self-hosted via @fontsource; no external font calls). Back office (Stage 2: staff, credit, payouts, collections; Stage 3: FRA reports, concentration, Odoo, AML, audit UI) is next. Deployment files in `deploy/` target Moe's VPS (Contabo, EU, shared with ERPNext) on port 8080, fictional data only.

Next, in order:
1. **Investor demo (mid-December 2026):** a web front end for the SME Portal running on this API (cash flow, invoices, financing, pay suppliers), plus an Ops Console view where an analyst approves the request. Host cheaply (Hetzner or similar) with seeded demo data. If ETA pre-production credentials for Premium Food Industries arrive, sync real invoices with buyer names masked.
2. **Release 0 (months 1–3, no licence needed):** PostgreSQL store replacing the in-memory one, real auth, onboarding + e-KYC adapter, ETA sync jobs against pre-production, invoices, forecast dashboard, admin basics, audit.
3. **Release 1 (months 4–6, after FRA licence):** financing live, real FRA registry adapter, loan-core adapter for the chosen vendor, Ops & Credit Console, Buyer Portal.
4. **Release 2–3:** payments with a partner bank, Partner Bank Portal, collections automation, regulatory reports; then supplier finance, SME loans, ERP-lite, advisory, mobile.

Keep portfolio data in a standard invoice-level loan-tape format from day one (grades, tenors, collections, disputes, losses); it is what banks, rating agencies and a future securitisation need.
