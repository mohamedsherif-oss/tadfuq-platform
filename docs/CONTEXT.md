# Tadfuq: project context and decisions

Handoff summary of the planning work done with Claude in November–December 2026. The same text lives in the claude.ai Tadfuq project as tadfuq-project-context.md, next to CLAUDE.md (instructions for Claude Code). Facts about regulation and vendors were researched then; confirm before relying on them for filings.

## 1. The business

- Problem: Egyptian SMEs deliver and invoice large buyers, then wait weeks or months to be paid, while suppliers, salaries and rent are due now. Banks lend on collateral SMEs don't have. Moe started the idea from his own experience as founder of Premium Food Industries.
- Product: one SME portal. Financial, phase 1: digital factoring of ETA-validated invoices; phase 2: supplier finance and SME working-capital loans. Non-financial: AI cash-flow forecast with gap alerts, supplier payments, accounting as a service (phase 2), tax/accounting/legal support from partner firms (phase 2).
- Founders: Bassel Rahmy (CEO), Waleid Gamal Eldien (Chairman), Mohamed Sherif Abdelfattah (CTO).
- Funding model: partner banks' credit lines fund the invoices; Tadfuq lends on its own balance sheet, needs its own FRA digital factoring licence and carries the credit risk.
- Capital: EGP 1bn authorised, EGP 100m issued and paid-up.
- Revenue: risk margin over cost of funds; service fee max(EGP 250, 0.5% of advance); later payment fees, subscriptions, advisory commission, loan margin.
- Worked example (grade B, EGP 100k invoice, 60 days): advance 85,000; discount at 30% = 4,192 (bank cost 3,353, Tadfuq margin 839); fee 425; gross revenue 1,264, about 9% a year on money deployed before losses and costs.

## 2. Credit policy defaults

Combined score 65% buyer + 35% seller → grades A/B/C/D. Advance 90/85/75% (D declined). Price = 24% cost of funds + 4/6/9% margin. Buyer limits EGP 5m/2m/0.5m.

## 3. Competition

Oliv (first FRA digital factoring licence 2024, VC-backed, about EGP 1bn financed by Aug 2026), CIFC (CIB group, Fundbot), Nice Deer (to confirm), banks' own factoring. Tadfuq's edge: the SME's daily cash tool with financing built in.

## 4. Regulation that shapes the design

- Fintech Law 5/2022, FRA Decree 268/2023: licence needs ≥ EGP 15m paid-up per activity, tech specialists ≥ 25%, 2-year provisional licence.
- FRA Decrees 139 (data in Egypt), 140 (digital identity and contracts), 141 (outsourcing register).
- FRA Decision 51 of 2026: verify and freeze invoices on the FRA/e-finance factoring system before financing.
- Law 151/2020 data protection: licence and DPO.
- Payments: originally executed by a partner bank with Tadfuq never holding funds (no CBE payment licence). Changed 15 Dec 2026 to Tadfuq's own accounts for payouts and collections (see 7a); licensing to be confirmed with counsel.
- Law 141/2014 for phase-2 SME lending. CBE Law 194/2020 Art. 206: no crypto or public tokens.
- CBE EG-FinCSF v2.0 (cybersecurity framework, dated July 2026, launched 6 Dec 2026; 388 controls, 5 domains, 5 maturity levels, risk-based supervision; grace period not disclosed). Binding only on CBE-supervised entities (banks, PSPs, payment system operators, credit bureaux, money transfer, exchange cos.), so not directly on Tadfuq as an FRA licensee. Indirect effect: partner banks must apply its outsourcing & vendor-management domain to Tadfuq (tiered vendor security requirements, compliance attestation before any system access, data residency/foreign-access and cloud-concentration review, exit plans), plus AI-governance controls if Tadfuq's models feed bank decisions. Decision (proposed Dec 2026): use it as Tadfuq's own control baseline alongside ISO 27001 so bank due diligence is fast; it would apply directly only if Tadfuq later takes a CBE payment licence.

## 5. Architecture and build-vs-buy

