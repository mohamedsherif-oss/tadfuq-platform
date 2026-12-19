import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../lib/errors.js';
import type { KeyValue } from './kv.js';

declare module 'fastify' {
  interface FastifyContextConfig { idempotent?: boolean }
}

const TTL_SEC = 24 * 3600;

/**
 * Idempotency keys for money-moving calls. A route marked
 * `config: { idempotent: true }` must carry an Idempotency-Key header. The
 * first call runs; a retry with the same key and body gets the stored
 * response; a retry while the first is still running gets 409; the same key
 * with a different body gets 422. Keys are scoped to the caller.
 */
export function registerIdempotency(app: FastifyInstance, kv: KeyValue, callerOf: (req: FastifyRequest) => string) {
  app.addHook('preHandler', async (req, reply) => {
    if (!req.routeOptions.config?.idempotent) return;
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
      throw new AppError(400, 'idempotency_key_required', 'Send an Idempotency-Key header (8–128 characters) with this request');
    }
    const fingerprint = createHash('sha256').update(`${req.method} ${req.url} ${JSON.stringify(req.body ?? null)}`).digest('hex');
    const storeKey = `idem:${callerOf(req)}:${key}`;
    const claimed = await kv.setIfAbsent(storeKey, JSON.stringify({ state: 'running', fingerprint }), TTL_SEC);
    if (!claimed) {
      const prior = JSON.parse((await kv.get(storeKey)) ?? '{}') as Stored;
      if (prior.fingerprint !== fingerprint) throw new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was used for a different request');
      if (prior.state === 'running') throw new AppError(409, 'request_in_progress', 'The original request is still being processed');
      reply.header('idempotent-replay', 'true');
      return reply.status(prior.status!).send(prior.body);
    }
    (req as IdemRequest).idem = { storeKey, fingerprint };
  });

  app.addHook('onSend', async (req, reply: FastifyReply, payload) => {
    const idem = (req as IdemRequest).idem;
    if (!idem || reply.getHeader('idempotent-replay')) return payload;
    if (reply.statusCode >= 500) {
      await kv.del(idem.storeKey);          // server failure: let the client retry for real
    } else {
      const body = typeof payload === 'string' ? safeJson(payload) : payload;
      await kv.set(idem.storeKey, JSON.stringify({ state: 'done', fingerprint: idem.fingerprint, status: reply.statusCode, body }), TTL_SEC);
    }
    return payload;
  });
}

interface Stored { state: 'running' | 'done'; fingerprint: string; status?: number; body?: unknown }
type IdemRequest = FastifyRequest & { idem?: { storeKey: string; fingerprint: string } };
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return s; } };
