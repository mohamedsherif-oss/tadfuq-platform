# Tadfuq: project context and decisions

Summary of the planning work done with Claude in November–December 2026. Facts about regulation and vendors were researched then; confirm before relying on them for filings.

## 1. The business

- **Problem:** Egyptian SMEs deliver and invoice large buyers, then wait weeks or months to be paid, while suppliers, salaries and rent are due now. Banks lend on collateral SMEs don't have. Moe started the idea from his own experience as founder of Premium Food Industries (snack foods).
- **Product:** one SME portal.
  - Financial, phase 1: digital factoring of ETA-validated invoices. Phase 2: supplier finance (reverse factoring) and SME working-capital loans.
  - Non-financial: AI cash-flow forecast with gap alerts, supplier payments, accounting as a service (phase 2), tax/accounting/legal support from partner firms (phase 2).
- **Funding model:** partner banks' credit lines fund the invoices; Tadfuq lends on its own balance sheet, so it needs its own FRA digital factoring licence and carries the credit risk. Equity absorbs first losses.
- **Capital:** EGP 1bn authorised, EGP 100m issued and paid-up.
- **Revenue:** risk margin over cost of funds on each financed invoice; service fee max(EGP 250, 0.5% of advance); later supplier-payment fees, subscriptions, advisory commission, loan margin.
- **Worked example (grade B, EGP 100k invoice, 60 days):** advance 85,000; discount at 30% = 4,192, of which bank cost 3,353 and Tadfuq margin 839; fee 425; gross revenue 1,264 ≈ 9% a year on money deployed before losses and costs. Payout on day 1: 80,383. Reserve 15,000 returned when the buyer pays.

## 2. Competition

- **Oliv:** first FRA digital factoring licence (decree 3025/2024); founders Ziad Mokhtar and Hatem Sabry; backed by Algebra Ventures and Alter Global; bank-line funded (incl. Suez Canal Bank); about EGP 1bn financed by Aug 2026; serves FMCG and manufacturing.
- **CIFC:** CIB's non-bank factoring arm, digitised with Fundbot.
- **Nice Deer:** details to confirm.
- **Banks' own factoring:** corporate-focused, collateral and paper heavy.
- **Tadfuq's edge:** the SME's daily cash tool (forecast + payments) with financing built in, scored on ETA data.

## 3. Regulation that shapes the design

| Rule | Effect on the platform |
| --- | --- |
| Fintech Law 5/2022; FRA Decree 268/2023 | Digital factoring licence: ≥ EGP 15m paid-up per activity, tech specialists own ≥ 25%, 2-year provisional licence |
| FRA Decree 139 | Customer data and production hosting in Egypt |
| FRA Decree 140 | Digital identity (e-KYC) and electronic contracts |
| FRA Decree 141 | Outsourcing register for vendors |
| FRA Decision 51 of 2026 | Invoices must be verified on the FRA/e-finance factoring system before financing, frozen for the contract, released after; security right registered in the Movable Collateral Registry |
| Law 151/2020 (data protection) | Licence from the data protection centre, named DPO, consent and data-subject rights |
| CBE payments licensing | Avoided in phase 1: a partner bank executes payments; Tadfuq never holds funds |
| Law 141/2014 | Separate licence for phase-2 SME lending |
| CBE Law 194/2020, Art. 206 | No crypto, stablecoins or public-chain tokens |

## 4. Architecture

Five apps on shared core services behind one API gateway:

- **Apps:** SME Portal (web, later mobile), Buyer Portal (invoice confirmation, notice of assignment), Operations & Credit Console (onboarding review, credit queue, disbursement, collections, reconciliation, portfolio), Partner Bank Portal (line, borrowing base, tapes, covenants), Admin & Compliance Console (staff access, credit policy versions, audit, AML, data protection, regulatory reports).
- **Core services:** identity & access, onboarding & KYC, ETA integration, invoice service, credit engine, forecast service, factoring workflow, payments, loan management core (bought), messages & documents, reporting & data, audit log.
- **Outside systems:** ETA e-invoicing (OAuth client credentials at `/connect/token`, scope `InvoicingAPI`; document search `/api/v1.0/documents/search` with continuation tokens; pre-production `id.preprod.eta.gov.eg`, `api.preprod.invoicing.eta.gov.eg`), FRA factoring registry (e-finance), iScore, partner banks / PSPs, e-KYC / e-sign provider.
- **Ledgers:** (1) platform transaction log (append-only), (2) loan-core sub-ledger per contract, (3) company GL in Odoo with daily summarised postings and daily reconciliation.
- **Hosting:** Huawei Cloud Cairo primary; disaster recovery at an Egyptian data center (Telecom Egypt, GPX, Raya, Orange Business, e&, Link). Demo can run on cheap hosting with fictional data only.
- **Estimated cost:** year 1 EGP 21.5–37m; run cost EGP 25.3–47.7m a year; team of about 12.

## 5. Factoring flow

SME selects invoices → credit engine scores buyer and seller, checks limits → offer (advance, discount, fee, net payout) → SME accepts → FRA registry check and freeze → contract booked in loan core → maker-checker release → partner bank pays SME → buyer pays the collection account → match payment → repay bank line, release reserve less discount and fees → close contract, release registry entry. Late: discount keeps accruing; partial payments allocated fees → discount → principal; recourse to the SME if the buyer doesn't pay.

## 6. Forecast model

Monte Carlo (1,000 runs). Payment delay learned per buyer from ETA history, shrunk toward the pooled history; overdue unpaid invoices treated as censored. Outputs daily P10/P50/P90 balances, gaps below the SME's buffer, and the invoices to factor to close each gap.

## 7. Funding roadmap and tokenization

Bank lines first. Once there is a 12–24 month track record and enough scale, securitise a revolving pool of invoices through an FRA-licensed SPV (Egyptian factoring receivables are already securitised, e.g. Al Oula EGP 1.77bn, June 2026), with Tadfuq keeping the junior tranche. Optionally a tokenised register for the bonds via the FRA sandbox (Decision 163/2024), never public tokens. Possible early pilot: a shared permissioned ledger of financed invoices with one partner bank. Fraud control relies on the FRA registry, ETA validation, buyer confirmation, collection accounts and related-party checks, not on blockchain.

## 8. Plan and open decisions

- Investor meetings targeted mid-December 2026; need the deck (placeholders for market size, unit economics, financials, traction, go-to-market targets, the ask) and a demo on the real API.
- Open: amount and terms of the raise; who presents; target investors; credit tenor limits (proposed 15–120 days); what buyer confirmation does to the offer; overdue ladder days; delegated credit authority; loan-core vendor; e-KYC provider; partner bank; SME accounting product choice.

## 9. Documents (claude.ai artifacts)

- Business model and licensing doc: https://claude.ai/artifact/MCP1EQtzqLnT8QWabLnaZA
- Technology architecture, hosting and cost: https://claude.ai/artifact/8G1ZwUvg6RrAGeisL2dLbv
- Technical design document: https://claude.ai/artifact/EFSHA4mJt3aQWVKeiP37tX
- Core applications specification: https://claude.ai/artifact/4UAxK4xLsG4yPkxXKUFjKH
- Investor presentation: https://claude.ai/artifact/N3NyWcLrtPCJHYoGPfmeZd
- Founding team & technology slides: https://claude.ai/artifact/XNDzGfppEx9oWNvAhPDnUW
- Clickable demo: https://claude.ai/artifact/LRkCMVgigVwaAyYvCRt71Q
- To-do tracker: https://claude.ai/artifact/WqQ1kbKiUaekBtFQWqfVzx
