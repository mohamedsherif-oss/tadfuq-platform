// Bank statement feed for the SME's own account. Egypt has no open-banking API
// yet, so in production this is a partner-bank host-to-host statement feed
// (MT940/camt.053) or a statement the SME uploads. It gives the opening balance
// for the forecast and the incoming payments used to mark invoices paid.

export interface BankCredit {
  valueDate: string;                // YYYY-MM-DD
  amountPiastres: number;
  payerName: string;
  reference: string;                // remittance information, usually the invoice number
}

export interface BankFeed {
  balance(iban: string): Promise<{ balancePiastres: number; asOf: string } | undefined>;
  credits(iban: string, range: { from: string; to: string }): Promise<BankCredit[]>;
}

export class MockBankFeed implements BankFeed {
  private accounts = new Map<string, { balancePiastres: number; credits: BankCredit[] }>();

  setAccount(iban: string, balancePiastres: number, credits: BankCredit[]) {
    this.accounts.set(iban, { balancePiastres, credits });
  }
  /** Demo: money arriving on the account (e.g. a factoring payout). */
  addCredit(iban: string, credit: BankCredit) {
    const a = this.accounts.get(iban) ?? { balancePiastres: 0, credits: [] };
    a.balancePiastres += credit.amountPiastres;
    a.credits.push(credit);
    this.accounts.set(iban, a);
  }
  async balance(iban: string) {
    const a = this.accounts.get(iban);
    return a && { balancePiastres: a.balancePiastres, asOf: new Date().toISOString() };
  }
  async credits(iban: string, range: { from: string; to: string }) {
    return (this.accounts.get(iban)?.credits ?? []).filter((c) => c.valueDate >= range.from && c.valueDate <= range.to);
  }
}
