import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackofficeApp } from '../src/backoffice/BackofficeApp';
import { I18nProvider } from '../src/shared/i18n';
import { fakeApi } from './fake-api';

afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear(); });

describe('back office', () => {
  it('shows only the pages a role may use, and lets a second person decide approvals but not their own', async () => {
    sessionStorage.setItem('tadfuq.dev.staff', JSON.stringify({ subject: 'demo-head-credit', name: 'Head of credit', roles: ['head_of_credit'] }));
    let pending = [
      { id: 'a1', kind: 'credit.approve', entity: 'credit_review', entityId: 'cr1', payload: { decision: 'approve', limit: 1000000 }, makerId: 'demo-credit', makerAt: '2026-12-15T10:00:00Z' },
      { id: 'a2', kind: 'writeoff.approve', entity: 'factoring_request', entityId: 'r9', payload: { reason: 'x' }, makerId: 'demo-head-credit', makerAt: '2026-12-15T11:00:00Z' },
    ];
    const calls = fakeApi({
      'GET /me': () => ({ subject: 'demo-head-credit', realm: 'staff', roles: ['head_of_credit'], secondFactor: true, permissions: ['approvals.read', 'applications.read', 'credit.approve'] }),
      'GET /approvals': () => pending,
      'POST /approvals/a1/decide': () => { pending = pending.filter((a) => a.id !== 'a1'); return { id: 'a1', status: 'approved' }; },
    });
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/']}><I18nProvider initial="en"><BackofficeApp /></I18nProvider></MemoryRouter>);
    expect(await screen.findByRole('heading', { name: 'Approvals' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Applications' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Payouts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Compliance' })).not.toBeInTheDocument();

    const mine = (await screen.findByText('Write-off')).closest('tr')!;
    expect(within(mine).getByText('Yours: someone else decides')).toBeInTheDocument();
    const theirs = screen.getByText('Credit decision').closest('tr')!;
    expect(within(theirs).getByRole('button', { name: 'Reject' })).toBeDisabled();       // needs a reason
    await user.click(within(theirs).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.queryByText('Credit decision')).not.toBeInTheDocument());
    expect(calls.find((c) => c.path === '/approvals/a1/decide')!.body).toEqual({ decision: 'approve' });
    expect(calls.find((c) => c.path === '/me')!.headers).toMatchObject({ 'x-roles': 'head_of_credit', 'x-realm': 'staff', 'x-actor': 'demo-head-credit' });
  });

  it('offers demo personas when nobody is signed in', async () => {
    fakeApi({ 'GET /dev/personas': () => ({ customers: {}, staff: [{ subject: 'demo-mlro', name: 'MLRO', roles: ['compliance'] }] }) });
    render(<MemoryRouter><I18nProvider initial="en"><BackofficeApp /></I18nProvider></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'MLRO · compliance' })).toBeInTheDocument();
  });
});
