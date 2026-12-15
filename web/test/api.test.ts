import { describe, expect, it, vi } from 'vitest';
import { Api, ApiError } from '../src/shared/api';

const auth = { mode: 'dev' as const, headers: async () => ({ 'x-actor': 'a' }), signOut: () => {} };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('API client', () => {
  it('sends the sign-in headers, JSON and a fresh idempotency key for money moves', async () => {
    const f = vi.fn(async () => reply(200, { ok: true }));
    const api = new Api(auth, '/api', f as unknown as typeof fetch);
    await api.post('/x', { a: 1 }, true);
    await api.post('/x', { a: 1 }, true);
    await api.get('/y');
    const calls = f.mock.calls as unknown as [string, RequestInit][];
    const h = (i: number) => calls[i][1].headers as Record<string, string>;
    expect(calls[0][0]).toBe('/api/x');
    expect(h(0)['x-actor']).toBe('a');
    expect(h(0)['content-type']).toBe('application/json');
    expect(h(0)['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(h(1)['idempotency-key']).not.toBe(h(0)['idempotency-key']);
    expect(h(2)['idempotency-key']).toBeUndefined();
    await api.post('/x', {}, 'same-key');
    expect(h(3)['idempotency-key']).toBe('same-key');
  });

  it('turns API errors into ApiError with the code, message and body', async () => {
    const api = new Api(auth, '/api', (async () => reply(422, { error: 'unprocessable', message: 'Payment date is in the past', declined: [1] })) as unknown as typeof fetch);
    const e = (await api.post('/x', {}).catch((x) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect([e.status, e.code, e.message]).toEqual([422, 'unprocessable', 'Payment date is in the past']);
    expect((e.body as { declined: number[] }).declined).toEqual([1]);
  });
});