- Five apps: SME Portal, Buyer Portal, Operations & Credit Console, Partner Bank Portal, Admin & Compliance Console, on 12 shared core services behind one API gateway.
- Build: origination (onboarding, ETA integration, invoice service, credit engine, factoring workflow), forecast service, payments orchestration, audit log.
- Loan management core: Apache Fineract, open source, self-hosted in Egypt (decided 15 Dec 2026, replacing the vendor shortlist). Tadfuq builds its own factoring engine on top; Fineract books each advance as a loan.
- General ledger: Odoo Enterprise self-hosted in Egypt, daily summarised postings from the loan core, daily reconciliation, Tadfuq fee invoices through Odoo's ETA module.
- Identity: Keycloak, self-hosted (decided 15 Dec 2026), two realms (customers, staff). Redis + BullMQ for idempotency, locks, rate limits and jobs. Reporting: read replica + open-source BI.
- Hosting: Huawei Cloud Cairo primary, Egyptian data center for disaster recovery.
- Estimated cost: year 1 EGP 21.5–37m; running EGP 25.3–47.7m a year; team about 12.
- API and integrations (proposed Dec 2026, see the API doc): REST + OpenAPI 3.1, `/v1` path versioning, APISIX gateway + Keycloak (PKCE for people, client credentials + mTLS for machines), idempotency keys on money moves, CloudEvents on Kafka, Temporal for the deal saga, one adapter per vendor with mocks. Partner APIs: Partner Bank, Buyer, Accounting Connector, signed webhooks. Vendor shortlist: e-KYC/e-signature Valify or Digified (both FRA-approved), I-Score, Cequens for OTP, ITIDA-licensed CSPs; partner bank via API or host-to-host SFTP (ISO 20022) since most Egyptian banks have no public developer portal.

## 5a. Lean starting team and year-1 cost (draft, Dec 2026)

- Moe asked for the minimum team only. Lean plan: 15 people by month 12 (average ~14): CEO, CTO, finance manager, head of credit & risk, compliance/AML/DPO officer; 6 engineers (lead, 2 backend, frontend, DevOps & security, data/ML); credit & operations officer; support agent; SME sales & partnerships manager; office admin & HR. Technology incl. CTO = 47% of headcount (FRA minimum 25%). Design, ISO work, legal, audit and after-hours support are bought in.
- Year 1 = Jan–Dec 2027. Draft operating cost about EGP 38m (people ~EGP 17.5m with no bonus, technology & data ~EGP 7.5m, professional services ~EGP 3m, premises ~EGP 2.4m for 100 sqm, 10% contingency), plus about EGP 2.1m one-time setup; total cash need ~EGP 40m. Excludes cost of funds, credit losses, licence capital, tax and VAT.
- Salaries and several fees (FRA licence and supervision fees, insurance) are placeholders pending a recruiter benchmark and counsel/broker quotes. Live model in the workforce & cost sheet below.

## 6. Roadmap

- Investor demo mid-December 2026: SME Portal front end on the real API plus an Ops Console approval view.
- Release 0 (months 1–3, no licence): PostgreSQL, auth, onboarding and e-KYC, ETA sync, invoices, forecast dashboard, admin, audit.
- Release 1 (months 4–6, after licence): financing live, FRA registry, loan core, Ops & Credit Console, Buyer Portal.
- Release 2: supplier payments with a partner bank, Partner Bank Portal, collections, regulatory reports.
- Release 3: supplier finance, SME loans, ERP-lite, advisory, mobile.
- Later funding: securitise a revolving invoice pool through an FRA-licensed SPV once there is a track record; optional tokenised register through the FRA sandbox.

## 7. Open decisions

Raise amount and terms; presenter; target investors; effect of buyer confirmation on offers; overdue ladder; e-KYC provider; partner bank; SME accounting product; FRA/e-finance registry interface spec; I-Score membership route; message bus beyond R0 (BullMQ on Redis for now); founder salaries and whether year 1 pays bonuses; managed SOC/SIEM provider and budget (needed for bank vendor due diligence under EG-FinCSF v2.0).

## 7a. Decisions from the system manual review (15 Dec 2026)

Moe's answers on the draft "Limitless Finance System Manual" v2.0 (30 Nov 2026):

