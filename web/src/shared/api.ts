import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Auth } from './auth';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly body?: unknown) { super(message); }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Calls the Tadfuq API on the same origin under /api. Money-moving calls send a
 * fresh Idempotency-Key, kept for retries of the same action (`retryKey`).
 */
export class Api {
  constructor(private readonly auth: Auth, private readonly base = '/api', private readonly fetchImpl: typeof fetch = (...a) => fetch(...a)) {}

  async request<T>(method: Method, path: string, body?: unknown, opts: { idempotent?: boolean | string; raw?: boolean } = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', ...(await this.auth.headers()) };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (opts.idempotent) headers['idempotency-key'] = typeof opts.idempotent === 'string' ? opts.idempotent : crypto.randomUUID();
    const res = await this.fetchImpl(`${this.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    announceSimulated(res.headers?.get?.('x-tadfuq-simulated'));
    if (opts.raw && res.ok) return res as unknown as T;
    const text = await res.text();
    const data = text ? safeJson(text) : undefined;
    if (!res.ok) {
      const d = data as { error?: string; message?: string } | undefined;
      throw new ApiError(res.status, d?.error ?? 'error', d?.message ?? `HTTP ${res.status}`, data);
    }
    return data as T;
  }

  get<T>(path: string) { return this.request<T>('GET', path); }
  post<T>(path: string, body?: unknown, idempotent?: boolean | string) { return this.request<T>('POST', path, body ?? {}, { idempotent }); }
  put<T>(path: string, body: unknown) { return this.request<T>('PUT', path, body); }
  del<T>(path: string) { return this.request<T>('DELETE', path); }

  /** Downloads a file the API returns (PDF, CSV) and hands it to the browser. */
  async download(path: string, filename: string) {
    const res = await this.request<Response>('GET', path, undefined, { raw: true });
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: filename });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Pilot: messages a simulated service (SMS) would have delivered, shown by <SimulatedInbox>. */
export interface SimulatedNotice { kind: 'sms'; to: string; text: string }
export function announceSimulated(header: string | null | undefined) {
  if (!header) return;
  try {
    const b64 = header.replace(/-/g, '+').replace(/_/g, '/');
    const json = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
    window.dispatchEvent(new CustomEvent<SimulatedNotice[]>('tadfuq:simulated', { detail: JSON.parse(json) }));
  } catch { /* a malformed header is ignored */ }
}

/** An API client for the few calls made before sign-in (sign-up, settings). */
export const anonymousApi = () => new Api({ mode: 'keycloak', headers: async () => ({}), signOut: () => undefined });

const safeJson = (t: string) => { try { return JSON.parse(t); } catch { return { message: t }; } };

export const ApiContext = createContext<Api | null>(null);
export function useApi(): Api {
  const a = useContext(ApiContext);
  if (!a) throw new Error('useApi outside ApiContext');
  return a;
}

/** Loads data for a page; `reload` refreshes it after an action. Ignores answers that arrive after a newer request. */
export function useLoad<T>(load: (api: Api) => Promise<T>, deps: unknown[] = []) {
  const api = useApi();
  const [state, setState] = useState<{ data?: T; error?: ApiError | Error; loading: boolean }>({ loading: true });
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const n = ++seq.current;
    setState((s) => ({ ...s, loading: true }));
    try {
      const data = await load(api);
      if (n === seq.current) setState({ data, loading: false });
    } catch (e) {
      if (n === seq.current) setState({ error: e as Error, loading: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, ...deps]);
  useEffect(() => { void reload(); }, [reload]);
  return { ...state, reload };
}
