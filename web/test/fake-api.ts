import { vi } from 'vitest';

type Handler = (body: unknown, url: URL) => unknown | Promise<unknown>;
export interface Call { method: string; path: string; body: unknown; headers: Record<string, string> }

/** A fake Tadfuq API on fetch: routes are "METHOD /path" (path without /api, query ignored unless given). */
export function fakeApi(routes: Record<string, Handler | { status: number; body: unknown }>) {
  const calls: Call[] = [];
  const f = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost');
    const method = init.method ?? 'GET';
    const path = url.pathname.replace(/^\/api/, '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: path + url.search, body, headers: (init.headers ?? {}) as Record<string, string> });
    const r = routes[`${method} ${path}${url.search}`] ?? routes[`${method} ${path}`];
    if (!r) return new Response(JSON.stringify({ error: 'not_found', message: `No fake for ${method} ${path}` }), { status: 404 });
    if (typeof r === 'object' && 'status' in r) return new Response(JSON.stringify(r.body), { status: r.status });
    return new Response(JSON.stringify(await r(body, url)), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', f);
  return calls;
}