- Name: keep Tadfuq (Limitless was a placeholder).
- Scope now: add the AI cash-flow forecast and gap alerts, the Partner Bank Portal, the Buyer Portal (needed for Route 1, below) and supplier payments. Advisory and the mobile app move to a later release.
- Credit: turnover rule (25% of 12-month turnover) sets the limit; A/B/C/D grade (65% buyer + 35% seller) sets advance rate and price. Advance rate fixed by grade 90/85/75%, D declined. Buyer limits EGP 5m/2m/0.5m by grade. Buyer assessed with I-Score and ETA data; seller with ETA data, I-Score and bank statements.
- Pricing: cost of funds + grade margin, plus service fee max(EGP 250, 0.5% of advance). Tenor any day from 15 to 120. VAT/stamp duty on fees: ask counsel/tax advisor. Late-payment interest 3% a month, subject to counsel.
- Controls: two people for every credit approval (officer proposes, Head of Credit approves), payout-account changes, all settings changes, and adding staff or changing roles.
- Model: Tadfuq's own accounts for payouts and collections (as the manual has it, which reverses "never holds funds" in section 4; confirm licensing with counsel). With recourse. Credit insurance on receivables: add now.
- Two collection routes per invoice (decided 15 Dec 2026):
  - Route 1, buyer-registered: the buyer registers on the Buyer Portal, confirms the invoice and pays Tadfuq directly. Advance rate +10 points over Route 2, capped at 95% (A 95%, B 95%, C 85%). Also a lower margin, and grade D becomes eligible. Open: D's advance rate and the margin discount.
  - Route 2, normal collection: buyer not registered. The SME chooses either a notice of assignment (buyer pays Tadfuq) or undisclosed (SME collects and repays; buyer told only on default). Advance rates 90/85/75%, D declined. If a buyer pays the SME and it isn't passed on, normal collections apply.
- Onboarding: declare all shareholders, shares must total 100%.
- Customer features: customers invite their own users; downloads of statement of account, fee tax invoices, settlement letters and signed agreements; annual credit review with document refresh; notifications by SMS, email, WhatsApp, push and in-app inbox; account closure by request to staff.
- Regulatory sections to add: Law 151 data protection (consent, data requests, DPO), Decree 139 data in Egypt, Decree 141 outsourcing register, business continuity / DR.
- Manual: remove the demo appendix from the FRA version; add a parameters appendix with the actual Settings values.

## 7b. Build (from 15 Dec 2026)

