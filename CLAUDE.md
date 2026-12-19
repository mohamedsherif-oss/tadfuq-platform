# Tadfuq platform: notes for Claude Code

Tadfuq (تدفق, "flow") is an Egyptian fintech for SMEs. It forecasts their cash flow from their ETA e-invoices, finances unpaid invoices (digital factoring), and pays their suppliers. This repo holds the parts Tadfuq builds in-house. Read `docs/CONTEXT.md` for the business, regulatory and design background before making product decisions.

Founders: Bassel Rahmy (CEO), Waleid Gamal Eldien (Chairman), Mohamed Sherif Abdelfattah ("Moe", CTO, the owner of this repo).

## Layout

```
services/api/       TypeScript, Node 22, Fastify 5, Zod. Domain logic and HTTP API
  src/adapters/     ETA, FRA registry, loan core (Fineract + mock), payments, forecast, SMS (Cequens), eKYC (ID check, face match),
                    user directory (Keycloak admin), document storage (encrypted), credit bureau (I-Score, mock until contract),
                    e-signature (Valify/Digified, mock), credit insurer (mock), email (mock; Egypt-hosted service to choose),
                    general ledger (Odoo JSON-RPC + mock)
  src/auth/         Keycloak token checks, roles → permissions, FRA 140 second step (SMS + location / selfie)
  src/infra/        Redis key-value: idempotency keys, locks, rate limits
  src/modules/      smes, onboarding (sign-up, application, documents, owners, identity, test transfer, team), invoices,
                    credit (invoice scoring, company reviews), factoring (offers, signing; operations: payout batches,
                    collections and matching, late interest, dilution, default, write-off; advance-account.ts = the money
                    position of an advance from its ledger), buyers (Buyer Portal, invoice confirmations, notices of
                    assignment), funding (partner banks, funding lines, borrowing base, covenants, concentration, Partner Bank Portal),
                    payments (debit mandates, suppliers, supplier payments), cashflow (saved inputs, stored forecasts, gap alerts),
                    accounting (daily GL journals, reconciliation, fee tax invoices), compliance (AML/CFT, complaints,
                    regulatory reports, data protection, outsourcing register), approvals (maker-checker)
  src/repositories/ Store interface (async): PostgreSQL (pg-store.ts) and in-memory (tests)
  src/jobs/         background jobs; src/worker.ts runs them on BullMQ
  src/db/migrate.ts applies db/migrations in order, refuses edited migrations
  test/             vitest: unit, API flows, platform (auth, idempotency, Fineract), PostgreSQL guarantees
web/               React + Vite + TypeScript: portal (SME, Buyer, Partner Bank; customers realm, :5173) and backoffice (staff realm, :5174),
                    EN/AR with RTL, shared i18n/API/UI in src/shared; see web/README.md
services/forecast/  Python, FastAPI, NumPy. Monte Carlo cash-flow forecast (model "mc-delay-v0.1")
site/               public website (EN/AR, one page) linking to the customer and employee portals
deploy/             one-server install (demo/staging/pilot): docker-compose.prod.yml, Caddy gateway, install.sh, backup.sh
db/migrations/      PostgreSQL schema (001_init, 002_foundation, 003_onboarding, 004_credit, 005_factoring_core, 006_buyer_portal, 007_funding, 008_payments_cashflow, 009_accounting, 010_compliance). Never edit one that has run: add a new file
infra/keycloak/     the two realms (tadfuq-customers, tadfuq-staff), imported on start
infra/fineract/     one-time product and charge set-up
infra/odoo/         chart of accounts (CSV) and Odoo set-up notes
docs/               CONTEXT.md (background and decisions)
```

## Commands

```bash
cd services/api && npm install && npm run dev      # seeds demo SME "Nile Snacks Co."; in-memory unless DATABASE_URL is set
cd services/api && npm test && npm run typecheck   # 117 tests, in-memory (PostgreSQL- and Keycloak-only ones skip)
TEST_KEYCLOAK_URL=http://localhost:8080 npm test   # adds the live Keycloak directory test
cd services/api && npm run test:pg                 # same tests on PostgreSQL + Redis (local servers)
cd services/api && npm run migrate                 # apply migrations to DATABASE_URL
cd services/api && npm run worker                  # background jobs (needs REDIS_URL)
cd services/forecast && pip install -r requirements-dev.txt && pytest   # 5 tests
uvicorn app.main:app --port 8000                   # from services/forecast
cd web && npm install && npm run dev:portal         # :5173 (and dev:backoffice on :5174); npm test; npm run build
docker compose up --build                          # API :3000, worker, forecast :8000, Postgres, Redis, Keycloak :8080, Fineract :8443
sudo deploy/install.sh --domain <d> --email <e> --mode demo|staging|pilot   # one server behind Caddy/HTTPS; see deploy/README.md
sudo deploy/add-staff.sh <user> <email> <role>     # an employee in the staff realm (staging/pilot)
```

