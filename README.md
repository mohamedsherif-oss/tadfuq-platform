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

**Option 2: Docker.**

```bash
docker compose up --build    # API :3000, worker, forecast :8000, PostgreSQL :5432, Redis :6379, Keycloak :8080, Fineract :8443
```

**Running the tests.**

```bash
cd services/api && npm test          # 74 tests, in-memory (PostgreSQL- and Keycloak-only ones skip)
cd services/api && npm run test:pg   # the same tests on PostgreSQL + Redis
cd services/forecast && pytest       # 5 tests: delay learning, gap detection, API
```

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
   - `POST /smes/{smeId}/payment-mandate/start` and `/sign` let an owner or signatory sign a debit mandate with a daily limit.
   - `POST /smes/{smeId}/supplier-payments` sets up a payment from the SME's own account (`own_funds`). Supplier finance is off until Release 3.
   - `POST /supplier-payments/{id}/approve` approves it: never by the person who made it, and two approvers at EGP 100k or more. It goes to the bank on its date.

**Web apps.** `web/` holds the customer portal (:5173) and the back office (:5174), in English and Arabic; see `web/README.md`.

**Signing in.** In production every call carries a Keycloak bearer token (realms in `infra/keycloak/realms`). In development (`AUTH_MODE=dev`) send headers instead:

- `x-actor`: who you are; it becomes the actor in the audit log (`GET /audit`, `GET /audit/verify`)
- `x-realm`: `staff` (default) or `customers`
- `x-roles`: e.g. `admin`, `credit`, `head_of_credit`, `finance` for staff; `owner`, `signatory`, `finance_manager`, `viewer` for customers
- `x-companies`: the SME ids a customer user belongs to

Money-moving calls (`/factoring/:id/accept`, supplier payments) need an `Idempotency-Key` header; a retry with the same key returns the first answer instead of paying twice.