- Stack confirmed: TypeScript/Fastify API, PostgreSQL, Redis + BullMQ, Keycloak, Apache Fineract as loan core, own factoring engine. FastFactoring (open-source, Python) was considered and not used.
- Build steps: 0 groundwork, 1 database, 2 Redis, 3 authentication, 4 onboarding, 5 credit engine v2, 6 factoring core, 7 Buyer Portal, 8 funding and Partner Bank Portal, 9 supplier payments and forecast, 10 Odoo accounting, 11 compliance, 12 front ends, 13 deployment.
- Steps 0–7 done on branch build/r0-foundation of mohamedsherif-oss/tadfuq-platform (step 4 = onboarding: sign-up, ETA link and proposed limit, payout test transfer, documents, owners, eKYC, submit, team invites).
- Company roles (owner, signatory, finance manager, viewer) are kept per company in Tadfuq's database, not in Keycloak.
- Step 7 done (Buyer Portal and notices of assignment): buyers invited by their suppliers, e-signed Buyer Portal terms, verified by Tadfuq, confirm or dispute route-1 invoices, see what to pay and where; notices sent by portal, SMS, email and courier at payout (route 2 notified) and at default.
- Step 8 done (funding and Partner Bank Portal): partner bank lines with eligibility, borrowing base and covenants (maker-checker), each payout drawn from a line up to its borrowing base with Tadfuq's own money for the rest, leverage cap on equity, concentration limits by buyer group, sector and single buyer at offer time, daily covenant tests that stop drawings on breach and tell the bank, and a portal where the bank sees its lines, test history and loan tape and can put its line on hold. Equity (EGP 100m), leverage (9x), group limit (EGP 10m), sector 40% and single buyer 20% (from EGP 20m portfolio) are placeholders for the CFO.
- Step 9 done (supplier payments and cash flow): the SME signs a debit mandate with a daily limit so its bank pays suppliers from its own account; payments need someone other than the maker to approve (two at EGP 100k+), can be scheduled up to 90 days ahead and are tracked to paid; a supplier's new bank account needs a second user; screening hits go to two compliance officers. The cash-flow forecast saves the SME's inputs, includes scheduled payments and Tadfuq advances, is stored, and sends one alert per new likely gap. Supplier finance stays off until it runs through funding lines and the ledger. Open: mandate format with the partner bank, the daily-limit ceiling (EGP 10m placeholder), and a bank-balance feed instead of manual entry.
- Step 10 done (accounting): the factoring ledger posts one summarised journal a day to Odoo (the difference since the last one, so it always balances and is never posted twice), then reconciles every account with Odoo and each advance's principal with Fineract. Discount is earned straight-line over the term. Tadfuq's fee tax invoices are raised in Odoo and submitted to the ETA, and customers can download them. Open: final account codes (finance manager and auditor), VAT on fees (tax advisor), the bank-borrowing model against real drawdown statements, and checking Odoo field names on the live instance.
- Step 11 done (compliance): every SME gets an AML risk rating; sanctions hits hold it at once, high risk needs enhanced due diligence approved by two compliance officers, and holds stop offers, payouts and supplier payments while the customer sees only "under review". Transaction monitoring raises alerts (third-party payers, large overpayments, quick repayments, unidentified money), worked into cases; suspicious transaction reports need two officers and can freeze the company. Complaints have a reference, deadlines and escalation; FRA reports are generated, approved by two and frozen; data protection covers consents, data requests (export, erasure within retention rules), the 72-hour breach register and the outsourcing register. Open for the MLRO and counsel: risk factors and thresholds, the complaint deadline (15 business days placeholder), the data-request deadline (30 days placeholder), the retention period (5 years), EMLCU filing channel, FRA report formats.
- Step 12 done (front ends): two web apps in English and Arabic (right-to-left): the customer portal (SME, Buyer and Partner Bank portals behind one sign-in) and the staff back office. They cover the daily work end to end (get an offer and e-sign it, pay suppliers, cash forecast, complaints, buyer confirmations, bank line monitoring; approvals, payouts, collections, funding, accounting, compliance). Still to build in the UI: onboarding application screens, the credit review workbench, funding-line set-up and user admin for banks and buyers.
- Step 6 done (factoring core): e-signed assignment agreements, two-person payout batches, collection-account matching, late interest, dilution (5 business days), default at 90 days with acceleration, credit-insurance cover and claims, write-off and recoveries. Insurance premium (0.3%) and insurer are placeholders.
- Step 5 done (credit engine v2): company credit reviews with I-Score and bank statements, two-person decisions, facilities with annual review, route-1 pricing. Placeholders to confirm: grade-D advance on route 1 (65%), route-1 margin discount (1 point), limit cap EGP 50m.

## 8. Documents

- Business model and licensing: https://claude.ai/artifact/MCP1EQtzqLnT8QWabLnaZA
- Technology architecture, hosting and cost: https://claude.ai/artifact/8G1ZwUvg6RrAGeisL2dLbv
- Technical design document: https://claude.ai/artifact/EFSHA4mJt3aQWVKeiP37tX
- API architecture & third-party software: https://claude.ai/artifact/FXn2BP448TqDtoPvdcN2eu
- Core applications specification: https://claude.ai/artifact/4UAxK4xLsG4yPkxXKUFjKH
- Investor presentation: https://claude.ai/artifact/N3NyWcLrtPCJHYoGPfmeZd
- Founding team & technology slides: https://claude.ai/artifact/XNDzGfppEx9oWNvAhPDnUW
- Clickable demo: https://claude.ai/artifact/LRkCMVgigVwaAyYvCRt71Q
- To-do tracker: https://claude.ai/artifact/WqQ1kbKiUaekBtFQWqfVzx
- Year 1 workforce & operating cost (sheet, lean version): https://claude.ai/artifact/SLDKCavVi3BedSyaehsruV
