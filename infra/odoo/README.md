# Odoo set-up for Tadfuq

Odoo Enterprise (17), self-hosted in Egypt, is Tadfuq's general ledger. The API posts to it; nobody keys factoring entries by hand.

1. Install Accounting and the Egyptian localisation with e-invoicing (`l10n_eg`, `l10n_eg_edi_eta`), and connect it to the ETA with Tadfuq's own credentials.
2. Import `chart-of-accounts.csv` (Accounting > Configuration > Chart of Accounts > Import). The codes are placeholders: the finance manager and the auditor confirm them, then change `ACCOUNTS` in `services/api/src/config/index.ts` to match.
3. Create a miscellaneous journal with code `TQF` (daily summaries) and use the sales journal `INV` with ETA submission on, for fee invoices.
4. Create one analytic account per funding line, code `FL-` and the first 8 characters of the line id (the API shows it on the trial balance), so bank borrowings are kept per line.
5. If VAT applies to Tadfuq's service fee (to be confirmed by the tax advisor), create the sales tax and set `FEE_VAT_BPS` (e.g. 1400 for 14%). The fee is then treated as VAT-inclusive.
6. Create an API user limited to Accounting, generate an API key, and set `ODOO_URL`, `ODOO_DB`, `ODOO_USERNAME`, `ODOO_API_KEY`. Check the field that holds the ETA UUID on invoices for your l10n_eg_edi_eta version (`ODOO_ETA_UUID_FIELD`, default `l10n_eg_uuid`).
7. In Fineract, keep loan-product accounting set to "None": the factoring sub-ledger posts to Odoo, so Fineract must not post too.

What the API sends each day (job `accounting.daily`, 02:30 Cairo): one journal `TQ-GL-<day>-<n>` holding the difference between the sub-ledger balances on that day and everything already journaled. It then reconciles every account against Odoo and each advance's principal against Fineract (`GET /accounting/reconciliations`). Fee invoices `FEE-TQ-XXXXXXXX` go out hourly (`accounting.fee-invoices`).

Bookings, per advance:
- payout: Dr factoring receivables (advance) / Cr operating bank (amount paid), unearned discount, fee income (and VAT output if set); credit insurance premium Dr expense / Cr payable;
- discount earned straight-line from payout to the due date, all at settlement; at write-off the part not yet earned reduces the loss;
- late interest Dr receivable / Cr income; money received Dr collection bank / Cr late interest receivable, then receivables, then rebates payable for any surplus; recoveries Cr recoveries income; unmatched receipts Cr suspense;
- write-off Dr credit losses / Cr receivables; rebates paid Dr rebates payable / Cr collection bank;
- bank borrowings per line = the line's share of principal still owed, against the operating bank (assumes the line is repaid as advances are; to be matched to the bank's actual drawdown and repayment statements).