## API reference

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/smes` | Onboard an SME (tax number, payout IBAN, ETA credentials) |
| POST | `/smes/:id/kyc` | Record the eKYC result (`verified` / `rejected`) |
| POST | `/smes/:id/invoices/sync` | Pull e-invoices from the ETA for a date range |
| GET | `/smes/:id/invoices` | List invoices (`?direction=receivable|payable`) |
| POST | `/invoices/:id/paid` | Record a payment; settles any factoring deal on that invoice |
| GET | `/me` | Who am I; for customers, my companies with my role and permissions in each (claims invitations) |
| POST | `/signup/start`, `/signup/complete` | New customer: SMS code, then name, email and password (account created in Keycloak) |
| POST | `/applications` | Link the ETA portal (tax number + API credentials): checks eligibility, proposes a limit, opens a draft |
| GET | `/applications?status=in_review` | Staff: applications waiting for a decision |
| GET | `/smes/:id/application` | Every onboarding step, what is missing, whether it can be submitted |
| PUT | `/smes/:id/application/payout-account` | Bank, holder and IBAN; starts the test transfer |
| GET / POST | `/smes/:id/payout-verification`, `.../confirm`, `.../restart` | Test-transfer status (never the amount), enter the amount, staff restart |
| POST / GET | `/smes/:id/documents`, `/documents/:id/content` | Upload KYC files (base64, ≤ 5 MB); open one (logged) |
| PUT | `/smes/:id/owners` | Owners and controllers; shares must reach 100% |
| POST | `/smes/:id/identity` | Signatory's national ID + selfie check (3 attempts a day) |
| POST | `/smes/:id/submit` | Submit for review (owner) |
| GET / POST / PATCH / DELETE | `/smes/:id/users[/:userId]` | Team: list, invite by mobile with a role, change role, remove |
| POST | `/smes/:id/credit-reviews` | Credit officer runs a company review (initial or annual): ETA, I-Score, bank statements, score, rule limit, hard stops, flags |
| GET | `/smes/:id/credit-reviews`, `/credit-reviews/:id` | Reviews and their full inputs |
| POST | `/credit-reviews/:id/propose` | Officer proposes approve (with limit) or decline; the head of credit decides at `/approvals/:id/decide` |
| GET | `/credit/reviews-due` | Facilities whose annual review is due or overdue |
| GET | `/smes/:id/facility` | Customer: limit, used, available, review date |
| POST | `/factoring/:id/sign/start`, `/factoring/:id/accept` | Customer signs: agreement terms + hash and a code from the e-signature provider; then the code (invoices frozen, advance queued) |
| GET | `/factoring/:id`, `/smes/:id/advances` | An advance with its position (due, repaid, late interest, rebate) and ledger |
| POST / GET | `/payout-batches` | Finance prepares a batch of signed advances and rebates; a second person approves at `/approvals/:id/decide` |
| POST | `/collections/import` | Lines from the collection account (JSON or the bank's CSV); matched automatically where possible |
| GET / POST | `/collections/unmatched`, `/collections/:id/match` | Lines to match by hand (a second person approves) |
| POST | `/factoring/:id/write-off` | Propose a write-off of a defaulted advance (head of credit approves) |
| GET / PUT / POST | `/smes/:id/buyers`, `.../:counterpartyId/contact`, `.../:counterpartyId/invite` | The SME's buyers, their contact for notices, inviting them to the Buyer Portal |
| GET / POST | `/buyers?status=`, `/buyers/:id/invite`, `/buyers/:id/verify` | Staff: buyers waiting for verification, invite, approve or reject |
| GET | `/buyer/:id`, `/buyer/:id/worklist` | Buyer Portal: profile and where to pay; invoices to confirm and to pay |
| POST | `/buyer/:id/terms/start`, `/buyer/:id/terms/sign` | Buyer admin signs the Buyer Portal terms with an e-signature code |
| POST | `/funding/banks`, `/funding/banks/:bankId/users` | Staff add a partner bank and invite its users |
| POST / PUT | `/funding/lines`, `/funding/lines/:lineId` | Propose a funding line or a change (second person approves) |
| GET | `/funding/lines`, `/funding/portfolio` | Lines with drawn, borrowing base, available, PAR30, covenants; portfolio concentrations and leverage |
| POST | `/funding/lines/check` | Run the covenant test now (also a daily job) |
| PUT | `/buyers/:counterpartyId/classification` | Staff set a buyer's sector and group for concentration limits |
| GET | `/bank/:bankId/lines`, `.../:lineId/checks`, `.../:lineId/tape.csv` | Partner Bank Portal: lines, covenant test history, invoice-level loan tape |
| POST | `/bank/:bankId/lines/:lineId/hold` | Bank admin puts its line on hold or lifts the hold |
| POST | `/buyer/:id/invoices/:invoiceId/answer` | Buyer confirms or disputes an invoice offered on route 1 |
| POST | `/buyer/:id/users` | Buyer admin adds users (approver, viewer) |
| GET / POST | `/buyer/:id/notices`, `.../:noticeId/acknowledge` | Notices of assignment and acknowledging them |
| GET / POST | `/notices/awaiting-courier`, `/notices/:id/courier` | Staff: notices to send by registered courier, and their tracking reference |
| POST | `/auth/step-up/start`, `/auth/step-up/verify` | Customer second sign-in step: SMS code + location or selfie (FRA Decision 140) |
| GET | `/me/sign-ins` | My recent sign-ins (time, method, factors, network, location) |
| POST | `/smes/:id/payout-account` | Staff propose a new payout account (needs a second person) |
| GET | `/approvals` | Requests waiting for a second person |
| POST | `/approvals/:id/decide` | Approve or reject (never your own) |
| GET | `/audit/verify` | Check the audit log's hash chain |
| POST | `/smes/:id/factoring/quote` | Assess invoices without making an offer |
| POST | `/smes/:id/factoring/offers` (optional `route`: buyer_direct, notified, undisclosed) | Make a factoring offer |
| POST | `/factoring/:id/accept` | Accept: registry freeze → loan core → payout |
| GET | `/factoring/:id` | Factoring request status |
| POST | `/smes/:id/suppliers` | Add a supplier (IBAN check plus sanctions screening) |
| GET / POST | `/smes/:id/payment-mandate`, `.../start`, `.../sign`, `.../revoke` | Debit mandate: e-signed by an owner or signatory, with a daily limit |
| GET / DELETE | `/smes/:id/suppliers`, `/smes/:id/suppliers/:supplierId` | List suppliers (IBANs masked); remove one with no open payments |
| PUT / POST | `/smes/:id/suppliers/:supplierId/account`, `.../account/decide` | New bank account for a supplier; a second company user confirms or rejects |
| GET | `/smes/:id/payables` | Open supplier invoices with what is scheduled and what is left |
| GET / POST | `/smes/:id/supplier-payments` | List payments (by status); create one (`own_funds`; `supplier_finance` off until Release 3) |
| POST | `/supplier-payments/:id/approve` | Approve (never the maker); sent on its date once enough approvals are in |
| POST | `/smes/:id/supplier-payments/:paymentId/cancel` | Cancel before it is sent |
| GET / POST | `/compliance/screening`, `/compliance/suppliers/:id/screening` | Suppliers held by screening; clear or block (second officer approves) |
| GET | `/accounting/trial-balance?asOf=`, `/accounting/journals` | Sub-ledger trial balance (EN/AR names); journals sent to Odoo |
| POST | `/accounting/journals` `{date}`, `/accounting/reconcile` `{asOf}` | Post a day's journal now; reconcile with Odoo and the loan core |
| GET | `/accounting/reconciliations` | Recent reconciliation results |
| POST | `/accounting/fee-invoices/run` | Raise pending fee invoices and refresh their ETA status |
| GET | `/smes/:id/fee-invoices`, `.../:invoiceId/pdf` | The SME's fee tax invoices from Tadfuq, and the PDF |
| GET / POST | `/compliance/aml/profiles/:smeId` (`/rate`, `/edd`, `/freeze`) | AML risk rating; EDD and freeze/unfreeze proposals (second officer approves) |
| GET / POST | `/compliance/aml/alerts`, `/compliance/aml/alerts/:id/close`, `/compliance/aml/run` | Monitoring alerts; close; run screening and monitoring now |
| GET / POST | `/compliance/aml/cases`, `.../:id/notes`, `.../:id/close`, `.../:id/str`, `.../:id/str-reference` | Cases from alerts; STR proposal (second officer approves) and EMLCU reference |
| GET / POST | `/smes/:id/complaints`, `.../:id/reopen`, `.../:id/close` | Customer complaints |
| GET / POST | `/complaints`, `/complaints/:id`, `.../assign`, `.../notes`, `.../resolve` | Complaints register and handling (staff) |
| GET / POST | `/compliance/reports`, `.../:id/csv`, `.../:id/submit-for-approval`, `.../:id/submitted` | Regulatory reports: generate, approve (two people), submit |
| GET / POST | `/me/consents`, `/me/data-requests`, `/me/data-requests/:id/export` | Consents and data subject requests (Law 151) |
| GET / POST | `/compliance/data-requests` (`/complete`, `/refuse`, `/erasure`), `/compliance/breaches` | Handling requests; breach register with the 72-hour clock |
| GET / POST | `/compliance/vendors`, `/compliance/data-residency` | Outsourcing register (Decree 141, changes by two) and data-residency check (Decree 139) |
| GET | `/smes/:id/cashflow` | Saved inputs, latest stored forecast, open gap alerts |
| PUT | `/smes/:id/cashflow/settings` | Save bank balance and date, buffer, horizon, recurring costs, alerts on/off |
| POST | `/smes/:id/cashflow/forecast` | Run the forecast: empty body uses the saved inputs; a body is a what-if |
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
