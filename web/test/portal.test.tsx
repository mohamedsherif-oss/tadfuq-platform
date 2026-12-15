import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/shared/i18n';
import { PortalApp } from '../src/portal/PortalApp';
import { fakeApi } from './fake-api';

const PERMS = ['company.read', 'invoices.read', 'invoices.sync', 'financing.quote', 'financing.read', 'financing.sign', 'cashflow.read', 'supplier_payments.read', 'complaints.create', 'complaints.read'];
const me = (secondFactor = true) => ({
  subject: 'demo-owner', realm: 'customers', secondFactor,
  companies: [{ smeId: 's1', legalName: 'Nile Snacks Co.', status: 'active', roles: ['owner'], permissions: PERMS }], buyers: [], banks: [],
});
const offer = { id: 'r1', reference: 'TQ-ABCD1234', status: 'offered', invoiceIds: ['i1'], advance: 387000, discount: 11875.07, fee: 1935, payout: 373189.93, collectionRoute: 'undisclosed', offerExpiresAt: '2099-01-03T00:00:00Z' };

function app(lang: 'en' | 'ar' = 'en') {
  sessionStorage.setItem('tadfuq.dev.customers', JSON.stringify({ subject: 'demo-owner', name: 'Mona (owner)', phone: '+201001234567' }));
  return render(<MemoryRouter initialEntries={['/']}><I18nProvider initial={lang}><PortalApp /></I18nProvider></MemoryRouter>);
}

afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear(); });

describe('SME portal', () => {
  it('goes straight to the only company, gets an offer and e-signs it', async () => {
    const calls = fakeApi({
      'GET /me': () => me(),
      'GET /smes/s1/facility': () => ({ status: 'active', limit: 5_000_000, used: 0, available: 5_000_000 }),
      'GET /smes/s1/cashflow': () => ({ alerts: [] }),
      'GET /smes/s1/advances': () => [],
      'GET /smes/s1/invoices': () => [{ id: 'i1', internalId: 'INV-2026-101', etaUuid: 'u1', direction: 'receivable', docType: 'I', issuedAt: '2026-11-20', dueDate: '2099-01-05', total: 430000, counterparty: 'Delta Hypermarkets', etaStatus: 'Valid' }],
      'POST /smes/s1/factoring/offers': () => ({ offer, declined: [], assessments: [{ invoiceId: 'i1', grade: 'A', advanceRateBps: 9000, annualRateBps: 2800, tenorDays: 40, advance: 387000 }] }),
      'POST /factoring/r1/sign/start': () => ({ sessionId: 'sess-1', documentHash: 'ab'.repeat(32), terms: {} }),
      'POST /factoring/r1/accept': () => ({ ...offer, status: 'accepted' }),
    });
    const user = userEvent.setup();
    app();
    expect(await screen.findByText('Available to finance')).toBeInTheDocument();
    expect(screen.getByText('5,000,000.00 EGP')).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Invoices' }));
    const row = (await screen.findByText('INV-2026-101')).closest('tr')!;
    await user.click(within(row).getByRole('checkbox'));
    expect(screen.getByText(/1 selected/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Get offer' }));

    const dialog = await screen.findByRole('dialog', { name: 'Your offer' });
    expect(within(dialog).getByText('373,189.93 EGP')).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/smes/s1/factoring/offers')!.body).toEqual({ invoiceIds: ['i1'], route: 'undisclosed' });

    await user.click(within(dialog).getByRole('button', { name: 'Sign the assignment' }));
    await user.type(await within(dialog).findByLabelText('Signing code'), '123456');
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }));
    await waitFor(() => expect(within(dialog).getAllByText(/Signed. Your money/).length).toBeGreaterThan(0));
    const accept = calls.find((c) => c.path === '/factoring/r1/accept')!;
    expect(accept.body).toEqual({ sessionId: 'sess-1', code: '123456' });
    expect(accept.headers['idempotency-key']).toBeTruthy();
    expect(accept.headers['x-actor']).toBe('demo-owner');
  });

  it('asks for the second sign-in step first', async () => {
    fakeApi({ 'GET /me': () => me(false) });
    app();
    expect(await screen.findByText('Confirm it is you')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send code' })).toBeInTheDocument();
  });

  it('works in Arabic, right to left', async () => {
    fakeApi({
      'GET /me': () => me(),
      'GET /smes/s1/facility': () => ({ status: 'active', limit: 5_000_000, used: 0, available: 5_000_000 }),
      'GET /smes/s1/cashflow': () => ({ alerts: [] }),
      'GET /smes/s1/advances': () => [],
    });
    app('ar');
    expect(await screen.findByText('المتاح للتمويل')).toBeInTheDocument();
    expect(document.documentElement.dir).toBe('rtl');
    expect(screen.getByRole('link', { name: 'الفواتير' })).toBeInTheDocument();
    expect(screen.getByText('نشط')).toBeInTheDocument();
  });

  it('shows the API\'s refusal without breaking the page', async () => {
    fakeApi({
      'GET /me': () => me(),
      'GET /smes/s1/facility': () => ({ status: 'active', available: 1 }),
      'GET /smes/s1/cashflow': () => ({ alerts: [] }),
      'GET /smes/s1/advances': () => [],
      'GET /smes/s1/invoices': () => [{ id: 'i1', internalId: 'INV-1', etaUuid: 'u1', direction: 'receivable', docType: 'I', issuedAt: '2026-11-20', dueDate: '2099-01-05', total: 1000, etaStatus: 'Valid' }],
      'POST /smes/s1/factoring/offers': { status: 422, body: { error: 'unprocessable', message: 'Your account is under review. Please contact Tadfuq support.' } },
    });
    const user = userEvent.setup();
    app();
    await user.click(await screen.findByRole('link', { name: 'Invoices' }));
    await user.click(within((await screen.findByText('INV-1')).closest('tr')!).getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Get offer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your account is under review');
  });
});
