export interface Membership { permissions?: string[]; roles: string[] }
export interface Me {
  subject: string;
  realm: 'customers';
  username?: string;
  secondFactor: boolean;
  companies: (Membership & { smeId: string; legalName?: string; status?: string })[];
  buyers: (Membership & { counterpartyId: string; legalName?: string; status?: string })[];
  banks: (Membership & { bankId: string; name?: string })[];
}