Run the tests (in-memory and `test:pg`) and the typecheck before every commit. All must pass.

## Rules that must not be broken

- **Money is integer piastres** (`src/lib/money.ts`). Never floats for amounts. Rates may be decimals.
- **Every outside system sits behind an adapter with a mock.** ETA, FRA registry, loan core, banks/PSPs, iScore, e-KYC. New integrations follow the same pattern so the platform runs and tests without contracts.
- **Money moves only through Tadfuq's own bank accounts, by bank instruction.** Decision of 15 Dec 2026: advances are paid from and repayments collected into Tadfuq's accounts (licensing to be confirmed by counsel). "Own funds" supplier payments are still debited from the SME's own account. No wallet balances, ever.
- **Idempotency keys on every money-moving call** (`config: { idempotent: true }`), plus a Redis lock per record. A retry must never pay twice.
- **Append-only, hash-chained audit log.** Every state change and decision writes an audit entry with the actor (the Keycloak subject). The database refuses UPDATE/DELETE; `GET /audit/verify` checks the chain.
- **Maker-checker** (`ApprovalService`, `approvals` table) on: every credit approval (officer proposes, head of credit approves), terms changes, payout-account changes, payouts, write-offs, all settings changes, staff and role changes, FRA reports, high-risk AML decisions; customers' supplier payments ≥ EGP 100k need two approvers. The maker can never be the checker (API and database both refuse).
- **Buyer Portal access is separate from SME access**: `buyer_users` (buyer_admin, buyer_approver, buyer_viewer, per buyer), checked with `authorizeBuyer(req, perm, counterpartyId)` and `BUYER_PERMISSIONS`. Buyers sign in through the customers realm. Route 1 offers can only be signed after the registered buyer confirms every invoice; a dispute closes the offer.
- **Notices of assignment** are sent by the `notices.send` job for every advance with `noticeDue` (route 2 notified at payout; any route at default or acceleration): portal + SMS for registered buyers, SMS/email to the buyer contact otherwise, and registered courier at default or when there is no other channel. A notified offer needs a buyer contact first.
- **Partner Bank Portal access is separate too**: `bank_users` (bank_admin, bank_viewer, per partner bank), checked with `authorizeBank(req, perm, bankId)` and `BANK_PERMISSIONS`. A bank sees only its own lines, their covenant tests and the loan tape; a bank admin can put its line on hold.
- **Every advance is funded from a line, within limits.** At payout the batch picks an active, eligible line with headroom under its limit and borrowing base (bank advance rate × eligible receivables), within the leverage cap on equity; the line funds what its base allows and Tadfuq's own money the rest. No line → the advance stays unfunded and waits. Offers are refused when they would break a buyer-group, sector or single-buyer concentration limit, or when no funding is available. Line set-up and changes need maker-checker; covenants are tested daily and a breach stops drawings and tells the bank.
- **Supplier payments run on the SME's own account under a signed debit mandate** (e-signed by an owner or signatory, registered with its bank, with a daily limit). The maker of a payment never approves it (API and database); two approvers at or above EGP 100k. Future-dated payments wait for their date; `supplier-payments.run` sends them and follows them to paid/failed. A supplier's new bank account needs a second company user and cancels approvals already given. A screening hit holds the supplier for compliance (two people clear or block). Supplier finance stays off (`SUPPLIER_FINANCE_ENABLED`) until it runs through funding lines, batches and the ledger.
- **The factoring ledger is the sub-ledger; Odoo is the general ledger.** Nobody books factoring entries in Odoo by hand. `accounting.daily` posts one journal for yesterday: the difference between the sub-ledger snapshot (`AccountingService.snapshot`) and everything already journaled, so it always balances and a re-run posts nothing. Posted journals never change (database trigger); corrections come in the next journal. It then reconciles every account against Odoo and each advance's principal against Fineract (whose own accounting stays off). Account codes live in `ACCOUNTS` (config). Tadfuq's fee tax invoices are raised in Odoo and submitted to the ETA by its Egyptian module.
- **Compliance holds come first and never tip off the customer.** Every SME has an AML risk rating (`AmlService.rate`, policy `aml-v0.1`): a sanctions hit makes it `prohibited` at once, high risk needs EDD approved by two people, and a freeze or unfreeze also takes two. Any hold stops new offers, payouts (allocator says "Held by compliance") and supplier payments; customers see only the neutral `UNDER_REVIEW` text. Alerts, cases and STRs are staff-only (`aml.*` permissions); an STR is proposed by one compliance officer and approved by another, and may freeze the company. Several modules can act on one approval kind: each executor checks `a.entity`.
- **Regulatory reports are frozen once approved** (hash over canonical JSON; database trigger). Complaints are acknowledged at once with a CMP- reference and an SMS, answered within the set business days, and escalate to level 2 when reopened. Consents are append-only. Erasure requests are refused while AML/FRA retention applies; otherwise two people approve and the person's details are replaced. Customer data stays with vendors in Egypt (`/compliance/data-residency` checks the outsourcing register).
- **Company access and roles live in Tadfuq's database** (`company_users`: owner, signatory, finance_manager, viewer, per company), not in Keycloak. Customers' `authorize(req, perm, smeId)` checks the role in that company. Invitations are by mobile number and are claimed when that verified number signs in.
- **Authentication:** Keycloak, two realms. Customers: password + a second step (passkey/"this phone" in Keycloak, or the API's SMS code + location or selfie). Staff: password + authenticator app, enforced by the realm. `AUTH_MODE=dev` header auth exists for development and tests only and is refused in production. Permissions live in `src/auth/permissions.ts`; check them on every route with `authorize()`.
- **Secrets at rest are encrypted** (ETA credentials: AES-256-GCM, `FIELD_ENCRYPTION_KEY`). Never log OTPs, passwords or full IBANs.
- **Advances move only through the ledger.** Every money event on an advance is a `request_ledger` row (advance, late interest, dilution, repayments, rebate, write-off, recovery); balances are computed (`advance-account.ts`), never stored. Repayments pay late interest first, then the advance; anything beyond is a rebate owed to the SME, paid in the next batch.
- **Payouts only in approved batches.** Signing freezes the invoices and queues the advance; finance prepares a batch and a second person approves it before anything is booked or paid. Money in is matched on the collection account by the TQ- reference or invoice number; manual matches need two people.
- **FRA registry before payout.** An invoice must be checked and frozen on the FRA/e-finance factoring registry before any payout, and released at settlement (FRA Decision 51 of 2026).
- **Explainable credit.** Every assessment stores its score breakdown, grade, reasons and the credit-policy version used.
- **Data stays in Egypt** (FRA Decree 139). No SaaS or service that stores customer data outside Egypt. Production target: Huawei Cloud Cairo.
- **No crypto, stablecoins or public chains** (CBE Law 194/2020, Art. 206).
- Arabic and English everywhere user-facing; right-to-left layouts must work. Web strings live only in `web/src/shared/locales` (ar.ts is typed against en.ts); CSS uses logical properties only. Customer-facing API text (SMS, terms, notices) carries both languages.
- **The web apps hold no business rules**: they show what `/me` permissions allow and the API decides. Dev personas (`/dev/personas`, `/dev/inbox`) exist only with `AUTH_MODE=dev` outside production.

## Credit policy defaults (src/config/index.ts)

Policy version `rules-v0.2`. Combined score = 65% buyer + 35% seller → grades A / B / C / D. The seller score comes from the approved company credit review (ETA history, dilution and activity, I-Score, bank statements; `company-review.ts`).
Each SME has a facility set only by an approved review: limit ≤ 25% of 12-month ETA turnover (rounded down to EGP 50k), company grade, review date 12 months on. No active facility, an overdue review or a full limit → no new financing.
Hard stops at review (cannot be approved): written-off account, > 90 days past due, ≥ 3 returned cheques (bureau or statements), < 6 months on ETA, turnover < EGP 5m, company grade D. Buyers' I-Score bands refresh every 90 days; a written-off or 90+-days buyer is blocked.
Advance rate 90% / 85% / 75% (D declined). Price = cost of funds 24% + risk margin 4% / 6% / 9% a year.
Discount = advance × annual rate × days / 365. Fee = max(EGP 250, 0.5% of advance). Term: any day from 15 to 120.
Buyer limits EGP 5m / 2m / 0.5m. Buyer assessed with I-Score + ETA data; seller with ETA, I-Score and bank statements. Late interest 3% a month (subject to counsel).
Collection routes (`CollectionRoute`): `buyer_direct` (buyer registered on the Buyer Portal, pays Tadfuq: advance +10 points capped at 95%, lower margin, D eligible), `notified` (notice of assignment, buyer pays Tadfuq), `undisclosed` (SME collects and repays). The SME picks notified or undisclosed when the buyer isn't registered. With recourse. Credit insurance on receivables.
These are planning assumptions; the head of credit will own them.

## Build-vs-buy decisions already made

| Component | Decision |
| --- | --- |
| Origination (onboarding, ETA data, credit engine, offers, factoring workflow) | Build (this repo) |
| AI cash-flow forecast | Build (services/forecast) |
| Supplier payments orchestration | Build, on partner bank/PSP APIs |
| Factoring engine (offers, routes, payouts, repayments, collections, dilution, default, write-off) | Build (this repo), on top of the loan core |
| Loan management core (contracts, schedules, balances, loan accounting) | Apache Fineract, self-hosted in Egypt (decided 15 Dec 2026). One Fineract loan per advance; discount and fee as disbursement charges. `FineractLoanCore` adapter |
| Company general ledger | Odoo Enterprise, self-hosted in Egypt; loan core posts daily summarised journals; daily sub-ledger ↔ GL reconciliation; Tadfuq's own fee invoices via Odoo's ETA module |
| Identity and access | Keycloak, self-hosted (realms in infra/keycloak) |
| Cache, locks, jobs | Redis + BullMQ |
| Reporting | Read replica + open-source BI (e.g. Metabase) |
| SME accounting product (phase 2) | Undecided: ERPNext multi-tenant or a local partner |

## Where things stand and what's next

Done: starter codebase, clickable demo, demo video, design docs (links in `docs/CONTEXT.md`).
Done 15 Dec 2026, step 12 (front ends): `web/` with two apps. Portal: workspace switcher from `/me`, FRA 140 second step (SMS code + location), SME Portal (overview with facility, owed, next gap and forecast chart; invoices with ETA sync, selection, route choice, offer with terms and per-invoice grade/rate, e-signing with code; financing with statement; pay suppliers with payables, payments approve/cancel, suppliers add/change account/confirm, debit mandate sign/revoke; cash flow settings, what-if run, gaps and financeable invoices; fee tax invoices PDF; complaints with reopen; team invites; my account with consents, data requests and export, sign-ins), Buyer Portal (terms EN/AR e-signed, confirm/dispute, what to pay and where), Partner Bank Portal (line metrics, covenants, tests, tape CSV, hold/release). Back office: approvals queue (own proposals marked), applications and reviews due, payout batches with unfunded list, collections CSV import and manual match proposals, funding lines and concentrations, accounting (trial balance EN/AR, journals, reconciliations, post/reconcile/fee invoices), compliance (alerts, cases and STR, complaints handling, reports, data requests, breaches, vendors and residency), digital record. Dev personas seeded by `seedDevPersonas` in `npm run dev`. Tests: 12 web tests (i18n parity and coverage, RTL, formats, API client, offer-to-signature flow, second step, Arabic, refusal message, back-office roles and approvals). CI job `web`. Buyer terms now carry Arabic undertakings. Not yet in the UI: onboarding application screens (API ready), credit review workbench, funding-line set-up forms, bank and buyer user admin.
Done 15 Dec 2026, step 11 (compliance): AML/CFT (risk rating with factors: higher-risk sector, PEP owner, foreign owner, no controlling owner, short e-invoicing history, open case or STR; sanctions screening of companies and owners on each rating and daily; status ok / edd_required / frozen / prohibited; EDD, freeze and unfreeze by two people; holds wired into offers, payout allocation and supplier payments with a neutral customer message; transaction monitoring rules third-party payer, large overpayment, quick repayment, large and repeated unidentified receipts, each alert raised once; cases from alerts, notes, close, STR proposed and approved by two with optional freeze, EMLCU reference), complaints (categories, CMP- reference, SMS acknowledgement EN/AR, internal notes vs customer replies, resolve with outcome and remedy, reopen within 30 days to level 2, close, overdue flag, register and stats), regulatory reports (FRA portfolio monthly, complaints and AML summaries quarterly, outsourcing register; draft → maker-checker → frozen with hash → submitted with reference; CSV; drafted on the 1st by `compliance.reports`), data protection (consent history with privacy-notice version, data subject requests with 30-day deadline, access export download, erasure refused under retention or approved by two and anonymised, breach register with the 72-hour clock and PDPC reference, outsourcing register changes by two, data-residency check; demo vendors seeded). Daily `compliance.daily` (03:15). Thresholds, deadlines and sectors are placeholders for the MLRO and counsel.
Done 15 Dec 2026, step 10 (accounting): Odoo adapter over JSON-RPC (journals idempotent by ref, balances, fee invoices with partner by tax number, ETA status, invoice PDF; decimal strings at the boundary only) and an in-memory mock, chart of accounts in config and `infra/odoo/chart-of-accounts.csv`, sub-ledger snapshot (payout, discount earned straight-line, fee and VAT, insurance premium, late interest, repayments, surplus to rebates payable, rebates paid, write-off with unearned discount released, recoveries, unmatched receipts to suspense, bank borrowings per funding line as analytic `FL-…`), daily delta journal with retry of failed postings, reconciliation (accounts vs Odoo, principal vs loan core `principalOutstanding`, unposted journals), trial balance EN/AR, fee invoices per payout (`FEE-TQ-…`, VAT split when `FEE_VAT_BPS` is set) followed to ETA valid, customer list and PDF download. Jobs `accounting.daily` (02:30) and `accounting.fee-invoices` (hourly).
Done 15 Dec 2026, step 9 (supplier payments and cash flow): debit mandate (e-signed, bank adapter `registerMandate`/`revokeMandate`, daily limit, revoke sends approved payments back), suppliers list/remove, account changes confirmed by a second user (resets approvals), screening queue with two-person compliance decision (`aml.high_risk_decision`), payables with scheduled/open amounts, payment rules (≤ 90 days ahead, not above what is left on the invoice, daily limit, maker never approves, SP- reference, account fixed at final approval), cancel, scheduled release and status tracking (`supplier-payments.run`), invoice marked paid when covered, SMS to the company; cash-flow settings saved per SME, forecast from saved inputs or a what-if, inputs include scheduled supplier payments, payables less what is being paid, advances (payout, repayment on undisclosed, rebates on buyer-paid routes), stored forecasts with request hash, summary (lowest point, financeable amount, stale balance), financing candidates marked financeable, 503 when the forecast service is down, daily `cashflow.daily` with one bilingual SMS alert per new likely gap. IBANs masked in all responses.
Done 15 Dec 2026, step 8 (funding): partner banks and funding lines (limit, cost, advance rate, eligibility by grade, tenor, days past due, sector and route, covenants PAR30, single-buyer share, leverage; maker-checker on set-up and changes), line chosen at payout with partial funding up to the borrowing base (`fundingLineId`, `fundingShareBps`; payout debits that line), unfunded advances held back, leverage cap on equity (`credit.funding`), concentration limits at offer by buyer group, sector and single buyer plus a funding-available check (`credit.concentration`; buyers classified by sector and group by staff), daily covenant test job `funding.line-checks` (breach stops drawings, cure reopens, bank told by SMS/email), portfolio report, Partner Bank Portal (bank users invited by staff and claimed by mobile, lines with metrics, covenant test history, invoice-level loan tape CSV, hold/release). Demo seed adds a demo bank and a EGP 50m line. Equity, leverage, concentration limits and line terms are placeholders for the CFO and the banks.
Done 15 Dec 2026, step 7 (Buyer Portal and notices): buyer invitations by the SME (only buyers it has invoiced) or by staff, buyer users and roles, Buyer Portal terms e-signed by the buyer admin (pay Tadfuq only, honest confirmation, no set-off), verification by Tadfuq staff (not the signer), route-1 offers held for buyer confirmation (5 days) with disputes closing the offer, buyer worklist (to confirm, to pay, where to pay, paid), notices of assignment with content hash, bilingual instruction, delivery by portal/SMS/email/courier, acknowledgement and courier tracking, buyer contact required for notified offers, collection account in config (`COLLECTION_IBAN`).
Done 15 Dec 2026, step 6 (factoring core): signing (assignment agreement terms + hash, e-signature code, FRA freeze), payout batches with maker-checker (booking in the loan core, transfer, credit-insurance cover, SMS), collection account import (lines or CSV) with automatic matching by TQ- reference or invoice number and two-person manual matching, allocation (late interest first), settlement releases the registry and marks the buyer's invoices paid on routes where the buyer paid Tadfuq, rebates in the next batch, daily run (dilution from new credit notes due in 5 Egyptian business days, late interest 3%/month per day, default at 90 days with acceleration of other advances, facility suspended, insurance claim, buyer notice flagged), write-off with maker-checker (Decision 137) and recoveries. Notices of assignment are flagged (`noticeDue`) and sent in step 7.
Done 15 Dec 2026, step 5 (credit engine v2): company credit reviews (initial and annual) gathering I-Score and bank statements (CSV analysed: inflows, balances, returned cheques, coverage of ETA turnover; PDFs flagged for the officer), seller score breakdown, hard stops and flags, officer proposes approve/decline with a limit, head of credit decides (maker-checker), facility with limit and review date, daily job for review notices and expiry, facility shown to customers, buyer bureau refresh, collection-route pricing (route 1: +10 points capped at 95%, lower margin, D allowed; D rate and margin discount are placeholders), terms 15–120 days, late interest 3%/month in policy.
Done 15 Dec 2026, step 4 (onboarding): sign-up by SMS code (account created in Keycloak via the tadfuq-api-admin service account), ETA link with eligibility (≥ 6 months, ≥ EGP 5m) and proposed limit (25% of turnover, rounded down to EGP 50k), payout account + test transfer (LFV- code, < EGP 1, 5 attempts, 7 days; amount stored only hashed/encrypted), KYC documents (PDF/JPG/PNG ≤ 5 MB, type sniffed, commercial register ≤ 3 months, encrypted at rest, every view audited), owners (all shareholders, 100%, ID numbers encrypted), signatory eKYC (3 attempts / 24 h), submit → in_review, team invites and roles.
Done 15 Dec 2026 (branch build/r0-foundation), build steps 0–3: PostgreSQL store and migrations, Redis (idempotency, locks, rate limits, BullMQ worker), Keycloak realms and token checks, roles and permissions, FRA 140 second step, maker-checker, hash-chained audit, Fineract adapter, CI.

Done 16 Dec 2026, pilot mode: real applicants on simulated outside services. `ETA_MODE=simulated` (`SimulatedEtaClient`: 18 months of e-invoices generated for the applicant's tax number; the application then asks for the legal name), `SHOW_SIMULATED=true` (what simulated SMS would deliver comes back in the `x-tadfuq-simulated` header and shows in a panel; the test transfer is sent at once and its amount shown; refused in production), `FINANCING_ENABLED=false` (limits approved, no quotes or offers before the licence), public `GET /settings` for the pilot banner. Portal: welcome page (sign in / create account), sign-up, start application, application steps (payout account and test transfer, documents, owners, identity, submit, status). Back office: application detail (documents download, owners, identity, test transfer) and credit review workbench (start, breakdown, hard stops, flags, propose to head of credit). `install.sh --mode pilot` (Keycloak, no demo data, asks to confirm the server location for real personal data, offers to empty a former demo database), `add-staff.sh`. Public website `site/` at the apex domain.

Build plan (one step at a time, tests and a commit at the end of each):
13. Deployment on Huawei Cloud Cairo.

Still open in steps 0–3: a Keycloak browser flow that sets amr for passkeys (until then customers use the API second step); Fineract set-up script not yet run against a live Fineract.

Earlier plan, kept for reference:

Next, in order:
1. **Investor demo (mid-December 2026):** a web front end for the SME Portal running on this API (cash flow, invoices, financing, pay suppliers), plus an Ops Console view where an analyst approves the request. Host cheaply (Hetzner or similar) with seeded demo data. If ETA pre-production credentials for Premium Food Industries arrive, sync real invoices with buyer names masked.
2. **Release 0 (months 1–3, no licence needed):** PostgreSQL store replacing the in-memory one, real auth, onboarding + e-KYC adapter, ETA sync jobs against pre-production, invoices, forecast dashboard, admin basics, audit.
3. **Release 1 (months 4–6, after FRA licence):** financing live, real FRA registry adapter, loan-core adapter for the chosen vendor, Ops & Credit Console, Buyer Portal.
4. **Release 2–3:** payments with a partner bank, Partner Bank Portal, collections automation, regulatory reports; then supplier finance, SME loans, ERP-lite, advisory, mobile.

Keep portfolio data in a standard invoice-level loan-tape format from day one (grades, tenors, collections, disputes, losses); it is what banks, rating agencies and a future securitisation need.
